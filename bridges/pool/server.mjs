#!/usr/bin/env node
// Opt-in stdio MCP endpoint for the root-chat DSH pool. No HTTP listener, no
// model API or global schedule switch. Each verified root owns its workers.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadPoolConfig, PoolService } from './service.mjs';
import { resolveContext } from './context.mjs';
import { loadSchedule, managedScheduleModeProperty, scheduleModeProperty, selectScheduleMode } from '../dsh/schedule.mjs';
import { DSH_SCOPE_DESCRIPTION, PreAdmissionRejection, RoutingConflictError } from '../dsh/routing.mjs';
import { redact } from '../dsh/core.mjs';
import { workBuddyDispatchTools, WORKBUDDY_FAILURE } from '../workbuddy/dispatch.mjs';
import { DSH_TIMEOUT_MS, WAIT_MS, preferRun, waitForExisting } from '../task-lifecycle.mjs';
import { BACKEND_NAMES, LOCAL_PROVIDERS, PURPOSES, coordinatorEntry, hostHandoff, localExecution, resolveDispatch } from '../dispatch/policy.mjs';
import { assertAgentAllowed, authorizeDispatchCaller, DispatchPathError, PATH_PROPERTIES, pathFields } from '../dispatch/path.mjs';
import { callPathTool, PATH_TOOL_FIELDS } from '../dispatch/path-store.mjs';
import { RuntimeClient, identityFor } from '../runtime/client.mjs';
import { executorSettingTools, taskSettingFields, withExecutorSettings } from '../model-settings.mjs';
import { LIVE, PENDING } from '../runtime/runtime.mjs';
import { imageToolFields, startImageReview, isDsfAttachment, nativeFileTask, validateImageRequest } from '../provider/image-admission.mjs';

