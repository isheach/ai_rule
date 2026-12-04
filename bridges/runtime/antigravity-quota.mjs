import { RuntimeError } from './store.mjs';

const groups = ['gemini', 'gemini-flash', 'gemini-pro', 'claude-gpt'];
const periods = ['five_hour', 'weekly'];
const manualSource = 'manual-antigravity-cli';
const officialSource = 'official-antigravity-cli';
const invalid = () => new RuntimeError('ANTIGRAVITY_QUOTA_INVALID', '提供官方面板的分组，以及至少一个窗口的剩余百分比。重置时间需要晚于记录时间。');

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
      || !Number.isFinite(time) || (official ? time < now : time <= now))) throw invalid();
    windows[period] = { remaining_percent: window.remaining_percent, resets_at: time === null ? null : new Date(time).toISOString(), recorded_at,
      ...(official ? { source } : {}), ...(window.reset_estimated ? { reset_estimated: true } : {}) };
  }
  const sources = new Set(Object.values(windows).map(window => window.source ?? manualSource));
  return { group, source: sources.size === 1 ? sources.values().next().value : 'mixed', recorded_at, windows };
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
