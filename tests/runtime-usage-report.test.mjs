import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DshRuntime } from '../bridges/runtime/runtime.mjs';
import { RuntimeStore } from '../bridges/runtime/store.mjs';
import { normalizeUsage, reportDshUsage } from '../bridges/runtime/usage.mjs';
import { ProviderTasks } from '../bridges/provider/tasks.mjs';

const at = '2026-12-06T10:00:00.000Z';
const flash = { model: 'deepseek-v4.1-flash' };
function fixtureDir() {
  const root = fs.realpathSync.native(os.tmpdir());
  const created = fs.mkdtempSync(path.join(root, 'dsh-usage-report-'));
  return { path: created, remove() {
    assert.equal(path.dirname(created), root);
    assert.match(path.basename(created), /^dsh-usage-report-[a-z0-9]+$/i);
    fs.rmSync(created, { recursive: true, force: true });
  } };
}

test('usage distinguishes paired cache reads, provider list value, public reference and zero balance debit', () => {
  const official = normalizeUsage({ cost: 0, opencode: { allowance: 7.1, list_cost: 0.02, billing_source: 'go', tokens: {
    input: 100, output: 30, cache_read: 400, cache_write_5m: 20, cache_write_1h: 0, reasoning: 10
  } } });
  const reference = { input: 1000, output: 100, cache_read: 1000, cache_write: 0, billing_source: 'go', cost: 0 };
  const report = reportDshUsage([{ executor_settings: flash, usage: [official, reference, { input: 2000, output: 0 }] },
    { executor_settings: flash, usage: [{ ...reference, cache_write: 25, input: 1000 }] },
    { legacy_receipt: true, usage: [reference] }]);
  assert.equal(official.input, 520);
  assert.equal(official.output, 30);
  assert.equal(official.allowance, 7.1);
  assert.equal(report.input, 4520);
  assert.equal(report.output, 230);
  assert.equal(report.cache_write, 45);
  assert.deepEqual(report.cache_basis, { input: 2520, read: 2400, samples: 3 });
  assert.equal(report.cache_hit_rate, 2400 / 2520);
  assert.equal(report.partial, true);
  assert.deepEqual(report.estimate.sources, { 'opencode-list': 1, 'opencode-reference': 1 });
  assert.ok(Math.abs(report.estimate.usd - 0.0200504) < 1e-12);
  assert.deepEqual(report.balance, { usd: 0, samples: 3 });
  assert.equal(reportDshUsage([{ executor_settings: flash, usage: [{ ...reference, list_cost_usd: 0 }] }]).estimate.usd, 0);
  assert.equal(reportDshUsage([{ executor_settings: { model: 'unknown' }, usage: [reference] }]).estimate.usd, null);
});

test('formal snapshot keeps account usage on the original binding through reassignment and archive', async t => {
  const dir = fixtureDir();
  const runtime = new DshRuntime({ store: new RuntimeStore(dir.path), workspaceRoot: dir.path, broker: {},
    worker: { run: () => assert.fail('Usage queries cannot launch model work') }, clock: () => Date.parse('2026-12-15T10:00:00Z') });
  t.after(async () => { await runtime.close(); dir.remove(); });
  runtime.commit(next => {
    for (const id of ['account-a', 'account-b']) next.accounts[id] = { id, name: id, credential_version: 1 };
    next.dsfs['worker-one'] = { id: 'worker-one', backend: 'dsh', binding: { account_id: 'account-b', version: 1 }, last_activity_at: at };
    next.dsfs['worker-two'] = { id: 'worker-two', backend: 'dsh', last_activity_at: at };
    next.tasks['previous-binding'] = { id: 'previous-binding', dsf_id: 'worker-one', backend: 'dsh', account: { account_id: 'account-a', version: 1 },
      executor_settings: flash, usage: [{ input: 101, output: 9, cache_read: 40, cache_write: 0 }], started_at: at, finished_at: at, status: 'completed' };
    next.tasks['current-binding'] = { id: 'current-binding', dsf_id: 'worker-one', backend: 'dsh', account: { account_id: 'account-b', version: 1 },
      executor_settings: flash, usage: [{ input: 500, output: 15, cache_read: 100, cache_write: 0 }], started_at: at, finished_at: at, status: 'completed' };
    next.tasks['second-session'] = { id: 'second-session', dsf_id: 'worker-two', backend: 'dsh', account: { account_id: 'account-a', version: 1 },
      executor_settings: flash, usage: [{ input: 900, output: 3, cache_read: 300, cache_write: 0 }], started_at: at, finished_at: at, status: 'completed' };
  });
  assert.deepEqual(runtime.snapshot().accounts.map(a => [a.id, a.usage_report.input]), [['account-a', 1001], ['account-b', 500]]);
  assert.equal(runtime.snapshot().dsfs[0].usage_report.input, 601);
  runtime.checkSessionRetention();
  const archived = runtime.snapshot();
  assert.equal(archived.dsfs.length, 0);
  assert.equal(archived.archived_sessions.find(row => row.id === 'worker-one').usage_report.input, 601);
  assert.equal(archived.accounts[0].usage_report.input, 1001);
});

test('provider channel totals count each session once and never attribute by current sign-in', t => {
  const dir = fixtureDir();
  t.after(() => dir.remove());
  const workers = new ProviderTasks({ stateDir: dir.path, workspaceRoot: dir.path, config: {} });
  const remember = (id, backend, session, day, usage, cumulative, extra = {}) => workers.remember({ task_id: id, scope: 'fixture',
    backend, session_id: session, status: 'completed', created_at: `2026-12-0${day}T10:00:00.000Z`, ended_at: at,
    usage, cumulative_usage: cumulative, ...extra });
  const tokens = (input, output, read) => ({ input_tokens: input, output_tokens: output, cache_read_tokens: read });
  remember('g1', 'gemini', 'first', 1, tokens(100, 10, 30), tokens(100, 10, 30));
  remember('g2', 'gemini', 'first', 2, tokens(200, 10, 170), tokens(300, 20, 200), { requested_session_id: 'first' });
  remember('g2', 'gemini', 'first', 2, tokens(200, 10, 170), tokens(300, 20, 200), { requested_session_id: 'first' });
  remember('g3', 'gemini', 'second', 3, tokens(700, 10, 99), undefined);
  remember('a1', 'antigravity-claude', 'first', 1, tokens(400, 40, 20), undefined);
  remember('c1', 'claude', 'native', 3, { input_tokens: 60, output_tokens: 7, cache_read_input_tokens: 29,
    cache_creation_input_tokens: 11 }, undefined, { estimated_cost_usd: 0.01 });
  const { sessions, channel_usage: channels } = workers.snapshot();
  assert.equal(sessions.find(row => row.backend === 'gemini' && row.session_id === 'first').usage_report.input, 300);
  assert.equal(sessions.find(row => row.backend === 'claude').usage_report.input, 100);
  assert.equal(sessions.find(row => row.backend === 'claude').usage_report.estimate.usd, 0.01);
  assert.deepEqual(channels.map(row => [row.backend, row.usage_report.input, row.usage_report.cache_hit_rate,
    row.usage_report.estimate.usd]), [['gemini', 1000, 0.299, null], ['antigravity-claude', 400, 0.05, null]]);
});