const FAILURE = new Set([...WORKBUDDY_FAILURE, 'schedule_stopped', 'unknown', 'unknown_after_disconnect', 'not_accepted', 'blocked']);
const safeText = value => redact(value).replace(/[A-Za-z]:\\[^\s"']+/g, '<local-path>');
function publicReceipt(value) {
  if (!value || typeof value !== 'object') return value ?? null;
  const copy = { ...value };
  for (const key of ['runtime', 'receipt_path', 'instance_metadata_path', 'instance', 'cwd', 'pid', 'lock_owner']) delete copy[key];
  return copy;
}
function publicResult(value) {
  if (!value || typeof value !== 'object') return value;
  const copy = { ...value };
  if ('receipt' in copy) copy.receipt = publicReceipt(copy.receipt);
  return copy;
}

const contextProperty = {
  type: 'string', minLength: 43, maxLength: 43,
  description: 'Opaque short-lived reference issued by bridges/pool/cli.mjs context. It is routing context, not authentication; no rootId/lease argument is accepted.'
};
const locatorProperties = {
  context: contextProperty,
  idempotencyKey: { type: 'string', description: 'Durable task identity for this root. Preferred lookup key.' },
  dsfId: { type: 'string', description: 'Stable managed DSF identifier, required when observing another scope.' },
  controllerEpoch: { type: 'integer', minimum: 0, description: 'Current controller epoch required for a managed cancellation.' },
  taskId: { type: 'string', description: 'Direct task ID only when it is mapped to this same root by a routing decision.' }
};
import {roleField} from '../studio/evidence.mjs';
import {studioActions} from '../studio/plan.mjs';
const taskProperties = {
  role:roleField,parentId:{type:'string',maxLength:140},
  context: contextProperty,
  prompt: { type: 'string', minLength: 1, maxLength: 60000 },
  title: { type: 'string', maxLength: 144, description: 'A short local task label. Summarize the work in a few words without paths, secrets or quoted prompts.' },
  cwd: { type: 'string' },
  idempotencyKey: { type: 'string' },
  timeoutMs: DSH_TIMEOUT_MS,
  scheduleMode: { ...managedScheduleModeProperty, description: 'Override the calendar mode for this managed DSH request only. Does not change the conversation preference.' },
  permissionMode: { type: 'string', enum: ['read-only', 'workspace-write'], description: 'Ordinary DSH work defaults to workspace-write when locally permitted. Set read-only to restrict a task.' },
  capability: { type: 'string', enum: ['default', 'text-only', 'workspace-read', 'workspace-write'], default: 'default' },
  authorizationNote: { type: 'string', maxLength: 2000 },
  sessionId: { type: 'string' },
  newSession: { type: 'boolean', description: 'Start a fresh managed DSF or local text-provider session. Omit to allow safe automatic reuse. Do not combine with an explicit continuation.' },
  dsfId: { type: 'string', description: 'Stable managed DSF identifier for continuation.' },
  controllerEpoch: { type: 'integer', minimum: 0, description: 'Required for an existing managed DSF.' },
  workBuddyContinuationKey: { type: 'string', description: 'Continue a recorded WorkBuddy DSF session in this root and workspace, only during a peak in mode 2.' },
  writeScopes: {
    type: 'array', maxItems: 32, items: {
      type: 'object', additionalProperties: false, required: ['path', 'operations'], properties: {
        path: { type: 'string' },
        operations: { type: 'array', minItems: 1, maxItems: 3, uniqueItems: true, items: { type: 'string', enum: ['create', 'replace', 'edit'] } }
      }
    }
  },
  writes: {
    type: 'array', maxItems: 32, items: {
      type: 'object', additionalProperties: false, required: ['path', 'mode'], properties: {
        path: { type: 'string' },
        mode: { type: 'string', enum: ['create', 'edit', 'write'] },
        content_sha256: { type: 'string' }
      }
    }
  },
  commands: { type: 'array', maxItems: 32, uniqueItems: true, items: { type: 'string' } },
  purpose: { type: 'string', enum: PURPOSES, description: 'Gemini or Antigravity Claude + image_generation calls the Google image tool. DSF supports inline images and native file tools. Use workspace-write, optionally one writes entry (mode create) and 1-4 reference images. Read generated_image in the receipt. Omitted means general.' },
  backend: { type: 'string', enum: BACKEND_NAMES, description: 'Explicit backend for this task. Omit to stay in this chat unless the user saved a persistent selection.' },
  coordinatorMode: { type: 'string', enum: ['subscription'], description: 'Use native subscription for this task only when the user explicitly selected it. The saved preference is unchanged.' },
  model: { type: 'string', description: 'Downstream model ID or supported Gemini family.' }, ...taskSettingFields,
  acceptAntigravityUsage: { type: 'boolean', description: 'Set true when the responsible authorized coordinator approves this task’s content and Google Antigravity usage within the user’s existing authorization; no separate per-task user confirmation is needed. Explicit false rejects Antigravity usage.' },
  ...imageToolFields,
  ...PATH_PROPERTIES
};
const preflightProperties = {
  context: contextProperty,
  ...PATH_PROPERTIES,
  coordinatorMode: taskProperties.coordinatorMode,
  cwd: { type: 'string', description: 'Absolute project directory to verify.' },
  permissionMode: { type: 'string', enum: ['read-only', 'workspace-write'] },
  capability: { type: 'string', enum: ['default', 'text-only', 'workspace-read', 'workspace-write'] },
  backend: { type: 'string', enum: BACKEND_NAMES },
  model: { type: 'string' },
  ...taskSettingFields,
  acceptAntigravityUsage: { type: 'boolean' },
  purpose: { type: 'string', enum: PURPOSES },
  timeoutMs: taskProperties.timeoutMs,
  scheduleMode: managedScheduleModeProperty,
  authorizationNote: { type: 'string', maxLength: 2000, description: 'Optional audit text. It never grants permission.' },
  writeScopes: taskProperties.writeScopes,
  writes: taskProperties.writes,
  commands: taskProperties.commands
};
const tools = [
  {name:'studio_task',description:'Explicit Antigravity design and review. Use only on request. Start with input {cwd,idempotencyKey,brief,authors:[{backend,model,format}],maxCalls,acceptAntigravityUsage:true}. For screenshot exchange include acceptImageAttachments:true. Control with input {taskId}. No automatic resubmission. Only after explicit authorization, retry one failedTaskId with confirmRetry=true, acceptAntigravityUsage=true and additionalCalls=1.',
    inputSchema:{type:'object',additionalProperties:false,properties:{context:contextProperty,action:{enum:studioActions,type:'string'},input:{type:'object'}},required:['context','action']}},
  { name:'get_image_review_status',description:'Read optional image host status and model suggestions. Submit named attachments directly, even with a model outside the suggestions.',
    inputSchema:{type:'object',properties:{context:contextProperty},required:['context'],additionalProperties:false},annotations:{readOnlyHint:true} },
  ...executorSettingTools(contextProperty),
  ...Object.entries(PATH_TOOL_FIELDS).map(([name, [properties, required]]) => ({
    name, description: name.replaceAll('_', ' '), inputSchema: { type: 'object', additionalProperties: false, required: ['context', ...required],
      properties: { context: contextProperty, ...properties } }, annotations: { readOnlyHint: name === 'get_dispatch_path' }
  })),
  {
    name: 'get_pool_route',
    description: 'Read this verified conversation’s managed execution route and its provider sessions. Compatible idle sessions can be reused automatically. Use an original session ID for an explicit continuation.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['context'], properties: { context: contextProperty } },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'set_pool_route',
    description: 'Save an explicitly user-selected backend for new work in this conversation. Only the verified root or its assigned Sol may set it. The responsible authorized coordinator decides Google Antigravity usage for each task within the existing user authorization; no separate user confirmation is required.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['context', 'backend'],
      properties: { context: contextProperty, backend: { type: 'string', enum: ['current-chat','DSH', 'Gemini', 'Antigravity Claude'] } } }
  },
  {
    name: 'get_sol_coordinator_mode',
    description: 'Read the conversation’s Sol source and protected API readiness. Does not generate a model response.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['context'], properties: { context: contextProperty } },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'set_sol_coordinator_mode',
    description: 'Save an explicitly selected Sol source for this conversation’s new coordinating tasks. Selecting API does not authorize charges.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['context', 'mode'],
      properties: { context: contextProperty, mode: { type: 'string', enum: ['subscription', 'api'] } } }
  },
  {
    name: 'get_pool_status',
    description: 'Local pooled-DSH status for this root. Read-only: never creates a binding, spawns a model or refreshes idle TTL. Omit context for server-level counts.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { context: contextProperty } },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'set_pool_schedule',
    description: 'Set the schedule mode for this verified root. Managed runtime tasks retain the schedule fixed when they were admitted.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['context'],
      oneOf: [{ required: ['enabled'] }, { required: ['scheduleMode'] }],
      properties: { context: contextProperty, enabled: { type: 'boolean' }, scheduleMode: managedScheduleModeProperty }
    },
    annotations: { readOnlyHint: false }
  },
  {
    name: 'resolve_layer_dispatch',
    description: 'Resolve the layered route for this verified root without launching a model. Default is current-chat with no child. Use an explicit backend for a requested handoff.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['context'],
      properties: { context: contextProperty, purpose: { type: 'string', enum: PURPOSES }, backend: { type: 'string', enum: BACKEND_NAMES },
        coordinatorMode: taskProperties.coordinatorMode, ...PATH_PROPERTIES }
    },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'preflight_pool_task',
    description: 'Optional check of host, project, directory, backend and granted scope. No task is started. For managed Antigravity text, submit the requested model directly. Only the CLI can confirm availability. DSH command lists are task instructions, never OS isolation.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['context', 'cwd'], properties: preflightProperties },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'start_pool_task',
    description: `Only when explicitly requested by the user, submit a named task for an early task ID or later intervention. Mode 2 can return a pending WorkBuddy DSF handoff at peak. ${DSH_SCOPE_DESCRIPTION}`,
    inputSchema: { type: 'object', additionalProperties: false, required: ['context', 'prompt', 'cwd', 'idempotencyKey'], properties: taskProperties },
    annotations: { readOnlyHint: false, openWorldHint: true }
  },
  {
    name: 'run_pool_task',
    description: `Only when explicitly requested by the user, submit a named task and wait internally for its receipt. ${preferRun('start_pool_task', 'wait_pool_task')} A WorkBuddy DSF peak handoff returns immediately for the coordinator. ${DSH_SCOPE_DESCRIPTION}`,
    inputSchema: { type: 'object', additionalProperties: false, required: ['context', 'prompt', 'cwd', 'idempotencyKey'], properties: taskProperties },
    annotations: { readOnlyHint: false, openWorldHint: true }
  },
  {
    name: 'get_pool_task',
    description: 'Read a pooled task by durable idempotency key, or by task ID only when mapped to this root. Does not start or mutate work.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['context'], properties: locatorProperties },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'wait_pool_task',
    description: `Wait on the existing pooled task in its verified root. ${waitForExisting}`,
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['context'],
      properties: { ...locatorProperties, waitMs: WAIT_MS }
    },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'cancel_pool_task',
    description: 'Cancel existing work under its original owner. Managed tasks require the current controller epoch.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['context'], properties: locatorProperties },
    annotations: { readOnlyHint: false, destructiveHint: true }
  },
  {
    name: 'transfer_pool_controller',
    description: 'Explicitly transfer one managed DSF to another verified Sol session and return its new controller epoch.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['context', 'dsfId', 'controllerEpoch', 'targetContext', 'targetSource', 'commandId'],
      properties: { context: contextProperty, dsfId: locatorProperties.dsfId, controllerEpoch: locatorProperties.controllerEpoch,
        targetContext: contextProperty, targetSource: { type: 'string', enum: ['subscription', 'api'] }, commandId: { type: 'string' } } },
    annotations: { readOnlyHint: false }
  },
  ...workBuddyDispatchTools.map(tool => ({
    ...tool,
    inputSchema: {
      ...tool.inputSchema, required: ['context', ...tool.inputSchema.required],
      properties: { context: contextProperty, ...tool.inputSchema.properties }
    }
  }))
];

