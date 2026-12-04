// Layered dispatch policy.
//
// This module is pure routing: it reads an explicitly selected purpose, source
// and (optionally) backend, and returns the fixed model layers. It never reads
// the prompt, a log, a filename or a keyword to guess a purpose. A caller that
// does not select a purpose gets `general`, whatever the prompt says.
//
// Layers:
//   general/coordinating -> gpt-6.2-sol (max) -> DSH's configured
//     opencode-go/deepseek-v4.1-flash by default, WorkBuddy DSF selectable.
//   computer_operation, acceptance, writing, image_generation,
//     image_recognition -> gpt-6.1-terra (max), through the real native host
//     on the subscription source or the protected Terra client on the API
//     source.
//
// No backend or model is invented here. Unsupported combinations fail closed
// and name the supported choices.

import { assertAgentAllowed, dispatchPath, PATH_PROPERTIES } from './path.mjs';

export const DISPATCH_SCHEMA = 1;
export const DISPATCH_POLICY_VERSION = '2026-12-02.dispatch-path-r1';

export const DispatchSource = Object.freeze({
  SUBSCRIPTION: 'subscription',
  API: 'api'
});
export const SOURCES = Object.freeze(Object.values(DispatchSource));
export const DEFAULT_SOURCE = DispatchSource.SUBSCRIPTION;

export function coordinatorEntry(plan, serverName) {
  if (plan.source !== DispatchSource.API || !plan.coordinator || !serverName) return plan;
  return { ...plan, coordinator: { ...plan.coordinator, server_name: serverName } };
}

export const Purpose = Object.freeze({
  GENERAL: 'general',
  COMPUTER_OPERATION: 'computer_operation',
  ACCEPTANCE: 'acceptance',
  WRITING: 'writing',
  IMAGE_GENERATION: 'image_generation',
  IMAGE_RECOGNITION: 'image_recognition'
});
export const PURPOSES = Object.freeze(Object.values(Purpose));

export const Backend = Object.freeze({
  DSH: 'dsh',
  WORKBUDDY_DSF: 'workbuddy-dsf',
  TERRA: 'terra',
  GEMINI: 'gemini',
  CLAUDE: 'claude',
  ANTIGRAVITY_CLAUDE: 'antigravity-claude'
});
export const BACKENDS = Object.freeze(Object.values(Backend));
export const BACKEND_NAMES = Object.freeze(['DSH', 'WorkBuddy DSF', 'Terra', 'Gemini', 'Claude', 'Antigravity Claude']);
export const LOCAL_PROVIDERS = Object.freeze([Backend.GEMINI, Backend.CLAUDE, Backend.ANTIGRAVITY_CLAUDE]);
const GENERAL_BACKENDS = Object.freeze([Backend.DSH, Backend.WORKBUDDY_DSF, ...LOCAL_PROVIDERS]);

export const SOL_MODEL = 'gpt-6.2-sol';
export const SOL_REASONING_EFFORT = 'max';
export const TERRA_MODEL = 'gpt-6.1-terra';
export const TERRA_REASONING_EFFORT = 'max';
export const LUNA_MODEL = 'gpt-6-luna';
export const LUNA_REASONING_EFFORT = 'max';
export const DSH_MODEL = 'deepseek-v4.1-flash';
export const DSH_REASONING_EFFORT = 'max';
export const WORKBUDDY_MODEL = 'deepseek-v4-flash';
export const WORKBUDDY_REASONING_EFFORT = 'max';

const PURPOSE_ALIASES = Object.freeze({
  general: Purpose.GENERAL,
  coordinating: Purpose.GENERAL,
  coordination: Purpose.GENERAL,
  computer_operation: Purpose.COMPUTER_OPERATION,
  'computer-operation': Purpose.COMPUTER_OPERATION,
  'computer operation': Purpose.COMPUTER_OPERATION,
  acceptance: Purpose.ACCEPTANCE,
  accept: Purpose.ACCEPTANCE,
  writing: Purpose.WRITING,
  write: Purpose.WRITING,
  drawing: Purpose.IMAGE_GENERATION,
  draw: Purpose.IMAGE_GENERATION,
  image_generation: Purpose.IMAGE_GENERATION,
  'image-generation': Purpose.IMAGE_GENERATION,
  'image generation': Purpose.IMAGE_GENERATION,
  image_recognition: Purpose.IMAGE_RECOGNITION,
  'image-recognition': Purpose.IMAGE_RECOGNITION,
  'image recognition': Purpose.IMAGE_RECOGNITION
});

