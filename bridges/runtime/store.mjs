import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function writePrivate(file, content) {
  const next = `${file}.${randomUUID()}.tmp`;
  const handle = fs.openSync(next, 'wx', 0o600);
  try {
    try { fs.writeFileSync(handle, content); fs.fsyncSync(handle); }
    finally { fs.closeSync(handle); }
    fs.renameSync(next, file);
    if (process.platform !== 'win32') {
      const directory = fs.openSync(path.dirname(file), 'r');
      try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
    }
  } finally { fs.rmSync(next, { force: true }); }
}

export function writePrivateJson(file, value) { writePrivate(file, JSON.stringify(value) + '\n'); }

export class RuntimeError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export const emptyState = () => ({ schema: 1, revision: 0, accounts: {}, dsfs: {}, tasks: {}, commands: {}, schedules: { runtime: 1 }, imports: {} });

export class RuntimeStore {
  constructor(directory) {
    this.file = directory && path.join(directory, 'state.json');
    this.state = emptyState();
    if (!this.file) return;
    try {
      const value = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (value.schema !== 1 || !Number.isSafeInteger(value.revision)
        || ['accounts', 'dsfs', 'tasks', 'commands', 'schedules', 'imports'].some(key =>
          !value[key] || typeof value[key] !== 'object' || Array.isArray(value[key]))) throw Error('Invalid runtime state');
      this.state = value;
    } catch (error) {
      if (error.code !== 'ENOENT') throw Error('Runtime state is unreadable; keep the original state for recovery.');
    }
  }

  commit(change) {
    const next = structuredClone(this.state);
    const result = change(next);
    next.revision++;
    if (this.file) writePrivateJson(this.file, next);
    this.state = next;
    return result;
  }
}