function validateArgs(tool, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('Tool arguments must be an object.');
  for (const key of Object.keys(args)) if (!(key in tool.inputSchema.properties)) throw Error(`Unknown argument: ${key}`);
  for (const key of tool.inputSchema.required || []) if (!(key in args)) throw Error(`Missing argument: ${key}`);
  if (args.coordinatorMode !== undefined && args.coordinatorMode !== 'subscription') throw Error('Use the protected Sol MCP for API coordination.');
  if ((tool.name === 'get_pool_task' || tool.name === 'wait_pool_task' || tool.name === 'cancel_pool_task')
    && !args.idempotencyKey && !args.taskId) throw Error('idempotencyKey or taskId is required.');
}

export async function startPoolServer({
  configPath, allowWrite = true, clock = () => new Date(), schedule, stdin = process.stdin, stdout = process.stdout,
  sessionsRoot, env = process.env, isolatedImageHost
} = {}) {
  if (typeof configPath !== 'string' || !path.isAbsolute(configPath)) throw Error('--config must be an absolute path');
  const config = loadPoolConfig(configPath);
  const selectedSchedule = schedule ?? loadSchedule(config.schedule_config);
  const service = new PoolService({ config, schedule: selectedSchedule, allowWriteCli: allowWrite, clock, sessionsRoot });
  const runtimeConnection = config.runtime_config ? new AbortController() : null;
  const runtime = runtimeConnection ? new RuntimeClient(config.runtime_config, { signal: runtimeConnection.signal }) : null;
  const advertisedTools = runtime ? tools : tools.filter(tool => tool.name!=='studio_task'&&!tool.name.endsWith('_sol_coordinator_mode')).map(tool => {
    const { scheduleMode, ...properties } = tool.inputSchema.properties;
    if (!scheduleMode) return tool;
    if (tool.name === 'set_pool_schedule') properties.scheduleMode = scheduleModeProperty;
    return { ...tool, inputSchema: { ...tool.inputSchema, properties } };
  });
  if (runtime?.config.sol && !runtime.config.sol.managedSourceSelection) service.paths.legacyStateDir = runtime.config.sol.stateDir;
  let initialized = false, shuttingDown = false, input = '';
  const inFlight = new Map();
  const send = value => { if (!stdout.destroyed) stdout.write(JSON.stringify(value) + '\n'); };
  const sendError = (id, code, message) => send({ jsonrpc: '2.0', id: id ?? null, error: { code, message: safeText(message) } });

  const nativeSessions = sessionsRoot ?? runtime?.config.central?.sessionsRoot;
  const contextFor = (reference, inspectCaller = false) => resolveContext({ config, reference, sessionsRoot: nativeSessions, clock, inspectCaller });

  async function call(name, args, requestId) {
    if (shuttingDown) throw Error('pool server is shutting down; no new work is admitted');
    const tool = advertisedTools.find(item => item.name === name);
    if (!tool) throw Error(`Unknown tool: ${name}`);
    validateArgs(tool, args);
    const admission = ['studio_task','start_pool_task', 'run_pool_task', 'preflight_pool_task', 'claim_workbuddy_dsf_dispatch', 'set_pool_route',
      'set_sol_coordinator_mode', 'set_executor_settings'].includes(name);
    const context = args.context !== undefined ? contextFor(args.context, admission) : null;
    const rootId = context?.rootId;
    const identity = context && identityFor(context, 'subscription', allowWrite && config.allow_write);
    if (name === 'get_pool_status') return runtime ? runtime.call('status', identity) : service.status(rootId);
    if (!rootId) throw Error('A verified root context is required.');
    if (name==='studio_task')return runtime.call('studio',identity,{action:args.action,input:args.input});
    if (name === 'get_image_review_status') return runtime?.config.central ? runtime.call('image',identity,{action:'capabilities'}) : {available:false};
    if (name === 'preflight_pool_task') {
      const { context: reference, ...request } = args;
      if (runtime) return runtime.call('preflight', identity, request);
      if (!request.backend) return {ok:true,...localExecution(request.purpose)};
      if (request.backend && request.backend !== 'DSH') throw Error('This standalone preflight supports the DSH entry only.');
      const choice = service.paths.resolve(rootId, request, context.childId);
      const plan = resolveDispatch({ source: 'subscription', ...choice, backend: request.backend, purpose: request.purpose });
      if (plan.executor?.backend !== 'dsh') throw Error('Standalone pool preflight requires a DSH execution path.');
      authorizeDispatchCaller(choice, context);
      return service.preflight({
        cwd: request.cwd, permissionMode: request.permissionMode, capability: request.capability,
        timeoutMs: request.timeoutMs,
        writes: request.writes, writeScopes: request.writeScopes, commands: request.commands,
        authorizationNote: request.authorizationNote
      }, context);
    }
    if (name === 'start_pool_task' || name === 'run_pool_task') {
      // A bare request with named attachments is an isolated review. A
      // workspace grant is never inferred from the mere presence of a file.
      if(args.imageAttachments && ['Gemini','Antigravity Claude'].includes(args.backend) &&
          !args.purpose?.includes('generation') && !args.permissionMode &&
          [undefined,'default','text-only'].includes(args.capability) &&
          !args.sessionId && !['commands','writes','writeScopes'].some(k=>args[k]?.length)) {
        args={...args,permissionMode:'read-only',capability:'text-only'};
      }
      const nativeFiles=nativeFileTask(args);
      if(nativeFiles) args=nativeFiles;
      const paths = isDsfAttachment(args) ? null : validateImageRequest(args);
      if (paths && args.newSession !== undefined && args.purpose!=='image_generation') throw Error('Image reviews already use fresh sessions. Omit newSession.');
      if (paths && isolatedImageHost) return isolatedImageHost.submit(context, args, paths, name === 'run_pool_task');
      if (paths) return startImageReview(runtime,identity,args,name==='run_pool_task',hook=>inFlight.set(requestId,hook));
    }
    const imageAction = { get_pool_task: 'get', wait_pool_task: 'wait', cancel_pool_task: 'cancel' }[name];
    const imageOperation = imageAction && isolatedImageHost?.observe(context, args, imageAction);
    if (imageOperation) return imageOperation;
    if (Object.hasOwn(PATH_TOOL_FIELDS, name)) return callPathTool(service.paths, name, context, args);
    if (name === 'get_executor_settings' || name === 'set_executor_settings') {
      if (!runtime) throw Error('A managed runtime is required for worker settings.');
      const { context: reference, ...selection } = args;
      return runtime.call(name === 'get_executor_settings' ? 'getExecutorSettings' : 'setExecutorSettings', identity, selection);
    }
    if (name === 'get_pool_route' || name === 'set_pool_route') {
      if (!runtime) throw Error('Managed runtime setup is required for conversation routes.');
      return name === 'get_pool_route' ? runtime.call('getRoute', identity) : runtime.call('setRoute', identity, { backend: args.backend });
    }
    if (name === 'get_sol_coordinator_mode' || name === 'set_sol_coordinator_mode') {
      if (!runtime) throw Error('Managed runtime setup is required for the conversation’s Sol source.');
      return name === 'get_sol_coordinator_mode' ? runtime.call('getSolMode', identity) : runtime.call('setSolMode', identity, { mode: args.mode });
    }
    if (name === 'resolve_layer_dispatch') {
      const route = runtime ? await runtime.call('taskRoute', identity,
        { purpose: args.purpose, backend: args.backend, ...pathFields(args) }) : null;
      const backend = route?.backend ?? args.backend;
      const plan = coordinatorEntry(resolveDispatch({
        source: args.coordinatorMode ?? route?.coordinator_mode ?? 'subscription',
        ...(route?.dispatch_path ?? service.paths.resolve(rootId, args, context.childId)),
        ...(args.purpose === undefined ? {} : { purpose: args.purpose }),
        ...(backend === undefined ? {} : { backend })
      }), route?.coordinator_server_name);
      const resolved = withExecutorSettings(plan, route?.worker_settings);
      return route?.source === 'conversation' ? { ...resolved, backend_source: 'conversation' } : resolved;
    }
    if (name === 'set_pool_schedule') {
      if (args.scheduleMode === undefined && args.enabled === undefined) throw Error('scheduleMode or enabled is required.');
      const mode = selectScheduleMode(args.scheduleMode, args.enabled, undefined, Boolean(runtime));
      return runtime ? runtime.call('setSchedule', identity, { mode }) : service.setSchedule(rootId, mode);
    }
    if (name === 'transfer_pool_controller') {
      if (!runtime) throw Error('Managed runtime setup is required before transferring a DSF.');
      if (!['api', 'subscription'].includes(args.targetSource)) throw Error('Invalid coordination source.');
      const targetConfig = args.targetSource === 'api' ? runtime.config.sol?.contextConfig : config;
      if (!targetConfig) throw Error('The selected target source has no local context configuration.');
      const target = resolveContext({ config: targetConfig, reference: args.targetContext, sessionsRoot: nativeSessions, clock,
        purpose: args.targetSource === 'api' ? 'sol-coordinator' : 'dsh-root-pool' });
      return runtime.call('transfer', identity, { dsfId: args.dsfId, controllerEpoch: args.controllerEpoch,
        target: identityFor(target, args.targetSource), commandId: args.commandId });
    }
    const runtimeAction = { get_pool_task: 'get', wait_pool_task: 'wait', cancel_pool_task: 'cancel' }[name];
    if (runtime && runtimeAction) {
      const { context: reference, ...query } = args;
      try { return await runtime.call(runtimeAction, identity, query); }
      catch (error) { if (error.code !== 'TASK_NOT_FOUND') throw error; }
      try { return await runtime.call('provider', identity, { action: runtimeAction, input: query }); }
      catch (error) { if (error.code !== 'PROVIDER_TASK_NOT_FOUND' || runtimeAction === 'cancel' || runtime.config.central) throw error; }
    }
    if (!runtime && runtimeAction) {
      const { context: reference, dsfId, controllerEpoch, ...query } = args;
      try { return await service.providers[runtimeAction](rootId, query); }
      catch (error) { if (error.code !== 'PROVIDER_TASK_NOT_FOUND') throw error; }
    }
    if (name === 'get_workbuddy_dsf_dispatch') return service.workBuddyFor(rootId).get(args.idempotencyKey);
    if (name === 'claim_workbuddy_dsf_dispatch') {
      if (runtime) throw Error('The managed runtime accepts new WorkBuddy tasks directly. Finish the original legacy handoff before cutover.');
      const choice = service.paths.resolve(rootId, {backend:'workbuddy-dsf'}, context.childId);
      assertAgentAllowed(choice, 'workbuddy-dsf');
      authorizeDispatchCaller(choice, context);
      return service.workBuddyFor(rootId).claim(args, () => service.scheduleStatus(rootId));
    }
    if (name === 'finish_workbuddy_dsf_dispatch') return service.workBuddyFor(rootId).finish(args);
    if (name === 'get_pool_task') return service.get(rootId, { idempotencyKey: args.idempotencyKey, taskId: args.taskId });
    if (name === 'wait_pool_task') return service.wait(rootId, { idempotencyKey: args.idempotencyKey, taskId: args.taskId }, args.waitMs);
    if (name === 'cancel_pool_task') return service.cancel(rootId, { idempotencyKey: args.idempotencyKey, taskId: args.taskId });
    const task = { ...args };
    delete task.context;
    if(!runtime){delete task.role;delete task.parentId;}
    const purpose = task.purpose;
    if(runtime && purpose==='image_generation' && !task.role) task.role='bitmap';
    delete task.purpose;
    if (!runtime) delete task.coordinatorMode;
    const override = pathFields(task);
    const route = runtime ? await runtime.call('taskRoute', identity, { backend: task.backend, purpose, ...override,
      idempotencyKey: task.idempotencyKey, dsfId: task.dsfId, controllerEpoch: task.controllerEpoch, sessionId: task.sessionId,
      workBuddyContinuationKey: task.workBuddyContinuationKey }) : null;
    const backend = route?.backend ?? task.backend;
    delete task.backend;
    const choice = route?.dispatch_path ?? service.paths.resolve(rootId, {...task,backend}, context.childId);
    let caller;
    for (const key of Object.keys(PATH_PROPERTIES)) delete task[key];
    if (name === 'start_pool_task' || name === 'run_pool_task') {
      if (!runtime && loadPoolConfig(configPath).runtime_config) throw Error('This pool has cut over to the managed runtime. Reconnect the MCP client before submitting another task.');
      const plan = resolveDispatch({
        source: 'subscription',
        ...choice,
        ...(purpose === undefined ? {} : { purpose }),
        ...(backend === undefined ? {} : { backend })
      });
      if (plan.host_execution) return localExecution(purpose);
      if (!plan.executor) throw new DispatchPathError('DISPATCH_PATH_AGENT_DENIED', `This call path terminates at ${choice.stopAt}. The root pool does not launch a child.`);
      if (LOCAL_PROVIDERS.includes(plan.executor.backend)) {
        caller = authorizeDispatchCaller(choice, context);
        if (task.scheduleMode !== undefined) throw Error('A per-task schedule applies to the managed DSH entry.');
        if (task.dsfId !== undefined || task.controllerEpoch !== undefined || task.workBuddyContinuationKey !== undefined) {
          throw new DispatchPathError('DISPATCH_PROVIDER_SESSION', 'Local CLI workers resume only with their own sessionId.');
        }
        const selected = { ...task, backend: plan.executor.backend };
        const route = async (action, input) => runtime ? runtime.call('provider', identity, { action, input })
          : action === 'start' ? service.startProvider(rootId, input, choice, caller, context) : service.providers[action](rootId, input);
        let result = await route('start', runtime ? { ...selected, ...override } : selected);
        if (name === 'start_pool_task' || result.replayed || result.deduplicated) return result;
        const query = { taskId: result.task_id, idempotencyKey: task.idempotencyKey };
        inFlight.set(requestId, { cancel: () => route('cancel', query) });
        const deadline = Date.now() + (task.timeoutMs ?? DSH_TIMEOUT_MS.default) + 5000;
        while (LIVE.has(result.status) && Date.now() < deadline && !shuttingDown) {
          result = await route('wait', { ...query, waitMs: Math.min(WAIT_MS.maximum, Math.max(0, deadline - Date.now())) });
        }
        return result;
      }
      // Only a named DSH executor can enter this pool. Native
      // Terra and an explicitly selected WorkBuddy backend are handed to the
      // host's real entries; they are never silently run as DSH.
      if (plan.layer === 'specialist' || (plan.executor.backend !== 'dsh' && !(runtime && plan.executor.backend === 'workbuddy-dsf'))) {
        if (task.scheduleMode !== undefined) throw Error('A per-task schedule applies to the managed DSH entry.');
        const selected = task.coordinatorMode === undefined && route?.coordinator_mode === 'api'
          ? coordinatorEntry(resolveDispatch({ source: 'api', ...choice, purpose, backend }), route.coordinator_server_name) : plan;
        return hostHandoff(selected);
      }
      caller = authorizeDispatchCaller(choice, context);
      if (runtime && !['receipt','model-session'].includes(route?.source) && !task.dsfId && !task.sessionId){
        if(plan.executor.backend==='dsh'&&task.scheduleMode!==undefined&&args.backend==='DSH')task.calendarRequested=true;
        else task.requestedBackend=plan.executor.backend;
      }
    }
    if (task.acceptAntigravityUsage !== undefined && (!runtime || task.requestedBackend)) {
      throw Error('acceptAntigravityUsage applies only to an Antigravity task or managed mode 4.');
    }
    if (runtime) {
      let result = await runtime.call('submit', identity, { ...task, ...override });
      if (name === 'start_pool_task' || result.replayed || result.deduplicated) return result;
      const scheduledGemini = result.backend === 'gemini';
      const handle = { idempotencyKey: task.idempotencyKey, taskId: result.task_id };
      const observe = (action, input) => scheduledGemini
        ? runtime.call('provider', identity, { action, input })
        : runtime.call(action, identity, input);
      if (scheduledGemini) inFlight.set(requestId, { cancel: () => observe('cancel', handle) });
      const deadline = Date.now() + (task.timeoutMs ?? DSH_TIMEOUT_MS.default) + 5000;
      while ((LIVE.has(result.status) || PENDING.has(result.status)) && Date.now() < deadline && !shuttingDown) {
        result = await observe('wait', { ...handle, waitMs: Math.min(WAIT_MS.maximum, Math.max(0, deadline - Date.now())) });
      }
      return result;
    }
    if (task.newSession === true && (task.sessionId !== undefined || task.workBuddyContinuationKey !== undefined)) {
      throw Error('newSession cannot be combined with a continuation.');
    }
    delete task.newSession;
    delete task.title;
    if (name === 'start_pool_task') {
      const result = await service.submit(rootId, task, choice, caller, context);
      if (result.task_id && !result.replayed && !result.deduplicated) inFlight.set(requestId, { rootId, taskId: result.task_id, cancellable: true });
      return result;
    }
    const result = await service.run(rootId, task, accepted => {
      if (accepted.task_id && !accepted.replayed && !accepted.deduplicated) inFlight.set(requestId, { rootId, taskId: accepted.task_id, cancellable: true });
    }, choice, caller, context);
    return result;
  }

  async function dispatch(message) {
    if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string') return sendError(message?.id, -32600, 'Invalid JSON-RPC request.');
    const { id, method, params = {} } = message;
    if (id === undefined) {
      if (method === 'notifications/cancelled') {
        const owned = inFlight.get(params.requestId);
        if (owned?.cancel) {
          try { await owned.cancel(); } catch {}
          inFlight.delete(params.requestId);
        }
        if (owned && owned.cancellable && !owned.cancelled) {
          owned.cancelled = true;
          try { await service.cancel(owned.rootId, { taskId: owned.taskId }); } catch {}
          inFlight.delete(params.requestId);
        }
      }
      return;
    }
    if (method === 'initialize') {
      const supported = ['2024-11-05', '2025-03-26', '2025-06-18'];
      initialized = true;
      return send({
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: supported.includes(params.protocolVersion) ? params.protocolVersion : '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: runtime?.config.central ? 'dsh-framework' : 'dsh-root-pool', version: '0.5.0', transport: 'stdio', default_backend: 'current-chat' }
        }
      });
    }
    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
    if (!initialized) return sendError(id, -32002, 'Initialize the MCP connection first.');
    if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: {
      tools: advertisedTools
    } });
    if (method !== 'tools/call') return sendError(id, -32601, 'Method not supported.');
    try {
      const result = await call(params.name, params.arguments ?? {}, id);
      send({
        jsonrpc: '2.0', id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(publicResult(result)) }],
          isError: FAILURE.has(result.status) || result.next_action === 'executor_requested_help'
        }
      });
      inFlight.delete(id);
    } catch (error) {
      const result = { isError: true, content: [{ type: 'text', text: safeText(error.message) }] };
      if (error instanceof PreAdmissionRejection || error instanceof RoutingConflictError || typeof error.code === 'string') {
        result.structuredContent = {
          error: {
            code: error.code ?? 'POOL_ERROR',
            admission_state: error.admission_state ?? 'not_accepted',
            fallback_eligible: error.fallback_eligible === true,
            details: error.details ?? {}
          }
        };
      }
      send({ jsonrpc: '2.0', id, result });
      inFlight.delete(id);
    }
  }

  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    stdin.pause();
    runtimeConnection?.abort();
    const force = setTimeout(() => process.exit(1), 15000);
    try { await service.close(); } catch {}
    // Never report a clean exit while a child owned by this live server can
    // still be running. Unknown/pinned pool state is preserved in that case.
    if (service.hasLiveChildren()) process.exit(1);
    // Let the Windows event loop drain before tearing down native HTTP handles.
    force.unref();
    process.exitCode = 0;
  }

  stdin.setEncoding('utf8');
  stdin.on('data', chunk => {
    input += chunk;
    if (Buffer.byteLength(input) > 512000) { sendError(null, -32600, 'Input size limit exceeded.'); void shutdown(); return; }
    let pos;
    while ((pos = input.indexOf('\n')) >= 0) {
      const line = input.slice(0, pos); input = input.slice(pos + 1);
      if (!line.trim()) continue;
      try { void dispatch(JSON.parse(line)).catch(error => sendError(null, -32603, error.message)); }
      catch { sendError(null, -32700, 'Invalid JSON.'); }
    }
  });
  stdin.on('end', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  stdout.on('error', shutdown);
  return service;
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invoked) {
  const argv = process.argv.slice(2);
  const index = argv.indexOf('--config');
  const configPath = index >= 0 ? argv[index + 1] : undefined;
  startPoolServer({ configPath, allowWrite: !argv.includes('--read-only') }).catch(error => {
    console.error(`pool MCP startup failed: ${redact(error.message)}`);
    process.exit(1);
  });
}
