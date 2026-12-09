import { sha256 } from '../hy4/policy.mjs';
import { providerSessionKey, SESSION_RETENTION_HOURS } from '../runtime/session-retention.mjs';
import { PROVIDER_SESSION_ID, usesAntigravity } from './config.mjs';

const retentionMs = SESSION_RETENTION_HOURS * 3600000;
const autoContextLimit = 60000;
const opaqueKey = /^[A-Za-z0-9_.:-]{16,180}$/;
const counter = value => Number.isSafeInteger(value) && value >= 0;
const settled = new Set(['completed', 'failed', 'timed_out', 'cancelled']);

export function providerAccountProof(task, reuse, launch, { scope, workspaceRoot, workerCwd, authorizationHash, pair }) {
  if (task.capability !== 'text-only' || task.permissionMode !== 'read-only' || !launch.model
    || !reuse || !['subscription', 'api'].includes(reuse.source) || typeof reuse.isArchived !== 'function'
    || typeof reuse.controllerSessionId !== 'string' || !reuse.controllerSessionId
    || reuse.workspaceRoot !== workspaceRoot) return null;

  let account;
  try {
    account = typeof reuse.accountKeyForLaunch === 'function'
      ? reuse.accountKeyForLaunch(launch, task.backend)
      : reuse.accountKey;
  } catch { return null; }
  if (typeof account !== 'string' || !opaqueKey.test(account)) return null;

  return sha256(JSON.stringify([1, scope, reuse.controllerSessionId, reuse.source, workspaceRoot, task.cwd, workerCwd,
    task.backend, task.permissionMode, task.capability, authorizationHash, task.dispatchPath ?? null,
    Boolean(task.parentIdempotencyKey), task.acceptAntigravityUsage === true,
    launch.compatibilityExecutable ?? launch.executable, launch.compatibilityVersion ?? launch.version,
    launch.model, pair?.reasoning_effort ?? launch.localReasoningEffort ?? null, launch.agent, launch.permissionMode ?? null,
    launch.tools, launch.registeredToolsHash ?? null, launch.env.HTTPS_PROXY ?? null, account]));
}

function contextSize(usage) {
  if (!counter(usage?.input_tokens) || !counter(usage?.output_tokens)) return Infinity;
  const optional = [usage.total_tokens, usage.thinking_tokens, usage.cache_read_tokens,
    usage.cache_read_input_tokens, usage.cache_creation_input_tokens];
  if (optional.some(value => value !== undefined && !counter(value))) return Infinity;
  return Math.max(usage.total_tokens ?? 0, usage.input_tokens + usage.output_tokens + (usage.thinking_tokens ?? 0)
    + (usage.cache_read_tokens ?? usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0));
}

export function idleProviderSessions(records, { backend, scope, model, proof, prompt, isArchived, at = Date.now() }) {
  if (!proof) return [];
  const bySession = new Map();
  for (const record of records) {
    if (record.backend !== backend || record.status === 'not_accepted') continue;
    for (const id of new Set([record.session_id, record.requested_session_id])) {
      if (!PROVIDER_SESSION_ID.test(id ?? '')) continue;
      const tasks = bySession.get(id) ?? [];
      tasks.push(record);
      bySession.set(id, tasks);
    }
  }

  const reusable = [];
  for (const [id, tasks] of bySession) {
    if (tasks.some(task => !settled.has(task.status))) continue;
    tasks.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))
      || String(b.ended_at).localeCompare(String(a.ended_at))
      || b.task_id.localeCompare(a.task_id));
    const last = tasks[0];
    const ended = Date.parse(last.ended_at);
    if (last.status !== 'completed' || last.session_id !== id || last.reuse_proof !== proof
      || last.configured_model !== model || last.returned_model !== model
      || !Number.isFinite(ended) || ended > at || at - ended >= retentionMs) continue;

    const occupied = usesAntigravity(backend) ? contextSize(last.cumulative_usage)
      : tasks.reduce((size, task) => size + contextSize(task.usage), 0);
    if (!(occupied + Buffer.byteLength(prompt) < autoContextLimit)) continue;
    try {
      if (isArchived(providerSessionKey(backend, scope, id)) !== false) continue;
    } catch { continue; }
    reusable.push(last);
  }
  return reusable.sort((a, b) => b.ended_at.localeCompare(a.ended_at));
}
