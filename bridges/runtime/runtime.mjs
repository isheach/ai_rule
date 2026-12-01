import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import fs from 'node:fs';
import { AdmissionCode, PreAdmissionRejection } from '../dsh/routing.mjs';
import { redact } from '../dsh/core.mjs';
import { schedulePolicySnapshot } from '../dsh/schedule.mjs';
import { preparePoolTask } from '../pool/service.mjs';
import { WAIT_MS, validateWaitMs } from '../task-lifecycle.mjs';
import { QuotaCollector, credentialKey } from './quota.mjs';
import { RuntimeError } from './store.mjs';
import { combineUsage, usageFromResponse } from './usage.mjs';
import { assertAgentAllowed, dispatchPath, DispatchPathError, PATH_PROPERTIES } from '../dispatch/path.mjs';
import { LOCAL_PROVIDERS } from '../dispatch/policy.mjs';

export const CAPACITY = 6;
export const PROVIDER = 'opencode-go';
export const LIVE = new Set(['starting', 'running', 'tools', 'stopping', 'unknown-live']);
export const PENDING = new Set(['queued', 'wait_quota']);
export const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'timed_out', 'schedule_stopped', 'refused', 'not_accepted']);
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const POOL = /^[a-z0-9][a-z0-9_.-]{0,47}$/;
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
  'rename-dsf': ['dsf_id', 'name'],
  'rebind-dsf': ['dsf_id', 'account_id', 'credential_version'],
  'set-schedule': ['scope', 'mode'],
  'save-account': ['account_id', 'name', 'pool_id', 'max_parallel', 'api_key', 'extra_usage_disabled']
};

