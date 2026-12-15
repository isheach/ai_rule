import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createContext, runInContext } from 'node:vm';
import { DshRuntime } from '../bridges/runtime/runtime.mjs';
import { RuntimeError, RuntimeStore } from '../bridges/runtime/store.mjs';
import { accessFile, openRuntimeStorage, readRuntimeToken } from '../bridges/runtime/storage.mjs';
import { loadSchedule } from '../bridges/dsh/schedule.mjs';
import { mergeAntigravityQuotaReadings, parseAntigravityUsageJson, recordAntigravityQuota } from '../bridges/runtime/antigravity-quota.mjs';
import { createAntigravityQuotaReader } from '../bridges/runtime/antigravity-window.mjs';

function fixture(t, { paired = false } = {}) {
  const temp = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(temp, 'dsh-quota-reconnect-'));
  t.after(() => {
    assert.equal(path.dirname(dir), temp);
    assert.match(path.basename(dir), /^dsh-quota-reconnect-[a-z0-9]+$/i);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let now = Date.parse('2026-12-06T12:00:00Z');
  const calendar = loadSchedule(new URL('../config/offpeak.schedule.json', import.meta.url));
  const config = { stateDir: path.join(dir, 'main'), recoveryDir: path.join(dir, 'private'),
    port: 47137, workspaceRoot: dir, poolFile: path.join(dir, 'pool.json') };
  const originalToken = paired ? openRuntimeStorage({ ...config, recoveryDir: null }).token : null;
  if (paired) fs.mkdirSync(config.recoveryDir, { mode: 0o700 });
  const boot = options => new DshRuntime({ store: paired ? openRuntimeStorage(config).store : new RuntimeStore(dir), workspaceRoot: dir, calendar,
    broker: {}, worker: { run: () => assert.fail('A quota check must never dispatch work') }, clock: () => now, ...options });
  return { dir, boot, now: () => now, advance: delta => { now += delta; }, losePrimaryPair() {
    assert.ok(paired);
    assert.equal(readRuntimeToken(config), originalToken);
    fs.unlinkSync(accessFile(config));
    fs.unlinkSync(path.join(config.stateDir, 'state.json'));
    assert.equal(readRuntimeToken(config), originalToken);
  }, assertPrimaryPairRestored() {
    assert.ok(paired);
    assert.equal(readRuntimeToken({ ...config, recoveryDir: null }), originalToken);
    assert.ok(fs.existsSync(path.join(config.stateDir, 'state.json')));
  } };
}

test('a configured Antigravity account is automatically queried after startup and backoff, preserving historical readings', async t => {
  const f = fixture(t);
  let attempts = 0;
  let failure;
  const readAntigravityQuota = async () => {
    attempts++;
    if (failure) throw new RuntimeError(failure, 'official fixture unavailable', 503);
    return [{ group: 'gemini-pro', windows: { weekly: { remaining_percent: 72 } } }];
  };
  const options = { readAntigravityQuota, autoRefreshAntigravity: true };
  let runtime = f.boot(options);
  runtime.pollQuota();
  await runtime.refreshAntigravityQuotas();
  assert.equal(attempts, 1);
  const first = runtime.snapshot();
  assert.equal(first.antigravity_quota_status.status, 'ready');
  assert.equal(first.antigravity_quotas[0].windows.weekly.remaining_percent, 72);
  await runtime.close();

  failure = 'ANTIGRAVITY_QUOTA_TIMEOUT';
  f.advance(1000);
  runtime = f.boot(options);
  t.after(() => runtime.close());
  assert.equal(runtime.snapshot().antigravity_quota_status.status, 'idle');
  assert.deepEqual(runtime.snapshot().antigravity_quotas, first.antigravity_quotas);
  runtime.pollQuota();
  await assert.rejects(runtime.refreshAntigravityQuotas(), { code: failure });
  assert.deepEqual(runtime.snapshot().antigravity_quotas, first.antigravity_quotas);
  assert.equal(Date.parse(runtime.snapshot().antigravity_quota_status.next_attempt_at), f.now() + 15000);
  f.advance(14999);
  runtime.pollQuota();
  assert.equal(attempts, 2);
  failure = null;
  f.advance(1);
  runtime.pollQuota();
  assert.equal(runtime.snapshot().antigravity_quota_status.status, 'refreshing');
  await runtime.refreshAntigravityQuotas();
  assert.equal(attempts, 3);
  assert.equal(Date.parse(runtime.snapshot().antigravity_quota_status.checked_at), f.now());
});

test('an existing OpenCode Go binding reconnects after paired recovery and old readings never admit tasks', async t => {
  const f = fixture(t, { paired: true });
  const id = randomUUID(), credential_ref = 'ocg_' + randomUUID().replaceAll('-', '');
  const account = { id, credential_ref, credential_version: 1, name: 'isolated Go', pool_id: 'opencode-go',
    provider: 'opencode-go', extra_usage_disabled: true };
  let online = true, calls = 0;
  const broker = { usage: async request => {
    assert.deepEqual(request, { credential_ref, version: 1 });
    calls++;
    if (!online) return { ok: false, status: 503 };
    const window = { status: 'ok', percent: 27, resetsAt: new Date(f.now() + 600000).toISOString() };
    return { ok: true, usage: { rolling: window, weekly: window, monthly: window } };
  } };
  let runtime = f.boot({ broker });
  assert.deepEqual(runtime.snapshot().accounts, []);
  runtime.commit(next => { next.accounts[id] = account; });
  runtime.pollQuota();
  await runtime.quota.refresh(account);
  const first = runtime.snapshot().accounts[0];
  assert.equal(first.quota_status, 'ready');
  assert.equal(first.usage.weekly.percent, 27);
  assert.equal(first.quota_usage_cached, false);
  assert.equal(runtime.state.opencode_go_quotas[id].checked_at, first.quota_usage_at);
  await runtime.close();

  f.losePrimaryPair();
  online = false;
  f.advance(1000);
  runtime = f.boot({ broker });
  t.after(() => runtime.close());
  f.assertPrimaryPairRestored();
  assert.equal(runtime.state.accounts[id].credential_ref, credential_ref);
  const initial = runtime.snapshot().accounts[0];
  assert.equal(initial.usage.weekly.percent, 27);
  assert.equal(initial.quota_usage_cached, true);
  assert.equal(initial.quota_usage_at, first.quota_usage_at);
  assert.equal(runtime.quota.readyPool([account], account, 1), null);
  await runtime.quota.refresh(account);
  assert.equal(runtime.snapshot().accounts[0].quota_status, 'unavailable');
  assert.equal(runtime.snapshot().accounts[0].quota_usage_at, first.quota_usage_at);
  online = true;
  f.advance(10000);
  runtime.pollQuota();
  await runtime.quota.refresh(account);
  assert.equal(runtime.snapshot().accounts[0].quota_usage_cached, false);
  assert.equal(runtime.quota.readyPool([account], account, 1), 73);
  assert.equal(calls, 3);

  runtime.commit(next => { next.accounts[id].credential_version = 2; });
  assert.equal(runtime.snapshot().accounts[0].usage, null);
});

const officialUsage = (now, { gemini = 0.5, claude = 0.5 } = {}) => ({
  status: 'SUCCESS',
  command: { name: 'usage', data: { groups: [
    { buckets: [
      { id: 'gemini-weekly', window: 'weekly', remaining_fraction: gemini, reset_time: new Date(now + 86400000).toISOString() },
      { id: 'gemini-5h', window: '5h', remaining_fraction: gemini, reset_time: new Date(now + 3600000).toISOString() }
    ] },
    { buckets: [
      { id: '3p-weekly', window: 'weekly', remaining_fraction: claude, reset_time: new Date(now + 86400000).toISOString() },
      { id: '3p-5h', window: '5h', remaining_fraction: claude, reset_time: new Date(now + 3600000).toISOString() }
    ] }
  ] } }
});
const clone = value => JSON.parse(JSON.stringify(value));
const settle = () => new Promise(resolve => setImmediate(resolve));

test('the live quota reader follows a window across expiry, a missing next reset, and a new official boundary', async t => {
  const f = fixture(t);
  const start = f.now();
  let attempts = 0;
  let usage = officialUsage(start);
  const claude = () => usage.command.data.groups[1].buckets[1];
  claude().reset_time = new Date(start + 30_000).toISOString();
  const runtime = f.boot({ autoRefreshAntigravity: true, readAntigravityQuota: async () => {
    attempts++;
    return parseAntigravityUsageJson(usage, f.now());
  } });
  t.after(() => runtime.close());
  const refresh = async () => {
    runtime.pollQuota();
    assert.equal(runtime.snapshot().antigravity_quota_status.status, 'refreshing');
    await runtime.refreshAntigravityQuotas();
    const snapshot = runtime.snapshot();
    assert.equal(snapshot.antigravity_quota_status.status, 'ready');
    return snapshot;
  };
  const first = await refresh();
  assert.equal(Date.parse(first.antigravity_quota_status.next_attempt_at), start + 31_000);
  f.advance(30_999);
  runtime.pollQuota();
  assert.equal(attempts, 1);
  f.advance(1);
  usage = officialUsage(f.now(), { gemini: 0.37, claude: 0.68 });
  claude().reset_time = '1970-01-01T00:00:00Z';
  claude().remaining_fraction = 1;
  const second = await refresh();
  const [gemini, thirdParty] = second.antigravity_quotas;
  assert.equal(gemini.windows.weekly.remaining_percent, 37);
  assert.equal(gemini.windows.five_hour.remaining_percent, 37);
  assert.equal(thirdParty.windows.weekly.remaining_percent, 68);
  const window = thirdParty.windows.five_hour;
  assert.equal(window.remaining_percent, 100);
  assert.equal(window.resets_at, null);
  assert.equal(window.expired, false);
  assert.equal(window.recorded_at, second.antigravity_quota_status.checked_at);
  assert.equal(Date.parse(second.antigravity_quota_status.next_attempt_at), f.now() + 600_000);
  f.advance(599_999);
  runtime.pollQuota();
  assert.equal(attempts, 2);
  f.advance(1);
  usage = officialUsage(f.now(), { claude: 0.91 });
  const third = await refresh();
  assert.equal(third.antigravity_quotas[1].windows.five_hour.resets_at, claude().reset_time);
  assert.equal(third.antigravity_quotas[1].windows.five_hour.remaining_percent, 91);
  assert.equal(attempts, 3);
});

test('a past, equal, absent, or expiring reset preserves the exact official percentage independently of the clock', () => {
  const now = Date.parse('2026-12-06T12:00:00Z');
  for (const reset of [null, new Date(now - 1000).toISOString(), new Date(now).toISOString(), new Date(now + 5).toISOString()]) {
    const usage = officialUsage(now, { gemini: 0.216, claude: 0 });
    usage.command.data.groups[0].buckets[0].reset_time = reset;
    const samples = parseAntigravityUsageJson(usage, now);
    const saved = mergeAntigravityQuotaReadings(samples, now + 5);
    assert.equal(saved.gemini.windows.weekly.remaining_percent, 21.6);
    assert.equal(saved.gemini.windows.weekly.resets_at, null);
    assert.ok(saved.gemini.windows.five_hour.resets_at);
    assert.equal(saved['claude-gpt'].windows.weekly.remaining_percent, 0);
  }
  const elapsed = { weekly: { remaining_percent: 77, resets_at: new Date(now).toISOString() } };
  assert.throws(() => recordAntigravityQuota('gemini', elapsed, now, {}), { code: 'ANTIGRAVITY_QUOTA_INVALID' });
});

test('official Antigravity usage JSON maps complete Gemini and Claude groups and rejects partial samples', () => {
  const now = Date.parse('2026-12-06T12:00:00Z');
  const payload = officialUsage(now);
  const samples = parseAntigravityUsageJson(payload, now);
  assert.deepEqual(samples.map(sample => sample.group), ['gemini', 'claude-gpt']);
  assert.deepEqual(samples[0].windows.weekly, { remaining_percent: 50, resets_at: new Date(now + 86400000).toISOString() });
  assert.deepEqual(samples[1].windows.five_hour, { remaining_percent: 50, resets_at: new Date(now + 3600000).toISOString() });
  assert.deepEqual(parseAntigravityUsageJson(officialUsage(now, { gemini: 0 }), now)[0].windows.weekly.remaining_percent, 0);
  assert.deepEqual(parseAntigravityUsageJson(payload, now, { expectedGroups: ['gemini'] }), [samples[0]]);
  assert.throws(() => parseAntigravityUsageJson({ ...payload, status: 'LOGIN_REQUIRED' }, now), { code: 'ANTIGRAVITY_QUOTA_LOGIN_REQUIRED' });

  const bad = mutate => {
    const value = clone(payload);
    mutate(value);
    assert.throws(() => parseAntigravityUsageJson(value, now), { code: 'ANTIGRAVITY_QUOTA_UNREADABLE' });
  };
  bad(value => { value.status = 'ERROR'; });
  bad(value => { value.command.name = 'status'; });
  bad(value => { value.command.data.groups = []; });
  bad(value => { value.command.data.groups.pop(); });
  const partialWindow = clone(payload);
  partialWindow.command.data.groups[0].buckets.pop();
  assert.deepEqual(Object.keys(parseAntigravityUsageJson(partialWindow, now)[0].windows), ['weekly']);
  bad(value => { value.command.data.groups[0].buckets = [{ id: 'gemini-daily' }]; });
  bad(value => { value.num_turns = 1; });
  bad(value => { value.usage = { total_tokens: 1 }; });
  bad(value => { value.command.data.groups[0].buckets[0].window = '5h'; });
  bad(value => { value.command.data.groups[0].buckets[0].remaining_fraction = 1.01; });
  bad(value => { value.command.data.groups[0].buckets[0].remaining_fraction = '-0.1'; });
  bad(value => { value.command.data.groups[0].buckets[0].reset_time = 'tomorrow'; });
  bad(value => { value.command.data.groups[0].buckets[0].reset_time = '2026-02-30T12:00:00Z'; });
  bad(value => { value.command.data.groups[0].buckets.push(clone(value.command.data.groups[0].buckets[0])); });
  bad(value => { value.command.data.groups[1].buckets[0].id = 'gemini-weekly'; });
  bad(value => { value.command.data.groups.push(clone(value.command.data.groups[0])); });
  assert.throws(() => parseAntigravityUsageJson(payload, now, { expectedGroups: ['gemini-flash'] }), { code: 'ANTIGRAVITY_QUOTA_UNREADABLE' });
});

test('official Antigravity reader chooses JSON for 1.5.22+, keeps the ConPTY path for older versions and never falls back on modern failures', { skip: process.platform !== 'win32' }, async t => {
  const f = fixture(t);
  const executable = path.join(f.dir, 'agy.exe');
  fs.writeFileSync(executable, '');
  const now = Date.parse('2026-12-06T12:00:00Z');
  const payload = officialUsage(now);
  const previous = process.env.DSH_QUOTA_TEST_SECRET;
  process.env.DSH_QUOTA_TEST_SECRET = 'do-not-forward-this-value';
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_QUOTA_TEST_SECRET;
    else process.env.DSH_QUOTA_TEST_SECRET = previous;
  });
  let jsonCalls = 0, legacyCalls = 0, isolated;
  const reader = createAntigravityQuotaReader({
    executable, version: '1.5.25', proxy: 'http://127.0.0.1:47831', expectedGroups: ['gemini', 'claude-gpt'], clock: () => now,
    readUsageJson: async (file, { cwd, env, signal }) => {
      jsonCalls++;
      isolated = cwd;
      assert.equal(file, executable);
      assert.ok(signal instanceof AbortSignal);
      assert.deepEqual(fs.readdirSync(cwd), []);
      assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:47831');
      assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
      assert.equal(env.DSH_QUOTA_TEST_SECRET, undefined);
      return { stdout: JSON.stringify(payload), stderr: '' };
    },
    readLegacy: async () => { legacyCalls++; return []; }
  });
  const samples = await reader(new AbortController().signal);
  assert.equal(jsonCalls, 1);
  assert.equal(legacyCalls, 0);
  assert.equal(samples.length, 2);
  assert.equal(fs.existsSync(isolated), false);

  let fallback = 0;
  const run = (output, version = '1.5.25') => createAntigravityQuotaReader({
    executable, version, clock: () => now,
    readUsageJson: async () => output,
    readLegacy: async () => { fallback++; return []; }
  })(new AbortController().signal);
  await assert.rejects(run({ error: Object.assign(new Error('failed'), { code: 1 }), stdout: '', stderr: 'login required raw-login-secret' }), error => {
    assert.equal(error.code, 'ANTIGRAVITY_QUOTA_LOGIN_REQUIRED');
    assert.doesNotMatch(error.message, /raw-login-secret|login required/);
    return true;
  });
  await assert.rejects(run({ error: Object.assign(new Error('failed'), { killed: true }), stdout: '', stderr: 'raw-timeout-secret' }), error => {
    assert.equal(error.code, 'ANTIGRAVITY_QUOTA_TIMEOUT');
    assert.doesNotMatch(error.message, /raw-timeout-secret/);
    return true;
  });
  await assert.rejects(run({ error: Object.assign(new Error('failed'), { code: 'ECONNRESET' }), stdout: '', stderr: 'raw-transport-secret' }), error => {
    assert.equal(error.code, 'ANTIGRAVITY_QUOTA_NETWORK');
    assert.doesNotMatch(error.message, /raw-transport-secret/);
    return true;
  });
  await assert.rejects(run({ stdout: '{"status":"SUCCESS","raw-format-secret":true}', stderr: 'raw-format-output' }), error => {
    assert.equal(error.code, 'ANTIGRAVITY_QUOTA_UNREADABLE');
    assert.doesNotMatch(error.message, /raw-format-secret|raw-format-output/);
    return true;
  });
  assert.equal(fallback, 0);

  let legacyJsonCalls = 0;
  const old = await createAntigravityQuotaReader({
    executable, version: '1.5.21', expectedGroups: ['gemini'], clock: () => now,
    readUsageJson: async () => { legacyJsonCalls++; return { stdout: JSON.stringify(payload), stderr: '' }; },
    readLegacy: async () => [{ group: 'gemini', windows: { weekly: { remaining_percent: 42, resets_at: new Date(now + 3600000).toISOString() } } }]
  })(new AbortController().signal);
  assert.equal(legacyJsonCalls, 0);
  assert.equal(old[0].windows.weekly.remaining_percent, 42);

  const invalidPin = createAntigravityQuotaReader({ executable, version: '1.5.25',
    programPin: { version: '1.5.25', resolve() { throw Error('secret runner detail'); } },
    readUsageJson: async () => assert.fail('An invalid fixed program cannot fall back to the official update path') });
  await assert.rejects(invalidPin(new AbortController().signal), error =>
    error.code === 'ANTIGRAVITY_QUOTA_PROGRAM_PIN_UNVERIFIED' && !error.message.includes('secret runner detail'));
});

