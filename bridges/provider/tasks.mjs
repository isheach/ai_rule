import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { assertAgentAllowed } from '../dispatch/path.mjs';
import { attemptReceipt, continuationAttempt, declaredInability } from '../dispatch/attempts.mjs';
import { sha256, taskFingerprint } from '../hy4/policy.mjs';
import { WAIT_MS, validateWaitMs } from '../task-lifecycle.mjs';
import { bindAgyProgramPin, forwardsTextModel, normalizeProviderTask, prepareLaunch, providerPermissions, PROVIDER_SESSION_ID, providerError, SAFE_PROVIDER_KEY, usesAntigravity, validateProviderConfig } from './config.mjs';
import { LOCAL_PROVIDERS } from '../dispatch/policy.mjs';
import { ProviderStream, sanitizeProviderText } from './protocol.mjs';
import { cleanTaskTitle, taskTitle } from '../task-title.mjs';
import { providerSessionKey, terminalActivity } from '../runtime/session-retention.mjs';
import { normalizeProviderUsage, reportUsage } from '../runtime/usage.mjs';
import { rejectUntilImageProviderVerified } from './image-admission.mjs';
import { idleProviderSessions, providerAccountProof } from './session-reuse.mjs';

export { validateProviderConfig };

const keyFile = key => `task-${sha256(key)}.json`;
const isTaskFile = name => /^task-[a-f0-9]{64}\.json$/.test(name);
const now = () => new Date().toISOString();
const terminal = new Set(['completed', 'failed', 'refused', 'cancelled', 'timed_out', 'unknown_after_disconnect', 'not_accepted']);
const confirmedTerminal = new Set([...terminal].filter(status => status !== 'unknown_after_disconnect'));
const reject = (code, message) => { throw providerError(code, message); };
const stateError = () => providerError('PROVIDER_RECEIPT_UNREADABLE', 'The local provider receipt is unreadable. Inspect the original handle before retrying.', 'unknown');
const notFound = () => providerError('PROVIDER_TASK_NOT_FOUND', 'No provider receipt matches this scope and task handle.');
const validKey = value => typeof value === 'string' && SAFE_PROVIDER_KEY.test(value) && sanitizeProviderText(value) === value;
const providersByName = { gemini: 'Gemini', claude: 'Claude Code', 'antigravity-claude': 'Antigravity Claude' };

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
    const validScope = scope === undefined
      ? typeof record?.scope === 'string' && path.basename(directory) === `root-${sha256(record.scope)}`
      : record?.scope === scope;
    if (record?.schema !== 1 || !validScope || !validKey(record.idempotency_key)
      || keyFile(record.idempotency_key) !== filename || !PROVIDER_SESSION_ID.test(record.task_id ?? '')
      || !LOCAL_PROVIDERS.includes(record.backend) || !(record.status === 'running' || terminal.has(record.status))) throw stateError();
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

const sessionLockPath = (directory, backend, id) => path.join(directory, `session-${sha256(`${backend}:${id}`)}.lock`);

function lockSession(directory, task, taskId) {
  if (!task.sessionId) return null;
  const lock = sessionLockPath(directory, task.backend, task.sessionId);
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
  const { schema, fingerprint, scope, requested_session_id, execution_identity, authorization_hash, worker_cwd, reuse_proof, ...receipt } = record;
  if (!owner && receipt.status === 'running') {
    receipt.status = 'unknown_after_disconnect';
    receipt.admission_state = 'unknown';
    receipt.error_code = 'PROVIDER_OUTCOME_UNKNOWN';
    receipt.message = 'This process does not own the live provider child. Inspect the original receipt without resubmitting.';
  }
  return { ...receipt, ...attemptReceipt(receipt), owner, model: receipt.returned_model,
    final: terminal.has(receipt.status) ? { reason: { kind: receipt.status, code: receipt.error_code, message: receipt.message } } : null };
}

