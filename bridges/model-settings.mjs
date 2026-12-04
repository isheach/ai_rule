import { redact } from './dsh/core.mjs';
import { RuntimeError } from './runtime/store.mjs';

import { DSH_MODEL, DSH_REASONING_EFFORT } from './dispatch/policy.mjs';
export const DSH_EFFORTS = Object.freeze(['low', 'high', 'max']);
export const GEMINI_FAMILIES = Object.freeze({
  hydrogen: ['low', 'medium', 'high', 'xhigh'],
  neon: ['low', 'medium', 'high', 'xhigh'],
  carbon: ['low', 'medium', 'high']
});
export const GEMINI_CATALOG = Object.entries(GEMINI_FAMILIES)
  .flatMap(([family, levels]) => levels.map(level => `gemini-4-${family}-${level}`));
export const DEFAULT_SETTINGS = Object.freeze({
  dsh: Object.freeze({ model: DSH_MODEL, reasoning_effort: DSH_REASONING_EFFORT }),
  gemini: Object.freeze({ model: 'gemini-4-hydrogen-low', reasoning_effort: 'low' })
});

export function settingsError(code, message) {
  return Object.assign(new RuntimeError(code, message), { admission_state: 'not_accepted' });
}

export function settingsBackend(value) {
  if (typeof value === 'string' && Object.hasOwn(DEFAULT_SETTINGS, value.toLowerCase())) return value.toLowerCase();
  throw settingsError('SETTINGS_BACKEND_INVALID', 'Choose DSH or Gemini.');
}

export function referenceName(value, saving = false) {
  if (typeof value !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,63}$/u.test(value) ||
    (value === 'prototype' || Object.hasOwn(Object.prototype, value)) || redact(value) !== value ||
    (saving && (/^profile\./i.test(value) || /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)))) {
    throw settingsError('SETTINGS_REFERENCE_INVALID', 'Use a nonsecret name of up to 64 letters, digits, dots, dashes or underscores.');
  }
  return value;
}

export function resolveSettings(backend, { model, reasoningEffort } = {}, base = DEFAULT_SETTINGS[backend]) {
  const token = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
  const effort = reasoningEffort === undefined ? undefined : token(reasoningEffort);
  if (backend === 'dsh') {
    const selected = effort ?? base.reasoning_effort;
    if ((model !== undefined && token(model) !== DSH_MODEL) || !DSH_EFFORTS.includes(selected)) {
      throw settingsError('SETTINGS_UNSUPPORTED', 'DSH uses deepseek-v4.1-flash with low, high or max.');
    }
    return { model: DSH_MODEL, reasoning_effort: selected };
  }
  const requested = token(model ?? base.model);
  const match = /^(?:gemini-4-)?(hydrogen|neon|carbon)(?:-(low|medium|high|xhigh))?$/.exec(requested);
  if (!match) throw settingsError('SETTINGS_UNSUPPORTED', 'Choose Gemini Hydrogen, Neon or Carbon, or a supported full model ID.');
  const [, family, encoded] = match;
  if (model !== undefined && encoded && effort !== undefined && encoded !== effort) {
    throw settingsError('SETTINGS_EFFORT_MISMATCH', 'The Gemini model ID and requested thinking level disagree.');
  }
  const selected = effort ?? encoded ?? base.reasoning_effort;
  if (!GEMINI_FAMILIES[family].includes(selected)) {
    throw settingsError('SETTINGS_UNSUPPORTED', `Gemini ${family} supports ${GEMINI_FAMILIES[family].join(', ')}.`);
  }
  return { model: `gemini-4-${family}-${selected}`, reasoning_effort: selected };
}

export const profileRef = (backend, pair) => 'profile.' + (backend === 'dsh' ? 'dsf-' + pair.reasoning_effort : pair.model);
export const sameSettings = (a, b) => a.model === b.model && a.reasoning_effort === b.reasoning_effort;

export function withExecutorSettings(plan, settings) {
  const pair = settings?.[plan.executor?.backend];
  return pair && plan.executor ? { ...plan, executor: { ...plan.executor, ...pair } } : plan;
}

export const taskSettingFields = {
  reasoningEffort: { type: 'string', description: 'Downstream thinking level for this new worker. DSH: low/high/max. Gemini: low/medium/high/xhigh as supported by the family.' },
  settingsRef: { type: 'string', description: 'Reuse a named worker profile, original worker ID or settings_ref from a receipt. Imports only model and effort into the current chat.' }
};
export function executorSettingTools(context) {
  const backend = { type: 'string', enum: ['DSH', 'Gemini'] };
  const properties = { context, backend, model: { type: 'string' }, ...taskSettingFields, saveAs: { type: 'string' } };
  return [
    { name: 'get_executor_settings', description: 'Read both chat-specific DSH and Gemini worker settings, fixed defaults and enabled models. No model call.',
      inputSchema: { type: 'object', required: ['context'], properties: { context }, additionalProperties: false }, annotations: { readOnlyHint: true } },
    { name: 'set_executor_settings', description: 'When the user specifies DSF effort or Gemini family/effort in chat, save it here before any dispatch. One backend per call. saveAs assigns an immutable reusable name. settingsRef imports only settings. Does not change the backend route or grant model usage.',
      inputSchema: { type: 'object', required: ['context', 'backend'], properties, additionalProperties: false } }
  ];
}