test('the quota banner clears an old manual error only after a newer official result', () => {
  const body = fs.readFileSync(new URL('../bridges/runtime/ui/app.js', import.meta.url), 'utf8');
  const first = body.indexOf('  function renderAntigravityStatus(');
  const last = body.indexOf('  function renderProviderUsage(', first);
  assert.ok(first >= 0 && last > first);
  const classes = new Set();
  const banner = { hidden: false, textContent: '', classList: {
    add: name => classes.add(name), toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name) } };
  const context = createContext({ quotaRefreshing: false, quotaRefreshError: 'manual refresh failed', quotaRefreshFailureCheckedAt: 'before',
    refs: { antigravityMeta: { textContent: '' }, quotaRefreshStatus: banner }, formatDate: String, formatClock: String });
  runInContext(body.slice(first, last), context);
  runInContext('renderAntigravityStatus({ status: "ready", checked_at: "before" })', context);
  assert.equal(banner.textContent, 'manual refresh failed');
  assert.equal(classes.has('error'), true);
  runInContext('renderAntigravityStatus({ status: "ready", checked_at: "newly-fetched" })', context);
  assert.equal(banner.hidden, true);
  assert.equal(context.quotaRefreshError, '');
  assert.equal(classes.has('error'), false);
  assert.match(context.refs.antigravityMeta.textContent, /newly-fetched/);
});

