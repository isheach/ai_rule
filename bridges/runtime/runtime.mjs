import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import fs from 'node:fs';
import { AdmissionCode, PreAdmissionRejection } from '../dsh/routing.mjs';
import { attemptReceipt, continuationAttempt, declaredInability, infrastructureFailure, managedAttempt } from '../dispatch/attempts.mjs';
import { prepareDsfChat, boundDsfHistory } from './dsf-chat.mjs';
import { redact } from '../dsh/core.mjs';
import { ScheduleMode, managedScheduleSnapshot, schedulePolicySnapshot } from '../dsh/schedule.mjs';
import { forwardsTextModel, normalizeProviderTask, providerError, providerPermissions, textReplyOnly, usesAntigravity, validateProviderAdmission } from '../provider/config.mjs';
import { dsfAttachmentPaths } from '../provider/image-admission.mjs';
import { preparePoolTask } from '../pool/service.mjs';
import { DSH_TIMEOUT_MS, WAIT_MS, validateWaitMs } from '../task-lifecycle.mjs';
import { QUOTA_HOLD_MS, QuotaCollector, credentialKey } from './quota.mjs';
import { RuntimeError } from './store.mjs';
import { combineUsage, reportDshUsage, usageFromResponse } from './usage.mjs';
import { assertAgentAllowed, authorizeDispatchCaller, dispatchPath, PATH_PROPERTIES, pathFields } from '../dispatch/path.mjs';
import { localExecution, Backend, LOCAL_PROVIDERS, normalizeBackend, resolveDispatch } from '../dispatch/policy.mjs';
import { antigravityQuotaView, mergeAntigravityQuotaReadings, recordAntigravityQuota } from './antigravity-quota.mjs';
import { taskTitle } from '../task-title.mjs';
import { DEFAULT_SETTINGS, DSH_EFFORTS, GEMINI_CATALOG, profileRef, referenceName, resolveSettings,
  pinsDsfModel, sameSettings, settingsBackend, settingsError } from '../model-settings.mjs';
import { dsfRetentionKey, dueSessions, needsSessionRebind, restoreExecutionSession, SESSION_RETENTION_HOURS,
  sessionArchive, sessionRetentionSummary, terminalActivity, writeSessionArchive } from './session-retention.mjs';
import { executionScope, hostExecutionGrant, localExecutionGrant, narrowExecutionGrant, preflightExecution, workspaceHookRules } from '../execution-permissions.mjs';

function saveExplicitRoute(state,scope,selected){
  state.route_intents??={};
  if(!selected){delete state.route_intents[scope];delete state.conversation_routes[scope];return;}
  state.route_intents[scope]=state.conversation_routes[scope]=selected;
}
export const PROVIDER = 'opencode-go';
export const CONVERSATION_BACKENDS = Object.freeze([Backend.DSH, Backend.GEMINI, Backend.ANTIGRAVITY_CLAUDE]);
export const LIVE = new Set(['starting', 'running', 'tools', 'stopping', 'unknown-live']);
export const PENDING = new Set(['queued', 'wait_quota']);
export const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'timed_out', 'schedule_stopped', 'refused', 'not_accepted']);
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const POOL = /^[a-z0-9][a-z0-9_.-]{0,47}$/;
const ANTIGRAVITY_REFRESH_MS = 10 * 60 * 1000;
const ANTIGRAVITY_MIN_REFRESH_MS = 15_000;

function nextAntigravityQuotaRead(now, samples, saved) {
  let next = now + ANTIGRAVITY_REFRESH_MS;
  for (const { group, windows } of samples) {
    for (const period of Object.keys(windows)) {
      const reset = saved[group].windows[period].resets_at;
      if (reset) next = Math.min(next, Date.parse(reset) + 1000);
    }
  }
  return Math.max(now + ANTIGRAVITY_MIN_REFRESH_MS, next);
}

const AUTO_REUSE_INPUT_TOKEN_LIMIT = 96000;
const AUTO_REUSE_MISSING_USAGE_LIMIT = 6;
const AUTO_REUSE_SCOPE_SCHEMA = 1;
const AUTO_REUSE_ACTIVITY_MS = SESSION_RETENTION_HOURS * 3600000;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const dates = value => new Date(value).toISOString();
const own = (object, key) => Object.hasOwn(object, key) ? object[key] : undefined;
const values = object => Object.values(object);
const conflict = (code, message) => new RuntimeError(code, message, 409);
const safeName = name => {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 80 || /[\u0000-\u001f\u007f]/.test(name) || redact(name) !== name) {
    throw new RuntimeError('NAME_INVALID', 'Enter a nonsecret name of 1–80 characters.');
  }
  return name.trim();
};
const checkId = id => {
  if (typeof id !== 'string' || !UUID.test(id)) throw new RuntimeError('ID_INVALID', 'Use the local stable identifier.');
  return id;
};
const inside = (dir, target) => {
  const rel = path.relative(dir, target);
  return !rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
};
const overlaps = (a, b) => inside(a, b) || inside(b, a);
const sameController = (current, identity) => current && current.session_id === identity.session_id && current.source === identity.source && current.scope === identity.scope;
const sameBinding = (current, previous) => previous?.account_id === current.account_id && previous.version === current.version
  && previous.pool_id === current.pool_id && previous.epoch === current.epoch;
const scheduleScope = dsf => dsf.controller?.scope ?? (dsf.scope_known === false ? null : dsf.scope);
const savedTaskTitle = task => taskTitle(task?.title, task?.input?.prompt);
const defaultDsfName = id => `DSF ${id.slice(0, 8)}`;
function dsfName(dsf, tasks) {
  const fallback = defaultDsfName(dsf.id);
  if (dsf.name && (dsf.name_source === 'manual' || dsf.name !== fallback)) {
    return { name: dsf.name, name_source: dsf.name_source ?? 'manual' };
  }
  const title = savedTaskTitle(tasks?.[0]);
  return { name: title ?? fallback, name_source: title ? 'task' : 'default' };
}
const unknown = task => ['unknown-live', 'unknown_after_disconnect'].includes(task.status);
const running = task => LIVE.has(task.status) && !unknown(task);

function countTasks(tasks) {
  return { active_count: tasks.filter(running).length, queued_count: tasks.filter(task => PENDING.has(task.status)).length,
    unknown_count: tasks.filter(unknown).length, completed_count: tasks.filter(task => task.status === 'completed').length };
}

