import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DshRuntime } from '../bridges/runtime/runtime.mjs';
import { RuntimeError, RuntimeStore } from '../bridges/runtime/store.mjs';
import { accessFile, openRuntimeStorage, readRuntimeToken } from '../bridges/runtime/storage.mjs';
import { loadSchedule } from '../bridges/dsh/schedule.mjs';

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
  return { boot, now: () => now, advance: delta => { now += delta; }, losePrimaryPair() {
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
