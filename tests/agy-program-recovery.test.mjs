import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgyProgramRecovery } from '../bridges/runtime/agy-program-recovery.mjs';

const LOCAL = 'ANTIGRAVITY_PROGRAM_PIN_UNVERIFIED';
const LOCAL_QUOTA = 'ANTIGRAVITY_QUOTA_PROGRAM_PIN_UNVERIFIED';
const VENDOR = 'ANTIGRAVITY_CLI_VERSION_REQUIRED';
const VENDOR_QUOTA = 'ANTIGRAVITY_QUOTA_VERSION_REQUIRED';
const OFFICIAL_UPDATE = 'ANTIGRAVITY_OFFICIAL_UPDATE_AVAILABLE';
const IGNORED = [
  'ANTIGRAVITY_QUOTA_LOGIN_REQUIRED',
  'ANTIGRAVITY_QUOTA_TIMEOUT',
  'ANTIGRAVITY_QUOTA_NETWORK',
  'ANTIGRAVITY_QUOTA_UNAVAILABLE',
  'SOME_TRANSPORT_FAILURE',
  'raw-login-secret-or-prompt'
];
const flush = () => new Promise(resolve => setImmediate(resolve));

function deferred() {
  let resolve, reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function harness({ stageRepair = () => null, stageUpgrade = () => null, accept = () => true,
  discard = () => {}, onChange } = {}) {
  let now = Date.parse('2026-12-08T00:00:00Z');
  let idle = true;
  const idleReplies = [];
  const calls = { isIdle: 0, repair: [], upgrade: [], accept: [], discard: [], changes: [], events: [] };
  const recovery = createAgyProgramRecovery({
    isIdle: () => {
      calls.isIdle += 1;
      return idleReplies.length ? idleReplies.shift() : idle;
    },
    stageRepair: input => {
      calls.repair.push(input);
      calls.events.push('repair');
      return stageRepair(input);
    },
    stageUpgrade: input => {
      calls.upgrade.push(input);
      calls.events.push('upgrade');
      return stageUpgrade(input);
    },
    accept: plan => {
      calls.accept.push(plan);
      calls.events.push('accept');
      return accept(plan);
    },
    discard: plan => {
      calls.discard.push(plan);
      calls.events.push('discard');
      return discard(plan);
    },
    onChange: view => {
      calls.changes.push(view);
      if (onChange) onChange(view);
    },
    clock: () => now
  });
  return {
    recovery, calls,
    now: () => now,
    advance: milliseconds => { now += milliseconds; },
    setIdle: value => { idle = value; },
    queueIdle: (...values) => { idleReplies.push(...values); }
  };
}

test('a healthy daemon tick performs zero probes and unknown incumbent failures are inert', async () => {
  const f = harness();
  assert.equal(f.recovery.poll(), null);
  assert.equal(f.calls.isIdle, 0);
  assert.deepEqual(f.recovery.snapshot(), {
    state: 'idle', code: null, checked_at: null, next_attempt_at: null
  });

  for (const code of IGNORED) f.recovery.request(code);
  assert.equal(f.recovery.poll(), null);
  assert.equal(f.calls.isIdle, 0);
  assert.deepEqual(f.recovery.snapshot(), {
    state: 'idle', code: null, checked_at: null, next_attempt_at: null
  });
  assert.deepEqual(f.calls.repair, []);
  assert.deepEqual(f.calls.upgrade, []);
  assert.deepEqual(f.calls.accept, []);
  assert.deepEqual(f.calls.discard, []);
  assert.deepEqual(f.calls.changes, []);
  assert.deepEqual(Object.keys(f.recovery.snapshot()).sort(),
    ['checked_at', 'code', 'next_attempt_at', 'state']);
  assert.doesNotMatch(JSON.stringify(f.recovery.snapshot()), /login|prompt|secret|token|plan/i);
});

test('local integrity repairs first; a staged repair never calls the upgrade stage', async () => {
  const repairPlan = { opaque: 'repair-plan' };
  const f = harness({ stageRepair: () => repairPlan });
  f.recovery.request(LOCAL_QUOTA);
  const operation = f.recovery.poll();
  assert.ok(operation instanceof Promise);
  const view = await operation;
  assert.deepEqual(f.calls.events, ['repair', 'accept']);
  assert.equal(f.calls.repair.length, 1);
  assert.deepEqual(Object.keys(f.calls.repair[0]), ['signal']);
  assert.ok(f.calls.repair[0].signal instanceof AbortSignal);
  assert.equal(f.calls.repair[0].signal.aborted, false);
  assert.equal(f.calls.upgrade.length, 0);
  assert.deepEqual(f.calls.accept, [repairPlan]);
  assert.deepEqual(f.calls.discard, []);
  assert.deepEqual(view, {
    state: 'idle', code: null,
    checked_at: new Date(f.now()).toISOString(), next_attempt_at: null
  });

  assert.equal(f.recovery.poll(), null);
  assert.equal(f.calls.isIdle, 2);
  assert.deepEqual(f.calls.repair.length, 1);
});

test('a genuinely unavailable repair falls through to one upgrade and accepts its plan', async () => {
  const upgradePlan = { opaque: 'upgrade-plan' };
  const f = harness({ stageRepair: () => null, stageUpgrade: () => upgradePlan });
  f.recovery.request(LOCAL);
  const view = await f.recovery.poll();
  assert.deepEqual(f.calls.events, ['repair', 'upgrade', 'accept']);
  assert.equal(f.calls.repair.length, 1);
  assert.equal(f.calls.upgrade.length, 1);
  assert.deepEqual(f.calls.accept, [upgradePlan]);
  assert.deepEqual(f.calls.discard, []);
  assert.equal(view.state, 'idle');
  assert.equal(view.code, null);
  assert.equal(f.recovery.snapshot().next_attempt_at, null);
});

test('vendor-minimum signals go straight to upgrade and both aliases are recognized', async () => {
  for (const code of [VENDOR, VENDOR_QUOTA]) {
    const plan = { opaque: code };
    const f = harness({ stageRepair: () => assert.fail('repair must not run for a minimum version'),
      stageUpgrade: () => plan });
    f.recovery.request(code);
    const view = await f.recovery.poll();
    assert.deepEqual(f.calls.events, ['upgrade', 'accept']);
    assert.equal(f.calls.upgrade.length, 1);
    assert.deepEqual(f.calls.accept, [plan]);
    assert.equal(view.state, 'idle');
    assert.equal(view.code, null);
  }
});

test('a stage exception backs off without trying a different route and leaks no raw error', async () => {
  const raw = 'raw-login-transport-secret';
  const failure = Object.assign(new Error(raw), { code: VENDOR_QUOTA });
  const f = harness({ stageRepair: () => { throw failure; },
    stageUpgrade: () => assert.fail('an exception is not genuine unavailability') });
  f.recovery.request(LOCAL);
  const view = await f.recovery.poll();
  assert.deepEqual(f.calls.events, ['repair']);
  assert.equal(f.calls.upgrade.length, 0);
  assert.equal(f.calls.accept.length, 0);
  assert.equal(view.state, 'backoff');
  assert.equal(view.code, LOCAL);
  assert.equal(Date.parse(view.next_attempt_at) - Date.parse(view.checked_at), 60_000);
  assert.doesNotMatch(JSON.stringify(view), new RegExp(raw));
  assert.doesNotMatch(JSON.stringify(view), /raw-login-transport-secret/);
});

test('simultaneous signals and a busy daemon retain the stricter requirement without duplicate work', async () => {
  const plan = { opaque: 'minimum' };
  const simultaneous = harness({ stageUpgrade: () => plan });
  simultaneous.recovery.request(LOCAL);
  simultaneous.recovery.request(VENDOR);
  const first = simultaneous.recovery.poll();
  assert.equal(simultaneous.recovery.snapshot().state, 'recovering');
  assert.equal(simultaneous.recovery.snapshot().code, VENDOR);
  await first;
  assert.deepEqual(simultaneous.calls.events, ['upgrade', 'accept']);
  assert.equal(simultaneous.calls.repair.length, 0);

  const f = harness({ stageUpgrade: () => plan });
  f.setIdle(false);
  f.recovery.request(VENDOR);
  assert.equal(f.recovery.poll(), null);
  assert.equal(f.calls.isIdle, 1);
  assert.equal(f.calls.upgrade.length, 0);
  assert.equal(f.recovery.snapshot().state, 'pending');
  assert.equal(f.recovery.snapshot().code, VENDOR);

  f.setIdle(true);
  const operation = f.recovery.poll();
  const coalesced = f.recovery.poll();
  assert.equal(operation, coalesced);
  await operation;
  assert.equal(f.calls.upgrade.length, 1);
  assert.deepEqual(f.calls.accept, [plan]);
  assert.equal(f.calls.discard.length, 0);
  assert.equal(f.recovery.snapshot().state, 'idle');
});

test('late busy work discards the staged plan and defers without entering backoff', async () => {
  const first = { opaque: 'first-plan' };
  const second = { opaque: 'second-plan' };
  let staged = 0;
  const f = harness({ stageRepair: () => staged++ === 0 ? first : second });
  f.queueIdle(true, false);
  f.recovery.request(LOCAL);
  const deferredView = await f.recovery.poll();
  assert.equal(f.calls.isIdle, 2);
  assert.equal(f.calls.accept.length, 0);
  assert.deepEqual(f.calls.discard, [first]);
  assert.equal(deferredView.state, 'pending');
  assert.equal(deferredView.code, LOCAL);
  assert.equal(Date.parse(deferredView.next_attempt_at), f.now() + 60_000);
  assert.equal(deferredView.checked_at, new Date(f.now()).toISOString());

  // Let an arriving foreground task run before a repeated compatibility probe.
  f.setIdle(true);
  assert.equal(f.recovery.poll(), null);
  f.advance(60_000);
  const accepted = await f.recovery.poll();
  assert.equal(f.calls.repair.length, 2);
  assert.deepEqual(f.calls.accept, [second]);
  assert.deepEqual(f.calls.discard, [first]);
  assert.equal(accepted.state, 'idle');
});

test('an observed system update qualifies in idle time and reports a closed compatibility failure', async () => {
  const f = harness({ stageUpgrade: ({ reason }) => {
    assert.equal(reason, 'installed_update');
    throw Object.assign(Error('private diagnostic'), { code: 'AGY_CANDIDATE_INCOMPATIBLE' });
  } });
  f.setIdle(false);
  f.recovery.request(OFFICIAL_UPDATE);
  assert.equal(f.recovery.poll(), null);
  f.setIdle(true);
  const result = await f.recovery.poll();
  assert.equal(f.calls.upgrade.length, 1);
  assert.equal(f.calls.repair.length, 0);
  assert.equal(result.state, 'backoff');
  assert.equal(result.failure_code, 'AGY_CANDIDATE_INCOMPATIBLE');
  assert.doesNotMatch(JSON.stringify(result), /private diagnostic/);
});

test('a new vendor signal during repair is retained, not replayed, and runs after the accepted repair', async () => {
  const repairDone = deferred();
  const repairPlan = { opaque: 'repair' };
  const upgradePlan = { opaque: 'upgrade' };
  const f = harness({
    stageRepair: () => repairDone.promise,
    stageUpgrade: () => upgradePlan
  });
  f.recovery.request(LOCAL);
  const repairing = f.recovery.poll();
  await flush();
  assert.equal(f.calls.repair.length, 1);

  f.recovery.request(LOCAL); // duplicate while in flight
  f.recovery.request(VENDOR); // stricter signal while in flight
  repairDone.resolve(repairPlan);
  const afterRepair = await repairing;
  assert.deepEqual(f.calls.events, ['repair', 'accept']);
  assert.deepEqual(f.calls.accept, [repairPlan]);
  assert.deepEqual(f.calls.discard, []);
  assert.equal(afterRepair.state, 'pending');
  assert.equal(afterRepair.code, VENDOR);
  assert.equal(afterRepair.next_attempt_at, null);

  const afterUpgrade = await f.recovery.poll();
  assert.deepEqual(f.calls.events, ['repair', 'accept', 'upgrade', 'accept']);
  assert.deepEqual(f.calls.accept, [repairPlan, upgradePlan]);
  assert.equal(f.calls.repair.length, 1);
  assert.equal(afterUpgrade.state, 'idle');
  assert.equal(afterUpgrade.code, null);

  assert.equal(f.recovery.poll(), null);
  assert.equal(f.calls.repair.length, 1);
  assert.equal(f.calls.upgrade.length, 1);
});

test('accept failure discards the plan, backs off idempotently, doubles and clears on success', async () => {
  const first = { opaque: 'first' };
  const second = { opaque: 'second' };
  let plans = 0;
  let accepts = 0;
  const f = harness({
    stageRepair: () => plans++ === 0 ? first : second,
    accept: () => accepts++ === 0 ? false : true,
    discard: async () => { await Promise.resolve(); }
  });
  f.recovery.request(LOCAL);
  const failed = await f.recovery.poll();
  assert.deepEqual(f.calls.events, ['repair', 'accept', 'discard']);
  assert.deepEqual(f.calls.discard, [first]);
  assert.equal(failed.state, 'backoff');
  assert.equal(failed.code, LOCAL);
  assert.equal(Date.parse(failed.checked_at), f.now());
  assert.equal(Date.parse(failed.next_attempt_at), f.now() + 60_000);

  const checkedAt = failed.checked_at;
  const nextAt = failed.next_attempt_at;
  f.recovery.request(LOCAL_QUOTA); // same reason, different wire code
  f.recovery.request(LOCAL);
  assert.equal(f.recovery.snapshot().checked_at, checkedAt);
  assert.equal(f.recovery.snapshot().next_attempt_at, nextAt);
  f.advance(59_999);
  assert.equal(f.recovery.poll(), null);
  assert.equal(f.calls.repair.length, 1);

  f.advance(1);
  const recovered = await f.recovery.poll();
  assert.deepEqual(f.calls.events.slice(3), ['repair', 'accept']);
  assert.deepEqual(f.calls.discard, [first]);
  assert.equal(recovered.state, 'idle');
  assert.equal(recovered.code, null);
  assert.equal(recovered.next_attempt_at, null);
  assert.equal(f.recovery.poll(), null);
  assert.equal(f.calls.repair.length, 2);
});

test('accept exceptions are contained, discarded, and do not expose secrets', async () => {
  const plan = { opaque: 'plan' };
  const f = harness({
    stageUpgrade: () => plan,
    accept: () => { throw new Error('raw-accept-credential'); },
    discard: () => { throw new Error('raw-discard-credential'); }
  });
  f.recovery.request(VENDOR);
  const view = await f.recovery.poll();
  assert.deepEqual(f.calls.discard, [plan]);
  assert.equal(view.state, 'backoff');
  assert.equal(view.code, VENDOR);
  assert.doesNotMatch(JSON.stringify(view), /raw-accept-credential|raw-discard-credential/);
});

test('backoff doubles from one minute and is capped at six hours', async () => {
  const f = harness({ stageUpgrade: () => { throw new Error('raw-vendor-failure'); } });
  f.recovery.request(VENDOR);
  const deltas = [];
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const view = await f.recovery.poll();
    assert.equal(view.state, 'backoff');
    assert.equal(view.code, VENDOR);
    const delta = Date.parse(view.next_attempt_at) - Date.parse(view.checked_at);
    deltas.push(delta);
    if (attempt < 9) f.advance(delta);
  }
  assert.deepEqual(deltas.slice(0, 4), [60_000, 120_000, 240_000, 480_000]);
  assert.equal(deltas[8], 15_360_000);
  assert.equal(deltas[9], 21_600_000);
  assert.ok(deltas.every(delta => delta <= 21_600_000));

  // The request signal is still retained in backoff; an identical signal does
  // not shorten the delay even after the cap has been reached.
  const before = f.recovery.snapshot();
  f.recovery.request(VENDOR);
  f.recovery.request(VENDOR_QUOTA);
  assert.deepEqual(f.recovery.snapshot(), before);
  assert.equal(f.recovery.poll(), null);
});

