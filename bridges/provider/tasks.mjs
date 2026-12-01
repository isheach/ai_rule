import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { assertAgentAllowed } from '../dispatch/path.mjs';
import { sha256, taskFingerprint } from '../hy4/policy.mjs';
import { WAIT_MS, validateWaitMs } from '../task-lifecycle.mjs';
import { normalizeProviderTask, prepareLaunch, PROVIDER_SESSION_ID, providerError, SAFE_PROVIDER_KEY, validateProviderConfig } from './config.mjs';
import { ProviderStream, sanitizeProviderText } from './protocol.mjs';

export { validateProviderConfig };

const keyFile = key => `task-${sha256(key)}.json`;
const isTaskFile = name => /^task-[a-f0-9]{64}\.json$/.test(name);
const now = () => new Date().toISOString();
const terminal = new Set(['completed', 'failed', 'refused', 'cancelled', 'timed_out', 'unknown_after_disconnect', 'not_accepted']);
const reject = (code, message) => { throw providerError(code, message); };
const stateError = () => providerError('PROVIDER_RECEIPT_UNREADABLE', 'The local provider receipt is unreadable. Inspect the original handle before retrying.', 'unknown');
const notFound = () => providerError('PROVIDER_TASK_NOT_FOUND', 'No provider receipt matches this scope and task handle.');
const validKey = value => typeof value === 'string' && SAFE_PROVIDER_KEY.test(value) && sanitizeProviderText(value) === value;

function validateScope(scope) {
  if (typeof scope !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(scope) || sanitizeProviderText(scope) !== scope) {
    reject('PROVIDER_INVALID_SCOPE', 'A verified provider task scope is required.');
  }
}

function ensureDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(directory).isDirectory()) throw stateError();
  return fs.realpathSync.native(directory);
}

function readRecord(directory, filename, scope) {
  const file = path.join(directory, filename);
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 256000) throw stateError();
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (record?.schema !== 1 || record.scope !== scope || !validKey(record.idempotency_key)
      || keyFile(record.idempotency_key) !== filename || !PROVIDER_SESSION_ID.test(record.task_id ?? '')
      || !['gemini', 'claude'].includes(record.backend) || !(record.status === 'running' || terminal.has(record.status))) throw stateError();
    return record;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw stateError();
  }
}

function writeRecord(directory, record, create = false) {
  const target = path.join(directory, keyFile(record.idempotency_key));
  const file = create ? target : `${target}.${randomUUID()}.tmp`;
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, JSON.stringify(record) + '\n'); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    if (!create) fs.renameSync(file, target);
  } catch (error) {
    if (!create) fs.rmSync(file, { force: true });
    throw error;
  }
}

function signalChild(child, force) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    const executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    const result = spawnSync(executable, ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, timeout: 3000, stdio: 'ignore' });
    if (result.status !== 0) { try { child.kill(); } catch {} }
    return;
  }
  const signal = force ? 'SIGKILL' : 'SIGTERM';
  try { process.kill(-child.pid, signal); }
  catch { try { child.kill(signal); } catch {} }
}