const BACKEND_ALIASES = Object.freeze({
  dsh: Backend.DSH,
  'dsh opencode go deepseek flash': Backend.DSH,
  'opencode-go': Backend.DSH,
  'workbuddy dsf': Backend.WORKBUDDY_DSF,
  workbuddy: Backend.WORKBUDDY_DSF,
  'workbuddy-dsf': Backend.WORKBUDDY_DSF,
  wb: Backend.WORKBUDDY_DSF,
  terra: Backend.TERRA,
  'gpt-6.1-terra': Backend.TERRA,
  gemini: Backend.GEMINI,
  antigravity: Backend.GEMINI,
  agy: Backend.GEMINI,
  claude: Backend.CLAUDE,
  'antigravity claude': Backend.ANTIGRAVITY_CLAUDE,
  'antigravity-claude': Backend.ANTIGRAVITY_CLAUDE
});

const SOURCE_ALIASES = Object.freeze({
  subscription: DispatchSource.SUBSCRIPTION,
  api: DispatchSource.API
});

// Required capabilities are host-bound. They are not inferred from text and
// they are not silently replaced by a different model.
export const CAPABILITY_POLICY = Object.freeze({
  [Purpose.GENERAL]: Object.freeze({ required: Object.freeze([]), output: 'text' }),
  [Purpose.COMPUTER_OPERATION]: Object.freeze({ required: Object.freeze(['computer_operation']), output: 'action+text' }),
  [Purpose.ACCEPTANCE]: Object.freeze({ required: Object.freeze(['acceptance']), output: 'action+text' }),
  [Purpose.WRITING]: Object.freeze({ required: Object.freeze([]), output: 'text' }),
  [Purpose.IMAGE_GENERATION]: Object.freeze({ required: Object.freeze(['image_generation']), output: 'image-handle+text' }),
  [Purpose.IMAGE_RECOGNITION]: Object.freeze({ required: Object.freeze(['image_recognition']), output: 'text' })
});

const SPECIALIST_PURPOSES = new Set(PURPOSES.filter(purpose => purpose !== Purpose.GENERAL));
const WORKBUDDY_SERVER = 'deepseek-v4-flash-workbuddy';

export class DispatchPolicyError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DispatchPolicyError';
    this.code = code;
    this.details = { ...details };
  }
}

export function normalizeSource(value, fallback = DispatchSource.SUBSCRIPTION) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string') throw new DispatchPolicyError('DISPATCH_SOURCE_INVALID', 'source must be subscription or api.');
  const source = SOURCE_ALIASES[value.trim().toLowerCase()];
  if (!source) throw new DispatchPolicyError('DISPATCH_SOURCE_INVALID', 'source must be subscription or api.', { supported: SOURCES });
  return source;
}

export function normalizePurpose(value, fallback = Purpose.GENERAL) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string') throw new DispatchPolicyError('DISPATCH_PURPOSE_INVALID', 'purpose must be one of the supported purposes.', { supported: PURPOSES });
  const purpose = PURPOSE_ALIASES[value.trim().toLowerCase()];
  if (!purpose) throw new DispatchPolicyError('DISPATCH_PURPOSE_INVALID', `Unsupported purpose "${value.trim().slice(0, 80)}".`, { supported: PURPOSES });
  return purpose;
}

export function normalizeBackend(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new DispatchPolicyError('DISPATCH_BACKEND_INVALID', `backend must be ${BACKEND_NAMES.join(', ')}.`, { supported: BACKENDS });
  const backend = BACKEND_ALIASES[value.trim().toLowerCase()];
  if (!backend) throw new DispatchPolicyError('DISPATCH_BACKEND_INVALID', `Unsupported backend "${value.trim().slice(0, 80)}".`, { supported: BACKENDS });
  return backend;
}