test('Antigravity refresh keeps one in-flight read, preserves older windows and publishes the next success', async t => {
  const f = fixture(t);
  const reads = [];
  const readAntigravityQuota = () => new Promise((resolve, reject) => { reads.push({ resolve, reject }); });
  const runtime = f.boot({ readAntigravityQuota, autoRefreshAntigravity: true });
  t.after(() => runtime.close());
  const firstNow = f.now();
  const first = [
    { group: 'gemini', windows: { weekly: { remaining_percent: 60, resets_at: new Date(firstNow + 86400000).toISOString() } } },
    { group: 'claude-gpt', windows: { five_hour: { remaining_percent: 40, resets_at: new Date(firstNow + 3600000).toISOString() } } }
  ];
  const a = runtime.refreshAntigravityQuotas();
  const b = runtime.refreshAntigravityQuotas();
  assert.equal(a, b);
  await settle();
  assert.equal(reads.length, 1);
  reads[0].resolve(first);
  await a;
  let snapshot = runtime.snapshot();
  assert.equal(snapshot.antigravity_quota_status.status, 'ready');
  assert.equal(Date.parse(snapshot.antigravity_quota_status.next_attempt_at), firstNow + 600000);
  const original = new Map(snapshot.antigravity_quotas.map(sample => [sample.group, sample]));
  assert.equal(original.get('gemini').windows.weekly.recorded_at, new Date(firstNow).toISOString());
  assert.equal(original.get('claude-gpt').source, 'official-antigravity-cli');

  f.advance(600000);
  const failure = runtime.refreshAntigravityQuotas();
  await settle();
  assert.equal(reads.length, 2);
  reads[1].reject(new RuntimeError('ANTIGRAVITY_QUOTA_TIMEOUT', 'fixture unavailable', 503));
  await assert.rejects(failure, { code: 'ANTIGRAVITY_QUOTA_TIMEOUT' });
  assert.deepEqual(runtime.snapshot().antigravity_quotas, [...original.values()]);
  assert.equal(Date.parse(runtime.snapshot().antigravity_quota_status.next_attempt_at), f.now() + 15000);

  f.advance(15000);
  const recoveryNow = f.now();
  const recovery = runtime.refreshAntigravityQuotas();
  await settle();
  assert.equal(reads.length, 3);
  reads[2].resolve([{ group: 'gemini', windows: { weekly: { remaining_percent: 70, resets_at: new Date(recoveryNow + 86400000).toISOString() } } }]);
  await recovery;
  snapshot = runtime.snapshot();
  const recovered = new Map(snapshot.antigravity_quotas.map(sample => [sample.group, sample]));
  assert.equal(recovered.get('gemini').windows.weekly.remaining_percent, 70);
  assert.equal(recovered.get('gemini').windows.weekly.recorded_at, new Date(recoveryNow).toISOString());
  assert.equal(recovered.get('claude-gpt').windows.five_hour.recorded_at, new Date(firstNow).toISOString());
  assert.equal(snapshot.antigravity_quota_status.status, 'ready');
  assert.equal(Date.parse(snapshot.antigravity_quota_status.next_attempt_at), recoveryNow + 600000);
});