export class DshRuntime extends EventEmitter {
  constructor({ store, broker, worker, workspaceRoot, allowWrite = true, calendar, clock = Date.now, freshnessMs, paths, providers } = {}) {
    super();
    this.store = store;
    this.broker = broker;
    this.worker = worker;
    this.workspaceRoot = fs.realpathSync.native(workspaceRoot);
    this.allowWrite = allowWrite;
    this.paths = paths;
    this.providers = providers;
    this.calendar = calendar;
    this.clock = clock;
    this.managementReady = false;
    this.controls = new Map();
    this.runningCommands = new Map();
    this.routes = { workbuddy: false, hy4: false };
    this.quota = new QuotaCollector({ broker, clock, freshnessMs, changed: () => { this.emit('change'); this.pump(); } });
    this.closing = false;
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
      this.broker.ready?.(), this.worker.readiness?.(), this.recoverProvisioning()
    ]);
    this.recoverWorkers();
    this.managementReady = results[0].status === 'fulfilled' && results[0].value === true;
    const adapters = results[1].value;
    this.routes = { workbuddy: adapters?.workbuddy === true, hy4: adapters?.hy4 === true };
    this.emit('change');
    this.pollQuota();
  }

  recoverWorkers() {
    if (!this.worker.recover) return;
    for (const task of values(this.state.tasks)) if (task.status === 'unknown-live' && !this.controls.has(task.id)) {
      const proof = this.worker.recover(task);
      if (proof && TERMINAL.has(proof.status)) this.finish(task.id, null, proof, false);
    }
  }

  effectiveMode(scope) { return own(this.state.schedules, scope) ?? this.state.schedules.runtime; }

  schedule(scope = 'runtime') {
    const mode = this.effectiveMode(scope);
    const modes = [
      { mode: 1, ready: true },
      { mode: 2, ready: Boolean(this.calendar && this.routes.workbuddy), reason: !this.calendar ? 'calendar-unavailable' : 'workbuddy-unavailable' },
      { mode: 3, ready: Boolean(this.calendar && this.routes.hy4), reason: !this.calendar ? 'calendar-unavailable' : 'hy4-unavailable' }
    ].map(item => item.ready ? { mode: item.mode, ready: true } : item);
    const window = schedulePolicySnapshot(this.calendar, mode, new Date(this.clock()));
    return { ...window, scope, mode, modes, ready: modes.find(item => item.mode === mode).ready,
      configured: Boolean(this.calendar), accept_new_tasks: mode === 1 || Boolean(this.calendar && window.accept_new_tasks) };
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
    return { revision, capacity: CAPACITY, active_count: active.length, queued_count: all.filter(task => PENDING.has(task.status)).length,
      dsfs: values(dsfs).map(dsf => {
        const tasks = byDsf.get(dsf.id) ?? [];
        const current = tasks.find(task => LIVE.has(task.status)) ?? tasks.find(task => PENDING.has(task.status));
        return { id: dsf.id, name: dsf.name, state: current?.status ?? dsf.idle_state ?? 'idle',
          controller: dsf.controller, binding: dsf.binding, pending_binding: dsf.pending_binding,
          schedule_mode: current?.schedule_mode ?? this.effectiveMode(dsf.controller?.scope ?? dsf.scope),
          backend: dsf.backend ?? current?.backend ?? null, active_task_id: current?.id ?? null,
          last_activity_at: dsf.last_activity_at ?? null, usage: usage(tasks.filter(task => task.started_at)),
          tasks: tasks.slice(-8).reverse().map(task => ({ id: task.id, status: task.status, backend: task.backend,
            binding: task.account, usage: usage(task.started_at ? [task] : []), schedule_mode: task.schedule_mode })) };
      }),
      accounts: values(accounts).map(account => {
        const sample = this.quota.get(account, account.credential_version);
        return { id: account.id, name: account.name, provider: account.provider, pool_id: account.pool_id,
          credential_version: account.credential_version, max_parallel: account.max_parallel, active_count: loads.get(account.id) ?? 0,
          usage: sample.usage, quota_status: Object.hasOwn(this.state.blocked_pools ?? {}, account.pool_id) ? 'balance-blocked' : sample.status,
          quota_checked_at: sample.checked_at, tokens: usage(byAccount.get(account.id) ?? []) };
      }),
      schedules: Object.keys(schedules).map(scope => this.schedule(scope)),
      capabilities: { account_management: this.managementReady, providers: this.managementReady ? [PROVIDER] : [] }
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
    return { status, backend: task.backend, admission_state: task.status === 'not_accepted' ? 'not_accepted' : 'accepted',
      task_id: task.id, dsf_id: dsf.id, controller_epoch: task.controller_epoch ?? dsf.controller?.epoch ?? null, binding: task.account,
      error_code: task.error_code ?? null, receipt: { ...publicReceipt, status, backend: task.backend, task_id: task.id,
        session_id: dsf.id, usage: combineUsage(task.usage ?? []), ...(task.error_code ? { error_code: task.error_code } : {}) } };
  }

  submit(rawIdentity, args, frozenSchedule, frozenPath) {
    if (this.closing) throw conflict('RUNTIME_STOPPING', 'The runtime is stopping.');
    const identity = cleanIdentity(rawIdentity);
    const { dsfId, controllerEpoch, sessionId, requestedBackend, ...input } = args;
    const choice = frozenPath ?? (this.paths ? this.paths.resolve(identity.scope, input, identity.session_id) : dispatchPath(input));
    for (const key of Object.keys(PATH_PROPERTIES)) delete input[key];
    if (requestedBackend !== undefined && requestedBackend !== 'workbuddy-dsf') throw new RuntimeError('BACKEND_INVALID', 'This managed executor route is unavailable.');
    if (input.workBuddyContinuationKey !== undefined) throw conflict('CONTINUATION_UNAVAILABLE', 'Use the stable managed WorkBuddy DSF identifier and controller epoch.');
    const id = dsfId ?? sessionId;
    const prepared = preparePoolTask({ workspaceRoot: this.workspaceRoot,
      allowWrite: this.allowWrite && rawIdentity.allow_write !== false }, input, identity.scope);
    if (redact(prepared.task.prompt) !== prepared.task.prompt || redact(prepared.task.idempotencyKey) !== prepared.task.idempotencyKey) {
      throw new RuntimeError('TASK_SECRET', 'Remove a probable credential from the task before submitting.');
    }
    const prior = values(this.state.tasks).find(task => task.scope === identity.scope && task.idempotency_key === prepared.key);
    const requestHash = digest([id ?? null, requestedBackend ?? null, prepared.requestHash]);
    if (prior) {
      if (prior.request_hash !== requestHash) throw conflict('TASK_KEY_CONFLICT', 'This task key belongs to a different request.');
      return { ...this._receipt(prior), replayed: true };
    }
    assertAgentAllowed(choice, requestedBackend ?? 'dsh');
    if (!frozenPath && choice.entryStructure === 'astra' && choice.dispatchVia === 'entry' && identity.scope !== identity.session_id) {
      throw new DispatchPathError('DISPATCH_PATH_CALLER_DENIED', 'A direct Astra executor requires the verified root caller.');
    }
    this.assertAvailableKey(identity.scope, prepared.key, 'dsh');
    let dsf;
    if (id) {
      dsf = own(this.state.dsfs, id) ?? values(this.state.dsfs).find(item => item.scope === identity.scope && (item.harness_session_id === id || item.legacy_session_id === id));
      if (!dsf) throw new RuntimeError('DSF_NOT_FOUND', 'Use an original DSF or migrated session identifier.', 404);
      requireController(dsf, identity, controllerEpoch);
      if (dsf.permission_mode === 'read-only' && prepared.task.permissionMode !== 'read-only') throw conflict('PERMISSION_CHANGED', 'This DSF was approved read-only.');
      if (dsf.cwd !== prepared.task.cwd) throw conflict('WORKSPACE_CHANGED', 'Continue this DSF from its original project directory.');
      if (dsf.backend === 'hy4') throw conflict('CONTINUATION_UNAVAILABLE', 'This HY4 route has no managed continuation contract.');
      const active = values(this.state.tasks).find(task => task.dsf_id === dsf.id && (LIVE.has(task.status) || PENDING.has(task.status)));
      if (active) throw conflict('DSF_BUSY', 'This DSF has active or queued work. Observe or cancel that task first.');
    } else {
      dsf = { id: randomUUID(), scope: identity.scope, cwd: prepared.task.cwd, permission_mode: prepared.task.permissionMode, binding: null, pending_binding: null,
        controller: { ...identity, epoch: 1 }, run_epoch: 0, binding_epoch: 0, checkpoint: null };
      dsf.name = `DSF ${dsf.id.slice(0, 8)}`;
    }
    const mode = frozenSchedule ?? this.effectiveMode(identity.scope);
    const task = { id: randomUUID(), dsf_id: dsf.id, scope: identity.scope, request_hash: requestHash,
      idempotency_key: prepared.key, input: prepared.task, capability: prepared.options.taskCapability, status: 'queued',
      backend: dsf.backend ?? null, requested_backend: requestedBackend ?? null, controller_epoch: dsf.controller.epoch,
      cwd: dsf.cwd, permission_mode: prepared.task.permissionMode, account: null,
      schedule_mode: mode, dispatch_path: choice, accepted_at: dates(this.clock()), started_at: null, usage: [] };
    task.backend = this.backendFor(task, dsf);
    this.commit(next => { next.dsfs[dsf.id] = dsf; next.tasks[task.id] = task; });
    this.pump();
    return this._receipt(this.state.tasks[task.id]);
  }

  assertAvailableKey(scope, key, backend) {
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
    const { dsfId, controllerEpoch, ...request } = input;
    if (action === 'get') return this.providers.get(identity.scope, request);
    if (action === 'wait') return this.providers.wait(identity.scope, request, signal);
    if (action === 'cancel') return this.providers.cancel(identity.scope, request);
    if (action !== 'start' || !LOCAL_PROVIDERS.includes(request.backend) || dsfId !== undefined || controllerEpoch !== undefined) {
      throw conflict('PROVIDER_REQUEST_INVALID', 'Use an explicit local provider and its own session ID.');
    }
    if (this.closing) throw conflict('RUNTIME_STOPPING', 'The runtime is stopping.');
    if (rawIdentity.allow_write === false && request.permissionMode === 'workspace-write') {
      throw conflict('PERMISSION_CHANGED', 'This verified host is read-only.');
    }
    const choice = this.paths ? this.paths.resolve(identity.scope, request, identity.session_id) : dispatchPath(request);
    assertAgentAllowed(choice, request.backend);
    if (choice.entryStructure === 'astra' && choice.dispatchVia === 'entry' && identity.scope !== identity.session_id) {
      throw new DispatchPathError('DISPATCH_PATH_CALLER_DENIED', 'A direct Astra executor requires the verified root caller.');
    }
    this.assertAvailableKey(identity.scope, request.idempotencyKey, request.backend);
    for (const key of Object.keys(PATH_PROPERTIES)) delete request[key];
    return this.providers.start(identity.scope, { ...request, dispatchPath: choice });
  }

  assertContinuation(rawIdentity, dsfId, controllerEpoch, cwd, permissionMode) {
    const identity = cleanIdentity(rawIdentity);
    const dsf = own(this.state.dsfs, checkId(dsfId));
    if (!dsf) throw new RuntimeError('DSF_NOT_FOUND', 'DSF is unavailable.', 404);
    requireController(dsf, identity, controllerEpoch);
    if (values(this.state.tasks).some(task => task.dsf_id === dsfId && (LIVE.has(task.status) || PENDING.has(task.status)))) {
      throw conflict('DSF_BUSY', 'This DSF has work in progress. Observe or cancel that task before continuing.');
    }
    if (dsf.cwd !== cwd || (dsf.permission_mode === 'read-only' && permissionMode !== 'read-only')) {
      throw conflict('PERMISSION_CHANGED', 'Continue this DSF within its original approved project and permissions.');
    }
    return dsf;
  }

  backendFor(task, dsf) {
    if (task.requested_backend === 'workbuddy-dsf') {
      if (task.dispatch_path) assertAgentAllowed(task.dispatch_path, 'workbuddy-dsf');
      if (!this.routes.workbuddy || (dsf.backend && dsf.backend !== 'workbuddy-dsf')) throw conflict('WORKBUDDY_NOT_CONFIGURED', 'The selected WorkBuddy DSF route is unavailable for this DSF.');
      return 'workbuddy-dsf';
    }
    const mode = task.schedule_mode;
    if (mode !== 1 && !this.calendar) throw conflict('SCHEDULE_UNAVAILABLE', 'This schedule requires a configured calendar.');
    const window = schedulePolicySnapshot(this.calendar, mode, new Date(this.clock()));
    const gate = !window.accept_new_tasks || (window.enabled && window.reject_if_budget_exceeds_window
      && this.clock() + task.input.timeoutMs + 60000 >= Date.parse(window.hard_stop_at));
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

  _candidate(task, dsf, live) {
    const accounts = values(this.state.accounts);
    const permitted = dsf.binding ? accounts.filter(account => account.id === dsf.binding.account_id) : accounts;
    const choices = [];
    for (const account of permitted) {
      const version = dsf.binding ? dsf.binding.version : account.credential_version;
      const remaining = this.quota.readyPool(accounts, account, version, this.state.blocked_pools);
      const accountLoad = live.filter(item => item.account?.account_id === account.id).length;
      const poolLoad = live.filter(item => item.account?.pool_id === account.pool_id).length;
      if (accountLoad < account.max_parallel && remaining !== null) choices.push({ account, version, remaining, accountLoad, poolLoad });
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
      if (live.length >= CAPACITY) break;
      if (!PENDING.has(task.status)) continue;
      const dsf = this.state.dsfs[task.dsf_id];
      if (live.some(other => other.dsf_id === dsf.id || (other.status === 'unknown-live' && overlaps(task.cwd, other.cwd)))) continue;
      if (dsf.pending_binding) continue;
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
    const control = { abort, taskId: task.id, runEpoch: task.run_epoch, requests: 0, finished: null, quotaStop: false, rebindStop: false };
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
      record.error_code = result?.error_code ?? (control?.rebindStop ? 'REBIND_CHECKPOINT' : control?.quotaStop ? 'QUOTA_STOPPED' : null);
      if (!confirmed) return;
      record.finished_at = dates(this.clock());
      if (result.status === 'not_accepted' && record.initial_binding && dsf.binding?.epoch === record.account?.epoch) {
        dsf.binding = null;
        dsf.backend = null;
        record.account = null;
        record.started_at = null;
      }
      record.receipt = result.receipt ?? null;
      delete record.input;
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
    if (control.requests > 0 || control.quotaStop) return { status: 429 };
    const account = own(this.state.accounts, task.account?.account_id);
    control.requests++;
    let response;
    try {
      const remaining = () => account && this.quota.readyPool(values(this.state.accounts), account, task.account.version, this.state.blocked_pools);
      if (account && remaining() === null) await this.quota.refresh(account, task.account.version);
      if (!eligible() || pending()) { control.rebindStop ||= pending(); return { status: 409 }; }
      if (remaining() == null) { control.quotaStop = true; return { status: 429 }; }
      if (this.state.tasks[task.id].status === 'tools') this.commit(next => { next.tasks[task.id].status = 'running'; });
      try { response = await this.broker.infer({ credential_ref: account.credential_ref, version: task.account.version,
        session_id: dsf.id, protocol, body }, signal); }
      catch { response = { status: 502 }; }
    } finally { control.requests--; }
    const usage = response.ok ? usageFromResponse(response.body, protocol, response.content_type) : null;
    if (response.status === 429) this.quota.throttle(account.pool_id);
    if (response.status === 429 || usage?.billing_source === 'balance') control.quotaStop = true;
    if (this.controls.get(task.id) === control) this.commit(next => {
      next.tasks[task.id].usage.push(usage);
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
      if (raw.type === 'set-schedule') {
        const mode = [1, 2, 3].includes(raw.mode) ? raw.mode : null;
        if (!mode || (raw.scope !== 'runtime' && !own(next.schedules, checkId(raw.scope))
          && !values(next.dsfs).some(dsf => dsf.scope === raw.scope || dsf.controller?.scope === raw.scope))) throw new RuntimeError('SCOPE_INVALID', 'Select an available scope and mode.');
        if (!this.schedule(raw.scope).modes.find(option => option.mode === mode)?.ready) throw conflict('SCHEDULE_UNAVAILABLE', 'The selected schedule route is unavailable.');
        next.schedules[raw.scope] = mode;
      } else {
        const dsf = own(next.dsfs, checkId(raw.dsf_id));
        if (!dsf) throw new RuntimeError('DSF_NOT_FOUND', 'DSF is unavailable.', 404);
        if (raw.type === 'rename-dsf') dsf.name = safeName(raw.name);
        else {
          const account = own(next.accounts, checkId(raw.account_id));
          const backend = dsf.backend ?? values(next.tasks).find(task => task.dsf_id === dsf.id
            && (PENDING.has(task.status) || LIVE.has(task.status)))?.backend;
          if (!account?.credential_version || account.extra_usage_disabled !== true || (backend && backend !== 'dsh')) {
            throw conflict('ACCOUNT_UNAVAILABLE', 'Select a supported OpenCode Go credential for this DSF.');
          }
          const version = raw.credential_version ?? account.credential_version;
          if (version !== account.credential_version) throw conflict('CREDENTIAL_CHANGED', 'Refresh the credential version before binding.');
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
    if (!this.schedule(scope).modes.find(option => option.mode === mode)?.ready) throw conflict('SCHEDULE_UNAVAILABLE', 'The selected schedule route is unavailable.');
    this.commit(next => { next.schedules[scope] = mode; });
    return { schedule: this.schedule(scope) };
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
    const parallel = max_parallel ?? old?.max_parallel ?? CAPACITY;
    if (!POOL.test(pool) || !Number.isInteger(parallel) || parallel < 1 || parallel > CAPACITY) {
      throw new RuntimeError('ACCOUNT_POLICY_INVALID', 'Use a valid allowance pool and a concurrency limit from 1 to 6.');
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
    for (const control of this.controls.values()) control.abort.abort('shutdown');
    await Promise.allSettled([...this.controls.values()].map(control => control.finished));
  }
}