function coordinator(source) {
  if (source === DispatchSource.SUBSCRIPTION) {
    return {
      layer: 'coordinator',
      provider: 'codex-subscription',
      model: SOL_MODEL,
      reasoning_effort: SOL_REASONING_EFFORT,
      transport: 'native-subscription'
    };
  }
  return {
    layer: 'coordinator',
    provider: 'openai-responses',
    model: SOL_MODEL,
    reasoning_effort: SOL_REASONING_EFFORT,
    transport: 'sol-coordinator',
    server_name: 'sol-coordinator'
  };
}

function dshExecutor() {
  return {
    backend: Backend.DSH,
    backend_name: 'DSH',
    label: 'DSH OpenCode Go DeepSeek Flash',
    provider: 'opencode-go',
    model: DSH_MODEL,
    reasoning_effort: DSH_REASONING_EFFORT,
    transport: 'dsh-headless',
    server_names: ['dsh-root-pool', 'dsh-opencode-go']
  };
}

function workBuddyExecutor() {
  return {
    backend: Backend.WORKBUDDY_DSF,
    backend_name: 'WorkBuddy DSF',
    label: 'WorkBuddy DeepSeek Flash',
    provider: 'workbuddy',
    model: WORKBUDDY_MODEL,
    reasoning_effort: WORKBUDDY_REASONING_EFFORT,
    transport: 'workbuddy-project',
    server_name: WORKBUDDY_SERVER
  };
}

function terraExecutor(source) {
  return {
    backend: Backend.TERRA,
    backend_name: 'Terra',
    label: 'Terra',
    provider: 'openai',
    model: TERRA_MODEL,
    reasoning_effort: TERRA_REASONING_EFFORT,
    transport: source === DispatchSource.API ? 'protected-terra' : 'native-terra'
  };
}

function providerExecutor(backend) {
  const agy = backend !== Backend.CLAUDE;
  const name = backend === Backend.GEMINI ? 'Gemini' : agy ? 'Antigravity Claude' : 'Claude';
  return {
    backend, backend_name: name, label: name, provider: agy ? 'google-antigravity' : 'anthropic',
    model: null, reasoning_effort: null, transport: agy ? 'agy-cli' : 'claude-cli'
  };
}

export function resolveDispatch(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new DispatchPolicyError('DISPATCH_INPUT_INVALID', 'Dispatch input must be an object.');
  }
  const allowed = new Set(['source', 'coordinatorMode', 'purpose', 'backend', 'prompt', 'task', 'permissionMode', ...Object.keys(PATH_PROPERTIES)]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new DispatchPolicyError('DISPATCH_INPUT_INVALID', `Unsupported dispatch field "${key}".`);
  }
  if (input.source !== undefined && input.coordinatorMode !== undefined) {
    if (normalizeSource(input.source) !== normalizeSource(input.coordinatorMode)) {
      throw new DispatchPolicyError('DISPATCH_SOURCE_CONFLICT', 'source and coordinatorMode select different sources.');
    }
  }
  const sourceExplicit = input.source !== undefined || input.coordinatorMode !== undefined;
  const source = normalizeSource(input.source ?? input.coordinatorMode);
  const purposeExplicit = input.purpose !== undefined && input.purpose !== null && input.purpose !== '';
  const purpose = normalizePurpose(input.purpose);
  const explicitBackend = normalizeBackend(input.backend);
  const choice = dispatchPath(input);
  const usesExecutor = choice.stopAt === 'executor';
  const specialist = usesExecutor && SPECIALIST_PURPOSES.has(purpose);
  if (!usesExecutor && explicitBackend) assertAgentAllowed(choice, explicitBackend);

  let backend;
  if (explicitBackend === null) backend = specialist ? Backend.TERRA : Backend.DSH;
  else if (specialist && explicitBackend !== Backend.TERRA) {
    throw new DispatchPolicyError('DISPATCH_BACKEND_PURPOSE_CONFLICT',
      `${purpose} tasks are routed to ${TERRA_MODEL}; ${explicitBackend} is not a supported backend for that purpose.`,
      { purpose, requested_backend: explicitBackend, supported: [Backend.TERRA] });
  } else if (!specialist && explicitBackend === Backend.TERRA) {
    throw new DispatchPolicyError('DISPATCH_BACKEND_PURPOSE_CONFLICT',
      `Terra is selected only for explicitly specialized purposes; general/coordinating work uses ${SOL_MODEL}.`,
      { purpose, requested_backend: explicitBackend, supported: GENERAL_BACKENDS });
  } else backend = explicitBackend;

  if (usesExecutor) assertAgentAllowed(choice, backend);

  const executor = !usesExecutor ? null : backend === Backend.DSH ? dshExecutor()
    : backend === Backend.WORKBUDDY_DSF ? workBuddyExecutor()
      : backend === Backend.TERRA ? terraExecutor(source) : providerExecutor(backend);
  const parent = !usesExecutor ? null : specialist || choice.dispatchVia === 'entry' ? choice.entryStructure : 'sol';
  const direct = usesExecutor && !specialist && parent === 'astra';
  const required = usesExecutor ? CAPABILITY_POLICY[purpose].required : [];

  return Object.freeze({
    schema: DISPATCH_SCHEMA,
    policy_version: DISPATCH_POLICY_VERSION,
    source,
    source_explicit: sourceExplicit,
    purpose,
    purpose_explicit: purposeExplicit,
    layer: specialist ? 'specialist' : direct ? 'direct-executor' : choice.stopAt === 'astra' ? 'entry' : 'coordinator',
    dispatch_path: choice,
    executor_parent: parent,
    coordinator: specialist || direct || choice.stopAt === 'astra' ? null : coordinator(source),
    executor: executor ? Object.freeze(executor) : null,
    backend_source: explicitBackend === null ? 'default' : 'explicit',
    output: usesExecutor ? CAPABILITY_POLICY[purpose].output : 'text',
    capabilities: Object.freeze({
      required,
      transport: specialist
        ? (source === DispatchSource.API ? 'protected-terra-actions' : 'native-host')
        : usesExecutor ? 'executor-native' : 'host-self',
      media: 'excluded-by-default',
      keyword_matching: 'disabled'
    }),
    choices: Object.freeze({
      sources: SOURCES,
      purposes: PURPOSES,
      backends: specialist ? Object.freeze([Backend.TERRA]) : GENERAL_BACKENDS
    })
  });
}

