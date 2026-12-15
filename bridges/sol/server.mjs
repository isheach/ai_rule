import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { redact } from '../dsh/core.mjs';
import { DSH_SCOPE_DESCRIPTION } from '../dsh/routing.mjs';
import { managedScheduleModeProperty, scheduleModeProperty } from '../dsh/schedule.mjs';
import { resolveContext } from '../pool/context.mjs';
import { DSH_TIMEOUT_MS, WAIT_MS, preferRun, validateWaitMs, waitForExisting } from '../task-lifecycle.mjs';
import { COORDINATOR_MODES, EXECUTION_BACKENDS, EXECUTION_PERMISSIONS, loadSolConfig, object, discardLegacyEnvironment, SERVICE } from './config.mjs';
import { ResponsesClient } from './responses.mjs';
import { SolService } from './service.mjs';
import { PURPOSES } from '../dispatch.mjs';
import { RuntimeClient, identityFor } from '../runtime/client.mjs';
import { PATH_PROPERTIES, pathFields } from '../dispatch/path.mjs';
import { executorSettingTools, taskSettingFields } from '../model-settings.mjs';
import { callPathTool, PATH_TOOL_FIELDS } from '../dispatch/path-store.mjs';
import { imageToolFields, startImageReview, validateImageRequest } from '../provider/image-admission.mjs';

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const text = { type: 'string' };
const choices = (...values) => ({ type: 'string', enum: values });
const source = choices(...COORDINATOR_MODES);
const task = { idempotencyKey: text, taskId: text };
import {roleField} from '../studio/evidence.mjs';
const handoff = {
  role:roleField,parentId:text,scheduleMode:managedScheduleModeProperty,
  ...task, dsfId: text, controllerEpoch: { type: 'integer', minimum: 0 }, coordinatorMode: source, backend: choices(...EXECUTION_BACKENDS), purpose: choices(...PURPOSES), goal: text, cwd: text,
  permissionMode: choices(...EXECUTION_PERMISSIONS), authorizationNote: text, constraints: text, contextSummary: text,
  acceptance: text, title: { type: 'string', description: 'Optional short, nonsecret name shown in the local task list.' },
  acceptSolCharges: { type: 'boolean', description: 'Explicit user consent for this task’s protected Sol Responses charges. Choosing API as a preference is separate.' },
  acceptTerraCharges: { type: 'boolean', description: 'Explicit billing consent for a specialist API Terra task. Required before the protected Terra client sends a response.' },
  acceptAntigravityUsage: { type: 'boolean', description: 'Set true when the responsible authorized coordinator approves sending this task’s content to Google Antigravity and using its allowance within the user’s existing authorization; no separate per-task user confirmation is needed. Explicit false rejects Antigravity usage.' },
  ...imageToolFields,
  model: text, sessionId: text,
  newSession: { type: 'boolean', description: 'Start a fresh managed DSF or local text-provider session. Omit to allow safe automatic reuse. Do not combine with an explicit continuation.' },
  ...taskSettingFields, ...PATH_PROPERTIES,
  providerChildren: { type: 'array', items: choices('gemini', 'claude'), uniqueItems: true, description: 'Optional local provider collaborators for independent child work, only when the authorized parent handoff lists them and the API Sol chooses to use one. The gemini option also requires the parent handoff to carry acceptAntigravityUsage:true.' },
  acceptPeerCharges: { type: 'boolean', description: 'Explicit billing consent for Sol to call available Terra or Luna collaborators when this API coordination needs one. No calls are made merely by enabling consent.' },
  timeoutMs: { type: 'integer', minimum: DSH_TIMEOUT_MS.minimum, maximum: DSH_TIMEOUT_MS.maximum,
    description: 'Total coordination budget. The local API Sol configuration can impose a lower maximum and defines the default.' },
  capability: choices('default', 'text-only', 'workspace-read', 'workspace-write'),
  writeScopes: { type: 'array', items: { type: 'object' } }, writes: { type: 'array', items: { type: 'object' } },
  commands: { type: 'array', items: text }
};
delete handoff.taskId;
const requireHandoff = ['idempotencyKey', 'goal', 'cwd', 'acceptance'];
const tool = (name, description, properties = {}, required = [], readOnlyHint = false) => ({
  name, description, inputSchema: { type: 'object', properties: { context: text, ...properties }, required: ['context', ...required], additionalProperties: false },
  annotations: { readOnlyHint }
});
const TOOLS = [
  tool('get_image_review_status','Check the shared Antigravity image review channel without sending any images.',{},[],true),
  ...executorSettingTools(text),
  ...Object.entries(PATH_TOOL_FIELDS).map(([name, [properties, required]]) => tool(name, name.replaceAll('_', ' '), properties, required, name === 'get_dispatch_path')),
  tool('get_sol_entry_structure', 'Read the verified root’s current entry structure.', {}, [], true),
  tool('set_sol_entry_structure', 'Set only the verified root’s entry structure for future work.', { entryStructure: PATH_PROPERTIES.entryStructure }, ['entryStructure']),
  tool('get_sol_coordinator_mode', 'Read the selected Sol source for this verified Codex root, without an API call.', {}, [], true),
  tool('set_sol_coordinator_mode', 'Set this verified Codex root’s source for future work only, without an API call.', { mode: source }, ['mode']),
  tool('resolve_layer_dispatch', 'Resolve the layered model route for this root without a model call. Unassigned work stays with the current chat. Specify an authorized backend only when requested.', {
    purpose: choices(...PURPOSES), backend: choices(...EXECUTION_BACKENDS), ...PATH_PROPERTIES
  }, [], true),
  tool('transfer_sol_dsf_controller', 'Transfer a managed API Sol DSF to another verified Sol session.', { dsfId: text, controllerEpoch: { type: 'integer' }, targetContext: text, targetSource: source, commandId: text }, ['dsfId', 'controllerEpoch', 'targetContext', 'targetSource', 'commandId']),
  tool('get_sol_schedule', 'Read the DSH root pool schedule and current phase.', {}, [], true),
  tool('set_sol_schedule', 'Set the requested root-pool mode. Managed runtime tasks retain the day and route policy fixed at admission.', { scheduleMode: scheduleModeProperty }, ['scheduleMode']),
  tool('start_sol_coordination', `Start API Sol coordination for an early task ID or later intervention. Keep the returned task ID and the original idempotency key. ${DSH_SCOPE_DESCRIPTION}`, handoff, requireHandoff),
  tool('run_sol_coordination', `Start and wait for one API Sol coordination. ${preferRun('start_sol_coordination', 'wait_sol_coordination')} Recover an interrupted call with the original idempotency key. ${DSH_SCOPE_DESCRIPTION}`, handoff, requireHandoff),
  tool('get_sol_coordination', 'Read the original API coordination receipt by its root-scoped idempotency key.', task, ['idempotencyKey'], true),
  tool('wait_sol_coordination', `Wait for existing coordination in this verified root. ${waitForExisting}`, { ...task, waitMs: WAIT_MS }, ['idempotencyKey'], true),
  tool('cancel_sol_coordination', 'Request cancellation of this connection’s originally owned coordination and report the confirmed outcome.', task, ['idempotencyKey'])
];

