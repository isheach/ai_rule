import { setTimeout as delay } from 'node:timers/promises';
import { normalizeQuota, quotaStatus, quotaWindows } from './usage.mjs';

const statusCode = status => ({ 401: 'invalid-key', 403: 'no-entitlement', 429: 'rate-limited' })[status] ?? 'unavailable';
const gateFor = {
  'rate-limited': ['OPENCODE_GO_RATE_LIMITED', 429],
  'invalid-key': ['OPENCODE_GO_QUOTA_INVALID_KEY', 401],
  'no-entitlement': ['OPENCODE_GO_QUOTA_NO_ENTITLEMENT', 403],
  'balance-blocked': ['OPENCODE_GO_BALANCE_BLOCKED', 403],
  'not-configured': ['OPENCODE_GO_QUOTA_NOT_CONFIGURED', 403]
};
function stopGate(status, sample) {
  const [code, http] = gateFor[status] ?? ['OPENCODE_GO_QUOTA_UNVERIFIED', 503];
  return { remaining: null, status, code, http, checked_at: sample?.checked_at ?? null, verified_at: sample?.verified_at ?? null,
    ...(sample?.reason ? { reason:sample.reason } : {}) };
}
export const credentialKey = (account, version) => `${account.id}:${version}`;
// Windows allows the upstream meter 15 seconds. Include process startup, IPC
// and reply validation before cancelling a local read.
const METER_TIMEOUT_MS = 22000;
const DEMAND_RECHECK_MS = 15000;
export const QUOTA_HOLD_MS = 12 * 60 * 1000;

export class QuotaCollector {
  constructor({ broker, clock, changed, verified, freshnessMs = 60000 }) {
    this.broker = broker;
    this.clock = clock;
    this.changed = changed;
    this.verified = verified;
    this.freshnessMs = freshnessMs;
    // Leave one poll interval in addition to the broker deadline.
    this.refreshLeadMs = Math.min(METER_TIMEOUT_MS + 5000, Math.floor(freshnessMs / 2));
    this.samples = new Map();
    this.running = new Map();
    this.blockedUntil = new Map();
  }

  get(account, version) {
    const sample = this.samples.get(credentialKey(account, version));
    if (!sample) return { status: 'unverified', usage: null, checked_at: null, verified_at: null };
    const now = this.clock();
    const expired = sample.expires <= now;
    const stillVerified = sample.status === 'unavailable' && sample.priorReadyUntil > now;
    const status = stillVerified ? 'ready' : expired && ['ready', 'rate-limited'].includes(sample.status) ? 'stale' : sample.status;
    return { status, read_status: sample.status, usage: sample.usage, ...(sample.reason ? { reason:sample.reason } : {}), checked_at: new Date(sample.checked).toISOString(),
      verified_at: sample.verified === undefined ? null : new Date(sample.verified).toISOString() };
  }

  refresh(account, version = account.credential_version, demand = false) {
    if (!version || account.extra_usage_disabled !== true) return Promise.resolve();
    const key = credentialKey(account, version);
    if (this.running.has(key)) return this.running.get(key);
    const prior = this.samples.get(key);
    if (this.nextRead(prior,demand) > this.clock()) return Promise.resolve();
    const timer = AbortSignal.timeout(METER_TIMEOUT_MS);
    const pull = Promise.resolve().then(() => this.broker.usage({ credential_ref: account.credential_ref, version }, timer))
      .then(response => {
        if (response?.ok !== true) { this.recordFailure(key, response?.status, response?.code); return; }
        const usage = normalizeQuota(response);
        const checked = this.clock();
        const verified = quotaWindows.some(window => usage[window]?.percent != null);
        const expires = Math.min(checked + this.freshnessMs, ...quotaWindows.map(window => {
          const boundary = Date.parse(usage[window]?.resets_at);
          return boundary > checked ? boundary : Infinity;
        }));
        const status = quotaStatus(usage);
        const next = status === 'ready' ? Math.max(checked + Math.min(5000, this.freshnessMs), expires - this.refreshLeadMs) : expires;
        this.samples.set(key, { status, usage: verified ? usage : prior?.usage ?? null,
          checked, verified: verified ? checked : prior?.verified, expires, next, failures: 0 });
        if (verified) this.verified?.(account, version, { usage, checked_at: new Date(checked).toISOString() });
      }, () => this.recordFailure(key, null, timer.aborted ? 'METER_TIMEOUT' : 'METER_TRANSPORT')).finally(() => {
        this.running.delete(key);
        this.changed();
      });
    this.running.set(key, pull);
    return pull;
  }

