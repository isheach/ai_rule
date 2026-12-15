import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { nativeCoordinatorRole } from '../dispatch/policy.mjs';

const UUID = /^[a-f0-9-]{36}$/i;
const MAX_META = 256 * 1024;
const MAX_CALLER_SCAN = 1024 * 1024;
const MAX_DEPTH = 16;

export function defaultSessionsRoot() {
  return process.env.CODEX_HOME
    ? path.join(process.env.CODEX_HOME, 'sessions')
    : path.join(os.homedir(), '.codex', 'sessions');
}

function walk(dir, depth, out) {
  if (depth > 6) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, depth + 1, out);
    else if (entry.isFile() && /^rollout-.*\.jsonl$/i.test(entry.name)) out.push(full);
  }
}

// Read ONLY the first line, in bounded chunks. No prompt/body line is loaded
// into a large buffer, and no later JSON line is interpreted.
function readFirstLine(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const chunks = [];
    let total = 0;
    for (;;) {
      const buffer = Buffer.alloc(64 * 1024);
      const n = fs.readSync(fd, buffer, 0, buffer.length, total);
      if (n <= 0) break;
      const chunk = buffer.subarray(0, n);
      const newline = chunk.indexOf(0x0a);
      if (newline >= 0) {
        if (total + newline > MAX_META) throw Error('rollout metadata line exceeds the local limit');
        chunks.push(chunk.subarray(0, newline));
        total += newline;
        break;
      }
      chunks.push(chunk); total += n;
      if (total > MAX_META) throw Error('rollout metadata line exceeds the local limit');
    }
    if (!total) throw Error('empty rollout metadata');
    return Buffer.concat(chunks, total).toString('utf8').replace(/\r$/, '');
  } finally { fs.closeSync(fd); }
}

function readMeta(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw Error('rollout metadata is not a regular local file');
  const line = readFirstLine(file);
  try { return JSON.parse(line); } catch { throw Error('invalid rollout metadata'); }
}

function readTurn(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    // Search from the end with bounded memory. A long tool turn can push its
    // metadata far outside the final MiB. The overlap completes split lines.
    for (let end = size; end > 0;) {
      const start = Math.max(0, end - MAX_CALLER_SCAN);
      const offset = Math.max(0, start - 1);
      const buffer = Buffer.alloc(Math.min(size, end + MAX_META + 1) - offset);
      const count = fs.readSync(fd, buffer, 0, buffer.length, offset);
      if (count !== buffer.length) throw Error('rollout changed while reading turn metadata');
      const firstNewline = start ? buffer.indexOf(10) : -1;
      let at = start && firstNewline < 0 ? count : firstNewline + 1;
      let last = null;
      while (at < end - offset) {
        const newline = buffer.indexOf(10, at);
        const stop = newline < 0 ? count : newline;
        // JSON member order is not part of the host contract. Inspect only
        // candidate records, and never trust an embedded event in tool output.
        const line = buffer.subarray(at, stop);
        if (line.includes('"turn_context"')) {
          if (line.length > MAX_META) {
            // A multi-MiB tool event may contain a copy of a turn. Skip it
            // only when the outer type is known before any nested object.
            const prefix = line.toString('utf8', 0, MAX_META);
            const outer = /^\s*\{[^{}\[\]]*?"type"\s*:\s*"([^"\\]+)"/.exec(prefix);
            if (!outer || outer[1] === 'turn_context') throw Error('turn metadata exceeds the local limit');
            at = stop + 1;
            continue;
          }
          const event = JSON.parse(line.toString('utf8'));
          if (event?.type === 'turn_context') {
            if (!event.payload || typeof event.payload !== 'object' || Array.isArray(event.payload)) throw Error('invalid turn metadata');
            last = event.payload;
          }
        }
        at = stop + 1;
      }
      if (last) return last;
      end = start;
    }
    return null;
  } finally { fs.closeSync(fd); }
}

function threadIndex(sessionsRoot) {
  const home = path.dirname(sessionsRoot);
  // Desktop schema generations can coexist after an upgrade. Never consult
  // a stale generation if the newest one cannot attest the current thread.
  let latest;
  for (const name of fs.readdirSync(home)) {
    const match = /^state_(0|[1-9]\d*)\.sqlite$/.exec(name);
    if (!match) continue;
    const generation = BigInt(match[1]);
    if (!latest || generation > latest.generation) latest = { name, generation };
  }
  if (!latest) throw Error('host thread index is missing');
  return path.join(home, latest.name);
}

