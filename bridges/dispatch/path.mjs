export const ENTRY_STRUCTURES = Object.freeze(['astra', 'sol']);
export const STOP_LAYERS = Object.freeze(['astra', 'sol', 'executor']);
export const DISPATCH_PARENTS = Object.freeze(['sol', 'entry']);
const DEFAULT_CHILD_AGENTS = Object.freeze(['dsh', 'workbuddy-dsf', 'hy4', 'gemini', 'claude', 'antigravity-claude', 'terra', 'luna']);
export const CHILD_AGENTS = DEFAULT_CHILD_AGENTS;

export const PATH_PROPERTIES = Object.freeze({
  entryStructure: { type: 'string', enum: ENTRY_STRUCTURES },
  stopAt: { type: 'string', enum: STOP_LAYERS },
  dispatchVia: { type: 'string', enum: DISPATCH_PARENTS },
  allowedAgents: { type: 'array', uniqueItems: true, items: { type: 'string', enum: CHILD_AGENTS } }
});

export const DEFAULT_PATH = Object.freeze({ entryStructure: 'astra', stopAt: 'astra', dispatchVia: 'entry', allowedAgents: DEFAULT_CHILD_AGENTS });
export const directPath = (child=false) => ({...DEFAULT_PATH,stopAt:'executor',dispatchVia:child?'sol':'entry'});

export class DispatchPathError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.admission_state = 'not_accepted';
  }
}

export function pathFields(input = {}) {
  return Object.fromEntries(Object.keys(PATH_PROPERTIES).filter(key => Object.hasOwn(input, key)).map(key => [key, input[key]]));
}

export function dispatchPath(input = {}, base) {
  base ??= (input.backend||input.allowedAgents||input.dispatchVia) ? directPath(input.source==='api') : DEFAULT_PATH;
  if (input.entryStructure==='sol' && !input.stopAt && base.stopAt==='astra') base={...base,stopAt:'sol'};
  const choice = { ...base, ...pathFields(input) };
  for (const [field, choices] of Object.entries(PATH_PROPERTIES)) {
    if (choices.enum && !choices.enum.includes(choice[field])) {
      throw new DispatchPathError('DISPATCH_PATH_INVALID', `${field} must be ${choices.enum.join(', ')}.`);
    }
  }
  if (!Array.isArray(choice.allowedAgents) || new Set(choice.allowedAgents).size !== choice.allowedAgents.length
    || choice.allowedAgents.some(agent => !CHILD_AGENTS.includes(agent))) {
    throw new DispatchPathError('DISPATCH_PATH_INVALID', 'allowedAgents must contain distinct supported child agents.');
  }
  if (choice.entryStructure === 'sol' && choice.stopAt === 'astra') {
    throw new DispatchPathError('DISPATCH_PATH_INVALID', 'A Sol entry cannot stop at Astra.');
  }
  choice.allowedAgents = Object.freeze(CHILD_AGENTS.filter(agent => choice.allowedAgents.includes(agent)));
  return Object.freeze(choice);
}

export function allowsAgent(choice, agent) {
  return choice.stopAt === 'executor' && choice.allowedAgents.includes(agent);
}

export function assertAgentAllowed(choice, agent) {
  if (!allowsAgent(choice, agent)) {
    throw new DispatchPathError('DISPATCH_PATH_AGENT_DENIED', `The selected call path does not allow ${agent}.`);
  }
}

export function authorizeDispatchCaller(choice, context) {
  if (!context) throw new DispatchPathError('DISPATCH_PATH_CALLER_DENIED', 'Dispatch requires a verified host context.');
  const { rootId, childId, chainLength } = context;
  const caller = context.caller ?? { role: 'unverified', evidence: 'host_chain_only' };
  const root = rootId === childId && chainLength === 1;
  let route;
  if (choice.entryStructure === 'sol') {
    if (root && caller.role === 'sol') route = 'verified_sol_root';
  } else if (choice.dispatchVia === 'entry') {
    if (root && ['astra', 'sol', 'unverified', 'user', 'host', 'other'].includes(caller.role)) route = 'authorized_root_dispatch';
  } else if (!root && chainLength === 2 && ['sol', 'unverified'].includes(caller.role)) {
    route = caller.role === 'sol' ? 'verified_sol_child' : 'authorized_legacy_child';
  }
  if (!route) {
    throw new DispatchPathError('DISPATCH_PATH_CALLER_DENIED', 'The verified host caller cannot dispatch on this path. Use the assigned Sol or an explicitly authorized root path.');
  }
  return { ...caller, thread_kind: root ? 'root' : 'child', route };
}

export const samePath = (left, right) => JSON.stringify(left) === JSON.stringify(right);

export function replayPath(input, recorded) {
  const original = dispatchPath(recorded ?? directPath(true));
  if (!samePath(original, dispatchPath(input, original))) {
    throw new DispatchPathError('DISPATCH_PATH_REPLAY_CONFLICT', 'This task key belongs to a different frozen call path.');
  }
  return original;
}