function lockSession(directory, task, taskId) {
  if (!task.sessionId) return null;
  const lock = path.join(directory, `session-${sha256(`${task.backend}:${task.sessionId}`)}.lock`);
  try { fs.writeFileSync(lock, `${taskId}\n`, { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code === 'EEXIST') reject('PROVIDER_SESSION_BUSY', 'The original provider session has a live or unresolved continuation. Query that task first.');
    throw stateError();
  }
  return lock;
}

function releaseSession(lock) {
  if (!lock) return;
  try { fs.rmSync(lock, { force: true }); } catch { /* keep an unresolved reservation pinned */ }
}

function publicReceipt(record, owner) {
  const { schema, fingerprint, scope, requested_session_id, execution_identity, authorization_hash, ...receipt } = record;
  if (!owner && receipt.status === 'running') {
    receipt.status = 'unknown_after_disconnect';
    receipt.admission_state = 'unknown';
    receipt.error_code = 'PROVIDER_OUTCOME_UNKNOWN';
    receipt.message = 'This process does not own the live provider child. Inspect the original receipt without resubmitting.';
  }
  return { ...receipt, owner, model: receipt.returned_model,
    final: terminal.has(receipt.status) ? { reason: { kind: receipt.status, code: receipt.error_code, message: receipt.message } } : null };
}

export class ProviderTasks {
  constructor({ stateDir, config, workspaceRoot, allowWrite = false }) {
    if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir)) throw Error('An absolute provider state directory is required.');
    if (typeof workspaceRoot !== 'string' || !path.isAbsolute(workspaceRoot)) throw Error('An absolute provider workspace root is required.');
    this.config = validateProviderConfig(config && Object.hasOwn(config, 'providers') ? config.providers : config);
    this.stateDir = ensureDirectory(stateDir);
    this.workspaceRoot = fs.realpathSync.native(workspaceRoot);
    this.allowWrite = allowWrite === true;
    this.versionCache = new Map();
    this.active = new Map();
    this.closing = null;
  }

  directory(scope, create = false) {
    validateScope(scope);
    const directory = path.join(this.stateDir, `root-${sha256(scope)}`);
    if (create) ensureDirectory(directory);
    try {
      if (!fs.lstatSync(directory).isDirectory()) throw stateError();
    } catch (error) {
      if (error.code !== 'ENOENT') throw stateError();
    }
    return directory;
  }

  records(directory, scope) {
    let filenames;
    try { filenames = fs.readdirSync(directory); }
    catch (error) { if (error.code === 'ENOENT') return []; throw stateError(); }
    return filenames.filter(isTaskFile).map(filename => readRecord(directory, filename, scope)).filter(Boolean);
  }

  locate(scope, query = {}) {
    const { idempotencyKey, taskId } = query;
    if ((idempotencyKey !== undefined && !validKey(idempotencyKey))
      || (taskId !== undefined && (typeof taskId !== 'string' || !PROVIDER_SESSION_ID.test(taskId)))
      || (!idempotencyKey && !taskId)) reject('PROVIDER_INVALID_PARAMS', 'Use the original provider taskId and/or idempotencyKey.');
    const directory = this.directory(scope);
    const record = idempotencyKey ? readRecord(directory, keyFile(idempotencyKey), scope)
      : this.records(directory, scope).find(item => item.task_id === taskId);
    if (!record || (taskId && record.task_id !== taskId)) throw notFound();
    return record;
  }

  get(scope, query) {
    const record = this.locate(scope, query);
    return publicReceipt(record, this.active.has(record.task_id));
  }

  existing(record, fingerprint) {
    if (record.fingerprint !== fingerprint) reject('PROVIDER_IDEMPOTENCY_CONFLICT', 'The provider idempotency key already belongs to a different task.');
    return { ...publicReceipt(record, this.active.has(record.task_id)), replayed: true };
  }

  previous(directory, scope, task, identity, configuredModel, authorizationHash) {
    if (!task.sessionId) return null;
    const previous = this.records(directory, scope).filter(record => record.backend === task.backend
      && (record.session_id === task.sessionId || record.requested_session_id === task.sessionId) && record.status !== 'not_accepted')
      .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
    if (!previous || previous.session_id !== task.sessionId || previous.cwd !== task.cwd || previous.permission_mode !== task.permissionMode
      || previous.capability !== task.capability || previous.execution_identity !== identity || previous.configured_model !== configuredModel
      || previous.authorization_hash !== authorizationHash) {
      reject('PROVIDER_SESSION_SCOPE_MISMATCH', 'The requested provider session has no matching prior receipt in this workspace and permission scope.');
    }
    if (['running', 'unknown_after_disconnect'].includes(previous.status)) reject('PROVIDER_SESSION_BUSY', 'The previous provider task outcome is unresolved. Query its original receipt.');
    return previous;
  }

  start(scope, input) {
    const directory = this.directory(scope, true);
    const task = normalizeProviderTask(input, this.workspaceRoot);
    const fingerprint = sha256(JSON.stringify({ task: taskFingerprint(task), model: task.model ?? null,
      parentIdempotencyKey: task.parentIdempotencyKey ?? null, dispatchPath: task.dispatchPath ?? null }));
    const old = readRecord(directory, keyFile(task.idempotencyKey), scope);
    if (old) return this.existing(old, fingerprint);
    if (this.closing) reject('PROVIDER_BRIDGE_CLOSED', 'The provider bridge is closing.');
    if (task.dispatchPath) assertAgentAllowed(task.dispatchPath, task.backend);
    const launch = prepareLaunch(task, this.config[task.backend], this.workspaceRoot, this.allowWrite, this.versionCache);
    const identity = sha256(JSON.stringify([launch.executable, os.homedir()]));
    const authorizationHash = sha256(JSON.stringify([task.writes, task.writeScopes, task.commands]));
    const taskId = randomUUID();
    let lock;
    let previous;
    const record = { schema: 1, fingerprint, scope, execution_identity: identity, authorization_hash: authorizationHash, task_id: taskId,
      idempotency_key: task.idempotencyKey, backend: task.backend, status: 'running', admission_state: 'accepted',
      cwd: task.cwd, permission_mode: task.permissionMode, capability: task.capability, timeout_ms: task.timeoutMs,
      dispatch_path: task.dispatchPath ?? null, parent_idempotency_key: task.parentIdempotencyKey ?? null,
      configured_model: launch.model, returned_model: null, cli_version: launch.version, cli_agent: launch.agent,
      requested_session_id: task.sessionId ?? null, session_id: null, answer: null, usage: null, cumulative_usage: null,
      usage_unknown: true, created_at: now(), ended_at: null, exit_code: null, signal: null, error_code: null, message: null };
    try {
      lock = lockSession(directory, task, taskId);
      previous = this.previous(directory, scope, task, identity, launch.model, authorizationHash);
      writeRecord(directory, record, true);
    } catch (error) {
      releaseSession(lock);
      if (['EEXIST', 'PROVIDER_SESSION_BUSY'].includes(error.code)) {
        const existing = readRecord(directory, keyFile(task.idempotencyKey), scope);
        if (existing) return this.existing(existing, fingerprint);
      }
      if (error.admission_state) throw error;
      throw stateError();
    }

    let resolve;
    const done = new Promise(finish => { resolve = finish; });
    const entry = { record, directory, lock, previous, done, resolve, spawned: false, inputSent: false };
    const sendPrompt = () => {
      if (entry.stopReason || entry.inputSent) return;
      entry.inputSent = true;
      entry.child.stdin.end(launch.input);
    };
    const stream = new ProviderStream(task, launch, {
      onSession: sessionId => {
        record.session_id = sessionId;
        try { writeRecord(directory, record); }
        catch { this.stop(entry, 'unknown_after_disconnect', 'PROVIDER_RECEIPT_UNREADABLE'); }
      },
      onScopeMismatch: () => this.stop(entry, entry.inputSent ? 'unknown_after_disconnect' : 'not_accepted', 'PROVIDER_SCOPE_MISMATCH'),
      onReady: () => { if (task.backend === 'gemini') sendPrompt(); }
    });
    entry.stream = stream;
    this.active.set(taskId, entry);
    try {
      const child = spawn(launch.executable, launch.args, { cwd: task.cwd, env: launch.env, shell: false, windowsHide: true,
        detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
      entry.child = child;
      child.stdin.on('error', () => {});
      child.stdout.setEncoding('utf8').on('data', chunk => stream.output(chunk));
      child.stderr.setEncoding('utf8').on('data', chunk => stream.diagnostic(chunk));
      child.once('spawn', () => {
        entry.spawned = true;
        if (entry.stopReason) signalChild(child, false);
        else if (task.backend === 'claude') sendPrompt();
      });
      child.once('error', () => {
        if (entry.spawned) this.stop(entry, 'unknown_after_disconnect', 'PROVIDER_OUTCOME_UNKNOWN');
        else this.finish(entry, null, null, { status: 'not_accepted', error_code: 'PROVIDER_CLI_UNAVAILABLE', message: 'The native provider process could not be started.' });
      });
      child.once('close', (exitCode, signal) => this.finish(entry, exitCode, signal));
      entry.deadline = setTimeout(() => this.stop(entry, 'timed_out', 'PROVIDER_TIMEOUT'), task.timeoutMs);
    } catch {
      return this.finish(entry, null, null, { status: 'not_accepted', error_code: 'PROVIDER_CLI_UNAVAILABLE', message: 'The native provider process could not be started.' });
    }
    return publicReceipt(record, true);
  }

  finish(entry, exitCode, signal, override = null) {
    const { record, directory, stream, previous } = entry;
    if (!this.active.has(record.task_id)) return null;
    const outcome = override ?? stream.finish(exitCode, signal, previous);
    if (!override && entry.stopReason) {
      const { status, code } = entry.stopReason;
      outcome.status = status;
      outcome.error_code = code;
      outcome.message = status === 'timed_out' ? 'The provider task reached its deadline and its process stopped.'
        : status === 'cancelled' ? 'The provider task process stopped after cancellation.'
          : status === 'not_accepted' ? 'The native provider did not confirm the required scope before the bridge sent task input.'
          : outcome.message ?? 'The provider execution outcome is unresolved. Inspect the original receipt.';
    }
    Object.assign(record, outcome, { exit_code: exitCode, signal, ended_at: now(),
      admission_state: outcome.status === 'unknown_after_disconnect' ? 'unknown' : outcome.status === 'not_accepted' ? 'not_accepted' : 'accepted' });
    clearTimeout(entry.deadline);
    clearTimeout(entry.escalation);
    clearTimeout(entry.reapDeadline);
    try {
      writeRecord(directory, record);
      if (outcome.status !== 'unknown_after_disconnect') releaseSession(entry.lock);
    } catch {
      record.status = 'unknown_after_disconnect';
      record.admission_state = 'unknown';
      record.error_code = 'PROVIDER_RECEIPT_UNREADABLE';
      record.message = 'The bridge could not commit the terminal provider receipt. Inspect the original handle.';
    }
    this.active.delete(record.task_id);
    entry.resolve();
    return publicReceipt(record, false);
  }

  stop(entry, status, code) {
    if (entry.stopReason || entry.child?.exitCode != null || entry.child?.signalCode != null) return;
    entry.stopReason = { status, code };
    signalChild(entry.child, false);
    if (process.platform !== 'win32') entry.escalation = setTimeout(() => signalChild(entry.child, true), 750);
    entry.reapDeadline = setTimeout(() => {
      entry.child?.stdin.destroy();
      entry.child?.stdout.destroy();
      entry.child?.stderr.destroy();
      entry.child?.unref();
      this.finish(entry, null, null, { status: 'unknown_after_disconnect', error_code: 'PROVIDER_STOP_UNCONFIRMED',
        message: 'The bridge could not confirm that its provider process stopped. Inspect the original receipt.' });
    }, 6000);
  }

  cancel(scope, query) {
    const record = this.locate(scope, query);
    const entry = this.active.get(record.task_id);
    if (entry) this.stop(entry, 'cancelled', 'PROVIDER_CANCELLED');
    return { ...publicReceipt(record, Boolean(entry)), cancellation_requested: Boolean(entry?.stopReason && entry.stopReason.status === 'cancelled') };
  }

  async wait(scope, query, signal) {
    const waitMs = query?.waitMs ?? WAIT_MS.default;
    validateWaitMs(waitMs);
    const record = this.locate(scope, query);
    const entry = this.active.get(record.task_id);
    if (!entry || !waitMs || signal?.aborted) return publicReceipt(record, Boolean(entry));
    let timer;
    let stopWait;
    const window = new Promise(resolve => {
      stopWait = resolve;
      timer = setTimeout(resolve, waitMs);
      signal?.addEventListener('abort', stopWait, { once: true });
    });
    try { await Promise.race([entry.done, window]); }
    finally { clearTimeout(timer); signal?.removeEventListener('abort', stopWait); }
    return this.get(scope, query);
  }

  hasLiveChildren() { return this.active.size > 0; }

  close() {
    if (!this.closing) {
      const entries = [...this.active.values()];
      for (const entry of entries) this.stop(entry, 'cancelled', 'PROVIDER_BRIDGE_SHUTDOWN');
      this.closing = Promise.all(entries.map(entry => entry.done));
    }
    return this.closing;
  }
}
