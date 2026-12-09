const BASE_BACKOFF_MS = 60_000;
const MAX_BACKOFF_MS = 6 * 60 * 60 * 1000;

// Only local integrity, an installed update or a vendor minimum can authorize work.
// In particular, login, quota, timeout and transport failures are not signals.
const SIGNALS = new Map([
  ['ANTIGRAVITY_OFFICIAL_UPDATE_AVAILABLE', Object.freeze({ reason: 'installed_update', rank: 0 })],
  ['ANTIGRAVITY_QUOTA_PROGRAM_PIN_UNVERIFIED', Object.freeze({ reason: 'local_integrity', rank: 1 })],
  ['ANTIGRAVITY_PROGRAM_PIN_UNVERIFIED', Object.freeze({ reason: 'local_integrity', rank: 1 })],
  ['ANTIGRAVITY_QUOTA_VERSION_REQUIRED', Object.freeze({ reason: 'vendor_minimum', rank: 2 })],
  ['ANTIGRAVITY_CLI_VERSION_REQUIRED', Object.freeze({ reason: 'vendor_minimum', rank: 2 })]
]);
const safeFailures = new Set([
  'AGY_CANDIDATE_UNAVAILABLE', 'AGY_CANDIDATE_INCOMPATIBLE', 'AGY_CANDIDATE_UNTRUSTED', 'AGY_CANDIDATE_SIGNATURE',
  'AGY_CANDIDATE_LOGIN_REQUIRED', 'AGY_CANDIDATE_NETWORK', 'AGY_CANDIDATE_TIMEOUT', 'AGY_CANDIDATE_QUOTA_UNVERIFIED',
  'AGY_CANDIDATE_ISOLATION_UNVERIFIED'
]);

const signalFor = code => {
  const found = typeof code === 'string' && SIGNALS.get(code);
  return found ? Object.freeze({ code, reason: found.reason, rank: found.rank }) : null;
};

const mergeSignal = (left, right) => {
  if (!left) return right ?? null;
  if (!right) return left;
  return right.rank > left.rank ? right : left;
};

const isoTime = value => {
  if (value === null || value === undefined) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
};