function activeTurn(anchor, files, sessionsRoot) {
  const id = anchor.id.toLowerCase();
  const suffix = new RegExp('-' + id + '_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\\.jsonl$', 'i');
  const segments = files.filter(file => suffix.test(path.basename(file)));
  if (!segments.length) return readTurn(anchor.file);

  // Only the desktop's read-only thread index selects a continuation. The
  // original rollout remains authoritative for the parent chain and scopes.
  const dbFile = threadIndex(sessionsRoot);
  const dbStat = fs.lstatSync(dbFile);
  if (!dbStat.isFile() || dbStat.isSymbolicLink()) throw Error('host thread index is not a regular local file');
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const db = new DatabaseSync(dbFile, { readOnly: true });
  let indexed;
  try {
    if (!db.prepare("select 1 from sqlite_schema where type = 'table' and name = 'threads'").get()) {
      throw Error('host thread index lacks the threads table');
    }
    const rows = db.prepare('select rollout_path from threads where id = ? limit 2').all(anchor.id);
    if (rows.length > 1) throw Error('host thread index has ambiguous rollout paths');
    indexed = rows[0]?.rollout_path;
  } finally { db.close(); }
  if (typeof indexed !== 'string' || !path.isAbsolute(indexed)) throw Error('active rollout is missing from the host thread index');
  let indexedFile;
  try {
    const stat = fs.lstatSync(indexed);
    if (stat.isFile() && !stat.isSymbolicLink()) indexedFile = path.toNamespacedPath(fs.realpathSync.native(indexed));
  } catch {}
  // The host index and sessions directory can use different spellings of the same physical Windows path.
  const selected = indexedFile && [anchor.file, ...segments].find(file =>
    path.relative(path.toNamespacedPath(file), indexedFile) === '');
  if (!selected) throw Error('indexed rollout is outside the verified files for this thread');
  if (selected !== anchor.file) {
    const first = readMeta(anchor.file).payload;
    const entry = readMeta(selected);
    const current = entry.payload;
    if (entry.type !== 'session_meta' || current?.id !== anchor.id || current.history_base?.thread_id !== anchor.id
      || JSON.stringify(current.source) !== JSON.stringify(first.source)
      || ['session_id', 'creator_user_id', 'creator_account_id'].some(key => (first[key] ?? null) !== (current[key] ?? null))) {
      throw Error('active rollout does not belong to the verified host thread');
    }
  }
  const turn = readTurn(selected);
  if (!turn || callerFromTurn(turn).role === 'unverified') throw Error('indexed rollout lacks verifiable turn metadata');
  return turn;
}

function callerFromTurn(turn) {
  const { model, effort } = turn ?? {};
  if (model === undefined) return { role: 'unverified', evidence: 'host_chain_only' };
  if (typeof model !== 'string' || !/^[a-z0-9][a-z0-9_.:-]{0,95}$/i.test(model)) return { role: 'other', evidence: 'codex_turn_metadata' };
  const reasoning = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(effort) ? effort : null;
  const role = nativeCoordinatorRole(model, reasoning);
  return { role, evidence: 'codex_turn_metadata', model, reasoning_effort: reasoning };
}

// The cwd is descriptive host metadata, not an admission decision. Keep only a
// plain absolute string; realpath and workspace trust belong to the central
// host. Missing, relative, or non-string values become null.
function absoluteCwd(value) {
  if (typeof value !== 'string' || !value || value.includes('\0')) return null;
  return path.isAbsolute(value) ? value : null;
}

function declaredWorkspaceRoots(payload) {
  const roots = payload.runtime_workspace_roots;
  return Array.isArray(roots) && roots.length <= 64 ? roots.map(absoluteCwd).filter(Boolean) : [];
}

const turnCanWrite = turn => ['workspace-write', 'danger-full-access'].includes(turn?.sandbox_policy?.type);

function writeRules(turn) {
  const policy = turn?.file_system_sandbox_policy ?? turn?.permission_profile?.file_system;
  if ((policy?.kind ?? policy?.type) === 'restricted' && Array.isArray(policy.entries)) {
    return policy.entries.flatMap(entry => {
      const file = entry.path?.type === 'path' && absoluteCwd(entry.path.path);
      if (file) return [{ path: path.resolve(file), write: entry.access === 'write' }];
      if (entry.path?.value?.kind === 'root') return [{ path: null, write: entry.access === 'write' }];
      return [];
    });
  }
  if (turn?.sandbox_policy?.type === 'workspace-write') {
    return [turn.cwd, ...(turn.sandbox_policy.writable_roots ?? [])].map(absoluteCwd)
      .filter(Boolean).map(file => ({ path: path.resolve(file), write: true }));
  }
  return null;
}