const scopePath = value => {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.replace(/\//g, '\\').toLowerCase() : resolved;
};
const taskTime = task => Date.parse(task.finished_at ?? task.accepted_at ?? task.started_at ?? '') || 0;
function lastValidInput(task) {
  const usage = Array.isArray(task?.usage) ? task.usage : [];
  for (let index = usage.length - 1; index >= 0; index--) {
    const input = usage[index]?.input;
    if (Number.isSafeInteger(input) && input > 0) return input;
  }
  return null;
}
function autoReuseScope(task, capability, workspaceRoot) {
  return digest({
    schema: AUTO_REUSE_SCOPE_SCHEMA,
    backend: 'dsh',
    workspace_root: scopePath(workspaceRoot),
    cwd: scopePath(task.cwd),
    permission_mode: task.permissionMode,
    capability: capability ?? 'default',
    writes: (task.writes ?? []).map(write => ({ path: scopePath(write.path), mode: write.mode, content_sha256: write.content_sha256 ?? null }))
      .sort((a, b) => a.path.localeCompare(b.path)),
    write_scopes: (task.writeScopes ?? []).map(scope => ({ path: scopePath(scope.path), operations: [...scope.operations] }))
      .sort((a, b) => a.path.localeCompare(b.path)),
    commands: [...(task.commands ?? [])].sort()
  });
}

function cleanIdentity(identity) {
  checkId(identity?.scope);
  checkId(identity?.session_id);
  if (!['api', 'subscription'].includes(identity.source)) throw new RuntimeError('CONTROLLER_INVALID', 'Use a verified coordination source.');
  return { scope: identity.scope, session_id: identity.session_id, source: identity.source };
}

function requireController(dsf, identity, epoch) {
  if (!sameController(dsf.controller, identity) || dsf.controller.epoch !== epoch) {
    throw conflict('CONTROLLER_CHANGED', 'The controller or its epoch changed. Read the current receipt before sending another command.');
  }
}

const commandFields = {
  'restore-session': ['session_key'],
  'rename-dsf': ['dsf_id', 'name'],
  'rename-provider-session': ['session_key', 'name'],
  'rebind-dsf': ['dsf_id', 'account_id', 'credential_version'],
  'set-schedule': ['scope', 'mode'],
  'set-conversation-route': ['scope', 'backend'],
  'set-sol-coordinator-mode': ['scope', 'mode'],
  'record-antigravity-quota': ['group', 'windows'],
  'save-account': ['account_id', 'name', 'pool_id', 'max_parallel', 'api_key', 'extra_usage_disabled']
};

export class DshRuntime extends EventEmitter {
  constructor({ store, broker, worker, workspaceRoot, workspacePolicy, originalWorkspace, allowWrite = true, calendar, clock = Date.now,
    freshnessMs, quotaRecoveryMs = QUOTA_HOLD_MS, paths, providers, providerAccountKey, preview = false, readAntigravityQuota,
    autoRefreshAntigravity = false } = {}) {
    super();
    this.store = store;
    this.broker = broker;
    this.worker = worker;
    this.workspaceRoot = fs.realpathSync.native(workspaceRoot);
    this.workspacePolicy = workspacePolicy;
    this.originalWorkspace = originalWorkspace ?? this.workspaceRoot;
    this.allowWrite = allowWrite;
    this.paths = paths;
    this.providers = providers;
    this.providerAccountKey = providerAccountKey;
    this.solCoordinator = null;
    this.solReadiness = { configured: false, ready: false, code: 'PROJECT_SOL_NOT_CONFIGURED' };
    this.providerChanged = () => this.emit('change');
    this.providers?.on?.('change', this.providerChanged);
    this.preview = preview;
    this.readAntigravityQuota = preview ? null : readAntigravityQuota;
    this.autoRefreshAntigravity = Boolean(this.readAntigravityQuota && autoRefreshAntigravity);
    this.antigravityRefresh = null;
    this.antigravityQuotaStatus = { status: this.readAntigravityQuota ? 'idle' : 'unavailable', checked_at: null };
    this.antigravityNextAttempt = 0;
    this.antigravityFailures = 0;
    this.calendar = calendar;
    this.clock = clock;
    this.quotaRecoveryMs = quotaRecoveryMs;
    this.managementReady = false;
    this.controls = new Map();
    this.runningCommands = new Map();
    this.routes = { workbuddy: false, hy4: false };
    this.quota = new QuotaCollector({ broker, clock, freshnessMs,
      verified: (account, version, sample) => this.rememberOpenCodeQuota(account, version, sample),
      changed: () => { this.emit('change'); this.pump(); } });
    this.closing = false;
    this.retentionCheck = null;
    if (values(store.state.tasks).some(task => LIVE.has(task.status) && task.status !== 'unknown-live')) {
      this.commit(next => {
        for (const task of values(next.tasks)) if (LIVE.has(task.status)) {
          task.status = 'unknown-live';
          task.error_code = 'OWNER_INTERRUPTED';
        }
      });
    }
  }

  get state() { return this.store.state; }

  commit(change) {
    const result = this.store.commit(change);
    this.emit('change');
    return result;
  }

  async readiness() {
    const results = await Promise.allSettled([
      this.broker.ready?.(), (!this.controls.size&&this.worker.configuredRoutes?this.worker.configuredRoutes():this.worker.readiness?.()), this.recoverProvisioning(), this.checkSolReadiness()
    ]);
    this.recoverWorkers();
    this.managementReady = results[0].status === 'fulfilled' && results[0].value === true;
    const adapters = results[1].value;
    this.routes = { workbuddy: adapters?.workbuddy === true, hy4: adapters?.hy4 === true };
    this.emit('change');
    if (this.controls.size || values(this.state.tasks).some(t=>PENDING.has(t.status))) this.pollQuota();
  }

  attachSol(service) {
    this.solCoordinator = service;
    this.solReadiness = { configured: true, ready: false, code: 'SOL_BROKER_CHECKING', model: service.config.openai.model,
      server_name: service.config.mcpServerName,
      reasoning_effort: service.config.openai.reasoning_effort };
  }

  async checkSolReadiness() {
    if (this.solCoordinator) {
      const result = await this.solCoordinator.responses.readiness();
      this.solReadiness = { ...this.solReadiness, ready: result.ready, code: result.code ?? 'ready' };
    }
    return this.solReadiness;
  }

  solPreference(scope) {
    return this.solCoordinator?.journal.mode(scope) ?? { coordinator_mode: 'subscription', updated_at: null };
  }

  async getSolMode(rawIdentity) {
    const { scope } = cleanIdentity(rawIdentity);
    if (!this.solCoordinator) return { ...this.solPreference(scope), ...this.solReadiness, source_configured: false,
      broker_status: this.solReadiness.code, default_source: 'subscription' };
    const mode = await this.solCoordinator.mode(scope);
    this.solReadiness = { ...this.solReadiness, ready: mode.source_configured, code: mode.broker_status };
    return { ...mode, ...this.solReadiness };
  }

  writeSolMode(scope, mode) {
    if (!this.solCoordinator) throw conflict('PROJECT_SOL_NOT_CONFIGURED', 'This project has no protected Sol coordinator.');
    const current = this.solPreference(scope);
    if (current.coordinator_mode !== mode || !current.updated_at) this.solCoordinator.journal.setMode(scope, mode);
  }

  setSolMode(rawIdentity, mode) {
    const identity = this.requirePreferenceController(rawIdentity);
    this.writeSolMode(identity.scope, mode);
    if (!Object.hasOwn(this.state.coordinator_scopes, identity.scope)) {
      this.commit(next => { next.coordinator_scopes[identity.scope] = true; });
    } else this.emit('change');
    return this.getSolMode(identity);
  }

  assertExecutorKey(scope, key) {
    if (this.images?.owns(scope,key)) throw conflict('SOL_EXECUTOR_KEY_EXISTS','This key belongs to an image task. Query its original entry.');
    if (values(this.state.tasks).some(task => task.scope === scope && task.idempotency_key === key) || this.recordedProvider(scope, key)) {
      throw conflict('SOL_EXECUTOR_KEY_EXISTS', 'This key has an original executor receipt. Read it through the original pool task entry.');
    }
  }

  assertNativeSource(identity, key, choice, coordinatorMode, continuation = false) {
    if (coordinatorMode !== undefined && (coordinatorMode !== 'subscription' || identity.source !== 'subscription')) {
      throw conflict('SOL_SOURCE_MISMATCH', 'Use the actual coordinator entry for the explicitly selected source.');
    }
    if (!this.solCoordinator || identity.source !== 'subscription') return;
    if (key !== undefined && this.solCoordinator.journal.get(identity.scope, key)) {
      throw conflict('SOL_COORDINATION_KEY_EXISTS', `This key has an original protected Sol receipt. Read it with get_sol_coordination on ${this.solReadiness.server_name}.`);
    }
    if (coordinatorMode === undefined && !continuation && choice.dispatchVia !== 'entry' && this.solPreference(identity.scope).coordinator_mode === 'api') {
      throw conflict('SOL_API_SELECTED', `This conversation selected protected API Sol. Use ${this.solReadiness.server_name} with separate billing consent, or explicitly select subscription. Reload the project MCP if that entry is missing.`);
    }
  }

  recoverWorkers() {
    if (!this.worker.recover) return;
    for (const task of values(this.state.tasks)) if (task.status === 'unknown-live' && !this.controls.has(task.id)) {
      const proof = this.worker.recover(task);
      if (proof && TERMINAL.has(proof.status)) this.finish(task.id, null, proof, false);
    }
  }

  effectiveMode(scope) { return own(this.state.schedules, scope) ?? this.state.schedules.runtime; }

  scheduleModes() {
    const configured = Boolean(this.calendar);
    const workbuddyReady = configured && this.routes.workbuddy;
    const geminiReady = configured && this.providers?.scheduledGeminiAvailable?.() === true;
    return [
      { mode: ScheduleMode.UNRESTRICTED, selectable: true, ready: true },
      { mode: ScheduleMode.WORKBUDDY_AT_PEAK, selectable: configured, ready: workbuddyReady,
        ...(workbuddyReady ? {} : { reason: configured ? 'workbuddy-unavailable' : 'calendar-unavailable' }) },
      { mode: ScheduleMode.OFFPEAK_ONLY, selectable: configured, ready: configured,
        fallback_ready: configured && this.routes.hy4, ...(configured ? {} : { reason: 'calendar-unavailable' }) },
      { mode: ScheduleMode.GEMINI_AT_PEAK, selectable: geminiReady, ready: geminiReady,
        ...(geminiReady ? {} : { reason: configured ? 'gemini-unavailable' : 'calendar-unavailable' }) }
    ];
  }

  assertScheduleSelectable(mode) {
    if (!this.scheduleModes().find(option => option.mode === mode)?.selectable) {
      throw conflict('SCHEDULE_UNAVAILABLE', mode === ScheduleMode.GEMINI_AT_PEAK
        ? 'Mode 4 requires a configured calendar and an available Gemini strict text profile.'
        : 'This schedule mode requires a configured calendar.');
    }
  }

  schedule(scope = 'runtime') {
    const mode = this.effectiveMode(scope);
    const modes = this.scheduleModes();
    const selected = modes.find(item => item.mode === mode);
    const window = managedScheduleSnapshot(this.calendar, mode, this.clock());
    const backend = ['workbuddy-dsf', 'gemini'].includes(window.new_task_backend) && !selected.ready ? null : window.new_task_backend;
    const eligible = selected.selectable || (mode === ScheduleMode.GEMINI_AT_PEAK && backend === 'dsh');
    return { ...window, scope, mode, modes, inherited: scope !== 'runtime' && !Object.hasOwn(this.state.schedules, scope),
      ready: selected.ready, new_task_backend: eligible ? backend : null,
      configured: Boolean(this.calendar), accept_new_tasks: eligible && window.accept_new_tasks && backend !== null };
  }

  routeChoices() {
    const enabled = this.providers?.configuredProviders?.().map(item => item.backend) ?? [];
    return ['current-chat',...CONVERSATION_BACKENDS.filter(backend => backend === Backend.DSH || enabled.includes(backend))];
  }

  routeSummary(scope) {
    const saved=own(this.state.conversation_routes,scope);
    const backend=saved && (saved!=='dsh' || this.state.route_intents?.[scope]===saved) ? saved : null;
    const source = this.solPreference(scope);
    return { scope, backend: backend ?? 'current-chat', source: backend ? 'conversation' : 'current-chat', ...(saved&&!backend?{legacy_preference:saved}:{}),
      coordinator_mode: source.coordinator_mode, coordinator_mode_updated_at: source.updated_at };
  }

  conversationRoute(rawIdentity) {
    const { scope } = cleanIdentity(rawIdentity);
    return { ...this.routeSummary(scope), choices: this.routeChoices(),
      provider_sessions: this.providerSnapshot(scope).sessions };
  }

  providerSnapshot(scope) {
    const text = this.providers?.snapshot?.(scope) ?? { sessions: [], tasks: [], unreadable_receipts: 0 };
    const images = this.images?.snapshot?.(scope);
    const provider = images ? { ...text, tasks: [...text.tasks,...images.tasks], sessions: [...text.sessions,...images.sessions] } : text;
    const activity = Object.values(this.state.session_retention?.records ?? {}).some(record => record.kind === 'provider' && !record.restored_at)
      ? this.providers?.retentionActivity?.() : undefined;
    return { ...provider, sessions: provider.sessions.map(session => {
      const name = own(this.state.provider_session_names, session.id);
      const archive = sessionArchive(this.state, session.id, activity?.get(session.id) ?? null);
      return { ...session, project_directory: session.project_directory ?? this.originalWorkspace,
        ...(archive ? { state: 'archived', archive: { at: archive.archived_at, last_activity_at: archive.last_activity_at, key: session.id } } : {}),
        ...(name ? { name, name_source: 'manual' } : {}) };
    }) };
  }

  checkSessionRetention() {
    if (this.preview || this.closing) return;
    const now = this.clock();
    const checked_at = dates(now);
    try {
      const byDsf = new Map();
      for (const task of values(this.state.tasks)) {
        if (!byDsf.has(task.dsf_id)) byDsf.set(task.dsf_id, []);
        byDsf.get(task.dsf_id).push(task);
      }
      const candidates = [];
      for (const dsf of values(this.state.dsfs)) {
        if (dsf.scope_known === false || dsf.import_blocked || dsf.pending_binding) continue;
        const tasks = byDsf.get(dsf.id) ?? [];
        if (tasks.some(task => this.controls.has(task.id))) continue;
        const activity = terminalActivity(tasks, TERMINAL, dsf.last_activity_at);
        candidates.push({ key: dsfRetentionKey(dsf.id), id: dsf.id, kind: 'dsf', backend: dsf.backend ?? tasks.at(-1)?.backend ?? 'dsh', activity });
      }
      const providerEvidence = this.providers?.retentionActivity?.();
      for (const session of this.providers?.snapshot?.().sessions ?? []) {
        candidates.push({ key: session.id, id: session.id, kind: 'provider', backend: session.backend, activity: providerEvidence?.get(session.id) ?? null });
      }
      const due = dueSessions(this.state, candidates, now);
      this.retentionCheck = { checked_at, archived: due.length };
      if (due.length) this.commit(next => writeSessionArchive(next, due, now));
      return this.retentionCheck;
    } catch (error) {
      this.retentionCheck = { checked_at, archived: 0, error_code: error.code ?? 'SESSION_RETENTION_CHECK_FAILED' };
      return this.retentionCheck;
    }
  }

  knownScope(scope) {
    return Object.hasOwn(this.state.model_settings, scope) || Object.hasOwn(this.state.conversation_routes, scope) || Object.hasOwn(this.state.coordinator_scopes, scope)
      || Object.hasOwn(this.state.schedules, scope)
      || values(this.state.dsfs).some(dsf => scheduleScope(dsf) === scope)
      || (this.providers?.snapshot?.(scope).sessions.length ?? 0) > 0;
  }

  taskPath(identity, input, backend) {
    const selection={...input,backend,source:identity.source};
    const choice = this.paths?.resolve(identity.scope, selection, identity.session_id) ?? dispatchPath(selection);
    // An explicit selection of Antigravity Claude is an opt-in on the
    // default agent list. Changing only the entry or stopping layer does
    // not create an explicit agent restriction. Usage consent is separate.
    if (choice.stopAt === 'executor' && backend === Backend.ANTIGRAVITY_CLAUDE && !Object.hasOwn(input, 'allowedAgents')) {
      const settings = this.paths?.get(identity.scope);
      if (!settings || settings.path_source === 'default' || settings.inherits_default_agents) {
        return dispatchPath({ allowedAgents: [...new Set([...choice.allowedAgents, backend])] }, choice);
      }
    }
    return choice;
  }

  selectConversationBackend(identity, backend) {
    if (backend==='current-chat')return null;
    const selected = normalizeBackend(backend);
    if (!this.routeChoices().includes(selected)) throw conflict('ROUTE_UNAVAILABLE', 'Select a configured conversation backend.');
    assertAgentAllowed(this.taskPath(identity, {}, selected), selected);
    return selected;
  }

  requirePreferenceController(rawIdentity) {
    const identity = cleanIdentity(rawIdentity);
    const host = rawIdentity.hostContext;
    if (!host) throw conflict('DISPATCH_PATH_CALLER_DENIED', 'Use a verified root or its assigned Sol to set a conversation preference.');
    if (identity.scope !== identity.session_id) {
      const caller = authorizeDispatchCaller(this.taskPath(identity, {}, 'dsh'), host);
      if (caller.role !== 'sol') throw conflict('DISPATCH_PATH_CALLER_DENIED', 'The assigned Sol requires verified model and effort metadata.');
    }
    return identity;
  }

  workerDefaults() {
    const config = this.providers?.config?.gemini;
    if (!config?.enabled || !forwardsTextModel('gemini', config) || !config.model) return DEFAULT_SETTINGS;
    return { ...DEFAULT_SETTINGS, gemini: resolveSettings('gemini', { model: config.model }) };
  }

  conversationWorkerSettings(scope) {
    const choices = own(this.state.model_settings, scope) ?? {};
    return { dsh: choices.dsh ?? DEFAULT_SETTINGS.dsh,
      ...(this.usesGeminiSettings() ? { gemini: choices.gemini ?? this.workerDefaults().gemini } : {}) };
  }

  getExecutorSettings(rawIdentity) {
    const { scope } = cleanIdentity(rawIdentity);
    const preferences = own(this.state.model_settings, scope) ?? {};
    const defaults = this.workerDefaults();
    const enabled = this.providers?.configuredProviders?.().find(row => row.backend === 'gemini');
    const models = enabled?.model_selection === 'provider'
      ? [...new Set([...GEMINI_CATALOG, enabled.configured_model, preferences.gemini?.model].filter(Boolean))]
      : GEMINI_CATALOG.filter(model => enabled && (!enabled.allowed_models || enabled.allowed_models.includes(model)));
    const describe = backend => {
      const pair = preferences[backend] ?? defaults[backend];
      return { ...pair, source: preferences[backend] ? 'conversation' : 'default', settings_ref: profileRef(backend, pair) };
    };
    return { dsh: describe('dsh'), gemini: describe('gemini'), defaults,
      ...(enabled?.model_selection === 'provider' ? { gemini_model_selection: 'provider', gemini_catalog_exhaustive: false } : {}),
      supported: { dsh: DSH_EFFORTS, gemini: models } };
  }

  referencedSettings(backend, name) {
    if (backend === 'gemini' && typeof name === 'string' && name.startsWith('profile.gemini-')) {
      return resolveSettings(backend, { model: name.slice('profile.'.length) });
    }
    referenceName(name);
    const saved = own(this.state.settings_references[backend], name);
    if (saved) return saved;
    if (backend === 'dsh' && name.startsWith('profile.')) {
      const pairs = DSH_EFFORTS.map(reasoningEffort => resolveSettings(backend, { reasoningEffort }));
      const pair = pairs.find(pair => profileRef(backend, pair) === name);
      if (pair) return pair;
    }
    if (UUID.test(name)) {
      if (backend === 'dsh') {
        const worker = own(this.state.dsfs, name);
        if (worker && (worker.executor_settings || worker.backend === 'dsh')) return worker.executor_settings ?? DEFAULT_SETTINGS.dsh;
      } else {
        const model = this.providers?.geminiSettingsModel?.(name);
        if (model) return resolveSettings(backend, { model });
      }
    }
    throw settingsError('SETTINGS_REFERENCE_UNKNOWN', 'No worker profile matches that name or identifier for this backend.');
  }

  workerSettings(scope, backend, input = {}, frozen, acceptedSettings) {
    const fromRef = input.settingsRef === undefined ? null : this.referencedSettings(backend, input.settingsRef);
    const base = fromRef ?? frozen ?? acceptedSettings ?? own(this.state.model_settings, scope)?.[backend] ?? this.workerDefaults()[backend];
    const pair = resolveSettings(backend, input, base);
    if (frozen && !sameSettings(frozen, pair)) {
      throw settingsError('WORKER_SETTINGS_FROZEN', 'This worker retains its original model and thinking level. Select a new worker to change them.');
    }
    if (backend === 'gemini') {
      const enabled = this.providers?.configuredProviders?.().find(item => item.backend === backend);
      if (!enabled || (enabled.allowed_models && !enabled.allowed_models.includes(pair.model))) {
        throw settingsError('SETTINGS_MODEL_UNAVAILABLE', 'The selected Gemini model is unavailable in this installation.');
      }
    }
    return pair;
  }

  setExecutorSettings(rawIdentity, input) {
    const { scope } = this.requirePreferenceController(rawIdentity);
    const backend = settingsBackend(input.backend);
    const { model, reasoningEffort, settingsRef, saveAs } = input;
    if ([model, reasoningEffort, settingsRef, saveAs].every(value => value === undefined)) {
      throw settingsError('SETTINGS_MISSING', 'Specify a model, thinking level, saved reference or name.');
    }
    const pair = this.workerSettings(scope, backend, { model, reasoningEffort, settingsRef });
    if (saveAs !== undefined) {
      referenceName(saveAs, true);
      const old = own(this.state.settings_references[backend], saveAs);
      if (old && !sameSettings(old, pair)) throw conflict('SETTINGS_NAME_TAKEN', 'That name already identifies different settings. Choose another name.');
    }
    const previous = own(this.state.model_settings, scope)?.[backend];
    if (!previous || !sameSettings(previous, pair) || (saveAs && !own(this.state.settings_references[backend], saveAs))) {
      this.commit(next => {
        (next.model_settings[scope] ??= {})[backend] = pair;
        if (saveAs) next.settings_references[backend][saveAs] = pair;
      });
    }
    return { ...this.getExecutorSettings(rawIdentity), ...(saveAs ? { saved_as: saveAs } : {}) };
  }

  setConversationRoute(rawIdentity, backend) {
    const identity = this.requirePreferenceController(rawIdentity);
    const selected = this.selectConversationBackend(identity, backend);
    if (own(this.state.conversation_routes, identity.scope) !== selected || this.state.route_intents?.[identity.scope]!==selected) {
      this.commit(next => saveExplicitRoute(next,identity.scope,selected));
    }
    return this.conversationRoute(identity);
  }

  recordedProvider(scope, key) {
    if (!key || !this.providers) return null;
    try { return this.providers.get(scope, { idempotencyKey: key }); }
    catch (error) {
      if (!['PROVIDER_TASK_NOT_FOUND', 'PROVIDER_INVALID_PARAMS'].includes(error.code)) throw error;
      return null;
    }
  }

  sessionBackend(scope, sessionId) {
    if (!sessionId) return null;
    if (values(this.state.dsfs).some(dsf => scheduleScope(dsf) === scope
      && [dsf.id, dsf.harness_session_id, dsf.legacy_session_id].includes(sessionId))) return Backend.DSH;
    const matches = this.providers?.snapshot?.(scope).sessions.filter(session => session.session_id === sessionId) ?? [];
    if (matches.length > 1) throw conflict('PROVIDER_SESSION_SCOPE_MISMATCH', 'Select the original backend for this provider session.');
    return matches[0]?.backend ?? null;
  }

  taskRoute(rawIdentity, input) {
    const identity = cleanIdentity(rawIdentity);
    const { backend, purpose, idempotencyKey, dsfId, controllerEpoch, workBuddyContinuationKey, sessionId, ...override } = input;
    const requested = normalizeBackend(backend);
    const provider = this.recordedProvider(identity.scope, idempotencyKey);
    const managed = provider || !idempotencyKey ? null
      : values(this.state.tasks).find(task => task.scope === identity.scope && task.idempotency_key === idempotencyKey);
    const previous = provider?.backend ?? (managed ? managed.requested_backend ?? Backend.DSH : null);
    const continuation = dsfId !== undefined || controllerEpoch !== undefined || workBuddyContinuationKey !== undefined;
    const session = !requested && !previous && !continuation ? this.sessionBackend(identity.scope, sessionId) : null;
    const preference = (purpose === undefined || purpose === 'general') && !continuation
      ? (this.routeSummary(identity.scope).source==='conversation'?this.routeSummary(identity.scope).backend:null) : undefined;
    const scheduledReplay = provider?.schedule_at_admission?.mode === ScheduleMode.GEMINI_AT_PEAK
      && (!requested || requested === Backend.DSH);
    const selected = scheduledReplay ? Backend.DSH : requested ?? previous ?? session ?? (continuation ? Backend.DSH : null) ?? preference ?? null;
    const originalPath = provider?.dispatch_path ?? managed?.dispatch_path;
    const usedOriginal = (scheduledReplay || selected === previous) && originalPath && !Object.keys(override).length;
    const choice = usedOriginal ? dispatchPath(originalPath) : this.taskPath(identity, override, selected);
    const coordinator_mode = managed?.coordinator_mode ?? this.solPreference(identity.scope).coordinator_mode;
    if (!selected || (!requested&&!previous&&!session&&!continuation&&choice.stopAt!=='executor')) {
      return { backend:null, dispatch_path:dispatchPath({...choice,stopAt:choice.entryStructure}),source:'current-chat',coordinator_mode, coordinator_server_name: this.solReadiness.server_name };
    }
    return { backend: selected, dispatch_path: choice, coordinator_mode, worker_settings: this.conversationWorkerSettings(identity.scope), coordinator_server_name: this.solReadiness.server_name,
      source: requested ? 'explicit' : previous ? 'receipt' : session ? 'model-session' : preference ? 'conversation' : 'default' };
  }

  taskWorkspace(rawIdentity, cwd) {
    const allowWrite = this.allowWrite && rawIdentity?.allow_write !== false;
    if (!this.workspacePolicy) {
      const grant = localExecutionGrant({ workspaceRoot: this.workspaceRoot, cwd, write: allowWrite, source: 'bridge_config' });
      return { root: grant.project_root, cwd: grant.cwd, allowWrite: grant.write, grant };
    }
    const host = rawIdentity?.hostContext;
    const bound = this.workspacePolicy.authorize(host, cwd);
    // The host sandbox policy is the only write source. The local runtime flag
    // can narrow it, never widen it. The returned grant is what admission and
    // receipts record; authorizationNote is not part of this decision.
    const inherited = hostExecutionGrant(host, { projectRoot: bound.root, cwd: bound.cwd });
    const grant = narrowExecutionGrant(inherited, { write: allowWrite && inherited.write === true });
    return { ...bound, allowWrite: grant.write, grant };
  }

  snapshot() {
    const { revision, accounts, dsfs, schedules, tasks } = this.state;
    const all = values(tasks);
    const active = all.filter(task => LIVE.has(task.status));
    const byDsf = new Map(), byAccount = new Map(), loads = new Map();
    for (const task of all) {
      const list = byDsf.get(task.dsf_id) ?? [];
      list.push(task);
      byDsf.set(task.dsf_id, list);
      const accountId = task.account?.account_id;
      if (accountId) {
        const accountList = byAccount.get(accountId) ?? [];
        if (task.started_at) accountList.push(task);
        byAccount.set(accountId, accountList);
        if (LIVE.has(task.status)) loads.set(accountId, (loads.get(accountId) ?? 0) + 1);
      }
    }
    const usage = list => combineUsage(list.flatMap(task => task.usage ?? []), { incomplete: list.some(task => task.legacy_receipt) });
    const provider = this.providerSnapshot();
    const scopes = new Set([...Object.keys(schedules).filter(scope => scope !== 'runtime'), ...Object.keys(this.state.conversation_routes),
      ...Object.keys(this.state.coordinator_scopes)]);
    const conversations = new Map([...scopes].map(scope => [scope, []]));
    for (const dsf of values(dsfs)) {
      const scope = scheduleScope(dsf);
      if (!scope) continue;
      if (!conversations.has(scope)) conversations.set(scope, []);
      conversations.get(scope).push(dsfName(dsf, byDsf.get(dsf.id)).name);
    }
    for (const session of provider.sessions) {
      if (!conversations.has(session.schedule_scope)) conversations.set(session.schedule_scope, []);
      conversations.get(session.schedule_scope).push(session.name);
    }
    const combined = [...all, ...provider.tasks];
    const byBackend = new Map(CONVERSATION_BACKENDS.map(backend => [backend, []]));
    for (const task of combined) {
      const backend = task.backend ?? Backend.DSH;
      if (!byBackend.has(backend)) byBackend.set(backend, []);
      byBackend.get(backend).push(task);
    }
    const dsfRows = values(dsfs).map(dsf => {
      const tasks = byDsf.get(dsf.id) ?? [];
      const started = tasks.filter(task => task.started_at);
      const current = tasks.find(task => LIVE.has(task.status)) ?? tasks.find(task => PENDING.has(task.status));
      const key = dsfRetentionKey(dsf.id);
      const archive = sessionArchive(this.state, key, current ? null : terminalActivity(tasks, TERMINAL, dsf.last_activity_at));
      return { id: dsf.id, ...dsfName(dsf, tasks), state: archive ? 'archived' : current?.status ?? dsf.idle_state ?? 'idle',
        ...(archive ? { archive: { at: archive.archived_at, last_activity_at: archive.last_activity_at, key } } : {}),
        project_directory: dsf.workspace_root ?? this.originalWorkspace, working_directory: dsf.cwd ?? null,
        controller: dsf.controller, binding: dsf.binding, pending_binding: dsf.pending_binding,
        schedule_scope: scheduleScope(dsf),
        schedule_mode: current?.schedule_mode ?? this.effectiveMode(dsf.controller?.scope ?? dsf.scope),
        backend: dsf.backend ?? current?.backend ?? null, active_task_id: current?.id ?? null,
        ...(current && this.controls.get(current.id)?.quotaWait ? { waiting_for_quota:true } : {}),
        last_activity_at: dsf.last_activity_at ?? null, usage: usage(started), usage_report: reportDshUsage(started),
        tasks: tasks.slice(-8).reverse().map(task => ({ id: task.id, title: savedTaskTitle(task), status: task.status, backend: task.backend,
          binding: task.account, usage: usage(task.started_at ? [task] : []), schedule_mode: task.schedule_mode,
          error_code: task.error_code ?? null, quota_check: task.quota_check ?? null })) };
    });
    return { revision, preview: this.preview, capacity: null, ...countTasks(combined), studio_active_count:this.studio?.active()??0, dsf_active_count: active.length,
      provider_sessions: provider.sessions.filter(session => !session.archive), provider_receipt_errors: provider.unreadable_receipts, sol_coordinator: this.solReadiness,
      provider_usage: provider.channel_usage ?? [],
      archived_sessions: [...dsfRows, ...provider.sessions].filter(session => session.archive),
      default_execution:'current-chat', studio_jobs:this.studio?.snapshot?.()??[],delivery_reports:this.ledger?.list()??[],
      session_retention: { ...sessionRetentionSummary(this.state), last_check: this.retentionCheck },
      conversation_routes: [...conversations.keys()].map(scope => this.routeSummary(scope)), route_choices: this.routeChoices(),
      backend_activity: [...byBackend].map(([backend, tasks]) => ({ backend, ...countTasks(tasks) })),
      dsfs: dsfRows.filter(session => !session.archive),
      accounts: values(accounts).map(account => {
        const tasks = byAccount.get(account.id) ?? [];
        const sample = this.quota.get(account, account.credential_version);
        const saved = own(this.state.opencode_go_quotas ?? {}, account.id);
        const history = saved?.credential_version === account.credential_version ? saved : null;
        const quotaStatus = Object.hasOwn(this.state.blocked_pools ?? {}, account.pool_id) ? 'balance-blocked' : sample.status;
        const quotaUsageAt = sample.verified_at ?? history?.checked_at ?? null;
        return { id: account.id, name: account.name, provider: account.provider, pool_id: account.pool_id,
          credential_version: account.credential_version, max_parallel: account.max_parallel, active_count: loads.get(account.id) ?? 0,
          usage: sample.usage ?? history?.usage ?? null, quota_status: quotaStatus, quota_usage_at: quotaUsageAt,
          quota_usage_cached: Boolean(quotaUsageAt) && !(quotaStatus === 'ready' || (quotaStatus === 'rate-limited' && quotaUsageAt === sample.checked_at)),
          quota_checked_at: sample.checked_at, tokens: usage(tasks), usage_report: reportDshUsage(tasks) };
      }),
      schedules: [this.schedule(), ...[...conversations].map(([scope, names]) => ({ ...this.schedule(scope),
        ...(names.length ? { label: names[0], session_count: names.length } : {}) }))],
      antigravity_quotas: antigravityQuotaView(this.state.antigravity_quotas, this.clock()),
      antigravity_quota_status: this.antigravityQuotaStatus,
      ...(this.antigravityProgramStatus ? { antigravity_program: this.antigravityProgramStatus() } : {}),
      local_providers: this.providers?.configuredProviders?.() ?? [],
      capabilities: { account_management: this.managementReady, providers: this.managementReady ? [PROVIDER] : [],
        antigravity_quota_refresh: Boolean(this.readAntigravityQuota) }
    };
  }

  status(identity) {
    const snapshot = this.snapshot();
    const scope = identity?.scope ?? 'runtime';
    const result = { ...snapshot, schedule: this.schedule(scope) };
    if (!this.workspacePolicy) return result;
    return { ...result,
      studio_jobs:snapshot.studio_jobs.filter(v=>v.scope===scope),delivery_reports:snapshot.delivery_reports.filter(v=>v.scope===scope),
      dsfs: snapshot.dsfs.filter(item => item.schedule_scope === scope),
      provider_sessions: snapshot.provider_sessions.filter(item => item.schedule_scope === scope),
      archived_sessions: snapshot.archived_sessions.filter(item => item.schedule_scope === scope),
      conversation_routes: snapshot.conversation_routes.filter(item => item.scope === scope),
      schedules: snapshot.schedules.filter(item => item.scope === 'runtime' || item.scope === scope)
    };
  }

  _taskFor(identity, { taskId, idempotencyKey, dsfId } = {}) {
    const direct = taskId && own(this.state.tasks, checkId(taskId));
    const task = direct || (idempotencyKey && values(this.state.tasks).find(item => item.idempotency_key === idempotencyKey
      && (item.scope === identity.scope || (dsfId && item.dsf_id === dsfId))));
    if (!task || (idempotencyKey && task.idempotency_key !== idempotencyKey) || (dsfId && task.dsf_id !== dsfId)) {
      throw new RuntimeError('TASK_NOT_FOUND', 'No runtime task matches the original handle.', 404);
    }
    const dsf = own(this.state.dsfs, task.dsf_id);
    if (this.workspacePolicy && task.scope !== identity.scope && dsf.controller?.scope !== identity.scope) {
      throw new RuntimeError('TASK_NOT_FOUND', 'No runtime task matches the original handle.', 404);
    }
    if (task.scope !== identity.scope && dsf.scope !== identity.scope && dsf.controller?.scope !== identity.scope && dsfId !== dsf.id) {
      throw new RuntimeError('TASK_NOT_FOUND', 'Provide the original DSF and task handle to observe another scope.', 404);
    }
    return task;
  }

  _receipt(task) {
    const dsf = this.state.dsfs[task.dsf_id];
    const receipt = task.receipt ?? {};
    const { cwd, pid, runtime, instance_metadata_path, ...publicReceipt } = receipt;
    const status = task.status === 'unknown-live' ? 'unknown_after_disconnect' : task.status;
    const upstream = (task.inference_error_code ?? task.error_code) === 'OPENCODE_GO_UPSTREAM_HTTP' && task.upstream_http_status
      ? { upstream_http_status: task.upstream_http_status } : {};
    const quotaCheck = task.quota_check ? { quota_check: task.quota_check } : {};
    const stage = task.preflight_stage ? { preflight_stage: task.preflight_stage } : {};
    return { status, ...attemptReceipt(managedAttempt(task, this.state.tasks)), backend: task.backend, coordinator_mode: task.coordinator_mode ?? null,
      ...(task.tool_diagnostic?{tool_diagnostic:task.tool_diagnostic}:{}),
      ...(task.image_transport || task.image_paths ? {attachments:task.image_transport?.count??0,
        dispatched:task.image_transport?.accepted??false, image_transport:task.image_transport??null} : {}),
      ...(task.image_projection ? { image_projection: task.image_projection } : {}),
      ...(this.controls.get(task.id)?.quotaWait ? { quota_wait:this.controls.get(task.id).quotaWait } : {}),
      ...(task.quota_recovery ? { quota_recovery:task.quota_recovery } : {}),
      ...(task.history_projection ? { history_projection:task.history_projection } : {}),
      ...(task.last_inference_ms !== undefined ? { last_inference_ms:task.last_inference_ms } : {}),
      admission_state: task.status === 'not_accepted' ? 'not_accepted' : 'accepted',
      task_id: task.id, dsf_id: dsf.id, controller_epoch: dsf.controller?.epoch ?? null,
      admitted_controller_epoch: task.controller_epoch ?? null, binding: task.account,
      ...(task.schedule_mode === ScheduleMode.GEMINI_AT_PEAK ? { schedule_at_admission: {
        mode: task.schedule_mode, phase: task.schedule_phase ?? 'offpeak', timezone: task.schedule_timezone ?? null
      } } : {}),
      ...(task.session_reuse ? { session_reuse: task.session_reuse } : {}),
      ...(task.executor_settings && task.backend === 'dsh' ? { executor_settings: task.executor_settings, settings_ref: dsf.id } : {}),
      ...(task.dispatch_caller ? { dispatch_caller: task.dispatch_caller } : {}),
      ...upstream, ...quotaCheck, ...stage, error_code: task.error_code ?? null,
      receipt: { ...publicReceipt, ...upstream, ...quotaCheck, status, backend: task.backend, task_id: task.id,
        session_id: dsf.id, usage: combineUsage(task.usage ?? []), ...(task.error_code ? { error_code: task.error_code } : {}) } };
  }

  _autoReuseCandidate(identity, grant, task, scope, settings) {
    const now = this.clock();
    const byDsf = new Map(), live = [];
    for (const row of values(this.state.tasks)) {
      if (!byDsf.has(row.dsf_id)) byDsf.set(row.dsf_id, []);
      byDsf.get(row.dsf_id).push(row);
      if (LIVE.has(row.status)) live.push(row);
    }
    const choices = [];
    for (const dsf of values(this.state.dsfs)) {
      if (this._autoReusable(identity, grant, task, scope, settings, dsf, byDsf.get(dsf.id) ?? [], live, now)) choices.push(dsf);
    }
    choices.sort((a, b) => (Date.parse(b.last_activity_at ?? '') || 0) - (Date.parse(a.last_activity_at ?? '') || 0)
      || a.id.localeCompare(b.id));
    return choices[0] ?? null;
  }

  _autoReusable(identity, grant, task, scope, settings, dsf, tasks, live, now) {
    if (dsf.scope !== identity.scope || !sameController(dsf.controller, identity)) return false;
    if (dsf.scope_known === false || dsf.import_blocked || dsf.legacy_session_id || dsf.pending_binding || dsf.retention_rebind_required) return false;
    if (dsf.idle_state !== 'idle' || dsf.backend !== 'dsh' || dsf.auto_reuse_invalidated) return false;
    if (dsf.cwd !== task.cwd || (dsf.workspace_root ?? this.originalWorkspace) !== grant.root || dsf.permission_mode !== task.permission_mode) return false;
    if (dsf.auto_reuse_scope !== undefined) {
      if (dsf.auto_reuse_scope !== scope) return false;
    } else {
      // Older managed read-only receipts retained capability. Admission never allowed writes or commands in that tier.
      if (task.permission_mode !== 'read-only' || tasks.some(row => row.legacy_receipt || row.capability !== task.capability)) return false;
    }
    if (!dsf.executor_settings || !sameSettings(dsf.executor_settings, settings)) return false;
    if (!dsf.binding) return false;
    const account = own(this.state.accounts, dsf.binding.account_id);
    if (!account || account.credential_version !== dsf.binding.version || account.pool_id !== dsf.binding.pool_id
      || account.extra_usage_disabled !== true || own(this.state.blocked_pools ?? {}, account.pool_id)) return false;
    if (needsSessionRebind(this.state, dsf) || !this._candidate(task, dsf, live)) return false;
    try { if (this.backendFor(task, dsf) !== 'dsh') return false; } catch { return false; }
    if (!tasks.length || tasks.some(row => !TERMINAL.has(row.status) || this.controls.has(row.id) || row.scope !== identity.scope ||
      row.coordinator_mode !== identity.source || row.controller_epoch !== dsf.controller.epoch || row.cwd !== dsf.cwd ||
      row.permission_mode !== dsf.permission_mode || (row.started_at && !sameBinding(dsf.binding, row.account)))) return false;
    const latest = tasks.find(row => row.id === dsf.checkpoint?.task_id);
    if (!latest || declaredInability(latest) || tasks.some(row => taskTime(row) > taskTime(latest) || row.run_epoch > latest.run_epoch) ||
      latest.status !== 'completed' || latest.backend !== 'dsh' || latest.error_code
      || latest.receipt?.error_code || latest.receipt?.status !== 'completed') return false;
    const session = latest.receipt?.session_id;
    if (typeof session !== 'string' || !session || dsf.harness_session_id !== session
      || dsf.checkpoint.session_id !== session || !Number.isSafeInteger(latest.run_epoch)
      || dsf.checkpoint.run_epoch !== latest.run_epoch || dsf.run_epoch !== latest.run_epoch) return false;
    const activity = terminalActivity(tasks, TERMINAL, dsf.last_activity_at);
    if (activity === null || activity > now || now - activity >= AUTO_REUSE_ACTIVITY_MS) return false;
    if (sessionArchive(this.state, dsfRetentionKey(dsf.id), activity)) return false;
    const ordered = [...tasks].sort((a, b) => taskTime(a) - taskTime(b) || (a.run_epoch ?? 0) - (b.run_epoch ?? 0));
    let lastInput = null, measured = -1;
    for (let index = ordered.length - 1; index >= 0; index--) {
      const input = lastValidInput(ordered[index]);
      if (input !== null) { lastInput = input; measured = index; break; }
    }
    if (lastInput !== null && lastInput > AUTO_REUSE_INPUT_TOKEN_LIMIT) return false;
    const missing = lastInput === null ? ordered.length : ordered.length - measured - 1;
    return missing <= AUTO_REUSE_MISSING_USAGE_LIMIT;
  }

  submit(rawIdentity, args, frozenSchedule, frozenPath, coordinatedCaller, acceptedSettings) {
    if (this.closing) throw conflict('RUNTIME_STOPPING', 'The runtime is stopping.');
    const identity = cleanIdentity(rawIdentity);
    const { dsfId, controllerEpoch, sessionId, newSession, requestedBackend, coordinatorMode, title: suppliedTitle,
      model, reasoningEffort, settingsRef, scheduleMode, acceptAntigravityUsage, ...input } = args;
    if (newSession !== undefined && typeof newSession !== 'boolean') {
      throw new RuntimeError('SESSION_SELECTION_INVALID', 'newSession must be a boolean.', 400);
    }
    const selection = { model, reasoningEffort, settingsRef };
    const explicit = Object.values(selection).some(value => value !== undefined);
    const choice = frozenPath ?? this.taskPath(identity,pathFields(input),requestedBackend??'dsh');
    for (const key of Object.keys(PATH_PROPERTIES)) delete input[key];
    if (requestedBackend === 'workbuddy-dsf' && pinsDsfModel(model)) {
      throw new RuntimeError('BACKEND_INVALID', 'The requested OpenCode Go model belongs to the DSH backend.', 400);
    }
    if (requestedBackend !== undefined && !['dsh', 'workbuddy-dsf'].includes(requestedBackend)) {
      throw new RuntimeError('BACKEND_INVALID', 'This managed executor route is unavailable.');
    }
    if (input.workBuddyContinuationKey !== undefined) throw conflict('CONTINUATION_UNAVAILABLE', 'Use the stable managed WorkBuddy DSF identifier and controller epoch.');
    const id = dsfId ?? sessionId;
    let imagePaths;
    if (Object.hasOwn(input,'imageAttachments') || Object.hasOwn(input,'acceptImageAttachments')) {
      const target=id && own(this.state.dsfs,id);
      if(requestedBackend!=='dsh' && !(target?.backend==='dsh' && target.scope===identity.scope))
        throw conflict('PROVIDER_IMAGE_SCOPE_UNSUPPORTED','Select the OpenCode Go executor explicitly.');
      imagePaths=dsfAttachmentPaths(input);
      delete input.imageAttachments;
      delete input.acceptImageAttachments;
    }
    const selectedMode = frozenSchedule ?? scheduleMode ?? (requestedBackend==='dsh' && !id ? 1 : this.effectiveMode(identity.scope));
    if (acceptAntigravityUsage !== undefined && typeof acceptAntigravityUsage !== 'boolean') {
      throw providerError('PROVIDER_INVALID_PARAMS', 'acceptAntigravityUsage must be a boolean.');
    }
    const prior = values(this.state.tasks).find(task => task.scope === identity.scope && task.idempotency_key === input.idempotencyKey);
    const previousProvider = !prior && this.recordedProvider(identity.scope, input.idempotencyKey);
    if (scheduleMode !== undefined && !prior && !previousProvider) this.assertScheduleSelectable(scheduleMode);
    const admissionTime = this.clock();
    const schedule = previousProvider?.schedule_at_admission
      ?? (!prior && !requestedBackend && !pinsDsfModel(model) && !id && controllerEpoch === undefined && frozenSchedule === undefined
        ? this.peakGeminiSchedule(selectedMode, admissionTime) : null);
    if (schedule && (!requestedBackend && !id && controllerEpoch === undefined)) {
      const providerChoice = previousProvider?.dispatch_path && !Object.keys(pathFields(args)).length
        ? dispatchPath(previousProvider.dispatch_path) : choice;
      if (!previousProvider) this.assertNativeSource(identity, input.idempotencyKey, providerChoice, coordinatorMode);
      const request = { ...input, ...selection, title: suppliedTitle, newSession, acceptAntigravityUsage, backend: 'gemini', dispatchPath: providerChoice };
      this.assertScheduledGemini(request, providerChoice, Boolean(previousProvider));
      const caller = coordinatedCaller ?? (rawIdentity.hostContext ? authorizeDispatchCaller(providerChoice, rawIdentity.hostContext) : null);
      return this.startProvider(rawIdentity, request, caller, undefined, identity.source, schedule);
    }
    if (!prior && acceptAntigravityUsage !== undefined && selectedMode !== ScheduleMode.GEMINI_AT_PEAK) {
      throw providerError('PROVIDER_INVALID_PARAMS', 'Pass Antigravity consent only for an Antigravity task or mode 4.');
    }
    const grant = this.taskWorkspace(rawIdentity, input.cwd);
    let dsf = id && (own(this.state.dsfs, id) ?? values(this.state.dsfs).find(item => item.scope === identity.scope &&
      (item.harness_session_id === id || item.legacy_session_id === id)));
    const previousMode = dsf?.scope === identity.scope ? dsf.permission_mode : undefined;
    const prepared = preparePoolTask({ workspaceRoot: grant.root, allowWrite: grant.allowWrite, executionGrant: grant.grant, previousMode },
      { ...input, cwd: grant.cwd }, identity.scope);
    if (redact(prepared.task.prompt) !== prepared.task.prompt || redact(prepared.task.idempotencyKey) !== prepared.task.idempotencyKey) {
      throw new RuntimeError('TASK_SECRET', 'Remove a probable credential from the task before submitting.');
    }
    if (newSession === true && (dsfId !== undefined || sessionId !== undefined || controllerEpoch !== undefined)) {
      throw conflict('SESSION_SELECTION_CONFLICT', 'newSession cannot be combined with an explicit DSF or session identifier.');
    }
    const requestHash = digest([id ?? null, requestedBackend ?? prior?.requested_backend ?? null, prepared.requestHash, ...(imagePaths?[{imagePaths}]:[]), ...(explicit ? [selection] : []),
      ...(newSession === true ? [{ newSession: true }] : [])]);
    if (prior) {
      if (prior.request_hash !== requestHash) throw conflict('TASK_KEY_CONFLICT', 'This task key belongs to a different request.');
      return { ...this._receipt(prior), replayed: true };
    }
    this.assertNativeSource(identity, prepared.key, choice, coordinatorMode, Boolean(id));
    assertAgentAllowed(choice, requestedBackend ?? 'dsh');
    const title = taskTitle(suppliedTitle, prepared.task.prompt);
    const caller = coordinatedCaller ?? (rawIdentity.hostContext ? authorizeDispatchCaller(choice, rawIdentity.hostContext) : null);
    this.assertAvailableKey(identity.scope, prepared.key, 'dsh');
    let reused = false;
    if (id) {
      if (!dsf) throw new RuntimeError('DSF_NOT_FOUND', 'Use an original DSF or migrated session identifier.', 404);
      requireController(dsf, identity, controllerEpoch);
      if (dsf.permission_mode === 'read-only' && prepared.task.permissionMode !== 'read-only') throw conflict('PERMISSION_CHANGED', 'This DSF was approved read-only.');
      if (dsf.cwd !== prepared.task.cwd) throw conflict('WORKSPACE_CHANGED', 'Continue this DSF from its original project directory.');
      if (this.workspacePolicy && (dsf.workspace_root ?? this.originalWorkspace) !== grant.root) {
        throw conflict('WORKSPACE_CHANGED', 'Continue this DSF in its original trusted project.');
      }
      if (dsf.backend === 'hy4') throw conflict('CONTINUATION_UNAVAILABLE', 'This HY4 route has no managed continuation contract.');
      const active = values(this.state.tasks).find(task => task.dsf_id === dsf.id && (LIVE.has(task.status) || PENDING.has(task.status)));
      if (active) throw conflict('DSF_BUSY', 'This DSF has active or queued work. Observe or cancel that task first.');
      if (needsSessionRebind(this.state, dsf)) {
        throw conflict('ARCHIVE_BINDING_CHANGED', 'The saved account binding changed. Restore the session and select an approved account before continuing.');
      }
    } else {
      dsf = { id: randomUUID(), scope: identity.scope, cwd: prepared.task.cwd, permission_mode: prepared.task.permissionMode, binding: null, pending_binding: null,
        controller: { ...identity, epoch: 1 }, run_epoch: 0, binding_epoch: 0, checkpoint: null,
        ...(this.workspacePolicy ? { workspace_root: grant.root } : {}) };
      dsf.name = title ?? defaultDsfName(dsf.id);
      dsf.name_source = title ? 'task' : 'default';
    }
    const previousSchedule = id && selectedMode === ScheduleMode.GEMINI_AT_PEAK
      ? values(this.state.tasks).findLast(task => task.dsf_id === dsf.id)?.schedule_mode : undefined;
    const mode = previousSchedule ?? selectedMode;
    const window = mode === ScheduleMode.GEMINI_AT_PEAK ? schedulePolicySnapshot(this.calendar, mode, admissionTime) : null;
    const task = { id: randomUUID(), dsf_id: dsf.id, scope: identity.scope, request_hash: requestHash,
      ...(id ? continuationAttempt(managedAttempt(own(this.state.tasks, dsf.checkpoint?.task_id), this.state.tasks)) : {}),
      idempotency_key: prepared.key, input: prepared.task, ...(imagePaths?{image_paths:imagePaths}:{}), capability: prepared.options.taskCapability, status: 'queued', coordinator_mode: identity.source,
      ...(title ? { title } : {}),
      backend: dsf.backend ?? null, requested_backend: requestedBackend ?? null, controller_epoch: dsf.controller.epoch,
      ...(pinsDsfModel(model) ? { pinned_model: DEFAULT_SETTINGS.dsh.model } : {}),
      cwd: dsf.cwd, permission_mode: prepared.task.permissionMode, account: null,
      ...(this.workspacePolicy ? { workspace_root: grant.root } : {}),
      ...(caller ? { dispatch_caller: caller } : {}),
      schedule_mode: mode, dispatch_path: choice, accepted_at: dates(admissionTime), started_at: null, usage: [],
      ...(window ? { schedule_phase: window.phase, schedule_timezone: window.timezone } : {}) };
    task.backend = this.backendFor(task, dsf, admissionTime);
    if(imagePaths && task.backend!=='dsh')throw conflict('PROVIDER_IMAGE_SCOPE_UNSUPPORTED','Attachments cannot change provider.');
    if (!id && task.backend === 'dsh') {
      const scope = autoReuseScope(prepared.task, prepared.options.taskCapability, grant.root);
      if (newSession === true) {
        dsf.auto_reuse_scope = scope;
        delete dsf.auto_reuse_invalidated;
        task.session_reuse = { mode: 'new', reused: false, reason: 'new_session_requested' };
      } else {
        const settings = this.workerSettings(identity.scope, 'dsh', selection, undefined, acceptedSettings);
        const candidate = this._autoReuseCandidate(identity, grant, task, scope, settings);
        if (candidate) {
          dsf = { ...candidate, auto_reuse_scope: scope };
          reused = true;
          task.dsf_id = dsf.id;
          task.controller_epoch = dsf.controller.epoch;
          task.cwd = dsf.cwd;
          task.backend = this.backendFor(task, dsf, admissionTime);
    if(imagePaths && task.backend!=='dsh')throw conflict('PROVIDER_IMAGE_SCOPE_UNSUPPORTED','Attachments cannot change provider.');
          task.session_reuse = { mode: 'automatic', reused: true, reason: 'matching_idle_dsf' };
        } else {
          dsf.auto_reuse_scope = scope;
          delete dsf.auto_reuse_invalidated;
          task.session_reuse = { mode: 'automatic', reused: false, reason: 'no_idle_match' };
        }
      }
    } else if (!id) {
      task.session_reuse = newSession === true
        ? { mode: 'new', reused: false, reason: 'new_session_requested' }
        : { mode: 'automatic', reused: false, reason: 'route_not_dsh' };
    } else {
      task.session_reuse = { mode: 'explicit', reused: true, reason: 'explicit_continuation' };
    }
    if (task.backend === 'dsh') {
      const frozen = reused ? dsf.executor_settings : id ? dsf.executor_settings ?? DEFAULT_SETTINGS.dsh : undefined;
      task.executor_settings = this.workerSettings(identity.scope, 'dsh', selection, frozen, acceptedSettings);
      dsf = { ...dsf, executor_settings: task.executor_settings };
    } else if (explicit) throw settingsError('SETTINGS_BACKEND_INVALID', 'This scheduled backend cannot accept DSH model settings.');
    const continuationScope = id ? autoReuseScope(prepared.task, prepared.options.taskCapability, grant.root) : null;
    this.commit(next => {
      const existing = next.dsfs[dsf.id];
      const record = { ...dsf };
      if (id && existing?.auto_reuse_scope && existing.auto_reuse_scope !== continuationScope) record.auto_reuse_invalidated = true;
      next.dsfs[dsf.id] = record;
      if (!reused) restoreExecutionSession(next, dsfRetentionKey(dsf.id), this.clock(), 'continuation');
      next.tasks[task.id] = task;
    });
    if (this.workspacePolicy) this.pollQuota(); else this.pump();
    return this._receipt(this.state.tasks[task.id]);
  }

  // Model-free admission preflight for the central MCP/CLI. It uses the same
  // verified host grant, project directory, capability and provider-shape
  // checks as submit, but creates no task, receipt, reservation or child.
  preflight(rawIdentity, input = {}) {
    const identity = cleanIdentity(rawIdentity);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new RuntimeError('TASK_INVALID_PARAMS', 'Preflight input must be an object.');
    if (typeof input.cwd !== 'string') throw new RuntimeError('TASK_CWD_REQUIRED', 'cwd is required for the execution preflight.');
    const route = this.taskRoute(rawIdentity, {
      backend: input.backend, purpose: input.purpose, ...pathFields(input)
    });
    const plan = resolveDispatch({ source: identity.source, ...route.dispatch_path, purpose: input.purpose, backend: route.backend ?? undefined });
    let backend = plan.executor?.backend;
    if(!route.backend)return {ok:true,...localExecution(input.purpose)};
    if (route.dispatch_path.stopAt !== 'executor') throw conflict('DISPATCH_PATH_AGENT_DENIED', 'This path terminates before an executor.');
    this.assertNativeSource(identity, undefined, route.dispatch_path, input.coordinatorMode);
    if (rawIdentity.hostContext) authorizeDispatchCaller(route.dispatch_path, rawIdentity.hostContext);
    const mode = input.scheduleMode ?? (backend===Backend.DSH ? 1 : this.effectiveMode(identity.scope));
    const at = this.clock();
    if (input.scheduleMode !== undefined) {
      if (LOCAL_PROVIDERS.includes(backend)) throw conflict('SCHEDULE_UNAVAILABLE', 'A per-task schedule applies to the managed DSH entry.');
      this.assertScheduleSelectable(mode);
    }
    let scheduleAtAdmission = null;
    if (backend === Backend.DSH && !pinsDsfModel(input.model) && mode === ScheduleMode.GEMINI_AT_PEAK) {
      const peak = this.peakGeminiSchedule(mode, at);
      if (peak) {
        this.assertScheduledGemini(input, route.dispatch_path);
        backend = Backend.GEMINI;
        scheduleAtAdmission = peak;
      }
    }
    assertAgentAllowed(route.dispatch_path, backend);
    const grant = this.taskWorkspace(rawIdentity, input.cwd);
    if (plan.executor?.transport==='agy-acp-generate-image') {
      if (!this.images?.preflight) throw conflict('PROVIDER_IMAGE_PROFILE_UNVERIFIED','The dedicated Google generator is not installed.');
      return {...this.images.preflight(rawIdentity,input,grant),backend_source:route.source,schedule_at_admission:null,
        host_grant:{source:grant.grant.source,workspace_write:grant.grant.write,note_authority:grant.grant.note_authority}};
    }
    const configured = this.providers?.config?.[backend] ?? null;
    let capability, permissionMode;
    let configuredModel, configuredSettings;
    if (LOCAL_PROVIDERS.includes(backend)) {
      if ((input.settingsRef !== undefined || input.reasoningEffort !== undefined) && !(backend === Backend.GEMINI && this.usesGeminiSettings())) {
        throw settingsError('SETTINGS_BACKEND_INVALID', 'Select a managed DSH or Gemini worker to use these settings.');
      }
      ({ permissionMode, capability } = providerPermissions({ ...input, backend }, configured, grant.allowWrite));
      if (backend === Backend.GEMINI && this.usesGeminiSettings()) configuredSettings = this.workerSettings(identity.scope, 'gemini', input);
      const model = configuredSettings?.model ?? input.model;
      const checked = normalizeProviderTask({ backend, cwd: grant.cwd, prompt: 'preflight', idempotencyKey: 'preflight',
        permissionMode, capability, model, writes: input.writes, writeScopes: input.writeScopes, commands: input.commands,
        timeoutMs: input.timeoutMs, acceptAntigravityUsage: input.acceptAntigravityUsage }, grant.root);
      configuredModel = validateProviderAdmission(checked, configured, grant.allowWrite);
    }
    let scheduledBackend;
    if (backend === Backend.DSH || backend === Backend.WORKBUDDY_DSF) {
      if (input.acceptAntigravityUsage !== undefined && (mode !== ScheduleMode.GEMINI_AT_PEAK || backend !== Backend.DSH
        || typeof input.acceptAntigravityUsage !== 'boolean')) {
        throw providerError('PROVIDER_INVALID_PARAMS', 'Pass Antigravity consent only for an Antigravity task or mode 4.');
      }
      const prepared = preparePoolTask({ workspaceRoot: grant.root, allowWrite: grant.allowWrite, executionGrant: grant.grant },
        { prompt: 'preflight', idempotencyKey: 'preflight', cwd: grant.cwd, timeoutMs: input.timeoutMs,
          permissionMode: input.permissionMode, capability: input.capability, writes: input.writes, writeScopes: input.writeScopes,
          commands: input.commands, authorizationNote: input.authorizationNote }, identity.scope);
      capability = prepared.options.taskCapability;
      permissionMode = prepared.task.permissionMode;
      if (backend === Backend.WORKBUDDY_DSF && pinsDsfModel(input.model)) throw conflict('BACKEND_INVALID', 'The requested OpenCode Go model belongs to the DSH backend.');
      scheduledBackend = this.backendFor({ schedule_mode: mode, pinned_model: input.model, input: prepared.task, capability,
        requested_backend: backend === Backend.WORKBUDDY_DSF ? backend : undefined, dispatch_path: route.dispatch_path }, {}, at);
      if (scheduledBackend === Backend.DSH) {
        configuredSettings = this.workerSettings(identity.scope, 'dsh', input);
        configuredModel = configuredSettings.model;
      } else if ([input.model, input.reasoningEffort, input.settingsRef].some(value => value !== undefined)) {
        throw settingsError('SETTINGS_BACKEND_INVALID', 'This scheduled backend cannot accept DSH model settings.');
      }
    }
    const result = preflightExecution({
      grant: grant.grant, providerConfig: configured, backend, purpose: input.purpose ?? 'general',
      permissionMode, capability,
      writes: input.writes, writeScopes: input.writeScopes, commands: input.commands,
      authorizationNote: input.authorizationNote
    });
    return {
      ...result,
      ...(configuredModel ? { configured_model: configuredModel } : {}),
      ...(forwardsTextModel(backend, configured) ? { model_availability: 'not_checked' } : {}),
      ...(configuredSettings ? { reasoning_effort: configuredSettings.reasoning_effort } : {}),
      backend_source: route.source,
      ...(scheduledBackend ? { scheduled_backend: scheduledBackend } : {}),
      schedule_at_admission: scheduleAtAdmission,
      host_grant: {
        source: grant.grant.source,
        workspace_write: grant.grant.write,
        note_authority: grant.grant.note_authority
      }
    };
  }

  assertAvailableKey(scope, key, backend) {
    if (this.images?.owns(scope,key)) throw conflict('TASK_KEY_CONFLICT','This key belongs to an image review. Query the original task.');
    if (backend !== 'dsh' && values(this.state.tasks).some(task => task.scope === scope && task.idempotency_key === key)) {
      throw conflict('TASK_KEY_CONFLICT', 'This task key already belongs to the DSH pool.');
    }
    if (!this.providers || backend !== 'dsh') return;
    try {
      if (this.providers.get(scope, { idempotencyKey: key })) throw conflict('TASK_KEY_CONFLICT', 'This task key already belongs to a local provider.');
    } catch (error) { if (error.code !== 'PROVIDER_TASK_NOT_FOUND') throw error; }
  }

  provider(rawIdentity, { action, input }, signal) {
    const identity = cleanIdentity(rawIdentity);
    if (!this.providers) throw new RuntimeError('PROVIDER_TASK_NOT_FOUND', 'No local provider task is registered in this root.', 404);
    const { dsfId, controllerEpoch, coordinatorMode, ...request } = input;
    if (action === 'get') return this.providers.get(identity.scope, request);
    if (action === 'wait') return this.providers.wait(identity.scope, request, signal);
    if (action === 'cancel') return this.providers.cancel(identity.scope, request);
    if (action !== 'start' || !LOCAL_PROVIDERS.includes(request.backend) || dsfId !== undefined || controllerEpoch !== undefined) {
      throw conflict('PROVIDER_REQUEST_INVALID', 'Use an explicit local provider and its own session ID.');
    }
    if (this.closing) throw conflict('RUNTIME_STOPPING', 'The runtime is stopping.');
    if (rawIdentity.allow_write === false && request.permissionMode === 'workspace-write' && !textReplyOnly(request)) {
      throw conflict('PERMISSION_CHANGED', 'This verified host is read-only.');
    }
    const route = this.taskRoute(identity, { backend: request.backend, idempotencyKey: request.idempotencyKey, ...pathFields(request) });
    const choice = route.dispatch_path;
    if (!this.recordedProvider(identity.scope, request.idempotencyKey)) this.assertNativeSource(identity, request.idempotencyKey, choice, coordinatorMode);
    assertAgentAllowed(choice, request.backend);
    const caller = authorizeDispatchCaller(choice, rawIdentity.hostContext);
    for (const key of Object.keys(PATH_PROPERTIES)) delete request[key];
    return this.startProvider(rawIdentity, { ...request, dispatchPath: choice }, caller);
  }

  usesGeminiSettings() {
    const config = this.providers?.configuredProviders?.().find(row => row.backend === 'gemini');
    return Boolean(config && (config.model_selection === 'provider' || !config.configured_model || GEMINI_CATALOG.includes(config.configured_model)));
  }

  peakGeminiSchedule(mode, admissionTime = this.clock()) {
    if (mode !== ScheduleMode.GEMINI_AT_PEAK) return null;
    if (!this.calendar) throw conflict('SCHEDULE_UNAVAILABLE', 'Mode 4 requires a configured peak calendar.');
    const window = managedScheduleSnapshot(this.calendar, mode, admissionTime);
    return window.phase === 'peak' ? { mode, phase: window.phase, timezone: window.timezone } : null;
  }

  assertScheduledGemini(request, choice, replay = false) {
    assertAgentAllowed(choice, 'gemini');
    if (!textReplyOnly(request) || ![undefined, 'read-only', 'workspace-write'].includes(request.permissionMode)
      || request.imageAttachments !== undefined || request.acceptImageAttachments !== undefined) {
      throw providerError('PROVIDER_SCOPE_UNSUPPORTED', 'Mode 4 peak work requires a read-only, text-only task using supplied text. Submit workspace or tool work during an eligible DSF window.');
    }
    if (request.acceptAntigravityUsage !== true) {
      throw providerError('PROVIDER_BILLING_CONSENT_REQUIRED', 'For this new mode 4 peak task, the authorized coordinator must approve sharing its text and pass acceptAntigravityUsage:true.');
    }
    if (!replay && this.providers?.scheduledGeminiAvailable?.() !== true) {
      throw providerError('PROVIDER_NOT_CONFIGURED', 'Mode 4 peak work requires the configured Gemini strict text profile. Check the local Gemini readiness or submit during an eligible DSF window.');
    }
  }

  startProvider(rawIdentity, request, caller, acceptedSettings, coordinationSource = rawIdentity.source, scheduleAtAdmission) {
    const identity = cleanIdentity(rawIdentity);
    const grant = this.taskWorkspace(rawIdentity, request.cwd);
    if (request.permissionMode === 'workspace-write' && !grant.allowWrite && !textReplyOnly(request)) {
      throw conflict('PERMISSION_CHANGED', 'This verified host is read-only.');
    }
    this.assertAvailableKey(identity.scope, request.idempotencyKey, request.backend);
    const options = { workspaceRoot: grant.root, allowWrite: grant.allowWrite,
      ...(this.workspacePolicy && usesAntigravity(request.backend) ? { textWorkspace: this.workspaceRoot } : {}),
      ...(this.workspacePolicy ? { checkWorkspaceGrant: task => executionScope(grant.grant, task, this.providers.config?.[task.backend]), hostWriteRules: workspaceHookRules(grant.grant) } : {}) };
    if (scheduleAtAdmission) options.scheduleAtAdmission = scheduleAtAdmission;
    if (rawIdentity.hostContext && ['subscription', 'api'].includes(coordinationSource)) {
      options.sessionReuse = { source: coordinationSource, controllerSessionId: identity.session_id, workspaceRoot: grant.root,
        isArchived: key => Boolean(sessionArchive(this.state, key)), accountKeyForLaunch: this.providerAccountKey };
    }
    if (request.backend === 'gemini' && this.usesGeminiSettings()) {
      options.resolveWorkerSettings = (selection, previousModel) => {
        const frozen = previousModel ? resolveSettings('gemini', { model: previousModel }) : undefined;
        return this.workerSettings(identity.scope, 'gemini', selection, frozen, acceptedSettings);
      };
    }
    return this.providers.start(identity.scope, { ...request, cwd: grant.cwd }, caller, options);
  }

  assertContinuation(rawIdentity, dsfId, controllerEpoch, cwd, permissionMode) {
    const identity = cleanIdentity(rawIdentity);
    const dsf = own(this.state.dsfs, checkId(dsfId));
    if (!dsf) throw new RuntimeError('DSF_NOT_FOUND', 'DSF is unavailable.', 404);
    requireController(dsf, identity, controllerEpoch);
    if (needsSessionRebind(this.state, dsf)) {
      throw conflict('ARCHIVE_BINDING_CHANGED', 'The saved account binding changed. Restore the session and select an approved account before continuing.');
    }
    if (values(this.state.tasks).some(task => task.dsf_id === dsfId && (LIVE.has(task.status) || PENDING.has(task.status)))) {
      throw conflict('DSF_BUSY', 'This DSF has work in progress. Observe or cancel that task before continuing.');
    }
    if (dsf.cwd !== cwd || (dsf.permission_mode === 'read-only' && permissionMode !== 'read-only')) {
      throw conflict('PERMISSION_CHANGED', 'Continue this DSF within its original approved project and permissions.');
    }
    return dsf;
  }

  backendFor(task, dsf, time = this.clock()) {
    if (task.requested_backend === 'workbuddy-dsf') {
      if (task.dispatch_path) assertAgentAllowed(task.dispatch_path, 'workbuddy-dsf');
      if (!this.routes.workbuddy || (dsf.backend && dsf.backend !== 'workbuddy-dsf')) throw conflict('WORKBUDDY_NOT_CONFIGURED', 'The selected WorkBuddy DSF route is unavailable for this DSF.');
      return 'workbuddy-dsf';
    }
    const mode = task.schedule_mode;
    if (mode !== 1 && !this.calendar) throw conflict('SCHEDULE_UNAVAILABLE', 'This schedule requires a configured calendar.');
    const window = schedulePolicySnapshot(this.calendar, mode, time);
    const gate = !window.accept_new_tasks || (window.enabled && window.reject_if_budget_exceeds_window
      && time + task.input.timeoutMs + 60000 >= Date.parse(window.hard_stop_at));
    if (task.requested_backend === 'dsh' || pinsDsfModel(task.pinned_model)) {
      if ((dsf.backend && dsf.backend !== 'dsh') || gate ||
          (window.phase === 'peak' && [2, 4].includes(mode))) {
        throw new PreAdmissionRejection(AdmissionCode.SCHEDULE_GATE,
          'The configured calendar or original session blocks the requested OpenCode Go DSF model.', { allowFallback: false });
      }
      return 'dsh';
    }
    if (mode === 2 && window.phase === 'peak' && (!dsf.backend || dsf.backend === 'workbuddy-dsf')) {
      if (task.dispatch_path) assertAgentAllowed(task.dispatch_path, 'workbuddy-dsf');
      if (!this.routes.workbuddy) throw conflict('WORKBUDDY_NOT_CONFIGURED', 'The WorkBuddy DSF peak adapter is unavailable.');
      return 'workbuddy-dsf';
    }
    if (dsf.backend === 'workbuddy-dsf') throw conflict('SCHEDULE_GATE', 'Continue this WorkBuddy DSF at peak in mode 2.');
    if (!gate) return 'dsh';
    if (mode === 3 && !dsf.backend && this.routes.hy4 && ['text-only', 'workspace-read', 'workspace-write'].includes(task.capability)) {
      if (task.dispatch_path) assertAgentAllowed(task.dispatch_path, 'hy4');
      return 'hy4';
    }
    throw new PreAdmissionRejection(AdmissionCode.SCHEDULE_GATE, 'The configured calendar blocks this DSF request.', { allowFallback: false });
  }

  get(identity, query) { return this._receipt(this._taskFor(cleanIdentity(identity), query)); }

  async wait(identity, query, waitMs = WAIT_MS.default, signal) {
    validateWaitMs(waitMs);
    const limit = Date.now() + waitMs;
    let current = this.get(identity, query);
    while (!TERMINAL.has(current.status) && current.status !== 'unknown_after_disconnect' && !signal?.aborted) {
      const left = limit - Date.now();
      if (left <= 0) break;
      await new Promise(resolve => {
        const done = () => { clearTimeout(timer); this.off('change', done); signal?.removeEventListener('abort', done); resolve(); };
        const timer = setTimeout(done, left);
        this.once('change', done);
        signal?.addEventListener('abort', done, { once: true });
      });
      current = this.get(identity, query);
    }
    return current;
  }

  async cancel(rawIdentity, query) {
    const identity = cleanIdentity(rawIdentity);
    const task = this._taskFor(identity, query);
    const dsf = this.state.dsfs[task.dsf_id];
    requireController(dsf, identity, query.controllerEpoch);
    if (PENDING.has(task.status)) this.finish(task.id, null, { status: 'cancelled' });
    else if (LIVE.has(task.status) && this.controls.has(task.id)) {
      this.commit(next => { next.tasks[task.id].status = 'stopping'; });
      this.controls.get(task.id).abort.abort('cancelled');
    }
    return this._receipt(this.state.tasks[task.id]);
  }

  transfer(rawIdentity, { dsfId, controllerEpoch, target, commandId }, userTakeover = false) {
    const actor = cleanIdentity(rawIdentity), replacement = cleanIdentity(target);
    checkId(commandId);
    const dsf = own(this.state.dsfs, checkId(dsfId));
    if (!dsf) throw new RuntimeError('DSF_NOT_FOUND', 'DSF is unavailable.', 404);
    const fingerprint = digest([dsfId, controllerEpoch, userTakeover ? 'user' : actor, replacement]);
    const prior = own(this.state.commands, commandId);
    if (prior) {
      if (prior.hash !== fingerprint) throw conflict('COMMAND_CONFLICT', 'This command identifier belongs to a different operation.');
      return prior.result;
    }
    if (dsf.controller) requireController(dsf, actor, controllerEpoch);
    else if ((dsf.scope_known !== false && actor.scope !== dsf.scope) || controllerEpoch !== 0) throw conflict('CONTROLLER_CHANGED', 'Claim the import through its original scope.');
    if (this.workspacePolicy && this.taskWorkspace(target, dsf.cwd).root !== (dsf.workspace_root ?? this.originalWorkspace)) {
      throw conflict('WORKSPACE_CHANGED', 'Transfer is limited to another verified conversation in the original project.');
    }
    const active = values(this.state.tasks).find(task => task.dsf_id === dsf.id && (LIVE.has(task.status) || PENDING.has(task.status)));
    const result = { dsf_id: dsf.id, controller: { ...replacement, epoch: (dsf.controller?.epoch ?? 0) + 1 },
      checkpoint: { previous: dsf.checkpoint, active_task_id: active?.id ?? null, run_epoch: dsf.run_epoch,
        session_id: dsf.harness_session_id ?? null }, binding: dsf.binding };
    this.commit(next => {
      next.dsfs[dsf.id].controller = result.controller;
      next.commands[commandId] = { hash: fingerprint, result };
    });
    return result;
  }

  takeover(identity, { dsfId, controllerEpoch, commandId }) {
    const dsf = own(this.state.dsfs, checkId(dsfId));
    if (!dsf) throw new RuntimeError('DSF_NOT_FOUND', 'DSF is unavailable.', 404);
    return this.transfer(dsf.controller ?? identity, { dsfId, controllerEpoch, commandId, target: identity }, true);
  }

  pollQuota() {
    if (this.closing) return;
    if (this.autoRefreshAntigravity && !this.antigravityRefresh && this.clock() >= this.antigravityNextAttempt) {
      void this.refreshAntigravityQuotas().catch(() => {});
    }
    const seen = new Set();
    const pull = (account, version) => {
      if (!account || !version || seen.has(credentialKey(account, version))) return;
      seen.add(credentialKey(account, version));
      void this.quota.refresh(account, version);
    };
    for (const account of values(this.state.accounts)) pull(account, account.credential_version);
    for (const dsf of values(this.state.dsfs)) if (dsf.binding) pull(this.state.accounts[dsf.binding.account_id], dsf.binding.version);
    this.pump();
  }

  rememberOpenCodeQuota(account, version, sample) {
    if (this.closing || own(this.state.accounts, account.id)?.credential_version !== version) return;
    const previous = own(this.state.opencode_go_quotas ?? {}, account.id);
    if (previous?.credential_version === version && digest(previous.usage) === digest(sample.usage)
      && this.clock() - Date.parse(previous.checked_at) < 5 * 60000) return;
    try {
      this.commit(next => {
        const saved = next.opencode_go_quotas ??= {};
        saved[account.id] = { credential_version: version, ...sample };
      });
    } catch { /* Keep the verified live sample available if its private checkpoint cannot be written. */ }
  }

  _candidate(task, dsf, live) {
    const accounts = values(this.state.accounts);
    const permitted = dsf.binding ? accounts.filter(account => account.id === dsf.binding.account_id) : accounts;
    const choices = [];
    for (const account of permitted) {
      const version = dsf.binding ? dsf.binding.version : account.credential_version;
      const remaining = this.quota.readyPool(accounts, account, version, this.state.blocked_pools);
      const accountLoad = live.filter(item => item.account?.account_id === account.id).length;
      const poolLoad = live.filter(item => item.account?.pool_id === account.pool_id).length;
      if ((account.max_parallel == null || accountLoad < account.max_parallel) && remaining !== null) {
        choices.push({ account, version, remaining, accountLoad, poolLoad });
      }
    }
    choices.sort((a, b) => (b.remaining - b.poolLoad) - (a.remaining - a.poolLoad)
      || a.accountLoad - b.accountLoad || a.account.id.localeCompare(b.account.id));
    const pick = choices[0];
    return pick ? { account_id: pick.account.id, version: pick.version, pool_id: pick.account.pool_id } : null;
  }

  pump() {
    if (this.closing) return;
    const live = values(this.state.tasks).filter(task => LIVE.has(task.status));
    for (const task of values(this.state.tasks)) {
      if (!PENDING.has(task.status)) continue;
      const dsf = this.state.dsfs[task.dsf_id];
      if (live.some(other => other.dsf_id === dsf.id || (other.status === 'unknown-live' && overlaps(task.cwd, other.cwd)))) continue;
      if (dsf.pending_binding || dsf.retention_rebind_required) continue;
      if (dsf.import_blocked) continue;
      try {
        if (this.backendFor(task, dsf) !== task.backend) throw conflict('ROUTE_CHANGED', 'The original route is no longer available in its admitted calendar window.');
      } catch (error) {
        this.finish(task.id, null, { status: 'not_accepted', error_code: error.code ?? 'SCHEDULE_GATE' }, false);
        continue;
      }
      const binding = task.backend === 'dsh' ? this._candidate(task, dsf, live) : null;
      if (task.backend === 'dsh' && !binding) {
        if (task.status !== 'wait_quota') this.commit(next => { next.tasks[task.id].status = 'wait_quota'; });
        continue;
      }
      const runEpoch = dsf.run_epoch + 1;
      this.commit(next => {
        const record = next.dsfs[dsf.id];
        if (binding && !record.binding) { record.binding = { ...binding, epoch: ++record.binding_epoch }; }
        record.run_epoch = runEpoch;
        record.last_activity_at = dates(this.clock());
        record.backend = task.backend;
        Object.assign(next.tasks[task.id], { status: 'starting', run_epoch: runEpoch, boot: this.worker.bootStamp?.(), initial_binding: Boolean(binding && !dsf.binding),
          started_at: record.last_activity_at, account: binding ? { ...record.binding } : null });
      });
      const running = this.state.tasks[task.id];
      live.push(running);
      this.launch(running, this.state.dsfs[dsf.id]);
    }
  }

  launch(task, dsf) {
    const abort = new AbortController();
    const control = { abort, taskId: task.id, runEpoch: task.run_epoch, requests: 0, finished: null, quotaStop: null, quotaCheck: null, rebindStop: false };
    this.controls.set(task.id, control);
    const update = (status, checkpoint) => {
      if (this.controls.get(task.id) !== control) return;
      this.commit(next => {
        const record = next.tasks[task.id];
        if (record.status !== 'stopping' && ['running', 'tools'].includes(status)) record.status = status;
        if (checkpoint?.harness_session_id) next.dsfs[dsf.id].harness_session_id = checkpoint.harness_session_id;
      });
    };
    control.finished = Promise.resolve().then(() => this.worker.run({ task, dsf, control, update }))
      .catch(error => ({ status: error?.admission_state === 'not_accepted' ? 'not_accepted' : 'unknown-live',
        ...(error?.code === AdmissionCode.PREFLIGHT_FAILED ? { preflight_stage: error.details?.stage } : {}),
        error_code: error?.admission_state === 'not_accepted' ? error.code ?? 'WORKER_REJECTED' : 'WORKER_UNCONFIRMED' }))
      .then(result => this.finish(task.id, control, result));
    // A failed durable write leaves the last reservation pinned until recovery.
    void control.finished.catch(() => {});
  }

  finish(taskId, control, result, pump = true) {
    const task = own(this.state.tasks, taskId);
    if (!task || (control && this.controls.get(taskId) !== control)) return;
    const confirmed = TERMINAL.has(result?.status);
    if (control) this.controls.delete(taskId);
    this.commit(next => {
      const record = next.tasks[taskId], dsf = next.dsfs[task.dsf_id];
      record.status = confirmed ? result.status : 'unknown-live';
      if (result.preflight_stage) record.preflight_stage = result.preflight_stage;
      record.error_code = result?.error_code ?? (control?.rebindStop ? 'REBIND_CHECKPOINT' : control?.quotaStop ? control.quotaStop.code
        : record.status === 'failed' ? record.inference_error_code ?? null : null);
      if (!confirmed) return;
      if (control?.quotaCheck) record.quota_check = control.quotaCheck;
      record.finished_at = dates(this.clock());
      if (result.status === 'not_accepted' && record.initial_binding && dsf.binding?.epoch === record.account?.epoch) {
        dsf.binding = null;
        dsf.backend = null;
        record.account = null;
        record.started_at = null;
      }
      record.receipt = result.receipt ?? null;
      delete record.input;
      delete record.image_paths;
      if (result.receipt?.session_id) dsf.harness_session_id = result.receipt.session_id;
      dsf.last_activity_at = record.finished_at;
      dsf.checkpoint = { task_id: taskId, at: record.finished_at, session_id: dsf.harness_session_id ?? null, run_epoch: record.run_epoch ?? null };
      dsf.idle_state = control?.quotaStop ? 'wait_quota' : 'idle';
      if (dsf.pending_binding) this._switchBinding(dsf, dsf.pending_binding);
    });
    if (pump) this.pump();
  }

  _switchBinding(dsf, target) {
    dsf.binding = { ...target, epoch: ++dsf.binding_epoch };
    dsf.pending_binding = null;
    dsf.idle_state = 'idle';
  }

  async infer(control, body, protocol, signal) {
    const task = this.state.tasks[control.taskId];
    const eligible = () => this.controls.get(task?.id) === control && this.state.tasks[task.id]?.status !== 'stopping' && !control.abort.signal.aborted;
    if (!eligible()) return { status: 409 };
    const dsf = this.state.dsfs[task.dsf_id];
    const pending = () => Boolean(this.state.dsfs[dsf.id].pending_binding);
    if (pending()) { control.rebindStop = true; return { status: 409 }; }
    if (control.quotaStop) return control.quotaStop;
    if (control.requests > 0) return { status: 409, code: 'OPENCODE_GO_INFERENCE_BUSY' };
    const account = own(this.state.accounts, task.account?.account_id);
    const version = task.account?.version;
    const inboundSignal = signal ? AbortSignal.any([signal, control.abort.signal]) : control.abort.signal;
    control.requests++;
    let response;
    let inferenceStarted, sentImages=0;
    // Preserve the category of an actual tool failure, even when the
    // inference following that tool later times out. Never save its contents.
    if(!task.tool_diagnostic && body?.messages?.some?.(m=>m.role==='tool' &&
        /SetNamedSecurityInfoW failed \(Win32 5\): grantWrite\(/.test(typeof m.content==='string'?m.content:
          Array.isArray(m.content)?m.content.map(p=>p?.text).join('') : ''))){
      this.commit(next=>{next.tasks[task.id].tool_diagnostic='WINDOWS_WORKSPACE_ACL_DENIED';});
    }
    try {
      if(task.image_paths && !control.attachments){
        try {
          if(!this.images?.readAttachments) throw providerError('PROVIDER_IMAGE_READER_UNAVAILABLE','Missing reader.');
          this.workspacePolicy?.recheck(task.workspace_root,task.cwd);
          const files=await this.images.readAttachments({root:task.cwd,linkRoot:task.workspace_root,paths:task.image_paths,signal:inboundSignal});
          control.attachments=files.map(f=>({type:'image_url',image_url:{url:'data:'+f.mimeType+';base64,'+f.bytes.toString('base64')}}));
        }catch(error){
          const code=/^PROVIDER_IMAGE_[A-Z_]+$/.test(error.code)?error.code:'PROVIDER_IMAGE_READ_REFUSED';
          this.commit(next=>{next.tasks[task.id].inference_error_code=code;});
          return {status:400,code};
        }
      }
      const prepared = prepareDsfChat(body,control.attachments);
      if (prepared.code) {
        this.commit(next => { next.tasks[task.id].inference_error_code = prepared.code; });
        return { status: 400, code: prepared.code };
      }
      if (prepared.omitted) this.commit(next => {
        const row = next.tasks[task.id];
        row.image_projection = { source:'tool_history', max_omitted_per_request:Math.max(prepared.omitted, row.image_projection?.max_omitted_per_request ?? 0),
          projected_requests:(row.image_projection?.projected_requests ?? 0)+1, pixels_forwarded:false };
      });
      sentImages=prepared.images;
      const prior=own(this.state.tasks,dsf.checkpoint?.task_id);
      const recover=task.session_reuse?.mode==='explicit' && prior?.dsf_id===task.dsf_id &&
        ((infrastructureFailure(prior)==='inference_unconfirmed' && prior.history_projection?.sent_bytes>192*1024) ||
          prior.history_projection?.prior_tool_exchanges_condensed>0);
      const bounded=boundDsfHistory(prepared.body,{recover});
      body=bounded.body;
      const readGate = () => this.quota.poolGate(values(this.state.accounts), account, version, this.state.blocked_pools);
      let gate = readGate();
      if (gate.code === 'OPENCODE_GO_QUOTA_UNVERIFIED') {
        const wait = AbortSignal.any([inboundSignal, AbortSignal.timeout(this.quotaRecoveryMs)]);
        const since = this.clock();
        control.quotaWait = { since:dates(since), phase:'before_inference', max_wait_ms:this.quotaRecoveryMs };
        this.emit('change');
        try {
          while (gate.code === 'OPENCODE_GO_QUOTA_UNVERIFIED' && !wait.aborted && eligible() && !pending()) {
            await this.quota.waitForVerification(account, version, wait);
            if (!wait.aborted && eligible() && !pending()) gate = readGate();
          }
        } finally {
          delete control.quotaWait;
          this.emit('change');
        }
        if (gate.remaining !== null && eligible() && !pending() && !inboundSignal.aborted) this.commit(next => {
          const row = next.tasks[task.id];
          row.quota_recovery = { count:(row.quota_recovery?.count ?? 0) + 1, last_wait_ms:Math.max(0, this.clock() - since) };
        });
      }
      if (inboundSignal.aborted || !eligible() || pending()) { control.rebindStop ||= pending(); return { status: 409 }; }
      if (gate.remaining === null) {
        const saved = own(this.state.opencode_go_quotas ?? {}, account?.id);
        control.quotaCheck = { status: gate.status, checked_at: gate.checked_at,
          ...(gate.code === 'OPENCODE_GO_QUOTA_UNVERIFIED' ? { reason:gate.reason ?? 'METER_UNVERIFIED' } : {}),
          last_verified_at: gate.verified_at ?? (saved?.credential_version === version ? saved?.checked_at ?? null : null) };
        control.quotaStop = { status: gate.http, code: gate.code };
        return control.quotaStop;
      }
      if (this.state.tasks[task.id].status === 'tools' || bounded.history) this.commit(next => {
        const row=next.tasks[task.id];
        row.status='running';
        if (bounded.history) row.history_projection=bounded.history;
      });
      inferenceStarted=this.clock();
      try { response = await this.broker.infer({ credential_ref: account.credential_ref, version: task.account.version,
        session_id: dsf.id, protocol, body }, signal); }
      catch {
        response = signal?.reason?.name === 'TimeoutError'
          ? { ok: false, status: 504, code: 'OPENCODE_GO_LOCAL_TIMEOUT' }
          : { ok: false, status: 502, code: 'OPENCODE_GO_UPSTREAM_UNKNOWN' };
      }
    } finally { control.requests--; }
    const usage = response.ok ? usageFromResponse(response.body, protocol, response.content_type) : null;
    if (response.status === 429) {
      this.quota.throttle(account.pool_id);
      control.quotaStop = { status: 429, code: 'OPENCODE_GO_RATE_LIMITED' };
    }
    if (usage?.billing_source === 'balance') control.quotaStop = { status: 403, code: 'OPENCODE_GO_BALANCE_BLOCKED' };
    if (this.controls.get(task.id) === control) this.commit(next => {
      if(sentImages){
        const t=next.tasks[task.id], prior=t.image_transport;
        t.image_transport={via:'openai-chat-completions',count:Math.max(prior?.count??0,sentImages),
          accepted:!!(prior?.accepted||response.ok),requests:(prior?.requests??0)+1};
      }
      next.tasks[task.id].usage.push(usage);
      next.tasks[task.id].last_inference_ms=Math.max(0,this.clock()-inferenceStarted);
      const stableCode = /^(?:BROKER_POLICY_DENIED|BROKER_PROTOCOL|BROKER_INPUT_LIMIT|OPENCODE_GO_[A-Z_]{1,42})$/;
      next.tasks[task.id].inference_error_code = !response.ok && typeof response.code === 'string' && stableCode.test(response.code)
        ? response.code : null;
      if (response.code === 'OPENCODE_GO_UPSTREAM_HTTP' && Number.isInteger(response.status) && response.status >= 300 && response.status <= 599)
        next.tasks[task.id].upstream_http_status = response.status;
      else delete next.tasks[task.id].upstream_http_status;
      if (usage?.billing_source === 'balance') (next.blocked_pools ??= {})[account.pool_id] = true;
    });
    return response;
  }

  command(raw) {
    if (this.closing) throw conflict('RUNTIME_STOPPING', 'The runtime is stopping.');
    if (!raw || Array.isArray(raw) || typeof raw !== 'object' || !Object.hasOwn(commandFields, raw.type)
      || Object.keys(raw).some(key => !['id', 'expected_revision', 'type', ...commandFields[raw.type]].includes(key))) {
      throw new RuntimeError('COMMAND_INVALID', 'Unknown console command.');
    }
    const id = checkId(raw.id);
    const { expected_revision, api_key, ...envelope } = raw;
    const hash = digest([Object.entries(envelope).sort(([a], [b]) => a.localeCompare(b)), api_key !== undefined]);
    const prior = own(this.state.commands, id);
    if (prior && prior.hash !== hash) throw conflict('COMMAND_CONFLICT', 'This command identifier belongs to a different operation.');
    if (prior?.result) return Promise.resolve(prior.result);
    if (this.runningCommands.has(id)) return this.runningCommands.get(id);
    if (!prior && expected_revision !== this.state.revision) throw conflict('REVISION_CHANGED', 'The console changed. Refresh before retrying.');
    if (raw.type === 'save-account') {
      const work = this.saveAccount(envelope, api_key, hash, prior).finally(() => this.runningCommands.delete(id));
      this.runningCommands.set(id, work);
      return work;
    }
    const result = this.commit(next => {
      if (raw.type === 'restore-session') {
        const key = raw.session_key;
        if (typeof key !== 'string' || key.length > 640
          || !restoreExecutionSession(next, key, this.clock(), 'console')) {
          throw new RuntimeError('ARCHIVED_SESSION_NOT_FOUND', 'The archived session is unavailable.', 404);
        }
      } else if (raw.type === 'set-schedule') {
        const scoped = raw.scope !== 'runtime';
        if ((scoped && !this.knownScope(checkId(raw.scope)))
          || (!(Object.values(ScheduleMode).includes(raw.mode)) && !(scoped && raw.mode === null))) {
          throw new RuntimeError('SCOPE_INVALID', 'Select an available scope and mode.');
        }
        if (raw.mode === null) delete next.schedules[raw.scope];
        else {
          this.assertScheduleSelectable(raw.mode);
          next.schedules[raw.scope] = raw.mode;
        }
      } else if (raw.type === 'set-conversation-route') {
        if (!this.knownScope(checkId(raw.scope))) throw new RuntimeError('SCOPE_INVALID', 'Select an existing conversation.');
        saveExplicitRoute(next,raw.scope,this.selectConversationBackend({ scope:raw.scope, session_id:raw.scope },raw.backend));
      } else if (raw.type === 'set-sol-coordinator-mode') {
        if (!this.knownScope(checkId(raw.scope))) throw new RuntimeError('SCOPE_INVALID', 'Select an existing conversation.');
        this.writeSolMode(raw.scope, raw.mode);
        next.coordinator_scopes[raw.scope] = true;
      } else if (raw.type === 'record-antigravity-quota') {
        const quotas = next.antigravity_quotas ??= {};
        const sample = recordAntigravityQuota(raw.group, raw.windows, this.clock(), quotas);
        quotas[sample.group] = sample;
      } else if (raw.type === 'rename-provider-session') {
        const session = this.providerSnapshot().sessions.find(item => item.session_id && item.id === raw.session_key);
        if (!session) throw new RuntimeError('PROVIDER_SESSION_NOT_FOUND', 'The model session is unavailable.', 404);
        next.provider_session_names[session.id] = safeName(raw.name);
      } else {
        const dsf = own(next.dsfs, checkId(raw.dsf_id));
        if (!dsf) throw new RuntimeError('DSF_NOT_FOUND', 'DSF is unavailable.', 404);
        if (raw.type === 'rename-dsf') {
          dsf.name = safeName(raw.name);
          dsf.name_source = 'manual';
        }
        else {
          const account = own(next.accounts, checkId(raw.account_id));
          const backend = dsf.backend ?? values(next.tasks).find(task => task.dsf_id === dsf.id
            && (PENDING.has(task.status) || LIVE.has(task.status)))?.backend;
          if (!account?.credential_version || account.extra_usage_disabled !== true || (backend && backend !== 'dsh')) {
            throw conflict('ACCOUNT_UNAVAILABLE', 'Select a supported OpenCode Go credential for this DSF.');
          }
          const version = raw.credential_version ?? account.credential_version;
          if (version !== account.credential_version) throw conflict('CREDENTIAL_CHANGED', 'Refresh the credential version before binding.');
          restoreExecutionSession(next, dsfRetentionKey(dsf.id), this.clock(), 'rebind');
          delete dsf.retention_rebind_required;
          const target = { account_id: account.id, version, pool_id: account.pool_id };
          if (dsf.binding?.account_id === target.account_id && dsf.binding?.version === target.version) dsf.pending_binding = null;
          else if (values(next.tasks).some(task => task.dsf_id === dsf.id && LIVE.has(task.status))) dsf.pending_binding = target;
          else this._switchBinding(dsf, target);
        }
      }
      const result = { command_id: id };
      next.commands[id] = { hash, result };
      return result;
    });
    this.pump();
    return Promise.resolve(result);
  }

  async setSchedule(identity, mode) {
    const { scope } = cleanIdentity(identity);
    this.assertScheduleSelectable(mode);
    this.commit(next => { next.schedules[scope] = mode; });
    return { schedule: this.schedule(scope) };
  }

  refreshAntigravityQuotas() {
    if (!this.readAntigravityQuota || this.closing) {
      throw conflict('ANTIGRAVITY_QUOTA_UNAVAILABLE', '当前控制台无法读取官方额度。');
    }
    if (this.antigravityRefresh) return this.antigravityRefresh.promise;
    const controller = new AbortController();
    this.antigravityQuotaStatus = { ...this.antigravityQuotaStatus, status: 'refreshing' };
    const promise = Promise.resolve().then(() => this.readAntigravityQuota(controller.signal)).then(samples => {
      controller.signal.throwIfAborted();
      const now = this.clock();
      this.commit(next => { next.antigravity_quotas = mergeAntigravityQuotaReadings(samples, now, next.antigravity_quotas); });
      this.antigravityFailures = 0;
      this.antigravityNextAttempt = nextAntigravityQuotaRead(now, samples, this.state.antigravity_quotas);
      const recorded_at = dates(now);
      const next_attempt_at = this.autoRefreshAntigravity ? dates(this.antigravityNextAttempt) : undefined;
      this.antigravityQuotaStatus = { status: 'ready', checked_at: recorded_at, ...(next_attempt_at ? { next_attempt_at } : {}) };
      return { refreshed: true, groups: samples.length, recorded_at, ...(next_attempt_at ? { next_attempt_at } : {}) };
    }).catch(error => {
      if (controller.signal.aborted) throw error;
      const normalized = error instanceof RuntimeError ? error
        : new RuntimeError('ANTIGRAVITY_QUOTA_UNREADABLE', '本次读取未完成，已保留上次记录。', 502);
      const now = this.clock();
      const failures = ++this.antigravityFailures;
      const wait = normalized.code === 'ANTIGRAVITY_QUOTA_LOGIN_REQUIRED' ? 5 * 60000 : 15000 * 2 ** Math.min(failures - 1, 6);
      this.antigravityNextAttempt = now + Math.min(ANTIGRAVITY_REFRESH_MS, wait);
      this.antigravityQuotaStatus = { status: 'unavailable', code: normalized.code, message: normalized.message,
        checked_at: dates(now), ...(this.autoRefreshAntigravity ? { next_attempt_at: dates(this.antigravityNextAttempt) } : {}) };
      throw normalized;
    }).finally(() => {
      this.antigravityRefresh = null;
      if (!this.closing) this.emit('change');
    });
    this.antigravityRefresh = { controller, promise };
    this.emit('change');
    return promise;
  }

  async saveAccount(envelope, apiKey, hash, existing) {
    if (!this.managementReady) throw conflict('BROKER_UNAVAILABLE', 'The local protected credential broker is unavailable.');
    const { id, account_id, name, pool_id, max_parallel, extra_usage_disabled } = envelope;
    if (account_id) checkId(account_id);
    const old = account_id && own(this.state.accounts, account_id);
    if (account_id && !old) throw new RuntimeError('ACCOUNT_NOT_FOUND', 'The account is unavailable.', 404);
    if (!old?.credential_version && apiKey === undefined) throw new RuntimeError('KEY_REQUIRED', 'A key is needed to add or import this account.');
    if (apiKey !== undefined && (typeof apiKey !== 'string' || !/^(?:oc_sk_|sk-)[A-Za-z0-9_-]{8,506}$/.test(apiKey)
      || extra_usage_disabled !== true || apiKey === name || apiKey === pool_id)) {
      throw new RuntimeError('CREDENTIAL_INVALID', 'Provide a valid key and confirm OpenCode Extra Usage is disabled.');
    }
    const accountId = old?.id ?? existing?.pending?.id ?? randomUUID();
    const pool = pool_id ?? old?.pool_id ?? PROVIDER;
    const parallel = max_parallel === undefined ? old?.max_parallel ?? null : max_parallel;
    if (!POOL.test(pool) || (parallel !== null && (!Number.isSafeInteger(parallel) || parallel < 1))) {
      throw new RuntimeError('ACCOUNT_POLICY_INVALID', 'Use a valid allowance pool and leave the concurrency limit unset or enter a positive whole number.');
    }
    if (old && old.pool_id !== pool && values(this.state.dsfs).some(dsf => dsf.binding?.account_id === accountId
      || dsf.pending_binding?.account_id === accountId)) throw conflict('ACCOUNT_BOUND', 'Move DSF bindings before changing this account’s allowance pool.');
    if (values(this.state.commands).some(command => command.pending?.id === accountId && command.hash !== hash)) {
      throw conflict('ACCOUNT_UPDATE_PENDING', 'Another credential operation for this account is still pending.');
    }
    const account = { id: accountId, name: safeName(name ?? old?.name), provider: PROVIDER, pool_id: pool, max_parallel: parallel,
      credential_ref: old?.credential_ref ?? existing?.pending?.credential_ref ?? `ocg_${randomUUID().replaceAll('-', '')}`,
      credential_version: (old?.credential_version ?? 0) + (apiKey === undefined ? 0 : 1),
      extra_usage_disabled: apiKey === undefined ? old.extra_usage_disabled : true };
    if (apiKey !== undefined) {
      if (!existing?.pending) this.commit(next => { next.commands[id] = { hash, pending: account }; });
      let response;
      try { response = await this.broker.provision({ account_ref: account.credential_ref,
        expected_version: account.credential_version - 1, credential: apiKey }, AbortSignal.timeout(20000)); }
      catch { throw conflict('CREDENTIAL_UNCONFIRMED', 'Credential outcome is pending. Retry the same console command.'); }
      if (response?.ok !== true || response.credential_ref !== account.credential_ref || response.version !== account.credential_version) {
        if ([400, 401, 403, 404].includes(response?.status)) this.commit(next => { delete next.commands[id]; });
        throw new RuntimeError('CREDENTIAL_REJECTED', 'The protected broker could not register this OpenCode Go credential.', response?.status === 409 ? 409 : 400);
      }
    }
    return this.finalizeAccount(id, hash, account);
  }

  finalizeAccount(id, hash, account) {
    const result = { command_id: id, account_id: account.id };
    this.commit(next => {
      const previous = next.accounts[account.id];
      next.accounts[account.id] = account;
      if (next.blocked_pools && previous && previous.credential_version < account.credential_version) delete next.blocked_pools[account.pool_id];
      next.commands[id] = { hash, result };
      for (const dsf of values(next.dsfs)) if (dsf.binding?.account_id === account.id && dsf.binding.version === null) {
        this._switchBinding(dsf, { account_id: account.id, version: account.credential_version, pool_id: account.pool_id });
      }
    });
    this.pollQuota();
    return result;
  }

  async recoverProvisioning() {
    if (!this.broker.status) return;
    for (const [id, row] of Object.entries(this.state.commands)) {
      if (!row.pending || this.runningCommands.has(id)) continue;
      const account = row.pending;
      let status;
      try { status = await this.broker.status({ credential_ref: account.credential_ref, version: account.credential_version }, AbortSignal.timeout(12000)); }
      catch { continue; }
      if (this.state.commands[id] !== row && !this.state.commands[id]?.pending) continue;
      if (status?.ok === true) this.finalizeAccount(id, row.hash, account);
      else if (status?.status === 404 && this.state.commands[id]?.pending) this.commit(next => { delete next.commands[id]; });
    }
  }

  async close() {
    this.closing = true;
    this.providers?.off?.('change', this.providerChanged);
    const quota = this.antigravityRefresh;
    quota?.controller.abort();
    for (const control of this.controls.values()) control.abort.abort('shutdown');
    await Promise.allSettled([...Array.from(this.controls.values(), control => control.finished), ...(quota ? [quota.promise] : [])]);
  }
}