export function createAgyProgramRecovery({ isIdle, stageRepair, stageUpgrade, accept, discard,
  onChange = () => {}, clock = Date.now } = {}) {
  for (const [name, value] of Object.entries({ isIdle, stageRepair, stageUpgrade, accept, discard })) {
    if (typeof value !== 'function') throw new TypeError(`${name} must be a function`);
  }
  if (typeof onChange !== 'function') throw new TypeError('onChange must be a function');
  if (typeof clock !== 'function') throw new TypeError('clock must be a function');

  let closed = false;
  let closing = null;
  let active = null;
  let inFlight = null;
  let pending = null;
  let failures = 0;
  let checkedAt = null;
  let nextAt = null;
  let failureCode = null;

  const currentSignal = () => closed ? null : active?.signal ?? pending;
  const stateName = () => {
    if (closed) return 'closed';
    if (active) return 'recovering';
    if (pending && failures > 0 && nextAt !== null) return 'backoff';
    if (pending) return 'pending';
    return 'idle';
  };

  function snapshot() {
    const state = stateName();
    const signal = currentSignal();
    const checkedAtIso = isoTime(checkedAt);
    const nextAtIso = isoTime(nextAt);
    const view = {
      state,
      code: signal?.code ?? null,
      ...(failureCode && state === 'backoff' ? { failure_code: failureCode } : {}),
      checked_at: checkedAtIso,
      next_attempt_at: nextAtIso
    };
    // Keep the documented fields enumerable and the compatibility aliases
    // non-enumerable so JSON/console output never acquires internal details.
    Object.defineProperties(view, {
      reason: { value: signal?.reason ?? null, enumerable: false },
      status: { value: state, enumerable: false },
      checkedAt: { value: checkedAt, enumerable: false },
      nextAt: { value: nextAt, enumerable: false },
      check_at: { value: checkedAtIso, enumerable: false },
      next_check_at: { value: nextAtIso, enumerable: false },
      next_at: { value: nextAtIso, enumerable: false },
      checked_at_ms: { value: checkedAt, enumerable: false },
      next_attempt_at_ms: { value: nextAt, enumerable: false }
    });
    return Object.freeze(view);
  }

  function notify() {
    try { onChange(snapshot()); } catch { /* A status observer cannot alter recovery. */ }
  }

  async function safeDiscard(plan) {
    if (plan === null || plan === undefined) return;
    try { await discard(plan); } catch { /* Plan cleanup is best effort; the route stays closed. */ }
  }

  const takePlan = holder => {
    const plan = holder.plan;
    holder.plan = null;
    return plan;
  };

  function settleFailure(attempt, code) {
    if (closed) return;
    pending = mergeSignal(pending, attempt.signal);
    failures += 1;
    const now = clock();
    const exponent = Math.min(failures - 1, 16);
    const delay = Math.min(BASE_BACKOFF_MS * (2 ** exponent), MAX_BACKOFF_MS);
    failureCode = safeFailures.has(code) ? code : null;
    checkedAt = now;
    nextAt = now + delay;
  }

  function settleDeferred(attempt) {
    if (closed) return;
    pending = mergeSignal(pending, attempt.signal);
    checkedAt = clock();
    nextAt = checkedAt + BASE_BACKOFF_MS;
  }

  function settleSuccess(attempt) {
    if (closed) return;
    failures = 0;
    failureCode = null;
    nextAt = null;
    checkedAt = clock();
    if (attempt.route === 'upgrade') pending = null;
    else if (pending?.reason === 'local_integrity') pending = null;
  }

  async function run(attempt) {
    const holder = { plan: null };
    const aborted = () => closed || attempt.controller.signal.aborted;
    try {
      if (aborted()) return snapshot();

      if (attempt.signal.reason === 'local_integrity') {
        attempt.route = 'repair';
        holder.plan = await stageRepair({ signal: attempt.controller.signal });
        if (holder.plan === null || holder.plan === undefined) {
          if (aborted()) return snapshot();
          attempt.route = 'upgrade';
          holder.plan = await stageUpgrade({ signal: attempt.controller.signal, reason: attempt.signal.reason });
        }
      } else {
        attempt.route = 'upgrade';
        holder.plan = await stageUpgrade({ signal: attempt.controller.signal, reason: attempt.signal.reason });
      }

      if (holder.plan === null || holder.plan === undefined) {
        if (!aborted()) settleFailure(attempt);
        return snapshot();
      }
      if (aborted()) {
        await safeDiscard(takePlan(holder));
        return snapshot();
      }

      // The plan is only a candidate until this synchronous gate passes.
      let idleNow = false;
      try { idleNow = isIdle() === true; } catch { idleNow = false; }
      if (aborted()) {
        await safeDiscard(takePlan(holder));
        return snapshot();
      }
      if (!idleNow) {
        await safeDiscard(takePlan(holder));
        if (!aborted()) settleDeferred(attempt);
        return snapshot();
      }

      let accepted = false;
      accepted = accept(holder.plan) === true;
      if (accepted) {
        holder.plan = null; // The parent now owns the accepted plan.
        settleSuccess(attempt);
        return snapshot();
      }

      await safeDiscard(takePlan(holder));
      if (!aborted()) settleFailure(attempt);
      return snapshot();
    } catch (error) {
      await safeDiscard(takePlan(holder));
      if (!aborted()) settleFailure(attempt, error?.code);
      return snapshot();
    } finally {
      if (holder.plan !== null) await safeDiscard(takePlan(holder));
    }
  }

  function request(code) {
    if (closed) return snapshot();
    const signal = signalFor(code);
    if (!signal) return snapshot();
    // The in-flight operation already covers this exact reason. A different
    // reason arriving now is retained for the next attempt, never replayed in
    // parallel with work the parent may already be accepting.
    if (active?.signal.reason === signal.reason) return snapshot();
    const next = mergeSignal(pending, signal);
    if (next !== pending) {
      pending = next;
      notify();
    }
    return snapshot();
  }

  function poll() {
    if (closed) return null;
    if (inFlight) return inFlight;
    if (!pending) return null;
    if (nextAt !== null && clock() < nextAt) return null;
    let idle = false;
    try { idle = isIdle() === true; } catch { return null; }
    if (!idle) return null;

    const attempt = { signal: pending, route: pending.reason === 'local_integrity' ? 'repair' : 'upgrade',
      controller: new AbortController() };
    pending = null;
    nextAt = null;
    active = attempt;

    const operation = Promise.resolve()
      .then(() => run(attempt))
      .catch(() => {
        // run contains parent failures itself; this is a last-resort guard so a
        // policy bug can never turn the daemon's five-second poll into a crash.
        if (!closed) settleFailure(attempt);
        return snapshot();
      })
      .finally(() => {
        if (active === attempt) active = null;
        if (inFlight === operation) inFlight = null;
        if (!closed) notify();
      })
      .then(snapshot);
    inFlight = operation;
    notify();
    return operation;
  }

  function close() {
    if (closing) return closing;
    closed = true;
    pending = null;
    nextAt = null;
    if (active?.controller && !active.controller.signal.aborted) active.controller.abort();
    const wait = inFlight ? inFlight.catch(() => null) : Promise.resolve(null);
    closing = wait.then(() => snapshot());
    notify();
    return closing;
  }

  return Object.freeze({ request, poll, snapshot, close });
}
