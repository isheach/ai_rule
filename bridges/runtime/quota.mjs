import { normalizeQuota, quotaStatus, quotaWindows } from './usage.mjs';

const statusCode = status => ({ 401: 'invalid-key', 403: 'no-entitlement', 429: 'rate-limited' })[status] ?? 'unavailable';
export const credentialKey = (account, version) => `${account.id}:${version}`;

export class QuotaCollector {
  constructor({ broker, clock, changed, verified, freshnessMs = 60000 }) {
    this.broker = broker;
    this.clock = clock;
    this.changed = changed;
    this.verified = verified;
    this.freshnessMs = freshnessMs;
    this.samples = new Map();
    this.running = new Map();
    this.blockedUntil = new Map();
  }

  get(account, version) {
    const sample = this.samples.get(credentialKey(account, version));
    if (!sample) return { status: 'unverified', usage: null, checked_at: null, verified_at: null };
    const expired = sample.expires <= this.clock();
    return { status: expired && ['ready', 'rate-limited'].includes(sample.status) ? 'stale' : sample.status,
      usage: sample.usage, checked_at: new Date(sample.checked).toISOString(),
      verified_at: sample.verified === undefined ? null : new Date(sample.verified).toISOString() };
  }

  refresh(account, version = account.credential_version) {
    if (!version || account.extra_usage_disabled !== true) return Promise.resolve();
    const key = credentialKey(account, version);
    if (this.running.has(key)) return this.running.get(key);
    const prior = this.samples.get(key);
    if (prior?.next > this.clock()) return Promise.resolve();
    const pull = Promise.resolve().then(() => this.broker.usage({ credential_ref: account.credential_ref, version }, AbortSignal.timeout(12000)))
      .then(response => {
        if (response?.ok !== true) { this.recordFailure(key, response?.status); return; }
        const usage = normalizeQuota(response);
        const checked = this.clock();
        const verified = quotaWindows.some(window => usage[window]?.percent != null);
        const expires = Math.min(checked + this.freshnessMs, ...quotaWindows.map(window => {
          const boundary = Date.parse(usage[window]?.resets_at);
          return boundary > checked ? boundary : Infinity;
        }));
        this.samples.set(key, { status: quotaStatus(usage), usage: verified ? usage : prior?.usage ?? null,
          checked, verified: verified ? checked : prior?.verified, expires, next: expires, failures: 0 });
        if (verified) this.verified?.(account, version, { usage, checked_at: new Date(checked).toISOString() });
      }, () => this.recordFailure(key)).finally(() => {
        this.running.delete(key);
        this.changed();
      });
    this.running.set(key, pull);
    return pull;
  }

  recordFailure(key, statusCodeValue) {
    const prior = this.samples.get(key);
    const failures = (prior?.failures ?? 0) + 1;
    const checked = this.clock();
    const next = checked + Math.min(300000, 10000 * 2 ** Math.min(failures - 1, 5));
    this.samples.set(key, { status: statusCode(statusCodeValue), usage: prior?.usage ?? null, checked,
      verified: prior?.verified, expires: next, next, failures });
  }

  throttle(poolId) { this.blockedUntil.set(poolId, this.clock() + 15000); }

  readyPool(accounts, account, version, blockedPools = {}) {
    if ((this.blockedUntil.get(account.pool_id) ?? 0) > this.clock()) return null;
    if (!version || account.extra_usage_disabled !== true || Object.hasOwn(blockedPools, account.pool_id)) return null;
    const selected = this.get(account, version);
    if (selected.status !== 'ready') { void this.refresh(account, version); return null; }
    const samples = accounts.filter(candidate => candidate.pool_id === account.pool_id)
      .map(candidate => this.get(candidate, candidate.credential_version));
    samples.push(selected);
    if (samples.some(sample => sample.status === 'rate-limited')) return null;
    const ready = samples.filter(sample => sample.status === 'ready');
    return Math.min(...quotaWindows.map(window => 100 - Math.max(...ready.map(sample => sample.usage[window].percent))));
  }
}