test('close aborts an in-flight stage, waits for discard cleanup, and makes work inert', async () => {
  const done = deferred();
  const plan = { opaque: 'late-plan' };
  const discardGate = deferred();
  const f = harness({ stageRepair: () => done.promise, discard: () => discardGate.promise });
  f.recovery.request(LOCAL);
  const operation = f.recovery.poll();
  await flush();
  assert.equal(f.calls.repair.length, 1);

  const closing = f.recovery.close();
  assert.equal(f.recovery.close(), closing);
  assert.equal(f.calls.repair[0].signal.aborted, true);
  assert.equal(f.recovery.poll(), null);
  assert.equal(f.recovery.snapshot().state, 'closed');
  f.recovery.request(LOCAL);

  done.resolve(plan);
  await flush();
  assert.equal(f.calls.accept.length, 0);
  assert.deepEqual(f.calls.discard, [plan]);
  let settled = false;
  closing.then(() => { settled = true; });
  await flush();
  assert.equal(settled, false, 'close must await cleanup');

  discardGate.resolve();
  await closing;
  await operation;
  assert.equal(settled, true);
  assert.equal(f.calls.accept.length, 0);
  assert.deepEqual(f.calls.discard, [plan]);
  assert.deepEqual(f.recovery.snapshot(), {
    state: 'closed', code: null,
    checked_at: null, next_attempt_at: null
  });
  assert.equal(f.recovery.poll(), null);
  f.recovery.request(VENDOR);
  await flush();
  assert.equal(f.calls.upgrade.length, 0);
});

