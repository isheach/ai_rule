#!/usr/bin/env node
// Compatibility/diagnostic one-shot runner. The production path is the pooled
// stdio MCP server; this wrapper uses the SAME service, strict pool handles and
// routing coordinator so no second routing stack exists.
import fs from 'node:fs';
import path from 'node:path';
import { loadPoolConfig, PoolService } from './service.mjs';
import { loadSchedule, selectScheduleMode } from '../dsh/schedule.mjs';
import { resolveRootChain } from './host.mjs';
import { issueContext, resolveContext } from './context.mjs';
import { authorizeDispatchCaller } from '../dispatch/path.mjs';
import { discoverDsh, redact } from '../dsh/core.mjs';
import { DSH_TIMEOUT_MS, WAIT_MS } from '../task-lifecycle.mjs';
import { RuntimeClient } from '../runtime/client.mjs';
import { LIVE, PENDING } from '../runtime/runtime.mjs';

const argv = process.argv.slice(2);
const opt = name => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const fail = (message, code = 1) => { console.error(JSON.stringify({ error: redact(message) })); process.exit(code); };
const configPath = opt('config');
if (!configPath || !path.isAbsolute(configPath)) fail('--config must be an absolute path');
let config, service;
try {
  config = loadPoolConfig(configPath);
  const childId = process.env.CODEX_THREAD_ID;
  if (!childId) fail('CODEX_THREAD_ID is unavailable; refusing to guess a root');
  const resolved = resolveRootChain({ childId, allowRoot: Boolean(config.runtime_config) });
  const inputFile = opt('input');
  let raw;
  try { raw = inputFile ? fs.readFileSync(inputFile, 'utf8') : fs.readFileSync(0, 'utf8'); } catch { fail('request input unreadable'); }
  let input;
  try { input = JSON.parse(raw); } catch { fail('request JSON invalid'); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('request must be an object');
  if (!['run', 'get', 'wait', 'cancel', 'status', 'set-schedule'].includes(input.action)) fail('action must be run/get/wait/cancel/status/set-schedule');
  const runtime = config.runtime_config ? new RuntimeClient(config.runtime_config) : null;
  const actor = { scope: resolved.rootChatId, session_id: resolved.childId, source: 'subscription', allow_write: !argv.includes('--read-only') && config.allow_write };
  if (runtime) actor.context_ref = issueContext({ config }).context_ref;
  if (!runtime) service = new PoolService({ config, schedule: loadSchedule(config.schedule_config),
    allowWriteCli: actor.allow_write, clock: () => new Date() });
  const locator = input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : { taskId: input.taskId };
  if (runtime && input.dsfId) locator.dsfId = input.dsfId;
  if (runtime && input.controllerEpoch !== undefined) locator.controllerEpoch = input.controllerEpoch;
  if (!['status', 'set-schedule'].includes(input.action) && !locator.idempotencyKey && !locator.taskId) fail('idempotencyKey or taskId required');
  const observe = async (action, query, backend) => {
    if (backend !== 'gemini') {
      try { return await runtime.call(action, actor, query); }
      catch (error) { if (backend || error.code !== 'TASK_NOT_FOUND') throw error; }
    }
    return runtime.call('provider', actor, { action, input: query });
  };
  let result;
  if(input.action==='run'&&!input.backend&&!input.dsfId&&!input.sessionId&&!input.workBuddyContinuationKey){
    result={status:'host_execution',backend:'current-chat',dispatched:false,model_call:false,task_created:false};
  }else if (input.action === 'run') {
    if (input.backend !== undefined && input.backend !== 'DSH') fail('Use the pooled MCP to explicitly choose another backend.');
    const task = {
      prompt: input.prompt, cwd: input.cwd, idempotencyKey: input.idempotencyKey,
      timeoutMs: input.timeoutMs ?? DSH_TIMEOUT_MS.default,
      ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
      ...(input.capability ? { capability: input.capability } : {}),
      ...(input.authorizationNote ? { authorizationNote: input.authorizationNote } : {}),
      ...(input.writes ? { writes: input.writes } : {}),
      ...(input.writeScopes ? { writeScopes: input.writeScopes } : {}),
      ...(input.commands ? { commands: input.commands } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.workBuddyContinuationKey !== undefined ? { workBuddyContinuationKey: input.workBuddyContinuationKey } : {})
    };
    if (!runtime) {
      if (input.scheduleMode !== undefined || input.acceptAntigravityUsage !== undefined) fail('Use the managed runtime for per-task scheduling and Antigravity consent.');
      const reference = issueContext({ config }).context_ref;
      const context = resolveContext({ config, reference, inspectCaller: true });
      const choice = service.paths.resolve(context.rootId, {backend:'dsh'}, context.childId);
      result = await service.run(resolved.rootChatId, task, null, choice, authorizeDispatchCaller(choice, context), context);
    } else {
      for (const key of ['scheduleMode', 'acceptAntigravityUsage', 'title', 'dsfId', 'controllerEpoch',
        'model', 'reasoningEffort', 'settingsRef', 'newSession']) {
        if (input[key] !== undefined) task[key] = input[key];
      }
      if (input.imageAttachments !== undefined || input.acceptImageAttachments !== undefined) {
        task.imageAttachments=input.imageAttachments;
        task.acceptImageAttachments=input.acceptImageAttachments;
      }
      if(input.backend&&input.scheduleMode!==undefined)task.calendarRequested=true;
      else if(input.backend)task.requestedBackend='dsh';
      result = await runtime.call('submit', actor, task);
      const deadline = Date.now() + task.timeoutMs + 5000;
      while (!result.replayed && (LIVE.has(result.status) || PENDING.has(result.status)) && Date.now() < deadline) {
        result = await observe('wait', { taskId: result.task_id, waitMs: Math.min(WAIT_MS.maximum, Math.max(0, deadline - Date.now())) }, result.backend);
      }
    }
  } else if (input.action === 'status') {
    result = runtime ? await runtime.call('status', actor, null) : service.status(resolved.rootChatId);
  } else if (input.action === 'set-schedule') {
    if (input.scheduleMode === undefined && input.enabled === undefined) fail('scheduleMode or enabled is required');
    const mode = selectScheduleMode(input.scheduleMode, input.enabled, undefined, Boolean(runtime));
    result = runtime ? await runtime.call('setSchedule', actor, { mode }) : service.setSchedule(resolved.rootChatId, mode);
  } else if (input.action === 'get') {
    result = runtime ? await observe('get', locator) : service.get(resolved.rootChatId, locator);
  } else if (input.action === 'wait') {
    result = runtime ? await observe('wait', { ...locator, waitMs: input.waitMs }) : await service.wait(resolved.rootChatId, locator, input.waitMs ?? undefined);
  } else {
    result = runtime ? await observe('cancel', locator) : await service.cancel(resolved.rootChatId, locator);
  }
  const receipt = result.receipt ?? null;
  process.stdout.write(JSON.stringify({
    task_id: result.task_id, status: result.status, backend: result.backend,
    ...(result.next_action ? { next_action: result.next_action, attempt_number: result.attempt_number, max_attempts: result.max_attempts } : {}),
    ...(result.counts_toward_attempt_limit === false ? { counts_toward_attempt_limit:false, failure_origin:result.failure_origin,
      dispatch_number:result.dispatch_number, executor_failures:result.executor_failures } : {}),
    ...(result.image_transport ? {image_transport:result.image_transport,attachments:result.attachments,dispatched:result.dispatched}:{}),
    ...(result.image_projection ? { image_projection: result.image_projection } : {}),
    ...(result.quota_wait ? { quota_wait: result.quota_wait } : {}),
    ...(result.quota_recovery ? { quota_recovery: result.quota_recovery } : {}),
    ...(result.history_projection ? { history_projection:result.history_projection } : {}),
    ...(result.upstream_outcome ? { upstream_outcome:result.upstream_outcome,automatic_replay:false } : {}),
    ...(result.error_code ? { error_code: result.error_code } : {}),
    ...(result.dsf_id ? { dsf_id: result.dsf_id, controller_epoch: result.controller_epoch,
      admitted_controller_epoch: result.admitted_controller_epoch } : {}),
    ...(result.dispatch_caller ? { dispatch_caller: result.dispatch_caller } : {}),
    receipt_path: receipt?.receipt_path ?? null, answer: receipt?.answer ?? result.answer ?? result.workbuddy_dispatch?.answer ?? null,
    ...(result.schedule_at_admission ? { schedule_at_admission: result.schedule_at_admission } : {}),
    ...(result.workbuddy_dispatch ? { admission_state: result.admission_state, workbuddy_dispatch: result.workbuddy_dispatch } : {}),
    ...(['status', 'set-schedule'].includes(input.action) ? { schedule: result.schedule } : {})
  }) + '\n');
  await service?.close();
  process.exitCode = input.action === 'run' && (result.status !== 'completed' || result.next_action === 'executor_requested_help') ? 2 : 0;
} catch (error) {
  try { await service?.close(); } catch {}
  console.error(JSON.stringify({ error: redact(error.message), ...(error.code ? { error_code: error.code } : {}) }));
  process.exitCode = 1;
}