test('Antigravity failure backoff converges at ten minutes and confirmed login waits five', async t => {
  const f = fixture(t);
  let code = 'ANTIGRAVITY_QUOTA_TIMEOUT';
  let attempts = 0;
  const readAntigravityQuota = async () => { attempts++; throw new RuntimeError(code, 'fixture unavailable', 503); };
  const runtime = f.boot({ readAntigravityQuota, autoRefreshAntigravity: true });
  t.after(() => runtime.close());
  const waits = [];
  for (let index = 0; index < 9; index++) {
    await assert.rejects(runtime.refreshAntigravityQuotas(), { code });
    const status = runtime.snapshot().antigravity_quota_status;
    const wait = Date.parse(status.next_attempt_at) - f.now();
    waits.push(wait);
    f.advance(wait);
  }
  assert.deepEqual(waits, [15000, 30000, 60000, 120000, 240000, 480000, 600000, 600000, 600000]);
  code = 'ANTIGRAVITY_QUOTA_LOGIN_REQUIRED';
  await assert.rejects(runtime.refreshAntigravityQuotas(), { code });
  assert.equal(Date.parse(runtime.snapshot().antigravity_quota_status.next_attempt_at) - f.now(), 300000);
  assert.equal(attempts, 10);
});

test('OpenCode Go reads ahead at the original expiry window and respects explicit provider outcomes', async t => {
  const f = fixture(t);
  const id = randomUUID();
  const account = { id, credential_ref: 'ocg_' + randomUUID().replaceAll('-', ''), credential_version: 1, name: 'isolated Go',
    pool_id: 'opencode-go', provider: 'opencode-go', extra_usage_disabled: true };
  let calls = 0, finish;
  const window = { status: 'ok', percent: 96, resetsAt: new Date(f.now() + 600000).toISOString() };
  const reading = { ok: true, usage: { rolling: window, weekly: window, monthly: window } };
  const broker = { usage: () => {
    calls++;
    return calls === 1 ? reading : new Promise(resolve => { finish = resolve; });
  } };
  const runtime = f.boot({ broker });
  t.after(() => runtime.close());
  runtime.commit(next => { next.accounts[id] = account; });
  await runtime.quota.refresh(account);
  const first = runtime.snapshot().accounts[0];
  // A 22s local read deadline and a 5s scheduler tick fit before expiry.
  f.advance(32999);
  await runtime.quota.refresh(account);
  assert.equal(calls, 1);
  f.advance(1);
  const probe = runtime.quota.refresh(account);
  assert.equal(probe, runtime.quota.refresh(account));
  await Promise.resolve();
  assert.equal(calls, 2);
  finish({ ok: false, status: 502 });
  await probe;
  assert.equal(runtime.quota.readyPool([account], account, 1), 4);
  assert.equal(runtime.quota.get(account, 1).read_status, 'unavailable');
  assert.equal(runtime.snapshot().accounts[0].quota_usage_cached, false);
  assert.equal(runtime.snapshot().accounts[0].quota_usage_at, first.quota_usage_at);
  f.advance(27000);
  assert.equal(runtime.quota.readyPool([account], account, 1), null);
  assert.equal(runtime.snapshot().accounts[0].quota_usage_cached, true);
  await Promise.resolve();
  const explicit = runtime.quota.refresh(account);
  finish({ ok: false, status: 429 });
  await explicit;
  const rejected = runtime.quota.poolGate([account], account, 1);
  assert.equal(rejected.code, 'OPENCODE_GO_RATE_LIMITED');
  assert.equal(rejected.remaining, null);
  assert.equal(runtime.snapshot().accounts[0].quota_usage_at, first.quota_usage_at);
});
