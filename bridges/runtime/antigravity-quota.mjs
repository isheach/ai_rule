import { RuntimeError } from './store.mjs';

const groups = ['gemini', 'gemini-flash', 'gemini-pro', 'claude-gpt'];
const periods = ['five_hour', 'weekly'];
const manualSource = 'manual-antigravity-cli';
const officialSource = 'official-antigravity-cli';
const officialGroups = Object.freeze(['gemini', 'claude-gpt']);
const officialBuckets = Object.freeze({
  'gemini-weekly': Object.freeze({ group: 'gemini', period: 'weekly', window: 'weekly' }),
  'gemini-5h': Object.freeze({ group: 'gemini', period: 'five_hour', window: '5h' }),
  '3p-weekly': Object.freeze({ group: 'claude-gpt', period: 'weekly', window: 'weekly' }),
  '3p-5h': Object.freeze({ group: 'claude-gpt', period: 'five_hour', window: '5h' })
});
const rfc3339 = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?([Zz]|[+-]\d{2}:\d{2})$/;
const invalid = () => new RuntimeError('ANTIGRAVITY_QUOTA_INVALID', '提供官方面板的分组，以及至少一个窗口的剩余百分比。重置时间需要晚于记录时间。');
const unreadable = () => new RuntimeError('ANTIGRAVITY_QUOTA_UNREADABLE', '官方额度数据格式无法确认，已保留上次记录。', 502);
const loginRequired = () => new RuntimeError('ANTIGRAVITY_QUOTA_LOGIN_REQUIRED', '请先登录官方 Antigravity CLI。已保留上次记录。', 409);

function strictTime(value) {
  if (typeof value !== 'string') return null;
  const match = rfc3339.exec(value);
  if (!match) return null;
  const [, year, month, day, hour, minute, second, fraction, zone] = match;
  const parts = [year, month, day, hour, minute, second].map(Number);
  if (parts[0] < 1000 || parts[1] < 1 || parts[1] > 12 || parts[2] < 1 || parts[2] > 31
    || parts[3] > 23 || parts[4] > 59 || parts[5] > 59) return null;
  const milliseconds = fraction ? Number((fraction + '000').slice(0, 3)) : 0;
  const date = new Date(0);
  date.setUTCFullYear(parts[0], parts[1] - 1, parts[2]);
  date.setUTCHours(parts[3], parts[4], parts[5], milliseconds);
  if (date.getUTCFullYear() !== parts[0] || date.getUTCMonth() !== parts[1] - 1 || date.getUTCDate() !== parts[2]
    || date.getUTCHours() !== parts[3] || date.getUTCMinutes() !== parts[4] || date.getUTCSeconds() !== parts[5]) return null;
  let offset = 0;
  if (zone !== 'Z' && zone !== 'z') {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) return null;
    offset = (zone[0] === '+' ? 1 : -1) * (offsetHour * 60 + offsetMinute) * 60000;
  }
  const time = date.getTime() - offset;
  return Number.isFinite(time) ? time : null;
}

export function recordAntigravityQuota(group, input, now, saved, source = manualSource) {
  if (!groups.includes(group) || !input || typeof input !== 'object' || Array.isArray(input)
    || !Object.keys(input).length || Object.keys(input).some(period => !periods.includes(period))) throw invalid();
  const recorded_at = new Date(now).toISOString();
  const windows = { ...(Object.hasOwn(saved, group) ? saved[group]?.windows : undefined) };
  const official = source === officialSource;
  const fields = official ? ['remaining_percent', 'resets_at', 'reset_estimated'] : ['remaining_percent', 'resets_at'];
  for (const [period, window] of Object.entries(input)) {
    if (!window || typeof window !== 'object' || Array.isArray(window)
      || Object.keys(window).some(key => !fields.includes(key))
      || !Number.isFinite(window.remaining_percent) || window.remaining_percent < 0 || window.remaining_percent > 100) throw invalid();
    const time = window.resets_at === undefined ? null : Date.parse(window.resets_at);
    if (time !== null && (typeof window.resets_at !== 'string' || !/^\d{4}-\d\d-\d\dT/.test(window.resets_at)
      || !Number.isFinite(time) || (!official && time <= now))) throw invalid();
    const nextReset = time !== null && time > now ? new Date(time).toISOString() : null;
    windows[period] = { remaining_percent: window.remaining_percent, resets_at: nextReset, recorded_at,
      ...(official ? { source } : {}), ...(nextReset && window.reset_estimated ? { reset_estimated: true } : {}) };
  }
  const sources = new Set(Object.values(windows).map(window => window.source ?? manualSource));
  return { group, source: sources.size === 1 ? sources.values().next().value : 'mixed', recorded_at, windows };
}