// A subscription host entry cannot execute native Terra itself and must not
// pretend it can. These handoffs keep the selected route and tell the host what
// to invoke. They never contain a fabricated task ID.
export const resolveLayerDispatch = resolveDispatch;
export const resolveLayeredDispatch = resolveDispatch;

export function hostHandoff(plan, { reason = null } = {}) {
  if (!plan || plan.schema !== DISPATCH_SCHEMA) throw new DispatchPolicyError('DISPATCH_PLAN_INVALID', 'A resolved dispatch plan is required.');
  if (!plan.executor) {
    const terminal = plan.dispatch_path.stopAt;
    return { status: 'native_handoff', reason_code: reason ?? 'NATIVE_TERMINAL_REQUIRED', handoff: true,
      selected_source: plan.source, selected_backend: null, dispatch: plan,
      next_step: `Complete the task in the authorized ${terminal} host without sending it to a child agent.` };
  }
  const specialist = plan.layer === 'specialist';
  const provider = LOCAL_PROVIDERS.includes(plan.executor.backend);
  const nextStep = specialist
    ? `Run the task with the current host's native Terra capability (${TERRA_MODEL}, effort ${TERRA_REASONING_EFFORT}). No billable model was substituted and no native route was invoked by this bridge.`
    : provider ? `Use the approved local ${plan.executor.transport} adapter for this exact backend.`
      : plan.executor.backend === Backend.DSH ? 'Submit through the verified root’s dsh-root-pool entry.'
      : `Submit the task through the already registered WorkBuddy DSF entry (${WORKBUDDY_SERVER}). This bridge did not redirect the explicit backend to DSH.`;
  return {
    status: specialist ? 'native_handoff' : 'not_dispatched',
    reason_code: reason ?? (specialist ? 'NATIVE_TERRA_REQUIRED' : provider ? 'LOCAL_PROVIDER_REQUIRED' : 'WORKBUDDY_DSF_HOST_HANDOFF'),
    handoff: true,
    selected_source: plan.source,
    selected_backend: plan.executor.backend,
    model: plan.executor.model,
    reasoning_effort: plan.executor.reasoning_effort,
    required_capabilities: plan.capabilities.required,
    dispatch: plan,
    next_step: nextStep
  };
}
