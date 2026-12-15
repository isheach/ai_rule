import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { ensureContextDir } from '../pool/context.mjs';
import { directPath, DEFAULT_PATH, DispatchPathError, dispatchPath, pathFields, PATH_PROPERTIES, samePath } from './path.mjs';

const keyPattern = /^[A-Za-z0-9_.:-]{1,100}$/;
const hash = key => createHash('sha256').update(key).digest('hex');

// Keep a new entry/stop/dispatcher choice independent of the agent list.
// Existing records without this marker retain their frozen allowlist.
function updatedPath(saved, legacy, input) {
  const path = dispatchPath(input, saved?.path ?? legacy ?? (input.dispatchVia || input.allowedAgents ? directPath() : DEFAULT_PATH));
  const inherit = !Object.hasOwn(input, 'allowedAgents') && (saved ? saved.inheritsDefaultAgents === true : !legacy);
  return { path, ...(inherit ? { inheritsDefaultAgents: true } : {}) };
}

export class DispatchPaths {
  constructor(poolConfig, legacyStateDir = poolConfig.legacy_sol_state_dir) {
    this.poolConfig = poolConfig;
    this.legacyStateDir = legacyStateDir;
  }

  file(root, type) {
    if (typeof root !== 'string' || !root) throw new DispatchPathError('DISPATCH_PATH_ROOT_REQUIRED', 'A verified dispatch root is required.');
    return path.join(ensureContextDir(this.poolConfig), `${type}-${hash(root)}.json`);
  }

  read(root, type) {
    const file = this.file(root, type);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 8000) throw Error('Invalid dispatch path record.');
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (value.schema !== 1 || value.root !== root || !value.path || (type === 'path-hold' && !keyPattern.test(value.holdId))) {
        throw Error('Invalid dispatch path record.');
      }
      return { ...value, path: dispatchPath(value.path) };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new DispatchPathError('DISPATCH_PATH_STATE_INVALID', 'The verified root’s dispatch path state is unreadable.');
    }
  }

  write(root, type, record, exclusive = false) {
    const file = this.file(root, type);
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify({ schema: 1, root, ...record }) + '\n', { flag: 'wx', mode: 0o600, flush: true });
      if (exclusive) fs.linkSync(temp, file);
      else fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  get(root) {
    const saved = this.read(root, 'path-setting');
    const hold = this.read(root, 'path-hold');
    const legacy = saved ? null : this.legacyEntry(root);
    return { dispatch_path: hold?.path ?? saved?.path ?? legacy ?? DEFAULT_PATH,
      ...((hold ?? saved)?.inheritsDefaultAgents === true ? { inherits_default_agents: true } : {}),
      path_source: hold ? 'one_task_hold' : saved || legacy ? 'session' : 'default', hold_id: hold?.holdId ?? null };
  }

  legacyEntry(root) {
    if (!this.legacyStateDir) return null;
    const file = path.join(this.legacyStateDir, `root-${hash(root)}`, 'entry-structure.json');
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 8000) throw Error('Invalid legacy path record.');
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (record.schema !== 1 || record.root_id !== root || !['astra', 'sol'].includes(record.entry_structure)) throw Error('Invalid legacy path record.');
      return dispatchPath({ entryStructure: record.entry_structure });
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new DispatchPathError('DISPATCH_PATH_STATE_INVALID', 'The verified root’s legacy entry structure is unreadable.');
    }
  }

  resolve(root, input = {}, session = root) {
    const state = this.get(root);
    const requested = input.backend || input.dsfId || input.sessionId;
    const implicit = state.path_source === 'default';
    const base = implicit && requested ? directPath(session!==root || input.source==='api') : state.dispatch_path;
    const effective = dispatchPath(input, base);
    if (!samePath(effective, base) && (state.hold_id || session !== root)) {
      throw new DispatchPathError('DISPATCH_PATH_OVERRIDE_DENIED', 'Only the verified root may override a call path before a native handoff is held.');
    }
    return effective;
  }

  requireRoot(root, session) {
    if (root !== session) throw new DispatchPathError('DISPATCH_PATH_ROOT_REQUIRED', 'The verified root must set or release the dispatch path.');
  }

  mutate(root, action) {
    const lock = this.file(root, 'path-mutation');
    try { fs.mkdirSync(lock, { mode: 0o700 }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      throw new DispatchPathError('DISPATCH_PATH_BUSY', 'A dispatch path update is already in progress. Read the current path and retry the original update.');
    }
    try { return action(); }
    finally { fs.rmdirSync(lock); }
  }

  set(root, session, input) {
    this.requireRoot(root, session);
    return this.mutate(root, () => {
      const saved = this.read(root, 'path-setting');
      const update = pathFields(input);
      if (!Object.keys(update).length) throw new DispatchPathError('DISPATCH_PATH_INVALID', 'Provide at least one dispatch path setting.');
      this.write(root, 'path-setting', updatedPath(saved, saved ? null : this.legacyEntry(root), update));
      return this.get(root);
    });
  }

  hold(root, session, holdId, input) {
    this.requireRoot(root, session);
    if (typeof holdId !== 'string' || !keyPattern.test(holdId)) {
      throw new DispatchPathError('DISPATCH_PATH_INVALID', 'Use a stable non-secret holdId.');
    }
    return this.mutate(root, () => {
      const existing = this.read(root, 'path-hold');
      const saved = existing ?? this.read(root, 'path-setting');
      const choice = updatedPath(saved, saved ? null : this.legacyEntry(root), input);
      if (existing && (existing.holdId !== holdId || !samePath(choice.path, existing.path)
        || choice.inheritsDefaultAgents !== existing.inheritsDefaultAgents)) {
        throw new DispatchPathError('DISPATCH_PATH_HOLD_ACTIVE', 'Release the original native handoff hold before adding another.');
      }
      if (!existing) this.write(root, 'path-hold', { holdId, ...choice }, true);
      return this.get(root);
    });
  }

  release(root, session, holdId) {
    this.requireRoot(root, session);
    return this.mutate(root, () => {
      const active = this.read(root, 'path-hold');
      if (!active || active.holdId !== holdId) throw new DispatchPathError('DISPATCH_PATH_HOLD_MISMATCH', 'Use the original native handoff holdId.');
      fs.unlinkSync(this.file(root, 'path-hold'));
      return this.get(root);
    });
  }
}

export const PATH_TOOL_FIELDS = Object.freeze({
  get_dispatch_path: [{}, []],
  set_dispatch_path: [PATH_PROPERTIES, []],
  hold_dispatch_path: [{ holdId: { type: 'string' }, ...PATH_PROPERTIES }, ['holdId']],
  release_dispatch_path: [{ holdId: { type: 'string' } }, ['holdId']]
});

export function callPathTool(paths, name, { rootId, childId }, args) {
  if (name === 'get_dispatch_path') return paths.get(rootId);
  if (name === 'set_dispatch_path') return paths.set(rootId, childId, args);
  if (name === 'hold_dispatch_path') return paths.hold(rootId, childId, args.holdId, args);
  return paths.release(rootId, childId, args.holdId);
}