export function parseAntigravityUsageJson(value, now = Date.now(), { expectedGroups = officialGroups } = {}) {
  const bad = () => { throw unreadable(); };
  if (!Number.isFinite(now) || !Array.isArray(expectedGroups) || !expectedGroups.length
    || expectedGroups.length > officialGroups.length || new Set(expectedGroups).size !== expectedGroups.length
    || expectedGroups.some(group => !officialGroups.includes(group))) bad();
  if (!value || typeof value !== 'object' || Array.isArray(value)) bad();
  if (value.status !== 'SUCCESS') {
    if (typeof value.status === 'string' && /^(?:LOGIN_REQUIRED|UNAUTHENTICATED|NOT_LOGGED_IN|AUTH_REQUIRED)$/i.test(value.status)) {
      throw loginRequired();
    }
    bad();
  }
  const command = value.command;
  if (!command || typeof command !== 'object' || Array.isArray(command) || command.name !== 'usage'
    || !command.data || typeof command.data !== 'object' || Array.isArray(command.data)
    || (value.num_turns !== undefined && value.num_turns !== 0)
    || (value.usage?.total_tokens !== undefined && value.usage.total_tokens !== 0)) bad();
  const entries = command.data.groups;
  if (!Array.isArray(entries) || !entries.length || entries.length > 16) bad();
  const found = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !Array.isArray(entry.buckets)
      || !entry.buckets.length || entry.buckets.length > 32) bad();
    let group;
    const windows = new Map();
    for (const bucket of entry.buckets) {
      if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) bad();
      if (typeof bucket.id !== 'string' || !Object.hasOwn(officialBuckets, bucket.id)) continue;
      const mapping = officialBuckets[bucket.id];
      if (bucket.window !== mapping.window || windows.has(mapping.period)
        || (group !== undefined && group !== mapping.group)) bad();
      group = mapping.group;
      const fraction = bucket.remaining_fraction;
      if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) bad();
      const sample = { remaining_percent: Number((fraction * 100).toFixed(6)) };
      if (bucket.reset_time != null) {
        const reset = strictTime(bucket.reset_time);
        if (reset === null) bad();
        // AGY can report the Unix epoch or a previous boundary alongside a current percentage.
        if (reset > now) sample.resets_at = new Date(reset).toISOString();
      }
      windows.set(mapping.period, sample);
    }
    if (group === undefined) continue;
    if (found.has(group)) bad();
    found.set(group, windows);
  }
  if (expectedGroups.some(group => !found.has(group))) bad();
  return expectedGroups.map(group => ({ group, windows: Object.fromEntries(found.get(group)) }));
}

export function mergeAntigravityQuotaReadings(samples, now, saved = {}) {
  const badPanel = () => new RuntimeError('ANTIGRAVITY_QUOTA_UNREADABLE', '未读到可确认的官方额度分组，已保留上次记录。', 502);
  if (!Array.isArray(samples) || !samples.length || samples.length > groups.length) throw badPanel();
  const next = { ...saved };
  const seen = new Set();
  try {
    for (const sample of samples) {
      if (!sample || typeof sample !== 'object' || seen.has(sample.group)
        || Object.keys(sample).some(key => !['group', 'windows'].includes(key))) throw badPanel();
      const windows = Object.fromEntries(Object.entries(sample.windows).map(([period, window]) => {
        if (!window || typeof window !== 'object' || Array.isArray(window)
          || Object.keys(window).some(key => !['remaining_percent', 'resets_at', 'resets_in_seconds'].includes(key))) throw badPanel();
        const { remaining_percent, resets_at, resets_in_seconds } = window;
        if (resets_in_seconds === undefined) return [period, { remaining_percent, ...(resets_at == null ? {} : { resets_at }) }];
        if (resets_at !== undefined || !Number.isInteger(resets_in_seconds) || resets_in_seconds < 0 || resets_in_seconds > 8 * 86400) throw badPanel();
        return [period, { remaining_percent, resets_at: new Date(now + resets_in_seconds * 1000).toISOString(), reset_estimated: true }];
      }));
      next[sample.group] = recordAntigravityQuota(sample.group, windows, now, next, officialSource);
      seen.add(sample.group);
    }
  } catch { throw badPanel(); }
  return next;
}

export function antigravityQuotaView(saved = {}, now) {
  return groups.filter(group => Object.hasOwn(saved, group)).map(group => {
    const sample = saved[group];
    const windows = Object.fromEntries(periods.filter(period => sample.windows[period]).map(period => {
      const window = sample.windows[period];
      return [period, { ...window, expired: window.resets_at !== null && Date.parse(window.resets_at) <= now }];
    }));
    return { ...sample, windows };
  });
}