function providerUsageReport(backend, items) {
  if (usesAntigravity(backend)) {
    const anchor = items.findLastIndex(task => Boolean(task.cumulative_usage));
    if (anchor >= 0) {
      const item = items[anchor];
      return reportUsage([{ usage: normalizeProviderUsage(item.cumulative_usage, backend) }], {
        unit: 'cumulative', through: item.ended_at ?? item.created_at,
        missingTasks: items.slice(anchor + 1).filter(task => task.status !== 'not_accepted').length
      });
    }
  }
  const finished = items.filter(task => task.usage || task.ended_at && task.status !== 'not_accepted');
  return reportUsage(finished.map(task => ({ usage: normalizeProviderUsage(task.usage, backend),
    cliEstimate: backend === 'claude' ? task.estimated_cost_usd : null })), {
    unit: 'runs', missingTasks: items.filter(task => !task.ended_at && !task.usage && task.status !== 'not_accepted').length
  });
}

export class ProviderTasks extends EventEmitter {
  constructor({ stateDir, config, workspaceRoot, allowWrite = false, antigravityProgramPin }) {
    super();
    if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir)) throw Error('An absolute provider state directory is required.');
    if (typeof workspaceRoot !== 'string' || !path.isAbsolute(workspaceRoot)) throw Error('An absolute provider workspace root is required.');
    this.config = validateProviderConfig(config && Object.hasOwn(config, 'providers') ? config.providers : config);
    this.stateDir = ensureDirectory(stateDir);
    this.workspaceRoot = fs.realpathSync.native(workspaceRoot);
    this.allowWrite = allowWrite === true;
    this.antigravityProgramPin = antigravityProgramPin;
    this.versionCache = new Map();
    this.active = new Map();
    this.closing = null;
    this.taskSummaries = new Map();
    this.unreadableReceipts = 0;
    for (const root of fs.readdirSync(this.stateDir, { withFileTypes: true })) {
      if (!root.isDirectory() || !/^root-[a-f0-9]{64}$/.test(root.name)) continue;
      const directory = path.join(this.stateDir, root.name);
      try {
        for (const filename of fs.readdirSync(directory).filter(isTaskFile)) {
          try {
            const record = readRecord(directory, filename);
            if (record) this.remember(record);
          } catch { this.unreadableReceipts++; }
        }
      } catch { this.unreadableReceipts++; }
    }
  }

  remember(record) {
    const { task_id: id, scope, backend, status, session_id, requested_session_id, configured_model, returned_model,
      created_at, ended_at, usage, cumulative_usage, estimated_cost_usd, error_code } = record;
    this.taskSummaries.set(id, { id, title: cleanTaskTitle(record.title), scope, backend, status, session_id, requested_session_id, model: returned_model ?? configured_model,
      settings_model: record.executor_settings?.model ?? configured_model, project_directory: record.workspace_root ?? null, working_directory: record.cwd ?? null,
      created_at, ended_at, usage, cumulative_usage, estimated_cost_usd, error_code });
  }

  changed(record) {
    this.remember(record);
    this.emit('change');
  }

  snapshot(scope) {
    const records = [...this.taskSummaries.values()].filter(task => scope === undefined || task.scope === scope)
      .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    const bySession = new Map();
    const tasks = [];
    for (const record of records) {
      const active = this.active.get(record.id);
      let status = record.status;
      if (status === 'running') status = active ? (active.stopReason ? 'stopping' : 'running') : 'unknown_after_disconnect';
      const { requested_session_id, settings_model, ...metadata } = record;
      const task = { ...metadata, status };
      const id = providerSessionKey(task.backend, task.scope, task.session_id ?? task.id);
      if (!bySession.has(id)) bySession.set(id, { items: [], origin: null });
      const session = bySession.get(id);
      session.items.push(task);
      if (!requested_session_id && !session.origin) session.origin = task;
      tasks.push(task);
    }
    const sessions = [...bySession].map(([id, { items, origin }]) => {
      const last = items.at(-1);
      const current = items.findLast(task => ['running', 'stopping', 'unknown_after_disconnect'].includes(task.status));
      const usage = items.findLast(task => task.cumulative_usage ?? task.usage);
      const fallback = `${providersByName[last.backend]} ${(last.session_id ?? last.id).slice(0, 8)}`;
      return { id, kind: 'provider', name: origin?.title ?? fallback, name_source: origin?.title ? 'task' : 'default',
        project_directory: last.project_directory, working_directory: last.working_directory,
        backend: last.backend, model: last.model, schedule_scope: last.scope, session_id: last.session_id,
        state: current?.status ?? 'idle', active_task_id: current?.id ?? null, last_activity_at: last.ended_at ?? last.created_at,
        usage: usage?.cumulative_usage ?? usage?.usage ?? null, usage_report: providerUsageReport(last.backend, items),
        tasks: items.slice(-8).reverse().map(({ scope, cumulative_usage, project_directory, working_directory, ...task }) => task) };
    });
    const channelReports = [];
    for (const backend of ['gemini', 'antigravity-claude']) {
      const knownSessions = sessions.filter(session => session.backend === backend);
      if (!knownSessions.length) continue;
      const reports = knownSessions.map(session => session.usage_report);
      channelReports.push({ backend, usage_report: reportUsage(reports.map(usage => ({ usage, cacheBasis: usage.cache_basis })),
        { unit: 'sessions', incomplete: reports.some(usage => usage.partial) }) });
    }
    return { sessions, tasks, channel_usage: channelReports, unreadable_receipts: this.unreadableReceipts };
  }

  retentionActivity() {
    const evidence = new Map();
    if (this.unreadableReceipts) return evidence;
    for (const task of this.taskSummaries.values()) {
      for (const id of new Set([task.session_id ?? task.id, task.requested_session_id].filter(Boolean))) {
        const key = providerSessionKey(task.backend, task.scope, id);
        if (!evidence.has(key)) evidence.set(key, { tasks: [], id, scope: task.scope, backend: task.backend });
        evidence.get(key).tasks.push(task);
      }
    }
    const activity = new Map();
    for (const [key, group] of evidence) {
      const lock = sessionLockPath(path.join(this.stateDir, `root-${sha256(group.scope)}`), group.backend, group.id);
      const ownsTask = group.tasks.some(task => this.active.has(task.id));
      let pinned;
      try { pinned = Boolean(fs.lstatSync(lock, { throwIfNoEntry: false })); }
      catch { pinned = true; }
      activity.set(key, pinned || ownsTask ? null : terminalActivity(group.tasks, confirmedTerminal));
    }
    return activity;
  }

  geminiSettingsModel(id, scope) {
    const matches = [...this.taskSummaries.values()].filter(task => task.backend === 'gemini'
      && (!scope || task.scope === scope) && (task.id === id || task.session_id === id) && task.status !== 'not_accepted');
    const models = new Set(matches.map(task => task.settings_model));
    return models.size === 1 ? matches[0].settings_model : null;
  }

  configuredProviders() {
    return Object.entries(this.config).filter(([, config]) => config.enabled).map(([backend, config]) => ({
      backend, ...(config.nativeTools?{tool_policy:'native'}:{}), transport: usesAntigravity(backend) ? 'agy-cli' : 'claude-cli',
      ...(config.model ? { configured_model: config.model } : {}),
      ...(forwardsTextModel(backend, config) ? { model_selection: 'provider' } : config.models ? { allowed_models: config.models } : {}),
      ...(config.version ? { configured_cli_version: config.version } : {}),
      ...(usesAntigravity(backend) ? { local_proxy_configured: Boolean(config.proxy), usage_consent_required: backend === 'antigravity-claude' || config.requireUsageConsent === true } : {})
    }));
  }

  scheduledGeminiAvailable() {
    const gemini = this.config.gemini;
    return gemini?.enabled === true && gemini.strictTextOnly === true && fs.existsSync(gemini.executable);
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

  sessionHistory(directory, scope, task) {
    return this.records(directory, scope).filter(record => record.backend === task.backend
      && (record.session_id === task.sessionId || record.requested_session_id === task.sessionId))
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || (b.attempt_number ?? 1) - (a.attempt_number ?? 1));
  }

  previous(directory, scope, task) {
    if (!task.sessionId) return { previous: null, attempt: {} };
    const history = this.sessionHistory(directory, scope, task);
    if (history.some(row => ['running', 'unknown_after_disconnect'].includes(row.status))) {
      reject('PROVIDER_SESSION_BUSY', 'The previous provider task outcome is unresolved. Query its original receipt.');
    }
    // A rejected continuation counts as an attempt, but cannot attest a native session.
    const previous = history.find(row => row.status !== 'not_accepted');
    if (!previous || previous.session_id !== task.sessionId || previous.cwd !== task.cwd || previous.permission_mode !== task.permissionMode
      || previous.capability !== task.capability) {
      reject('PROVIDER_SESSION_SCOPE_MISMATCH', 'The requested provider session has no matching prior receipt in this workspace and permission scope.');
    }
    return { previous, attempt: continuationAttempt(history[0]) };
  }

  claimIdleSession(directory, scope, task, taskId, { proof, model, isArchived }) {
    const candidates = () => {
      try {
        return idleProviderSessions(this.records(directory, scope),
          { backend: task.backend, scope, model, proof, prompt: task.prompt, isArchived });
      } catch { return []; }
    };
    for (const candidate of candidates()) {
      let lock;
      try { lock = lockSession(directory, { ...task, sessionId: candidate.session_id }, taskId); }
      catch (error) {
        if (error.code === 'PROVIDER_SESSION_BUSY') continue;
        throw error;
      }
      // Another task may have finished after the discovery read and before we acquired its lock.
      const previous = candidates().find(item => item.session_id === candidate.session_id);
      if (previous) return { previous, lock };
      releaseSession(lock);
    }
    return null;
  }

  start(scope, input, caller, { workspaceRoot = this.workspaceRoot, textWorkspace, allowWrite = this.allowWrite,
    resolveWorkerSettings, sessionReuse, scheduleAtAdmission, checkWorkspaceGrant, hostWriteRules } = {}) {
    rejectUntilImageProviderVerified(input);
    const directory = this.directory(scope, true);
    const { title: suppliedTitle, model, reasoningEffort, settingsRef, ...request } = input ?? {};
    if (!resolveWorkerSettings && (reasoningEffort !== undefined || settingsRef !== undefined)) {
      reject('SETTINGS_BACKEND_INVALID', 'Select a managed DSH or Gemini worker to use these settings.');
    }
    if (!resolveWorkerSettings && model !== undefined) request.model = model;
    const strict = this.config[input?.backend]?.strictTextOnly;
    const old = validKey(request.idempotencyKey) ? readRecord(directory, keyFile(request.idempotencyKey), scope) : null;
    // An explicit continuation inherits its original access even if project defaults changed.
    if (typeof request.sessionId === 'string' && PROVIDER_SESSION_ID.test(request.sessionId)
      && request.permissionMode === undefined && [undefined, 'default'].includes(request.capability)
      && !['writes', 'writeScopes', 'commands'].some(key => request[key]?.length)) {
      const prior = this.sessionHistory(directory, scope, request).find(row => row.session_id === request.sessionId && row.status !== 'not_accepted');
      if (prior) {
        request.permissionMode = prior.permission_mode;
        request.capability = prior.capability;
      }
    }
    const permissions = providerPermissions(request, this.config[request.backend], allowWrite, old?.permission_mode);
    const task = normalizeProviderTask({ ...request, ...permissions }, workspaceRoot);
    const title = taskTitle(suppliedTitle, task.prompt);
    const fingerprint = sha256(JSON.stringify({ task: taskFingerprint(task), model: model ?? null,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }), ...(settingsRef === undefined ? {} : { settingsRef }),
      ...(task.acceptAntigravityUsage === true ? { acceptAntigravityUsage: true } : {}),
      ...(task.newSession === true ? { newSession: true } : {}),
      parentIdempotencyKey: task.parentIdempotencyKey ?? null, dispatchPath: task.dispatchPath ?? null }));
    if (old) return this.existing(old, fingerprint);
    if (this.closing) reject('PROVIDER_BRIDGE_CLOSED', 'The provider bridge is closing.');
    if (task.dispatchPath) assertAgentAllowed(task.dispatchPath, task.backend);
    if (task.permissionMode === 'workspace-write') checkWorkspaceGrant?.(task);
    const authorizationHash = sha256(JSON.stringify([task.writes, task.writeScopes, task.commands]));
    const taskId = randomUUID();
    let lock, previous, attempt, launch, record, workerTask, proofForCurrentLaunch, reuseProof;
    let autoReused = false;
    try {
      lock = lockSession(directory, task, taskId);
      ({ previous, attempt } = this.previous(directory, scope, task));
      if (this.config[task.backend]?.nativeTools && task.capability!=='text-only') textWorkspace=undefined;
      if (textWorkspace && (!strict || !usesAntigravity(task.backend) || task.capability !== 'text-only')) {
        reject('PROVIDER_SCOPE_UNSUPPORTED', 'The central runtime uses the strict text-only Antigravity profile.');
      }
      const workerCwd = previous ? previous.worker_cwd ?? task.cwd : textWorkspace ?? task.cwd;
      if ((previous?.workspace_root && previous.workspace_root !== workspaceRoot)
        || (workerCwd !== task.cwd && workerCwd !== textWorkspace)
        || (textWorkspace && fs.realpathSync.native(workerCwd) !== workerCwd)) {
        reject('PROVIDER_SESSION_SCOPE_MISMATCH', 'The original provider workspace no longer matches.');
      }
      const pair = resolveWorkerSettings?.({ model, reasoningEffort, settingsRef }, previous?.configured_model);
      const selectedModel = pair?.model ?? task.model ?? (task.backend === 'gemini' ? previous?.configured_model : undefined);
      workerTask = { ...task, cwd: workerCwd, ...(selectedModel ? { model: selectedModel } : {}) };
      if ((task.backend === 'claude'||this.config[task.backend]?.nativeTools) && task.permissionMode === 'workspace-write' && hostWriteRules) workerTask.hostWriteRules = hostWriteRules;
      const configuration = bindAgyProgramPin(task.backend, this.config[task.backend], this.antigravityProgramPin);
      const launchRoot = workerCwd === textWorkspace ? textWorkspace : workspaceRoot;
      launch = prepareLaunch(workerTask, configuration, launchRoot, allowWrite, this.versionCache);
      // The fixed binary has identical approved bytes and keeps the original Windows account profile.
      const identity = sha256(JSON.stringify([configuration.originalExecutable ?? launch.executable, os.homedir()]));
      if (previous && (previous.execution_identity !== identity || previous.configured_model !== launch.model
        || previous.authorization_hash !== authorizationHash)) {
        reject('PROVIDER_SESSION_SCOPE_MISMATCH', 'The requested provider session has no matching prior receipt in this workspace and permission scope.');
      }
      const accountScope = { scope, workspaceRoot, workerCwd, authorizationHash, pair };
      proofForCurrentLaunch = () => providerAccountProof(task, sessionReuse, launch, accountScope);
      const currentProof = proofForCurrentLaunch();
      if (currentProof && !task.sessionId && task.newSession !== true) {
        const selection = this.claimIdleSession(directory, scope, task, taskId,
          { proof: currentProof, model: launch.model, isArchived: sessionReuse.isArchived });
        if (selection) {
          ({ previous, lock } = selection);
          workerTask.sessionId = previous.session_id;
          launch = prepareLaunch(workerTask, configuration, launchRoot, allowWrite, this.versionCache);
          if (proofForCurrentLaunch() !== currentProof) {
            reject('PROVIDER_ACCOUNT_CHANGED', 'The verified provider account changed before continuation.');
          }
          autoReused = true;
        }
      }
      if (currentProof && (!previous || previous.reuse_proof === currentProof)) reuseProof = currentProof;
      record = { schema: 1, fingerprint, scope, execution_identity: identity, authorization_hash: authorizationHash, task_id: taskId,
      ...attempt,
      idempotency_key: task.idempotencyKey, backend: task.backend, status: 'running', admission_state: 'accepted',
      ...(scheduleAtAdmission ? { schedule_at_admission: scheduleAtAdmission } : {}),
      ...(title ? { title } : {}),
      ...(usesAntigravity(task.backend) ? { provider: 'google-antigravity', transport: 'agy-cli' } : {}),
      ...(task.acceptAntigravityUsage === true ? { antigravity_usage_consent: true } : {}),
      cwd: task.cwd, permission_mode: task.permissionMode, capability: task.capability, timeout_ms: task.timeoutMs,
      ...(textWorkspace ? { workspace_root: workspaceRoot, worker_cwd: workerCwd } : {}),
      ...(caller ? { dispatch_caller: caller } : {}),
      dispatch_path: task.dispatchPath ?? null, parent_idempotency_key: task.parentIdempotencyKey ?? null,
      configured_model: launch.model, returned_model: null, ...(launch.nativeTools?{tool_policy:'native'}:{}), cli_version: launch.version, cli_agent: launch.agent,
      ...(pair ? { executor_settings: pair, settings_ref: previous?.settings_ref ?? previous?.task_id ?? taskId } : {}),
      ...(autoReused ? { session_reused: true } : {}),
      requested_session_id: workerTask.sessionId ?? null, session_id: null, answer: null, usage: null, cumulative_usage: null,
      usage_unknown: true, created_at: now(), ended_at: null, exit_code: null, signal: null, error_code: null, message: null };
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
    const entry = { record, directory, lock, previous, done, resolve, spawned: false, inputSent: false,
      reuseProof, proofForCurrentLaunch };
    const sendPrompt = () => {
      if (entry.stopReason || entry.inputSent) return;
      if (autoReused && proofForCurrentLaunch() !== reuseProof) {
        this.stop(entry, 'not_accepted', 'PROVIDER_ACCOUNT_CHANGED');
        return;
      }
      entry.inputSent = true;
      entry.child.stdin.end(launch.input);
    };
    const stream = new ProviderStream(workerTask, launch, {
      onSession: sessionId => {
        record.session_id = sessionId;
        try { writeRecord(directory, record); }
        catch { this.stop(entry, 'unknown_after_disconnect', 'PROVIDER_RECEIPT_UNREADABLE'); }
        this.changed(record);
      },
      onScopeMismatch: field => {
        record.scope_mismatch_field = field;
        this.stop(entry, entry.inputSent ? 'unknown_after_disconnect' : 'not_accepted', 'PROVIDER_SCOPE_MISMATCH');
      },
      onReady: () => {
        if (launch.permissionMode === 'strict') record.native_tool_permission = 'strict';
        if (usesAntigravity(task.backend)) sendPrompt();
      }
    });
    entry.stream = stream;
    this.active.set(taskId, entry);
    this.changed(record);
    try {
      const child = spawn(launch.executable, launch.args, { cwd: workerTask.cwd, env: launch.env, shell: false, windowsHide: true,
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
          : code === 'PROVIDER_ACCOUNT_CHANGED' ? 'The verified provider account changed before the bridge sent task input.'
          : status === 'not_accepted' ? 'The native provider did not confirm the required scope before the bridge sent task input.'
          : outcome.message ?? 'The provider execution outcome is unresolved. Inspect the original receipt.';
    }
    Object.assign(record, outcome, { exit_code: exitCode, signal, ended_at: now(),
      admission_state: outcome.status === 'unknown_after_disconnect' ? 'unknown' : outcome.status === 'not_accepted' ? 'not_accepted' : 'accepted' });
    if (outcome.status === 'completed' && !declaredInability(record) && entry.inputSent && entry.reuseProof
      && entry.proofForCurrentLaunch() === entry.reuseProof) record.reuse_proof = entry.reuseProof;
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
    this.changed(record);
    entry.resolve();
    return publicReceipt(record, false);
  }

  stop(entry, status, code) {
    if (entry.stopReason || entry.child?.exitCode != null || entry.child?.signalCode != null) return;
    entry.stopReason = { status, code };
    this.changed(entry.record);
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
