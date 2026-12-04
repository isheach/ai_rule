export const SESSION_RETENTION_HOURS = 168;
export const SESSION_RETENTION_INTERVAL_MS = 60000;
const retentionMs = SESSION_RETENTION_HOURS * 3600000;

export const dsfRetentionKey = id => 'dsh:' + id;
export const providerSessionKey = (backend, scope, id) => 'provider:' + backend + ':' + scope + ':' + id;

const instant = value => typeof value === 'string' ? Date.parse(value) : NaN;
const date = value => new Date(value).toISOString();

export function terminalActivity(tasks, terminal, sessionActivity) {
  if (!tasks.length) return null;
  let latest = instant(sessionActivity);
  for (const task of tasks) {
    if (!terminal.has(task.status)) return null;
    const ends = [task.finished_at, task.ended_at, task.receipt?.finished_at, task.receipt?.ended_at]
      .map(instant).filter(Number.isFinite);
    // An accepted or started time does not prove when an older task stopped.
    if (!ends.length) return null;
    latest = Math.max(Number.isFinite(latest) ? latest : -Infinity, ...ends);
  }
  return Number.isFinite(latest) ? latest : null;
}

const blank = () => ({ records: {}, audit: [] });
const existing = (state, key) => Object.hasOwn(state.session_retention?.records ?? {}, key)
  ? state.session_retention.records[key] : undefined;
const retentionState = state => state.session_retention ??= blank();

export function sessionArchive(state, key, activity) {
  const record = existing(state, key);
  if (!record?.archived_at || record.restored_at) return null;
  if (typeof activity === 'number' && activity > instant(record.last_activity_at)) return null;
  if (activity === null) return null;
  return record;
}

export function dueSessions(state, sessions, now) {
  return sessions.filter(session => {
    const { key, activity } = session;
    if (activity === null || !Number.isFinite(activity) || sessionArchive(state, key, activity)) return false;
    const restored = instant(existing(state, key)?.restored_at);
    return now - Math.max(activity, Number.isFinite(restored) ? restored : activity) >= retentionMs;
  });
}

export function writeSessionArchive(state, sessions, now) {
  const { records, audit } = retentionState(state);
  const at = date(now);
  const counts = {};
  const evidence = [];
  for (const session of sessions) {
    const { key, id, kind, backend, activity } = session;
    const record = { kind, id, backend, archived_at: at, last_activity_at: date(activity) };
    if (kind === 'dsf') {
      const dsf = state.dsfs[id];
      record.previous_binding = dsf.binding ?? null;
      dsf.binding = null;
    }
    records[key] = record;
    counts[backend] = (counts[backend] ?? 0) + 1;
    evidence.push({ key, backend, last_activity_at: record.last_activity_at, binding_released: Boolean(record.previous_binding) });
  }
  audit.push({ action: 'archive', at, eligible_after_hours: SESSION_RETENTION_HOURS, count: evidence.length, by_backend: counts, sessions: evidence });
}

export function retainedBindingAvailable(state, record) {
  const binding = record?.previous_binding;
  if (!binding) return true;
  const account = state.accounts[binding.account_id];
  return Boolean(account && account.pool_id === binding.pool_id && account.extra_usage_disabled === true);
}

export function needsSessionRebind(state, dsf) {
  return Boolean(dsf.retention_rebind_required)
    || !retainedBindingAvailable(state, sessionArchive(state, dsfRetentionKey(dsf.id)));
}

export function restoreExecutionSession(state, key, now, source) {
  const record = sessionArchive(state, key);
  if (!record) return false;
  const at = date(now);
  const dsf = record.kind === 'dsf' && state.dsfs[record.id];
  if (dsf && !dsf.binding && record.previous_binding) {
    if (retainedBindingAvailable(state, record)) dsf.binding = record.previous_binding;
    else dsf.retention_rebind_required = true;
  }
  record.restored_at = at;
  retentionState(state).audit.push({ action: 'restore', at, key, backend: record.backend, source });
  return true;
}

export function sessionRetentionSummary(state) {
  const recorded = state.session_retention?.audit ?? [];
  const batch = recorded.findLast(event => event.action === 'archive');
  const last_archive = batch ? { at: batch.at, count: batch.count, by_backend: batch.by_backend } : null;
  return { idle_hours: SESSION_RETENTION_HOURS, interval_ms: SESSION_RETENTION_INTERVAL_MS, last_archive };
}