export function hostAllowsWrite(host, target) {
  if (host.workspaceWrite !== true) return false;
  return (host.writeRules ?? []).every(rules => {
    let depth = -2, allowed = false;
    for (const rule of rules) {
      const relative = rule.path && path.relative(rule.path, target);
      if (relative && (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))) continue;
      const length = rule.path?.length ?? -1;
      if (length > depth) { depth = length; allowed = rule.write; }
      else if (length === depth && !rule.write) allowed = false;
    }
    return allowed;
  });
}

// A root rollout must prove a known host origin. A missing or arbitrary source
// at the end of the chain is not treated as a root.
function knownRootSource(payload) {
  if (payload?.originator === 'codex_work_desktop') return true;
  const source = payload?.source;
  if (source === 'cli' || source === 'vscode' || source === 'codex_work_desktop') return true;
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    return source.type === 'vscode' || source.kind === 'vscode'
      || source.originator === 'codex_work_desktop' || source.source === 'vscode';
  }
  return false;
}

export function resolveRootChain({ sessionsRoot = defaultSessionsRoot(), childId, maxDepth = MAX_DEPTH, allowRoot = false, inspectCaller = false } = {}) {
  if (!UUID.test(childId || '')) throw Error('child thread ID must be a UUID');
  let root;
  try { root = (fs.realpathSync.native || fs.realpathSync)(sessionsRoot); } catch { throw Error('Codex sessions root is missing or unreadable'); }
  if (!fs.statSync(root).isDirectory()) throw Error('Codex sessions root is not a directory');
  const files = [];
  walk(root, 0, files);
  const seen = new Set();
  const chain = [];
  let childCwd = null;
  let childWorkspaceRoots = [];
  let current = childId;
  for (let depth = 0; depth < maxDepth; depth++) {
    if (seen.has(current)) throw Error('cyclic rollout parent chain');
    seen.add(current);
    const matches = files.filter(file => path.basename(file).toLowerCase().endsWith(`-${current.toLowerCase()}.jsonl`));
    if (matches.length === 0) throw Error(`exact rollout metadata not found for ${current}`);
    if (matches.length > 1) throw Error(`exact rollout metadata is ambiguous for ${current}`);
    const file = matches[0];
    const meta = readMeta(file);
    if (meta?.type !== 'session_meta' || !meta.payload || typeof meta.payload !== 'object') {
      throw Error('first rollout line is not session_meta');
    }
    const payload = meta.payload;
    if (payload.id !== current) throw Error('rollout child ID does not match chain');
    const source = payload.source;
    const spawn = source && typeof source === 'object' ? source.subagent?.thread_spawn : null;
    const hasSubagent = source && typeof source === 'object' && source.subagent !== undefined;
    const parent = spawn?.parent_thread_id;
    if (hasSubagent && (!spawn || typeof spawn !== 'object' || Array.isArray(spawn)
      || parent === undefined || parent === null || parent === '')) {
      throw Error('malformed subagent parent metadata in rollout chain');
    }
    const cwd = absoluteCwd(payload.cwd);
    if (chain.length === 0) {
      childCwd = cwd;
      childWorkspaceRoots = declaredWorkspaceRoots(payload);
    }
    chain.push({ id: current, file, has_parent: parent !== undefined && parent !== null && parent !== '' });
    if (parent === undefined || parent === null || parent === '') {
      if (chain.length < 2 && !allowRoot) throw Error('child has no known subagent source/parent metadata');
      if (!knownRootSource(payload)) throw Error('root session source is missing or not recognized');
      const rootWorkspaceRoots = declaredWorkspaceRoots(payload);
      const result = { childId, rootChatId: current, rootCwd: cwd, childCwd, rootWorkspaceRoots, childWorkspaceRoots, chain };
      if (!inspectCaller) return result;
      const turns = chain.map(anchor => activeTurn(anchor, files, root));
      const childTurn = turns[0], rootTurn = turns.at(-1);
      return { ...result, caller: callerFromTurn(childTurn),
        activeRootCwd: absoluteCwd(rootTurn?.cwd), activeChildCwd: absoluteCwd(childTurn?.cwd),
        writeRules: turns.map(writeRules).filter(rules => rules !== null),
        workspaceWrite: turnCanWrite(rootTurn) && turns.every(turn => !turn?.sandbox_policy || turnCanWrite(turn)) };
    }
    if (!spawn || typeof spawn !== 'object' || Array.isArray(spawn) || !UUID.test(parent) || parent === current) {
      throw Error('malformed subagent parent metadata in rollout chain');
    }
    current = parent;
  }
  throw Error('rollout parent chain exceeded bound');
}

export function resolveRootFromRollout(options = {}) {
  const result = resolveRootChain(options);
  if (result.chain.length < 2) throw Error('child has no subagent parent metadata');
  return result;
}
