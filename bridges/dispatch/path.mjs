export const ENTRY_STRUCTURES = Object.freeze(['astra', 'sol']);
export const STOP_LAYERS = Object.freeze(['astra', 'sol', 'executor']);
export const DISPATCH_PARENTS = Object.freeze(['sol', 'entry']);
export const CHILD_AGENTS = Object.freeze(['dsh', 'workbuddy-dsf', 'hy4', 'gemini', 'claude', 'terra', 'luna']);

export const PATH_PROPERTIES = Object.freeze({
  entryStructure: { type: 'string', enum: ENTRY_STRUCTURES },
  stopAt: { type: 'string', enum: STOP_LAYERS },
  dispatchVia: { type: 'string', enum: DISPATCH_PARENTS },
  allowedAgents: { type: 'array', uniqueItems: true, items: { type: 'string', enum: CHILD_AGENTS } }
});

export const DEFAULT_PATH = Object.freeze({ entryStructure: 'astra', stopAt: 'executor', dispatchVia: 'sol', allowedAgents: CHILD_AGENTS });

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

export function dispatchPath(input = {}, base = DEFAULT_PATH) {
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

export const samePath = (left, right) => JSON.stringify(left) === JSON.stringify(right);

export function replayPath(input, recorded) {
  const original = dispatchPath(recorded ?? {});
  if (!samePath(original, dispatchPath(input, original))) {
    throw new DispatchPathError('DISPATCH_PATH_REPLAY_CONFLICT', 'This task key belongs to a different frozen call path.');
  }
  return original;
}