function validate(tool, args) {
  object(args, Object.keys(tool.inputSchema.properties), 'MCP arguments');
  for (const key of tool.inputSchema.required) if (!Object.hasOwn(args, key)) throw Error(`Missing ${key}.`);
  for (const [key, value] of Object.entries(args)) {
    const { type, enum: allowed } = tool.inputSchema.properties[key];
    const matches = type === 'integer' ? Number.isSafeInteger(value) : type === 'array' ? Array.isArray(value) : typeof value === type;
    if (!matches || (allowed && !allowed.includes(value))) throw Error(`Invalid ${key}.`);
  }
}

export function startSolServer({ configPath, stdin = process.stdin, stdout = process.stdout, callBroker, clock, sessionsRoot,
  dispatch = {}, identifyEntryCaller, isolatedImageHost } = {}) {
  const config = loadSolConfig(configPath);
  discardLegacyEnvironment(config);
  const responses = new ResponsesClient({ config, callBroker });
  const service = new SolService({ config, responses, clock, dispatch });
  const runtime = config.pool.runtime_config ? new RuntimeClient(config.pool.runtime_config) : null;
  const tools = runtime ? TOOLS.map(item => item.name === 'set_sol_schedule' ? {
    ...item, inputSchema: { ...item.inputSchema, properties: { ...item.inputSchema.properties, scheduleMode: managedScheduleModeProperty } }
  } : item) : TOOLS;
  const nativeSessions = sessionsRoot ?? runtime?.config.central?.sessionsRoot;
  const managedPreferences = config.managedSourceSelection;
  const runs = new Map();
  let initialized = false;
  let input = '';
  let closing = false;
  const send = value => { if (!stdout.destroyed) stdout.write(JSON.stringify(value) + '\n'); };
  const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
  const error = (id, code, message) => send({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

  async function call(name, args, id) {
    if (closing) throw Error('The coordinator is shutting down.');
    const selected = tools.find(tool => tool.name === name);
    if (!selected) throw Error('Unknown Sol coordinator tool.');
    validate(selected, args);
    const inspectCaller = ['start_sol_coordination', 'run_sol_coordination', 'set_executor_settings'].includes(name);
    const contextRecord = resolveContext({ config: config.contextConfig, reference: args.context, purpose: SERVICE, sessionsRoot: nativeSessions, inspectCaller });
    const { rootId } = contextRecord;
    const identity = identityFor(contextRecord, 'api', config.pool.allow_write);
    if (name === 'get_image_review_status') return runtime?.config.central ? runtime.call('image',identity,{action:'capabilities'}) : {available:false};
    if (name === 'start_sol_coordination' || name === 'run_sol_coordination') {
      const paths = validateImageRequest(args);
      if (paths && args.newSession !== undefined) throw Error('Image reviews already use fresh sessions. Omit newSession.');
      if (paths && isolatedImageHost) return isolatedImageHost.submit(contextRecord, args, paths, name === 'run_sol_coordination');
      if (paths) {
        try { return await startImageReview(runtime,identity,args,name==='run_sol_coordination',hook=>runs.set(id,hook)); }
        finally { runs.delete(id); }
      }
    }
    const imageAction = { get_sol_coordination: 'get', wait_sol_coordination: 'wait', cancel_sol_coordination: 'cancel' }[name];
    const imageOperation = imageAction && isolatedImageHost?.observe(contextRecord, args, imageAction);
    if (imageOperation) return imageOperation;
    const role = identifyEntryCaller?.(contextRecord);
    if (['astra', 'sol', 'user', 'host', 'other'].includes(role)) contextRecord.caller = { role, evidence: 'trusted_host_adapter' };
    identity.role = contextRecord.caller?.role;
    const { context, idempotencyKey: key, taskId } = args;
    if (name === 'get_executor_settings' || name === 'set_executor_settings') {
      if (!runtime) throw Error('A managed runtime is required for worker settings.');
      const { context: reference, ...selection } = args;
      return runtime.call(name === 'get_executor_settings' ? 'getExecutorSettings' : 'setExecutorSettings', identity, selection);
    }
    if (name === 'get_sol_coordinator_mode') return managedPreferences ? runtime.call('getSolMode', identity) : service.mode(rootId);
    if (name === 'set_sol_coordinator_mode') return managedPreferences ? runtime.call('setSolMode', identity, { mode: args.mode }) : service.setMode(rootId, args.mode);
    if (Object.hasOwn(PATH_TOOL_FIELDS, name)) return callPathTool(service.paths, name, contextRecord, args);
    if (name === 'get_sol_entry_structure' || name === 'set_sol_entry_structure') {
      const path = name === 'get_sol_entry_structure' ? service.paths.get(rootId) : service.paths.set(rootId, contextRecord.childId, args);
      return { ...path, entry_structure: path.dispatch_path.entryStructure, entry_structure_source: path.path_source };
    }
    if (name === 'resolve_layer_dispatch') {
      const resolution = { purpose: args.purpose, backend: args.backend, ...pathFields(args) };
      return managedPreferences ? runtime.call('sol', identity, { action: 'resolve', input: resolution })
        : service.resolve(rootId, Object.fromEntries(Object.entries(resolution).filter(([, value]) => value !== undefined)), contextRecord.childId);
    }
    if (name === 'get_sol_schedule') return runtime ? (await runtime.call('status', identity)).schedule : service.schedule(rootId);
    if (name === 'set_sol_schedule') return runtime ? (await runtime.call('setSchedule', identity, { mode: args.scheduleMode })).schedule : service.setSchedule(rootId, args.scheduleMode);
    if (name === 'transfer_sol_dsf_controller') {
      if (!runtime) throw Error('Managed runtime setup is required before transferring a DSF.');
      const target = resolveContext({ config: args.targetSource === 'api' ? config.contextConfig : config.pool,
        reference: args.targetContext, purpose: args.targetSource === 'api' ? SERVICE : 'dsh-root-pool', sessionsRoot: nativeSessions });
      return runtime.call('transfer', identity, { dsfId: args.dsfId, controllerEpoch: args.controllerEpoch,
        target: identityFor(target, args.targetSource), commandId: args.commandId });
    }
    const lifecycle = { get_sol_coordination: 'get', wait_sol_coordination: 'wait', cancel_sol_coordination: 'cancel' }[name];
    if (runtime && lifecycle && (runtime.config.central || !['Terra', 'Antigravity'].includes(service.journal.get(rootId, key)?.requested_backend))) {
      const waitMs = args.waitMs ?? WAIT_MS.default;
      validateWaitMs(waitMs);
      return runtime.call('sol', identity, { action: lifecycle, idempotencyKey: key, taskId, waitMs });
    }
    if (name === 'get_sol_coordination') return service.get(rootId, key, taskId);
    if (name === 'cancel_sol_coordination') return service.cancel(rootId, key, taskId);
    if (name === 'wait_sol_coordination') {
      const wait = args.waitMs ?? WAIT_MS.default;
      validateWaitMs(wait);
      return service.wait(rootId, key, taskId, wait);
    }
    const taskArgs = { ...args };
    delete taskArgs.context;
    const original = service.journal.get(rootId, key);
    const choice = original ? original.dispatch_path : service.paths.resolve(rootId, args, contextRecord.childId);
    if (!original && choice.entryStructure === 'sol' && identity.role === 'astra') {
      return { status: 'blocked', error_code: 'DIRECT_SOL_ASTRA_CALLER', dispatch_path: choice };
    }
    const managed = runtime && (runtime.config.central || (!['Terra', 'Antigravity'].includes(original?.requested_backend)
      && (choice?.stopAt === 'sol' || ((args.purpose === undefined || args.purpose === 'general') && args.backend !== 'Terra'))));
    if(!managed){delete taskArgs.role;delete taskArgs.parentId;}
    const started = managed ? await runtime.call('sol', identity, { action: 'start', input: taskArgs })
      : await service.start(rootId, taskArgs, { ...identity, hostContext: contextRecord });
    if (managed && name === 'run_sol_coordination' && started.status === 'running' && !started.replayed) {
      const deadline = Date.now() + started.timeout_ms + 12000;
      let result = started;
      while (result.status === 'running' && !closing && Date.now() < deadline) {
        result = await runtime.call('sol', identity, { action: 'wait', idempotencyKey: key, taskId: result.task_id,
          waitMs: Math.min(WAIT_MS.maximum, Math.max(0, deadline - Date.now())) });
      }
      return result;
    }
    if (name !== 'run_sol_coordination' || started.status !== 'running' || started.replayed) return started;
    runs.set(id, { rootId, key, taskId: started.task_id });
    try { return await service.wait(rootId, key, started.task_id, started.timeout_ms + 12000); }
    finally { runs.delete(id); }
  }

  async function dispatchMessage(message) {
    const { id, method, params = {} } = message ?? {};
    if (message?.jsonrpc !== '2.0' || typeof method !== 'string') return error(id, -32600, 'Invalid MCP request.');
    if (id === undefined) {
      if (method === 'notifications/cancelled') {
        const run = runs.get(params.requestId);
        if (run?.cancel) await run.cancel().catch(()=>{});
        else if (run) await service.cancel(run.rootId, run.key, run.taskId);
      }
      return;
    }
    if (method === 'initialize') {
      initialized = true;
      const protocolVersion = PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0];
      return reply(id, { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: config.mcpServerName, version: '1.2.0' } });
    }
    if (method === 'ping') return reply(id, {});
    if (!initialized) return error(id, -32002, 'Initialize the MCP connection first.');
    if (method === 'tools/list') return reply(id, { tools });
    if (method !== 'tools/call') return error(id, -32601, 'Unsupported MCP method.');
    try {
      const result = await call(params.name, params.arguments ?? {}, id);
      return reply(id, { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result });
    } catch (cause) {
      return reply(id, { isError: true, content: [{ type: 'text', text: responses.sanitize(cause.message).slice(0, 2000) }],
        ...(cause.code ? { structuredContent: { error_code: cause.code } } : {}) });
    }
  }

  async function shutdown() {
    if (closing) return;
    closing = true;
    stdin.pause();
    const deadline = setTimeout(() => process.exit(1), 30000);
    try {
      await service.close();
      process.exit(service.pool.hasLiveChildren() || service.active.size ? 1 : 0);
    } catch { process.exit(1); }
    finally { clearTimeout(deadline); }
  }

  stdin.setEncoding('utf8');
  stdin.on('data', chunk => {
    if (closing) return;
    input += chunk;
    if (Buffer.byteLength(input) > 512000) { error(null, -32600, 'MCP input exceeds the local limit.'); void shutdown(); return; }
    for (let end; (end = input.indexOf('\n')) >= 0;) {
      const line = input.slice(0, end);
      input = input.slice(end + 1);
      if (!line.trim()) continue;
      try { void dispatchMessage(JSON.parse(line)).catch(() => error(null, -32603, 'MCP request could not be completed.')); }
      catch { error(null, -32700, 'Invalid MCP JSON.'); }
    }
  });
  stdin.once('end', shutdown);
  stdout.once('error', shutdown);
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  return service;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 4 || process.argv[2] !== '--config') throw Error('Usage: server.mjs --config ABS');
    startSolServer({ configPath: process.argv[3] });
  } catch (error) {
    process.stderr.write('Sol coordinator startup failed: ' + redact(error.message).slice(0, 1600) + '\n');
    process.exitCode = 1;
  }
}
