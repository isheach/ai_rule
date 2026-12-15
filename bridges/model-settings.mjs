import { redact } from './dsh/core.mjs';
import { RuntimeError } from './runtime/store.mjs';

import { DSH_MODEL, DSH_REASONING_EFFORT } from './dispatch/policy.mjs';
export const DSH_EFFORTS = Object.freeze(['low', 'high', 'max']);
export const pinsDsfModel = model => typeof model === 'string' && model.trim().toLowerCase() === DSH_MODEL;
export const GEMINI_FAMILIES = Object.freeze({
  hydrogen: ['low', 'medium', 'high', 'xhigh'],
  neon: ['low', 'medium', 'high', 'xhigh'],
  carbon: ['low', 'medium', 'high']
});
export const GEMINI_CATALOG = Object.entries(GEMINI_FAMILIES)
  .flatMap(([family, levels]) => levels.map(level => `gemini-4-${family}-${level}`));
// These aliases are conveniences. Only the provider knows the live model list.
const geminiEfforts = new Set(Object.values(GEMINI_FAMILIES).flat());
const fullGeminiId = /^gemini-[A-Za-z0-9][A-Za-z0-9_.:-]{0,112}$/;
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
  const value = model === undefined ? base.model : model;
  const requested = typeof value === 'string' ? value.trim() : '';
  const alias = /^(hydrogen|neon|carbon)(?:-(low|medium|high|xhigh))?$/.exec(token(requested));
  if (effort !== undefined && !geminiEfforts.has(effort)) {
    throw settingsError('SETTINGS_UNSUPPORTED', 'Use low, medium, high or xhigh for a separate Gemini thinking level.');
  }
  if (!alias && (!fullGeminiId.test(requested) || redact(requested) !== requested)) {
    throw settingsError('SETTINGS_UNSUPPORTED', 'Pass a full Gemini model ID or a known family alias.');
  }
  const encoded = alias ? alias[2] : /-(low|medium|high|xhigh)$/.exec(requested)?.[1];
  if (model !== undefined && encoded && effort !== undefined && encoded !== effort) {
    throw settingsError('SETTINGS_EFFORT_MISMATCH', 'The Gemini model ID and requested thinking level disagree.');
  }
  if (alias) {
    const selected = effort ?? encoded ?? base.reasoning_effort ?? DEFAULT_SETTINGS.gemini.reasoning_effort;
    return { model: `gemini-4-${alias[1]}-${selected}`, reasoning_effort: selected };
  }
  if (!effort || effort === encoded) return { model: requested, ...(encoded ? { reasoning_effort: encoded } : {}) };
  const stem = encoded ? requested.slice(0, -encoded.length - 1) : requested;
  if (stem.length + 1 + effort.length > 120) throw settingsError('SETTINGS_UNSUPPORTED', 'The Gemini model ID is too long.');
  return { model: `${stem}-${effort}`, reasoning_effort: effort };
}

export const profileRef = (backend, pair) => 'profile.' + (backend === 'dsh' ? 'dsf-' + pair.reasoning_effort : pair.model);
export const sameSettings = (a, b) => a.model === b.model && a.reasoning_effort === b.reasoning_effort;

export function withExecutorSettings(plan, settings) {
  const pair = settings?.[plan.executor?.backend];
  return pair && plan.executor ? { ...plan, executor: { ...plan.executor, ...pair } } : plan;
}

export const taskSettingFields = {
  reasoningEffort: { type: 'string', description: 'Downstream thinking level for this new worker. DSH: low/high/max. Gemini: low/medium/high/xhigh. Omit when forwarding an exact model ID.' },
  settingsRef: { type: 'string', description: 'Reuse a named worker profile, original worker ID or settings_ref from a receipt. Imports only model and effort into the current chat.' }
};
export function executorSettingTools(context) {
  const backend = { type: 'string', enum: ['DSH', 'Gemini'] };
  const properties = { context, backend, model: { type: 'string' }, ...taskSettingFields, saveAs: { type: 'string' } };
  return [
    { name: 'get_executor_settings', description: 'Read chat settings, defaults and model suggestions. Managed Gemini accepts full IDs outside the suggestions. Only a submitted task checks provider availability.',
      inputSchema: { type: 'object', required: ['context'], properties: { context }, additionalProperties: false }, annotations: { readOnlyHint: true } },
    { name: 'set_executor_settings', description: 'When the user specifies DSF effort or Gemini family/effort in chat, save it here before any dispatch. One backend per call. saveAs assigns an immutable reusable name. settingsRef imports only settings. Does not change the backend route or grant model usage.',
      inputSchema: { type: 'object', required: ['context', 'backend'], properties, additionalProperties: false } }
  ];
}