  nextRead(sample, demand) {
    if (!sample) return 0;
    return demand && sample.status === 'unavailable'
      ? Math.min(sample.next, sample.checked + DEMAND_RECHECK_MS) : sample.next;
  }

  recordFailure(key, statusCodeValue, error) {
    const prior = this.samples.get(key);
    const failures = (prior?.failures ?? 0) + 1;
    const checked = this.clock();
    const next = checked + Math.min(300000, 10000 * 2 ** Math.min(failures - 1, 5));
    const status = statusCode(statusCodeValue);
    const priorReadyUntil = status === 'unavailable'
      ? (prior?.status === 'ready' ? prior.expires : prior?.priorReadyUntil) : undefined;
    const reason = typeof error === 'string' && /^(?:OPENCODE_GO|BROKER|METER)_[A-Z_]{1,48}$/.test(error)
      ? error : Number.isInteger(statusCodeValue) ? 'HTTP_' + statusCodeValue : 'METER_UNAVAILABLE';
    this.samples.set(key, { status, usage: prior?.usage ?? null, checked, reason,
      verified: prior?.verified, priorReadyUntil, expires: next, next, failures });
  }

  throttle(poolId) { this.blockedUntil.set(poolId, this.clock() + 15000); }

  readyPool(accounts, account, version, blockedPools = {}) {
    return this.poolGate(accounts, account, version, blockedPools).remaining;
  }

  poolGate(accounts, account, version, blockedPools = {}) {
    if (!account || !version || account.extra_usage_disabled !== true) return stopGate('not-configured');
    const selected = this.get(account, version);
    if (Object.hasOwn(blockedPools, account.pool_id)) return stopGate('balance-blocked', selected);
    if ((this.blockedUntil.get(account.pool_id) ?? 0) > this.clock()) return stopGate('rate-limited', selected);
    if (selected.status !== 'ready') { void this.refresh(account, version, true); return stopGate(selected.status, selected); }
    const samples = accounts.filter(candidate => candidate.pool_id === account.pool_id)
      .map(candidate => this.get(candidate, candidate.credential_version));
    samples.push(selected);
    if (samples.some(sample => sample.status === 'rate-limited')) return stopGate('rate-limited', selected);
    const ready = samples.filter(sample => sample.status === 'ready');
    return { remaining: Math.min(...quotaWindows.map(window => 100 - Math.max(...ready.map(sample => sample.usage[window].percent)))) };
  }

  async waitForVerification(account, version, signal) {
    const key = credentialKey(account, version);
    if (!this.running.has(key)) {
      // Background polls can back off for five minutes. A live inference
      // may recheck a transient outage every 15s on the original credential.
      // Do not change rate-limit, authorization or balance gates.
      const wait = this.nextRead(this.samples.get(key), true) - this.clock();
      try { await delay(Math.max(0, wait), undefined, { signal }); }
      catch (error) { if (signal.aborted) return; throw error; }
    }
    if (signal.aborted) return;
    let abort;
    const stopped = new Promise(resolve => { abort = resolve; });
    signal.addEventListener('abort', abort, { once: true });
    try { await Promise.race([this.refresh(account, version, true), stopped]); }
    finally { signal.removeEventListener('abort', abort); }
  }
}
