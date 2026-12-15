import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function writePrivate(file, content, { replace = true } = {}) {
  const next = `${file}.${randomUUID()}.tmp`;
  const handle = fs.openSync(next, 'wx', 0o600);
  try {
    try { fs.writeFileSync(handle, content); fs.fsyncSync(handle); }
    finally { fs.closeSync(handle); }
    if (replace) fs.renameSync(next, file);
    else fs.linkSync(next, file);
    if (process.platform !== 'win32') {
      const directory = fs.openSync(path.dirname(file), 'r');
      try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
    }
  } finally { fs.rmSync(next, { force: true }); }
}

export function writePrivateJson(file, value, options) { writePrivate(file, JSON.stringify(value) + '\n', options); }

export class RuntimeError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export const emptyState = () => ({ schema: 1, revision: 0, accounts: {}, dsfs: {}, tasks: {}, commands: {},
  schedules: { runtime: 1 }, conversation_routes: {}, coordinator_scopes: {}, provider_session_names: {}, imports: {},
  model_settings: {}, settings_references: { dsh: {}, gemini: {} } });

function loadConversationRoutes(state) {
  if (state.conversation_routes !== undefined) {
    if (!state.conversation_routes || typeof state.conversation_routes !== 'object' || Array.isArray(state.conversation_routes)) {
      throw Error('Invalid conversation routes');
    }
    return;
  }
  // The old system applied six globally and had no record of whether the
  // identical account value was entered manually. Smaller account limits
  // had an observable effect and carry forward. New choices record null
  // or the exact selected limit, including an explicitly chosen six.
  for (const account of [
    ...Object.values(state.accounts),
    ...Object.values(state.commands).flatMap(command => command.pending ? [command.pending] : [])
  ]) {
    if (account.max_parallel === 6) account.max_parallel = null;
  }
  state.conversation_routes = {};
}

export function validateRuntimeState(value) {
  if (value?.schema !== 1 || !Number.isSafeInteger(value.revision) || value.revision < 0
    || ['accounts', 'dsfs', 'tasks', 'commands', 'schedules', 'imports'].some(key =>
      !value[key] || typeof value[key] !== 'object' || Array.isArray(value[key]))) throw Error('Invalid runtime state');
  loadConversationRoutes(value);
  // saveExplicitRoute creates this optional map on first use. Reconstructing
  // an untouched checkpoint must not add fields or change the file hash.
  if (value.route_intents !== undefined && (!value.route_intents ||
      typeof value.route_intents !== 'object' || Array.isArray(value.route_intents))) {
    throw Error('Invalid route intents');
  }
  for (const key of ['provider_session_names', 'coordinator_scopes', 'model_settings']) {
    value[key] ??= {};
    if (typeof value[key] !== 'object' || Array.isArray(value[key])) throw Error('Invalid runtime state');
  }
  value.settings_references ??= { dsh: {}, gemini: {} };
  if (typeof value.settings_references !== 'object' || Array.isArray(value.settings_references)) {
    throw Error('Invalid settings references');
  }
  for (const backend of ['dsh', 'gemini']) {
    value.settings_references[backend] ??= {};
    if (typeof value.settings_references[backend] !== 'object' || Array.isArray(value.settings_references[backend])) {
      throw Error('Invalid runtime state');
    }
  }
  if (value.session_retention !== undefined) {
    const { records, audit } = value.session_retention ?? {};
    if (!records || typeof records !== 'object' || Array.isArray(records) || !Array.isArray(audit)
      || Object.values(records).some(item => !item || typeof item.archived_at !== 'string'
        || typeof item.last_activity_at !== 'string' || !['dsf', 'provider'].includes(item.kind))
      || audit.some(item => !item || !['archive', 'restore'].includes(item.action))) throw Error('Invalid session retention state');
  }
  return value;
}

export class RuntimeStore {
  constructor(directory, { state, checkpoint } = {}) {
    this.file = directory && path.join(directory, 'state.json');
    this.state = state ?? emptyState();
    this.checkpoint = checkpoint;
    this.mirrorUnavailable = false;
    if (state || !this.file) return;
    try {
      this.state = validateRuntimeState(JSON.parse(fs.readFileSync(this.file, 'utf8')));
    } catch (error) {
      if (error.code !== 'ENOENT') throw Error('Runtime state is unreadable; keep the original state for recovery.');
    }
  }

  commit(change) {
    const next = structuredClone(this.state);
    const result = change(next);
    next.revision++;
    this.checkpoint?.(next);
    if (this.file) {
      try {
        writePrivateJson(this.file, next);
        this.mirrorUnavailable = false;
      } catch (error) {
        if (!this.checkpoint) throw error;
        if (!this.mirrorUnavailable) process.stderr.write('Runtime state committed to the private recovery directory. The cache copy is unavailable.\n');
        this.mirrorUnavailable = true;
      }
    }
    this.state = next;
    return result;
  }
}