test('closing with only a pending request performs no probes and is idempotent', async () => {
  const f = harness();
  f.recovery.request(LOCAL);
  const closing = f.recovery.close();
  assert.equal(f.recovery.close(), closing);
  await closing;
  assert.equal(f.calls.isIdle, 0);
  assert.equal(f.calls.repair.length, 0);
  assert.equal(f.recovery.snapshot().state, 'closed');
  assert.equal(f.recovery.poll(), null);
});

test('snapshots and change notifications contain safe fields even when an observer throws', async () => {
  const plan = { opaque: 'private-plan', credential: 'should-never-surface' };
  const seen = [];
  const f = harness({
    stageUpgrade: () => plan,
    onChange: view => {
      seen.push(view);
      throw new Error('observer failure with raw-prompt');
    }
  });
  f.recovery.request(VENDOR);
  const view = await f.recovery.poll();
  assert.equal(view.state, 'idle');
  assert.ok(seen.length >= 2);
  for (const item of seen) {
    assert.deepEqual(Object.keys(item).sort(), ['checked_at', 'code', 'next_attempt_at', 'state']);
    assert.doesNotMatch(JSON.stringify(item), /private-plan|should-never-surface|raw-prompt|credential/i);
  }
  assert.deepEqual(f.calls.accept, [plan]);
});
