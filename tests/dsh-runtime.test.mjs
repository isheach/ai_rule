import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { get as httpGet } from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { DshRuntime } from '../bridges/runtime/runtime.mjs';
import { boundDsfHistory } from '../bridges/runtime/dsf-chat.mjs';
import { managedAttempt, attemptReceipt, continuationAttempt } from '../bridges/dispatch/attempts.mjs';
import { QuotaCollector } from '../bridges/runtime/quota.mjs';
import { attachLegacyImporter, retireLegacyMcp, scanLegacy } from '../bridges/runtime/migration.mjs';
import { RuntimeError, RuntimeStore } from '../bridges/runtime/store.mjs';
import { combineUsage, normalizeUsage, usageFromResponse } from '../bridges/runtime/usage.mjs';
import { RuntimeClient } from '../bridges/runtime/client.mjs';
import { startDaemon } from '../bridges/runtime/daemon.mjs';
import { CONSOLE_PREVIEW_HOST, createRuntimeHttp, listenConsolePreview } from '../bridges/runtime/http.mjs';
import { RuntimeWorker } from '../bridges/runtime/worker.mjs';
import { loadRuntimeConfig } from '../bridges/runtime/config.mjs';
import { loadSolConfig } from '../bridges/sol/config.mjs';
import { issueContext } from '../bridges/pool/context.mjs';
import { poolRootKey } from '../bridges/pool/core.mjs';
import { loadSchedule } from '../bridges/dsh/schedule.mjs';
import { discoverDsh, TaskManager } from '../bridges/dsh/core.mjs';
import { taskTitle } from '../bridges/task-title.mjs';

const file = name => fileURLToPath(new URL(name, import.meta.url));
const calendarFile = file('../config/offpeak.schedule.json');
const fakeSecret = 'sk-' + 'offline-test-only-credential';
const actor = (scope = randomUUID(), source = 'subscription') => ({ scope, session_id: randomUUID(), source });
const windows = percent => ({ usage: Object.fromEntries(['rolling', 'weekly', 'monthly'].map(key => [key, {
  status: percent === 100 ? 'rate-limited' : 'ok', percent, resetsAt: '2026-12-07T00:00:00Z'
}])) });
const eventually = async read => {
  for (let i = 0; i < 150; i++) {
    const value = await read();
    if (value) return value;
    await delay(20);
  }
  throw Error('Timed out waiting for test state.');
};

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'ai-rule-runtime-test-'));
  const workspace = path.join(root, 'project');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(workspace);
  fs.mkdirSync(stateDir, { mode: 0o700 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pulled = [], calls = [], versions = new Map(), limits = new Map();
  const broker = {
    ready: async () => true,
    async provision({ account_ref, expected_version, credential }) {
      assert.equal(credential, fakeSecret);
      const version = expected_version + 1;
      versions.set(`${account_ref}:${version}`, true);
      return { ok: true, status: 200, credential_ref: account_ref, version };
    },
    async usage({ credential_ref, version }) {
      const id = `${credential_ref}:${version}`;
      pulled.push(id);
      return versions.has(id) ? { ok: true, status: 200, ...windows(limits.get(credential_ref) ?? 25) } : { ok: false, status: 401 };
    },
    async infer(input) {
      calls.push(input);
      return { ok: true, status: 200, content_type: 'application/json', body: '{"usage":{"prompt_tokens":120,"completion_tokens":15,"prompt_tokens_details":{"cached_tokens":40}}}' };
    }
  };
  const active = new Map();
  const worker = {
    readiness: async () => ({ workbuddy: false, hy4: false }),
    run({ task, control, update }) {
      update('running');
      return new Promise(resolve => {
        active.set(task.id, { control, finish: status => {
          active.delete(task.id);
          resolve({ status, receipt: { status, session_id: `harness-${task.dsf_id}`, answer: 'offline proof' } });
        } });
        control.abort.signal.addEventListener('abort', () => active.get(task.id)?.finish('cancelled'), { once: true });
      });
    }
  };
  return { root, workspace, stateDir, broker, worker, active, pulled, calls, limits };
}

const command = (runtime, type, fields) => runtime.command({ id: randomUUID(), expected_revision: runtime.state.revision, type, ...fields });
const account = async (runtime, name, fields) => (await command(runtime, 'save-account', { name, api_key: fakeSecret, extra_usage_disabled: true, ...fields })).account_id;
const task = (workspace, key, more) => ({ prompt: `fixture ${key}`, cwd: workspace, idempotencyKey: key, permissionMode: 'read-only', timeoutMs: 10000, ...more });

function simulatedSolBroker(responses, ready = () => true) {
  const model = 'gpt-6.2-sol';
  return async ({ op, body }) => {
    if (op === 'status') return { ok: true, status: 200, body: { ready: ready(), model, reasoning_effort: 'max' } };
    responses.push(body);
    const n = responses.length;
    const call = n % 2 === 1 ? { name: 'delegate_work', args: { plan: 'Verify the approved task', instructions: 'Report receipt evidence.' } }
      : { name: 'finish_coordination', args: { verdict: 'accepted', report: 'Verified original runtime receipt.' } };
    return { ok: true, status: 200, request_id: `fixture_${n}`, body: { id: `resp_runtime_${n}`, model, status: 'completed',
      reasoning: { effort: 'max' }, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      output: [{ type: 'function_call', id: `fn_${n}`, call_id: `call_${n}`, status: 'completed', name: call.name, arguments: JSON.stringify(call.args) }] } };
  };
}

function setupManagedSol(f) {
  const solFile = path.join(f.root, 'sol.json');
  fs.writeFileSync(solFile, JSON.stringify({ state_dir: path.join(f.root, 'sol-state'), pool_config: f.poolFile,
    managed_source_selection: true, mcp_server_name: 'coordinator-for-this-project',
    openai: { model: 'gpt-6.2-sol', reasoning_effort: 'max', credential_source: 'windows-broker' },
    limits: { task_timeout_ms: 10000, api_timeout_ms: 3000 } }));
  const runtimeJson = JSON.parse(fs.readFileSync(f.configFile, 'utf8'));
  fs.writeFileSync(f.configFile, JSON.stringify({ ...runtimeJson, sol_config: solFile }));
  return solFile;
}

test('local task labels use brief safe titles and keep old fallback and manual names', async t => {
  assert.equal(taskTitle('复核运行记录', '任意任务'), '复核运行记录');
  assert.equal(taskTitle(undefined, '请核对运行记录。这里是更详细的长说明。'), '运行记录核对');
  assert.equal(taskTitle(undefined, '只回复 DSF_OK'), '模型回复检查');
  assert.equal(taskTitle('D:\\private\\secret.txt', '核对 D:\\private\\secret.txt'), null);
  assert.equal(taskTitle('sk-fixture-secret-example', '检查编号123456789'), null);
  const f = fixture(t);
  const runtime = new DshRuntime({ ...f, workspaceRoot: f.workspace, store: new RuntimeStore(f.stateDir) });
  t.after(() => runtime.close());
  const owner = actor();
  const first = runtime.submit(owner, task(f.workspace, 'older-name', { prompt: '整理运行回执' }));
  const unnamed = runtime.submit(owner, task(f.workspace, 'unknown-name', { prompt: 'Historical request contains no safe title.' }));
  runtime.commit(next => {
    next.dsfs[first.dsf_id].name = `DSF ${first.dsf_id.slice(0, 8)}`;
    delete next.dsfs[first.dsf_id].name_source;
    delete next.tasks[first.task_id].title;
  });
  const names = () => runtime.snapshot().dsfs.map(({ name, name_source }) => [name, name_source]);
  assert.deepEqual(names(), [['运行回执整理', 'task'], [`DSF ${unnamed.dsf_id.slice(0, 8)}`, 'default']]);
  await command(runtime, 'rename-dsf', { dsf_id: first.dsf_id, name: `DSF ${first.dsf_id.slice(0, 8)}` });
  assert.equal(names()[0][1], 'manual');
});

test('provider usage keeps real denominators, separates reasoning and preserves unknown coverage', () => {
  const openai = normalizeUsage({ prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 25 }, completion_tokens: 50,
    completion_tokens_details: { reasoning_tokens: 8 } });
  assert.deepEqual([openai.input, openai.output, openai.cache_hit_rate, openai.cache_write], [100, 50, .25, null]);
  const anthropic = normalizeUsage({ input_tokens: 20, cache_read_input_tokens: 50, cache_creation_input_tokens: 30, output_tokens: 7 }, 'anthropic-messages');
  assert.deepEqual([anthropic.input, anthropic.cache_hit_rate], [100, .5]);
  const opencode = normalizeUsage({ prompt_tokens: 10, cost: 0, opencode: { billing_source: 'go', allowance: .1,
    tokens: { input: 10, cache_read: 20, cache_write_5m: 5, cache_write_1h: 5, output: 15, reasoning: 7 } } });
  assert.deepEqual([opencode.input, opencode.output, opencode.cache_hit_rate, opencode.cost, opencode.allowance], [40, 15, .5, 0, .1]);
  const partial = combineUsage([openai, normalizeUsage({ completion_tokens: 6 })]);
  assert.deepEqual([partial.input, partial.output, partial.cache_hit_rate, partial.requests], [null, 56, null, 2]);
  const responses = 'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":9,"input_tokens_details":{"cached_tokens":3}}}}\n\n';
  assert.equal(usageFromResponse(responses, 'openai-responses', 'text/event-stream').cache_hit_rate, 1 / 3);
  const messages = 'data: {"type":"message_start","message":{"usage":{"input_tokens":5,"cache_read_input_tokens":10,"cache_creation_input_tokens":5}}}\n\ndata: {"type":"message_delta","usage":{"output_tokens":7}}\n\n';
  assert.equal(usageFromResponse(messages, 'anthropic-messages', 'text/event-stream').cache_hit_rate, .5);
  assert.equal(combineUsage([]).input, null);
});

test('Codex roots are individually configurable while new and admitted tasks keep their respective modes', async t => {
  const f = fixture(t);
  const now = Date.parse('2026-11-30T11:00:00Z');
  const create = () => new DshRuntime({ ...f, store: new RuntimeStore(f.stateDir), workspaceRoot: f.workspace,
    clock: () => now, calendar: loadSchedule(calendarFile) });
  const runtime = create();
  t.after(() => runtime.close());
  await runtime.readiness();
  const accountId = await account(runtime, 'offline schedule account');
  await eventually(() => runtime.snapshot().accounts.find(item => item.id === accountId)?.quota_status === 'ready');
  const rootA = actor(), rootB = actor();
  const submit = (owner, key) => runtime.submit(owner, task(f.workspace, key));
  const firstA = submit(rootA, 'root-a-first'), firstB = submit(rootB, 'root-b-first');
  await eventually(() => f.active.has(firstA.task_id) && f.active.has(firstB.task_id));
  const schedules = () => new Map(runtime.snapshot().schedules.map(item => [item.scope, item]));
  assert.equal(schedules().size, 3);
  assert.deepEqual([schedules().get(rootA.scope).inherited, schedules().get(rootB.scope).inherited], [true, true]);
  assert.equal(runtime.snapshot().dsfs.find(dsf => dsf.id === firstA.dsf_id).schedule_scope, rootA.scope);
  assert.throws(() => command(runtime, 'set-schedule', { scope: randomUUID(), mode: 2 }), { code: 'SCOPE_INVALID' });
  const http = createRuntimeHttp({ port: 0 });
  http.attach(runtime);
  await new Promise(resolve => http.server.listen(0, '127.0.0.1', resolve));
  t.after(() => http.close());
  const session = await desktopLogin(new URL(http.issueTicket().url));
  const setChoice = async (scope, mode) => {
    const { revision, csrf } = await session.snapshot();
    const response = await session.post('/api/command', { id: randomUUID(), expected_revision: revision, type: 'set-schedule', scope, mode },
      { cookie: session.cookie, 'x-dsh-csrf': csrf });
    assert.equal(response.status, 200);
    return (await response.json()).snapshot.schedules.find(item => item.scope === scope);
  };
  const rootMode2 = await setChoice(rootA.scope, 2);
  assert.deepEqual(rootMode2.modes[1], { mode: 2, selectable: true, ready: false, reason: 'workbuddy-unavailable' });
  const nextA = submit(rootA, 'root-a-next'), nextB = submit(rootB, 'root-b-next');
  assert.equal(nextA.backend, 'dsh');
  assert.deepEqual([schedules().get(rootA.scope).mode, schedules().get(rootA.scope).inherited, schedules().get(rootA.scope).session_count], [2, false, 2]);
  assert.deepEqual([schedules().get(rootB.scope).mode, schedules().get(rootB.scope).inherited], [1, true]);
  const admitted = [firstA, firstB, nextA, nextB];
  const frozen = () => admitted.map(item => runtime.state.tasks[item.task_id].schedule_mode);
  assert.deepEqual(frozen(), [1, 1, 2, 1]);
  assert.equal(runtime.state.tasks[firstA.task_id].status, 'running');
  const rootMode3 = await setChoice(rootA.scope, 3);
  assert.deepEqual(rootMode3.modes[2], { mode: 3, selectable: true, ready: true, fallback_ready: false });
  await setChoice('runtime', 2);
  const refreshed = new Map((await session.snapshot()).schedules.map(item => [item.scope, item]));
  assert.deepEqual([refreshed.get(rootA.scope).mode, refreshed.get(rootB.scope).mode], [3, 2]);
  await setChoice('runtime', 3);
  await setChoice(rootA.scope, null);
  assert.deepEqual([schedules().get(rootA.scope).mode, schedules().get(rootA.scope).inherited], [3, true]);
  assert.equal(Object.hasOwn(runtime.state.schedules, rootA.scope), false);
  const newRoot = actor();
  assert.equal((await runtime.setSchedule(newRoot, 2)).schedule.mode, 2);
  assert.equal((await runtime.setSchedule(newRoot, 3)).schedule.mode, 3);
  const nextNewRoot = submit(newRoot, 'root-c-next');
  assert.deepEqual([runtime.state.tasks[nextNewRoot.task_id].schedule_mode, nextNewRoot.backend], [3, 'dsh']);
  await eventually(() => f.active.has(nextNewRoot.task_id));
  assert.deepEqual(frozen(), [1, 1, 2, 1]);
  await runtime.close();
  const reopened = create();
  t.after(() => reopened.close());
  assert.equal(reopened.schedule(rootA.scope).mode, 3);
  assert.equal(reopened.schedule(rootA.scope).inherited, true);
  assert.equal(reopened.schedule(newRoot.scope).inherited, false);
  assert.deepEqual(admitted.map(item => reopened.state.tasks[item.task_id].schedule_mode), [1, 1, 2, 1]);
});

test('configured calendar still enforces peak, pre-peak and task budget when optional executors are unavailable', async t => {
  const f = fixture(t);
  let now = Date.parse('2026-11-30T00:48:00Z');
  const runtime = new DshRuntime({ ...f, store: new RuntimeStore(), workspaceRoot: f.workspace,
    calendar: loadSchedule(calendarFile), clock: () => now });
  t.after(() => runtime.close());
  const owner = actor();
  const schedule = () => runtime.schedule(owner.scope);
  const submit = (key, extra) => runtime.submit(owner, task(f.workspace, key, extra));
  await runtime.setSchedule(owner, 2);
  assert.deepEqual([schedule().phase, schedule().accept_new_tasks, schedule().new_task_backend], ['offpeak', true, 'dsh']);
  assert.throws(() => submit('budget', { timeoutMs: 900000 }), { code: 'DSH_SCHEDULE_GATE' });
  now = Date.parse('2026-11-30T00:55:00Z');
  assert.deepEqual([schedule().phase, schedule().accept_new_tasks, schedule().new_task_backend], ['prepeak', false, null]);
  assert.throws(() => submit('prepeak'), { code: 'DSH_SCHEDULE_GATE' });
  now = Date.parse('2026-11-30T02:20:00Z');
  assert.deepEqual([schedule().phase, schedule().accept_new_tasks, schedule().new_task_backend], ['peak', false, null]);
  assert.throws(() => submit('peak-missing-adapter'), { code: 'WORKBUDDY_NOT_CONFIGURED' });
  for (const scheduleMode of [2, 3, 4]) {
    assert.throws(() => runtime.backendFor({ schedule_mode: scheduleMode, pinned_model: 'deepseek-v4.1-flash',
      input: { timeoutMs: 10000 }, capability: 'text-only' }, {}), { code: 'DSH_SCHEDULE_GATE' });
  }
  await runtime.setSchedule(owner, 3);
  assert.throws(() => submit('peak-no-fallback', { capability: 'text-only' }), { code: 'DSH_SCHEDULE_GATE' });
  await runtime.setSchedule(owner, 1);
  assert.equal(submit('unrestricted-at-peak').backend, 'dsh');
  assert.equal(Object.keys(runtime.state.tasks).length, 1);
  assert.deepEqual(f.calls, []);

  const withoutCalendar = new DshRuntime({ ...f, store: new RuntimeStore(), workspaceRoot: f.workspace });
  t.after(() => withoutCalendar.close());
  for (const mode of [2, 3]) {
    assert.equal(withoutCalendar.schedule().modes.find(item => item.mode === mode).selectable, false);
    assert.throws(() => command(withoutCalendar, 'set-schedule', { scope: 'runtime', mode }), { code: 'SCHEDULE_UNAVAILABLE' });
    await assert.rejects(withoutCalendar.setSchedule(owner, mode), { code: 'SCHEDULE_UNAVAILABLE' });
  }
});

test('manual Antigravity samples keep separate model groups, timestamps and reset windows', async t => {
  const f = fixture(t);
  let now = Date.parse('2026-11-30T11:00:00Z');
  const create = () => new DshRuntime({ ...f, store: new RuntimeStore(f.stateDir), workspaceRoot: f.workspace, clock: () => now });
  const runtime = create();
  t.after(() => runtime.close());
  const snapshots = () => new Map(runtime.snapshot().antigravity_quotas.map(sample => [sample.group, sample]));
  const record = (group, windows) => command(runtime, 'record-antigravity-quota', { group, windows });
  const initial = new Date(now).toISOString();
  const reset = '2026-11-30T12:00:00.000Z';
  assert.equal(snapshots().size, 0);
  assert.throws(() => record('invalid-group', { weekly: { remaining_percent: 3 } }), { code: 'ANTIGRAVITY_QUOTA_INVALID' });
  assert.throws(() => record({ toString: null }, { weekly: { remaining_percent: 3 } }), { code: 'ANTIGRAVITY_QUOTA_INVALID' });
  assert.throws(() => record('claude-gpt', { weekly: { remaining_percent: 101 } }), { code: 'ANTIGRAVITY_QUOTA_INVALID' });
  assert.throws(() => record('claude-gpt', { weekly: { remaining_percent: 10, resets_at: initial } }), { code: 'ANTIGRAVITY_QUOTA_INVALID' });
  assert.throws(() => record('claude-gpt', {}), { code: 'ANTIGRAVITY_QUOTA_INVALID' });
  await record('claude-gpt', { five_hour: { remaining_percent: 0, resets_at: reset }, weekly: { remaining_percent: 73 } });
  await record('gemini-flash', { weekly: { remaining_percent: 70 } });
  await record('gemini-pro', { weekly: { remaining_percent: 11 } });
  assert.deepEqual(snapshots().get('claude-gpt').windows.five_hour, { remaining_percent: 0, resets_at: reset, recorded_at: initial, expired: false });
  assert.equal(snapshots().get('gemini-flash').windows.weekly.remaining_percent, 70);
  assert.equal(snapshots().get('gemini-pro').windows.weekly.remaining_percent, 11);
  assert.equal(snapshots().get('gemini-pro').windows.five_hour, undefined);
  assert.equal(snapshots().has('gemini'), false);
  now = Date.parse(reset);
  await record('claude-gpt', { weekly: { remaining_percent: 68 } });
  const quota = snapshots().get('claude-gpt');
  assert.equal(quota.source, 'manual-antigravity-cli');
  assert.deepEqual(quota.windows.five_hour, { remaining_percent: 0, resets_at: reset, recorded_at: initial, expired: true });
  assert.deepEqual(quota.windows.weekly, { remaining_percent: 68, resets_at: null, recorded_at: reset, expired: false });
  assert.deepEqual([f.pulled.length, f.calls.length], [0, 0]);
  await runtime.close();
  const reopened = create();
  t.after(() => reopened.close());
  assert.deepEqual(reopened.snapshot().antigravity_quotas, runtime.snapshot().antigravity_quotas);
});

test('multi-account sticky versions, safe rebinding and transfer survive reopen', async t => {
  const f = fixture(t);
  let now = Date.parse('2026-11-30T11:00:00Z');
  const create = () => new DshRuntime({ store: new RuntimeStore(f.stateDir), ...f, workspaceRoot: f.workspace, clock: () => now, freshnessMs: 2000 });
  const runtime = create();
  t.after(() => runtime.close());
  await runtime.readiness();
  const first = await account(runtime, 'one', { max_parallel: 5 });
  const second = await account(runtime, 'two', { pool_id: 'other', max_parallel: 6 });
  await eventually(() => runtime.snapshot().accounts.every(item => item.quota_status === 'ready'));
  const alice = actor();
  const tasks = Array.from({ length: 7 }, (_, index) => runtime.submit(alice, task(f.workspace, `work-${index}`)));
  await eventually(() => f.active.size === 7);
  assert.equal(runtime.snapshot().active_count, 7);
  assert.equal(runtime.snapshot().queued_count, 0);
  const old = tasks[0];
  const a = f.active.get(old.task_id);
  const oldAccount = old.binding.account_id;
  const target = oldAccount === first ? second : first;
  await runtime.infer(a.control, { model: 'deepseek-v4.1-flash' }, 'openai-chat-completions');
  await command(runtime, 'rename-dsf', { dsf_id: old.dsf_id, name: '稿件甲' });
  await command(runtime, 'rebind-dsf', { dsf_id: old.dsf_id, account_id: target });
  assert.equal(runtime.snapshot().dsfs.find(dsf => dsf.id === old.dsf_id).pending_binding.account_id, target);
  assert.equal((await runtime.infer(a.control, {}, 'openai-chat-completions')).status, 409);
  const bob = actor(randomUUID(), 'api');
  const handoff = runtime.transfer(alice, { dsfId: old.dsf_id, controllerEpoch: 1, target: bob, commandId: randomUUID() });
  assert.equal(handoff.controller.epoch, 2);
  const fromHandoff = runtime.get(bob, { dsfId: old.dsf_id, taskId: old.task_id });
  assert.deepEqual([fromHandoff.controller_epoch, fromHandoff.admitted_controller_epoch], [2, 1]);
  await assert.rejects(runtime.cancel(alice, { taskId: old.task_id, controllerEpoch: 1 }), { code: 'CONTROLLER_CHANGED' });
  a.finish('completed');
  await eventually(() => runtime.get(alice, { taskId: old.task_id }).status === 'completed');
  assert.equal(runtime.get(alice, { taskId: old.task_id }).binding.account_id, oldAccount);
  assert.equal(runtime.snapshot().dsfs.find(dsf => dsf.id === old.dsf_id).binding.account_id, target);
  assert.equal(runtime.snapshot().dsfs.find(dsf => dsf.id === old.dsf_id).usage.cache_hit_rate, 1 / 3);
  for (const entry of [...f.active.values()]) entry.finish('completed');
  await eventually(() => runtime.snapshot().active_count === 0);
  await account(runtime, 'renamed account', { account_id: target });
  const resumed = runtime.submit(bob, task(f.workspace, 'continue', { dsfId: old.dsf_id, controllerEpoch: 2 }));
  assert.deepEqual([resumed.binding.account_id, resumed.binding.version], [target, 1]);
  assert.throws(() => runtime.submit(alice, task(f.workspace, 'stale', { dsfId: old.dsf_id, controllerEpoch: 1 })), { code: 'CONTROLLER_CHANGED' });
  await eventually(() => f.active.has(resumed.task_id));
  f.active.get(resumed.task_id).finish('completed');
  await eventually(() => runtime.snapshot().active_count === 0);
  await runtime.close();
  const reopened = create();
  await reopened.readiness();
  assert.equal(reopened.snapshot().dsfs.find(dsf => dsf.id === old.dsf_id).name, '稿件甲');
  assert.equal(reopened.get(bob, { taskId: resumed.task_id }).status, 'completed');
  assert.equal(fs.readFileSync(path.join(f.stateDir, 'state.json'), 'utf8').includes(fakeSecret), false);
});

test('failed DSF continuations persist the attempt count, deduplicate keys and require intervention after three', async t => {
  const f = fixture(t);
  const open = () => new DshRuntime({ ...f, store: new RuntimeStore(f.stateDir), workspaceRoot: f.workspace });
  let runtime = open();
  t.after(() => runtime.close());
  await runtime.readiness();
  await account(runtime, 'attempt fixture');
  await eventually(() => runtime.snapshot().accounts[0]?.quota_status === 'ready');
  const owner = actor();
  let continuation = {}, original;
  for (let number = 1; number <= 3; number++) {
    const input = task(f.workspace, 'attempt-' + number, continuation);
    if (number > 1) {
      delete input.permissionMode;
      assert.throws(() => runtime.submit(owner, { ...input, commands: ['npm test'] }), { code: 'PERMISSION_CHANGED' });
    }
    const started = runtime.submit(owner, input);
    assert.equal(runtime.state.tasks[started.task_id].input.permissionMode, 'read-only');
    original ??= started.task_id;
    const running = await eventually(() => f.active.get(started.task_id));
    running.finish('failed');
    const receipt = await runtime.wait(owner, { taskId: started.task_id }, 2000);
    assert.equal(receipt.attempt_number, number);
    assert.equal(receipt.original_task_id, original);
    assert.equal(receipt.next_action, number === 3 ? 'supervisor_intervention_required' : 'report_failure');
    assert.equal(runtime.submit(owner, input).task_id, started.task_id);
    continuation = { dsfId: receipt.dsf_id, controllerEpoch: receipt.controller_epoch };
    if (number === 2) {
      await runtime.close();
      runtime = open();
      await runtime.readiness();
    }
  }
  assert.throws(() => runtime.submit(owner, task(f.workspace, 'attempt-4', continuation)), { code: 'EXECUTOR_INTERVENTION_REQUIRED' });
});

test('legacy quota interruption and two local broker rejections preserve the original DSF and real failure budget', async t => {
  const f = fixture(t);
  const open = () => new DshRuntime({ ...f, store: new RuntimeStore(f.stateDir), workspaceRoot: f.workspace });
  let runtime = open();
  t.after(() => runtime.close());
  await runtime.readiness();
  await account(runtime, 'infrastructure fixture');
  await eventually(() => runtime.snapshot().accounts[0]?.quota_status === 'ready');
  const owner=actor(), ids=[];
  let continuation={};
  f.broker.infer=async()=>({ok:false,status:400,code:'BROKER_POLICY_DENIED'});
  for (let i=0;i<3;i++){
    const input=task(f.workspace,'infra-'+i,continuation);
    const launched=runtime.submit(owner,input);
    const running=await eventually(()=>f.active.get(launched.task_id));
    ids.push(launched.task_id);
    if (!i) {
      running.control.quotaStop={code:'OPENCODE_GO_QUOTA_UNVERIFIED'};
      running.control.quotaCheck={status:'unavailable'};
    } else await runtime.infer(running.control,{},'openai-chat-completions');
    running.finish('failed');
    const r=await runtime.wait(owner,{taskId:launched.task_id},2000);
    assert.equal(r.attempt_number,1);
    assert.equal(r.dispatch_number,i+1);
    assert.equal(r.executor_failures,0);
    assert.equal(r.next_action,'report_infrastructure_failure');
    assert.equal(runtime.submit(owner,input).task_id,launched.task_id);
    continuation={dsfId:r.dsf_id,controllerEpoch:r.controller_epoch};
  }
  runtime.commit(s=>ids.forEach((id,i)=>{delete s.tasks[id].dispatch_number;s.tasks[id].attempt_number=i+1;}));
  await runtime.close();
  runtime=open();
  await runtime.readiness();
  const old=runtime.get(owner,{taskId:ids[2]});
  assert.equal(old.attempt_number,1);
  assert.equal(old.dispatch_number,3);
  assert.equal(runtime.state.tasks[ids[2]].attempt_number,3);
  assert.throws(()=>runtime.submit(owner,task(f.workspace,'wrong-owner',{...continuation,controllerEpoch:99})),/controller/i);
  for(let n=1;n<=3;n++){
    const next=runtime.submit(owner,task(f.workspace,'real-failure-'+n,continuation));
    assert.equal(next.dsf_id,continuation.dsfId);
    const active=await eventually(()=>f.active.get(next.task_id));
    active.finish('failed');
    const r=await runtime.wait(owner,{taskId:next.task_id},2000);
    assert.equal(r.attempt_number,n);
    assert.equal(r.original_task_id,ids[0]);
    assert.equal(r.dispatch_number,3+n);
    assert.equal(r.next_action,n===3?'supervisor_intervention_required':'report_failure');
  }
  assert.throws(()=>runtime.submit(owner,task(f.workspace,'real-4',continuation)),{code:'EXECUTOR_INTERVENTION_REQUIRED'});
});

test('managed broker receives only text for historical image results and never a silently stripped user image', async t=>{
  const f=fixture(t);
  const runtime=new DshRuntime({...f,store:new RuntimeStore(f.stateDir),workspaceRoot:f.workspace});
  t.after(()=>runtime.close());
  await runtime.readiness();
  await account(runtime,'projection fixture');
  await eventually(()=>runtime.snapshot().accounts[0]?.quota_status==='ready');
  const owner=actor();
  const started=runtime.submit(owner,task(f.workspace,'image-replay'));
  const running=await eventually(()=>f.active.get(started.task_id));
  const img={type:'image_url',image_url:{url:'data:image/png;base64,AA=='}};
  const history={tools:['read','read_image','edit'].map(name=>({type:'function',function:{name}})),messages:[
    {role:'tool',tool_call_id:'call1',content:'Screenshot A'},
    {role:'user',content:[{type:'text',text:'Attached image(s) from tool result:'},img,img,img,img]},
    {role:'user',content:'continue the approved task'}
  ]};
  const original=structuredClone(history);
  const protocol='openai-chat-completions';
  assert.equal((await runtime.infer(running.control,history,protocol)).status,200);
  assert.deepEqual(history,original);
  const body=f.calls[0].body;
  assert.deepEqual(body.tools.map(t=>t.function.name),['read','read_image','edit']);
  assert.equal(body.messages.at(-1).content,history.messages.at(-1).content);
  assert.doesNotMatch(JSON.stringify(body),/image_url|base64/);
  assert.match(body.messages[1].content.at(-1).text,/not resent/);
  const ok=await runtime.infer(running.control,{messages:[{role:'user',content:[img]}]},protocol);
  assert.equal(ok.status,200);
  assert.deepEqual(f.calls[1].body.messages[0].content,[img]);
  const external={type:'image_url',image_url:{url:'https://example.invalid/not-allowed'}};
  const fail=await runtime.infer(running.control,{messages:[{role:'user',content:[external]}]},protocol);
  assert.equal(fail.code,'DSH_IMAGE_MESSAGE_INVALID');
  assert.equal(f.calls.length,2);
  running.finish('failed');
  const r=await runtime.wait(owner,{taskId:started.task_id},2000);
  assert.equal(r.failure_origin,'image_route');
  assert.equal(r.image_projection.max_omitted_per_request,4);
  assert.equal(r.image_projection.pixels_forwarded,false);
});

test('bounded DSF history keeps instructions, calls and current observations without changing the original session',()=>{
  const large='开始'+'0123456789'.repeat(38000)+'结尾';
  const body={max_tokens:64000,reasoning_effort:'max',messages:[
    {role:'system',content:'policy'},{role:'user',content:'task'},
    {role:'assistant',tool_calls:[{id:'file1'}]},{role:'tool',tool_call_id:'file1',content:large},
    {role:'tool',tool_call_id:'file2',content:[{type:'text',text:large}]},
    {role:'assistant',tool_calls:[{id:'file3'}]},{role:'tool',tool_call_id:'file3',content:large}]};
  const {body:out,history}=boundDsfHistory(body);
  assert.equal(history.prior_tool_blocks_shortened,2);
  assert.ok(history.sent_bytes < history.original_bytes/2);
  assert.deepEqual(out.messages.slice(0,3),body.messages.slice(0,3));
  assert.equal(out.messages[3].tool_call_id,'file1');
  assert.match(out.messages[3].content,/^开始.*\n.*omitted.*\n.*结尾$/);
  assert.deepEqual(out.messages.slice(-2),body.messages.slice(-2));
  assert.equal(body.messages[3].content,large);
  assert.equal(out.reasoning_effort,'max');
  assert.equal(out.max_tokens,16384);
  assert.equal(boundDsfHistory({...body,max_tokens:4096}).body.max_tokens,4096);
});

test('a short-byte 515-message history fits after any preceding receipt, even without recovery state',()=>{
  const rounds=Array.from({length:256},(_,i)=>[
    {role:'assistant',content:'note-'+i,tool_calls:[{id:'id-'+i,function:{name:'read',arguments:'{}'}}]},
    {role:'tool',tool_call_id:'id-'+i,content:'ok'}]).flat();
  const start=[{role:'system',content:'bounds'},{role:'user',content:'original'}];
  const resume={role:'user',content:'continue'};
  const input={messages:[...start,...rounds,resume],reasoning_effort:'max'};
  const original=JSON.stringify(input);
  const {body,history}=boundDsfHistory(input);
  assert.equal(history.original_messages,515);
  assert.ok(history.original_bytes<256*1024);
  assert.equal(history.sent_messages,4);
  assert.deepEqual(body.messages.slice(0,2),start);
  assert.deepEqual(body.messages.at(-1),resume);
  assert.match(body.messages[2].content,/note-0\n[\s\S]*note-255\n/);
  assert.equal(body.reasoning_effort,'max');
  assert.equal(JSON.stringify(input),original);
  const single=boundDsfHistory({messages:[...start,...rounds]});
  assert.ok(single.history.sent_messages<384);
  assert.deepEqual(single.body.messages.slice(-64),rounds.slice(-64));
  assert.deepEqual(single.body.messages.slice(0,2),start);
});

test('an intervening unstarted task cannot disable large history projection',()=>{
  const body={messages:[{role:'user',content:'first'},
    {role:'assistant',tool_calls:[{id:'big',function:{name:'write',arguments:'x'.repeat(540000)}}]},
    {role:'tool',tool_call_id:'big',content:'saved'},{role:'user',content:'resume'}]};
  const projection=boundDsfHistory(body);
  assert.equal(projection.history.prior_tool_exchanges_condensed,1);
  assert.equal(projection.history.sent_messages,3);
  assert.equal(projection.body.messages.at(-1).content,'resume');
});

test('recovery condenses only fully paired tool batches preceding the latest user turn',()=>{
  const large='x'.repeat(300000);
  const body={max_tokens:10000,messages:[
    {role:'system',content:'scope'},{role:'user',content:'original'},
    {role:'assistant',content:'plan',tool_calls:[{id:'a',function:{name:'edit',arguments:large}},{id:'b',function:{name:'read',arguments:'{}'}}]},
    {role:'tool',tool_call_id:'b',content:'read'},{role:'tool',tool_call_id:'a',content:'done'},
    {role:'user',content:'resume'}, {role:'assistant',tool_calls:[{id:'c',function:{name:'read',arguments:'{}'}}]},
    {role:'tool',tool_call_id:'c',content:'latest'}]};
  assert.equal(boundDsfHistory(body).body,body);
  const recovered=boundDsfHistory(body,{recover:true});
  assert.equal(recovered.history.prior_tool_exchanges_condensed,2);
  assert.match(recovered.body.messages[2].content,/plan.*\n.*edit, read/);
  assert.deepEqual(recovered.body.messages.slice(-3),body.messages.slice(-3));
  assert.deepEqual(recovered.body.messages.slice(0,2),body.messages.slice(0,2));
  assert.equal(recovered.body.max_tokens,10000);
  body.messages[3].tool_call_id='wrong';
  assert.equal(boundDsfHistory(body,{recover:true}).body,body);
});

test('a mixed legacy and modern dispatch chain excludes verified transport stops without hiding an unknown upstream outcome',()=>{
  const codes=['OPENCODE_GO_QUOTA_UNVERIFIED','BROKER_POLICY_DENIED','BROKER_POLICY_DENIED','OPENCODE_GO_QUOTA_UNVERIFIED',
    'OPENCODE_GO_UPSTREAM_UNKNOWN','OPENCODE_GO_LOCAL_TIMEOUT','OPENCODE_GO_LOCAL_TIMEOUT'];
  const rows=codes.map((code,i)=>({id:'task-'+i,dsf_id:'same',backend:'dsh',status:'failed',error_code:code,
    inference_error_code:code, ...(code.includes('QUOTA')?{quota_check:{status:'unavailable'}}:{}),
    ...(i?{original_task_id:'task-0'}:{}),...(i>2?{dispatch_number:i+1}:{}),attempt_number:[1,2,3,1,1,2,3][i]}));
  const current=()=>managedAttempt(rows.at(-1),rows);
  assert.equal(attemptReceipt(current()).executor_failures,0);
  assert.equal(attemptReceipt(current()).upstream_outcome,'unknown');
  assert.equal(attemptReceipt(current()).automatic_replay,false);
  assert.deepEqual(continuationAttempt(current()),{attempt_number:1,dispatch_number:8,original_task_id:'task-0'});
  delete rows[4].inference_error_code;
  assert.equal(current().attempt_number,2);
  rows.splice(1,1);
  assert.equal(current().attempt_number,3);
});

test('failed DSF receipts distinguish provider HTTP from local timeouts, including idempotent reads', async t => {
  const f = fixture(t);
  const runtime = new DshRuntime({ ...f, store: new RuntimeStore(f.stateDir), workspaceRoot: f.workspace });
  t.after(() => runtime.close());
  await runtime.readiness();
  await account(runtime, 'transport fixture');
  await eventually(() => runtime.snapshot().accounts[0]?.quota_status === 'ready');
  const owner = actor();
  for (const [code, status] of [['OPENCODE_GO_UPSTREAM_HTTP', 502], ['OPENCODE_GO_LOCAL_TIMEOUT', 504]]) {
    let calls = 0;
    f.broker.infer = async () => { calls++; return { ok: false, code, status }; };
    const input = task(f.workspace, code);
    const started = runtime.submit(owner, input);
    const running = await eventually(() => f.active.get(started.task_id));
    await runtime.infer(running.control, {}, 'openai-chat-completions');
    running.finish('failed');
    const result = await runtime.wait(owner, { taskId: started.task_id }, 2000);
    assert.equal(result.error_code, code);
    assert.equal(result.upstream_http_status, code === 'OPENCODE_GO_UPSTREAM_HTTP' ? 502 : undefined);
    assert.equal(result.receipt.upstream_http_status, result.upstream_http_status);
    assert.equal(runtime.submit(owner, input).task_id, started.task_id);
    assert.equal(calls, 1);
  }
});

test('one default OpenCode Go account runs eight DSFs, and a custom limit still applies to new work', async t => {
  const f = fixture(t);
  const create = () => new DshRuntime({ ...f, store: new RuntimeStore(f.stateDir), workspaceRoot: f.workspace });
  const runtime = create();
  t.after(() => runtime.close());
  await runtime.readiness();
  const id = await account(runtime, 'no local limit');
  await eventually(() => runtime.snapshot().accounts[0]?.quota_status === 'ready');
  const owner = actor();
  const start = index => runtime.submit(owner, task(f.workspace, `unlimited-${index}`));
  const started = Array.from({ length: 8 }, (_, index) => start(index));
  await eventually(() => f.active.size === 8);
  assert.equal(runtime.snapshot().capacity, null);
  assert.deepEqual(runtime.snapshot().accounts.map(item => [item.active_count, item.max_parallel]), [[8, null]]);
  assert.ok(started.every(row => row.binding.account_id === id));
  assert.equal(runtime.submit(owner, task(f.workspace, 'unlimited-7')).task_id, started[7].task_id);
  await command(runtime, 'save-account', { account_id: id, max_parallel: 8 });
  assert.equal(start(8).status, 'wait_quota');
  f.active.get(started[0].task_id).finish('completed');
  await eventually(() => runtime.get(owner, { idempotencyKey: 'unlimited-8' }).status === 'running');
  assert.equal(start(9).status, 'wait_quota');
  await command(runtime, 'save-account', { account_id: id, max_parallel: null });
  await eventually(() => runtime.get(owner, { idempotencyKey: 'unlimited-9' }).status === 'running');
  assert.equal(f.active.size, 9);
  f.broker.infer = async () => ({ status: 429 });
  const control = f.active.get(started[1].task_id).control;
  assert.equal((await runtime.infer(control, {}, 'openai-chat-completions')).status, 429);
  assert.equal(start(10).status, 'wait_quota');
  assert.equal(runtime.snapshot().queued_count, 1);
  for (const entry of [...f.active.values()]) entry.finish('completed');
});

test('active quota recovery shares a single recheck after a transient outage and preserves rate limits', async () => {
  let now = 1000, checks = 0;
  const account = { id:'active', credential_version:1, extra_usage_disabled:true };
  const collector = new QuotaCollector({ clock:() => now, changed:() => {},
    broker:{usage:async () => { checks++; return { status:429 }; }} });
  for (let i=0; i<6; i++) collector.recordFailure('active:1',503);
  now += 16000;
  await collector.refresh(account);
  assert.equal(checks,0);
  const signal = AbortSignal.timeout(1000);
  await Promise.all([1,2].map(() => collector.waitForVerification(account,1,signal)));
  assert.equal(checks,1);
  assert.equal(collector.get(account,1).status,'rate-limited');
  now += 16000;
  await collector.refresh(account);
  assert.equal(checks,1);
});

test('an expired quota read joins a pending refresh and submits the same inference at most once', async t => {
  const f = fixture(t);
  let now = Date.parse('2026-12-06T12:00:00Z');
  const runtime = new DshRuntime({ ...f, workspaceRoot: f.workspace, store: new RuntimeStore(f.stateDir), clock: () => now });
  t.after(() => runtime.close());
  await runtime.readiness();
  await account(runtime, 'refresh while running');
  await eventually(() => runtime.snapshot().accounts[0]?.quota_status === 'ready');
  const owner = actor();
  const started = runtime.submit(owner, task(f.workspace, 'refresh-while-running'));
  const { control } = await eventually(() => f.active.get(started.task_id));

  now += 61000;
  let acceptCheck;
  let checks = 0;
  f.broker.usage = () => new Promise(resolve => { checks++; acceptCheck = resolve; });
  const inference = runtime.infer(control, {}, 'openai-chat-completions');
  await eventually(() => acceptCheck);
  assert.equal(runtime.get(owner,{taskId:started.task_id}).quota_wait.phase,'before_inference');
  assert.equal(runtime.get(owner,{taskId:started.task_id}).quota_wait.max_wait_ms,720000);
  assert.equal(runtime.snapshot().dsfs.find(d=>d.id===started.dsf_id).waiting_for_quota,true);
  now += 125000;
  runtime.pollQuota();
  assert.equal(await runtime.infer(control, {}, 'openai-chat-completions').then(r => r.status), 409);
  assert.equal(f.calls.length, 0);
  acceptCheck({ ok: true, ...windows(25) });
  assert.equal((await inference).status, 200);
  assert.deepEqual(runtime.get(owner,{taskId:started.task_id}).quota_recovery,{count:1,last_wait_ms:125000});
  assert.equal(runtime.get(owner,{taskId:started.task_id}).quota_wait,undefined);
  assert.equal(f.calls.length, 1);
  assert.equal(checks, 1);
  f.active.get(started.task_id).finish('completed');
});

test('a queued task wakes after an outage and an aborted wait never sends the held prompt', async t => {
  const f = fixture(t);
  let now = Date.parse('2026-12-06T12:00:00Z');
  const runtime = new DshRuntime({ ...f, workspaceRoot:f.workspace, store:new RuntimeStore(), clock:() => now });
  t.after(() => runtime.close());
  await runtime.readiness();
  const id = await account(runtime,'demand refresh');
  await eventually(() => runtime.snapshot().accounts[0]?.quota_status === 'ready');
  const key = id + ':' + runtime.state.accounts[id].credential_version;
  now += 61000;
  for (let i=0; i<6; i++) runtime.quota.recordFailure(key,503);
  const owner=actor();
  const launched=runtime.submit(owner,task(f.workspace,'resume-after-outage'));
  assert.equal(launched.status,'wait_quota');
  now += 16000;
  runtime.pollQuota();
  const {control} = await eventually(() => f.active.get(launched.task_id));
  now += 61000;
  let resolveCheck;
  f.broker.usage=() => new Promise(resolve => { resolveCheck=resolve; });
  const disconnect = new AbortController();
  const inference = runtime.infer(control,{},'openai-chat-completions',disconnect.signal);
  await eventually(() => resolveCheck);
  disconnect.abort();
  assert.equal((await inference).status,409);
  resolveCheck({ok:true,...windows(25)});
  await delay(5);
  assert.equal(f.calls.length,0);
  assert.equal(runtime.get(owner,{taskId:launched.task_id}).quota_wait,undefined);
  f.active.get(launched.task_id).finish('cancelled');
});

test('expired, denied and verified rate-limited quota statuses have distinct receipts without sending inference', async t => {
  const f = fixture(t);
  let now = Date.parse('2026-12-06T12:00:00Z');
  const runtime = new DshRuntime({ ...f, workspaceRoot: f.workspace, store: new RuntimeStore(f.stateDir),
    clock: () => now, quotaRecoveryMs: 40 });
  t.after(() => runtime.close());
  await runtime.readiness();
  const id = await account(runtime, 'quota verification statuses');
  const saved = runtime.state.accounts[id];
  const owner = actor();

  for (const [quota, expected] of [
    [{ status: 502 }, [503, 'OPENCODE_GO_QUOTA_UNVERIFIED', 'unavailable']],
    [{ status: 401 }, [401, 'OPENCODE_GO_QUOTA_INVALID_KEY', 'invalid-key']],
    [{ status: 403 }, [403, 'OPENCODE_GO_QUOTA_NO_ENTITLEMENT', 'no-entitlement']],
    [{ ok: true, ...windows(100) }, [429, 'OPENCODE_GO_RATE_LIMITED', 'rate-limited']]
  ]) {
    now += 60000;
    f.broker.usage = async () => ({ ok: true, ...windows(25) });
    await runtime.quota.refresh(saved);
    const verifiedAt = runtime.snapshot().accounts[0].quota_usage_at;
    const [status, code, checkStatus] = expected;
    const started = runtime.submit(owner, task(f.workspace, `quota-verification-${status}`));
    const running = await eventually(() => f.active.get(started.task_id));
    now += 61000;
    f.broker.usage = async () => quota;
    assert.deepEqual(await runtime.infer(running.control, {}, 'openai-chat-completions'), { status, code });
    assert.equal(f.calls.length, 0);
    assert.equal(await runtime.infer(running.control, {}, 'openai-chat-completions').then(r => r.code), code);
    running.finish('failed');
    const receipt = await eventually(() => {
      const value = runtime.get(owner, { taskId: started.task_id });
      return value.status === 'failed' && value;
    });
    assert.equal(receipt.error_code, code);
    assert.equal(receipt.quota_check.status, checkStatus);
    if (status === 503) assert.equal(receipt.quota_check.reason,'HTTP_502');
    assert.equal(receipt.failure_origin,'quota_gate');
    assert.equal(receipt.counts_toward_attempt_limit,false);
    assert.equal(receipt.quota_check.last_verified_at, status === 429 ? new Date(now).toISOString() : verifiedAt);
    assert.equal(receipt.upstream_http_status, undefined);
  }
});

test('legacy six is cleared while effective prior caps and later explicit six survive reopening', t => {
  const f = fixture(t);
  const filename = path.join(f.stateDir, 'state.json');
  const old = new RuntimeStore().state;
  delete old.conversation_routes;
  old.schedules.runtime = 3;
  old.accounts.defaulted = { max_parallel: 6 };
  old.accounts.restricted = { max_parallel: 2 };
  old.commands.pending = { pending: { max_parallel: 6 } };
  fs.writeFileSync(filename, JSON.stringify(old));
  const migrated = new RuntimeStore(f.stateDir);
  assert.deepEqual(Object.values(migrated.state.accounts).map(item => item.max_parallel), [null, 2]);
  assert.equal(migrated.state.commands.pending.pending.max_parallel, null);
  assert.equal(migrated.state.schedules.runtime, 3);
  migrated.commit(next => { next.accounts.defaulted.max_parallel = 6; });
  assert.equal(new RuntimeStore(f.stateDir).state.accounts.defaulted.max_parallel, 6);
});

test('a reconnected controller can use the current epoch in an existing task receipt', async t => {
  const f = fixture(t);
  const runtime = () => new DshRuntime({ store: new RuntimeStore(f.stateDir), ...f, workspaceRoot: f.workspace });
  const original = actor(), next = actor(randomUUID(), 'api');
  const prior = runtime();
  const initial = prior.submit(original, task(f.workspace, 'transfer-without-quota'));
  assert.equal(initial.status, 'wait_quota');
  prior.transfer(original, { dsfId: initial.dsf_id, controllerEpoch: 1, target: next, commandId: randomUUID() });
  await prior.close();
  const reopened = runtime();
  t.after(() => reopened.close());
  const locator = { dsfId: initial.dsf_id, taskId: initial.task_id };
  const receipt = reopened.get(next, locator);
  assert.deepEqual([receipt.controller_epoch, receipt.admitted_controller_epoch], [2, 1]);
  await assert.rejects(reopened.cancel(original, { ...locator, controllerEpoch: receipt.controller_epoch }), { code: 'CONTROLLER_CHANGED' });
  assert.equal((await reopened.cancel(next, { ...locator, controllerEpoch: receipt.controller_epoch })).status, 'cancelled');
});

test('shared quota pools cannot manufacture capacity and blocked fixed accounts do not block the queue', async t => {
  const f = fixture(t);
  let now = Date.parse('2026-11-30T11:00:00Z');
  const runtime = new DshRuntime({ store: new RuntimeStore(), ...f, workspaceRoot: f.workspace, clock: () => now, freshnessMs: 1000 });
  t.after(() => runtime.close());
  await runtime.readiness();
  const one = await account(runtime, 'shared one');
  const two = await account(runtime, 'shared two');
  const owner = actor();
  await eventually(() => runtime.snapshot().accounts.every(item => item.quota_status === 'ready'));
  const start = runtime.submit(owner, task(f.workspace, 'sticky'));
  await eventually(() => f.active.has(start.task_id));
  f.active.get(start.task_id).finish('completed');
  await eventually(() => runtime.snapshot().active_count === 0);
  f.limits.set(runtime.state.accounts[one].credential_ref, 100);
  now += 1200;
  runtime.pollQuota();
  await eventually(() => runtime.snapshot().accounts.find(item => item.id === one).quota_status === 'rate-limited');
  const stuck = runtime.submit(owner, task(f.workspace, 'sticky-again', { dsfId: start.dsf_id, controllerEpoch: 1 }));
  const other = runtime.submit(owner, task(f.workspace, 'fresh'));
  assert.equal(stuck.status, 'wait_quota');
  assert.equal(other.status, 'wait_quota');
  const independent = await account(runtime, 'separate', { pool_id: 'independent' });
  await eventually(() => f.active.has(other.task_id));
  assert.equal(runtime.get(owner, { taskId: other.task_id }).binding.account_id, independent);
  assert.equal(runtime.get(owner, { taskId: stuck.task_id }).status, 'wait_quota');
  assert.equal(runtime.snapshot().active_count, 1);
  assert.equal(runtime.snapshot().accounts.find(item => item.id === two).quota_status, 'ready');
});

test('fresh daemon pins unknown workers and protects overlapping workspaces after restart', async t => {
  const f = fixture(t);
  const store = new RuntimeStore(f.stateDir);
  const runtime = new DshRuntime({ store, ...f, workspaceRoot: f.workspace });
  t.after(() => runtime.close());
  await runtime.readiness();
  await account(runtime, 'normal');
  await eventually(() => runtime.snapshot().accounts[0]?.quota_status === 'ready');
  const owner = actor();
  const start = runtime.submit(owner, task(f.workspace, 'prior'));
  await eventually(() => f.active.has(start.task_id));
  const recovered = new DshRuntime({ store: new RuntimeStore(f.stateDir), ...f, workspaceRoot: f.workspace });
  assert.equal(recovered.get(owner, { taskId: start.task_id }).status, 'unknown_after_disconnect');
  const after = recovered.submit(actor(), task(f.workspace, 'blocked'));
  assert.equal(after.status, 'queued');
  assert.equal(recovered.snapshot().unknown_count, 1);
  assert.equal(recovered.snapshot().active_count, 0);
});

test('reboot and Windows job evidence release only the matching DSH run and preserve its session', async t => {
  const f = fixture(t);
  const firstBoot = 'windows:20:638999999999999999', nextBoot = 'windows:25:639000000000000000';
  const makeWorker = boot => new RuntimeWorker({ stateDir: f.stateDir, workspaceRoot: f.workspace, pool: { dsh_entry: file('./mock-dsh.mjs') } },
    null, null, { readBootIdentity: () => boot });
  const dsfId = randomUUID(), id = randomUUID(), innerId = randomUUID(), session = 'offline-retained-session';
  const prior = { id, dsf_id: dsfId, backend: 'dsh', cwd: f.workspace, run_epoch: 3, boot: { id: firstBoot }, status: 'running' };
  const directory = path.join(f.stateDir, 'workers', dsfId);
  const instance = `dsf-${dsfId.replaceAll('-', '').slice(0, 24)}`;
  const bridge = path.join(directory, 'bridge');
  const manager = new TaskManager({ cli: discoverDsh(file('./mock-dsh.mjs')), instance, runtime: bridge });
  const receiptFile = manager.receiptPath(innerId);
  fs.mkdirSync(path.dirname(receiptFile));
  fs.writeFileSync(receiptFile, JSON.stringify({ task_id: innerId, instance, runtime: bridge, cwd: f.workspace, session_id: session, status: 'running' }));
  manager.claimSession(session, innerId, f.workspace, false);
  const requestKey = createHash('sha256').update(id).digest('hex');
  fs.writeFileSync(path.join(bridge, 'requests', `${requestKey}.json`), JSON.stringify({ schema: 2, task_id: innerId }));
  const lockFile = path.join(bridge, 'active.lock');
  const currentLock = { schema: 1, task_id: innerId, instance, runtime: bridge, managed_run: { task_id: id, run_epoch: 3 } };
  fs.writeFileSync(lockFile, JSON.stringify(currentLock));
  assert.equal(makeWorker(firstBoot).recover(prior), null);
  assert.equal(makeWorker(null).recover(prior), null);
  assert.equal(makeWorker(nextBoot).recover({ ...prior, boot: { id: null, uptime: 30 } }), null);
  assert.equal(fs.existsSync(lockFile), true);
  fs.writeFileSync(lockFile, JSON.stringify({ ...currentLock, managed_run: { task_id: id, run_epoch: 4 } }));
  assert.equal(makeWorker(nextBoot).recover(prior), null);
  assert.equal(JSON.parse(fs.readFileSync(receiptFile, 'utf8')).status, 'running');
  fs.writeFileSync(lockFile, JSON.stringify(currentLock));
  const proofFile = path.join(directory, `job-closed-${id}.txt`);
  fs.writeFileSync(proofFile, 'AI_RULE_DSH_JOB_EMPTY_v1:4\n');
  assert.equal(makeWorker(firstBoot).recover(prior), null);
  fs.writeFileSync(proofFile, 'AI_RULE_DSH_JOB_EMPTY_v1:3\n');
  const worker = makeWorker(firstBoot);
  const store = new RuntimeStore();
  store.state.dsfs[dsfId] = { id: dsfId };
  store.state.tasks[id] = prior;
  const runtime = new DshRuntime({ store, worker, broker: f.broker, workspaceRoot: f.workspace });
  t.after(() => runtime.close());
  runtime.recoverWorkers();
  assert.equal(runtime.state.tasks[id].error_code, 'ORIGINAL_WORKER_JOB_STOPPED');
  assert.equal(runtime.state.tasks[id].status, 'failed');
  assert.equal(runtime.state.dsfs[dsfId].harness_session_id, session);
  assert.equal(fs.existsSync(lockFile), false);
  const resumed = await manager.start({ idempotencyKey: 'confirmed-session-retry', cwd: f.workspace, prompt: 'Offline resume fixture',
    permissionMode: 'read-only', sessionId: session });
  const completed = await manager.wait(resumed.task_id, 5000);
  assert.deepEqual([completed.status, completed.session_id], ['completed', session]);

  // Older locks without managed_run are reconciled only when the original
  // idempotency record binds the exact inner receipt and lock.
  fs.unlinkSync(proofFile);
  const { managed_run: ignore, ...legacyLock } = currentLock;
  fs.writeFileSync(lockFile, JSON.stringify(legacyLock));
  const afterReboot = makeWorker(nextBoot).recover(prior);
  assert.equal(afterReboot.error_code, 'ORIGINAL_WORKER_STOPPED_BY_REBOOT');
  assert.equal(fs.existsSync(lockFile), false);
});

async function freePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function configs(t) {
  const f = fixture(t);
  const configFile = path.join(f.root, 'runtime.json');
  const poolFile = path.join(f.root, 'pool.json');
  const poolRoot = path.join(f.root, 'legacy-pool');
  fs.writeFileSync(configFile, JSON.stringify({ state_dir: f.stateDir, pool_config: poolFile, port: await freePort() }));
  fs.writeFileSync(poolFile, JSON.stringify({ pool_root: poolRoot, dsh_entry: file('./mock-dsh.mjs'), workspace_root: f.workspace,
    schedule_config: calendarFile, runtime_config: configFile }));
  return { ...f, configFile, poolFile, poolRoot, config: loadRuntimeConfig(configFile),
    legacyPaths: { legacyBase: path.join(f.root, 'legacy-standalone'), oldHome: path.join(f.root, 'legacy-dsh-home') } };
}

async function desktopChild(t, cwd, args = []) {
  const child = spawn(process.execPath, [file('../bridges/runtime/desktop-console.mjs'), ...args], { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = once(child, 'close');
  const stop = async () => {
    if (child.exitCode === null && !child.stdin.writableEnded) child.stdin.end();
    const [code] = await exited;
    return code;
  };
  t.after(stop);
  const lines = createInterface({ input: child.stdout });
  const [ready] = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(7000) }),
    exited.then(([code]) => { throw Error(`Desktop fixture exited before emitting a URL (${code}).`); })
  ]);
  return { ready: new URL(ready), stop };
}

async function desktopLogin(ready) {
  const ticket = new URLSearchParams(ready.hash.slice(1)).get('ticket');
  const post = (route, body, headers = {}) => fetch(`${ready.origin}${route}`, { method: 'POST',
    headers: { 'content-type': 'application/json', origin: ready.origin, ...headers }, body: JSON.stringify(body) });
  const login = await post('/api/session', { ticket });
  assert.equal(login.status, 200);
  await login.json();
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const snapshot = async () => {
    const response = await fetch(`${ready.origin}/api/snapshot`, { headers: { cookie } });
    assert.equal(response.status, 200);
    return response.json();
  };
  return { post, snapshot, cookie };
}

test('desktop previews use independent authenticated loopback servers and close independently', async t => {
  const cwd = fs.realpathSync.native(os.tmpdir());
  const [a, b] = await Promise.all([desktopChild(t, cwd), desktopChild(t, cwd)]);
  assert.notEqual(a.ready.origin, b.ready.origin);
  for (const window of [a, b]) {
    assert.equal(window.ready.hostname, CONSOLE_PREVIEW_HOST);
    assert.equal((await fetch(`${window.ready.origin}/api/snapshot`)).status, 401);
  }
  const page = await (await fetch(`${a.ready.origin}/?desktop=1`)).text();
  assert.match(page, /隔离预览/);
  assert.match(page, /复制 \/usage/);
  assert.match(page, /id="sessions-scroll"/);
  assert.match(page, /id="default-schedule"/);
  const js = await (await fetch(`${a.ready.origin}/app.js`)).text();
  assert.match(js, /data-schedule-select/);
  assert.match(js, /已接单 · 模式/);
  const one = await desktopLogin(a.ready), two = await desktopLogin(b.ready);
  assert.match(one.cookie, /^dsh_preview_\d+=/);
  assert.match(two.cookie, /^dsh_preview_\d+=/);
  assert.equal((await fetch(`${b.ready.origin}/api/snapshot`, { headers: { cookie: one.cookie } })).status, 401);
  const before = await one.snapshot();
  const oldSecond = await two.snapshot();
  assert.equal(before.preview, true);
  assert.equal(oldSecond.preview, true);
  assert.equal(before.accounts.length, 0);
  assert.deepEqual(before.antigravity_quotas, []);
  const scope = before.schedules.find(item => item.inherited).scope;
  const set = await one.post('/api/command', { type: 'set-schedule', id: randomUUID(), expected_revision: before.revision, scope, mode: 2 },
    { cookie: one.cookie, 'x-dsh-csrf': before.csrf });
  assert.equal(set.status, 200);
  await set.json();
  const later = await one.snapshot();
  assert.equal(later.schedules.find(item => item.scope === scope).mode, 2);
  assert.equal(later.schedules.find(item => item.scope === scope).inherited, false);
  assert.equal(later.dsfs.find(item => item.state === 'running').schedule_mode, 1);
  assert.equal((await two.snapshot()).schedules.find(item => item.scope === scope).inherited, true);
  assert.equal(await a.stop(), 0);
  await assert.rejects(fetch(`${a.ready.origin}/`));
  assert.equal((await two.snapshot()).preview, true);
  assert.equal(await b.stop(), 0);
});

test('console preview binds beside the managed host, falls back from an occupied port, and serves only its console', async t => {
  const f = await configs(t);
  const daemon = await startDaemon(f.config, { broker: f.broker, worker: f.worker, sessionsRoot: path.join(f.root, 'codex', 'sessions') });
  t.after(() => daemon.close());
  const managed = await desktopLogin(new URL((await new RuntimeClient(f.configFile).request('console')).url));
  assert.match(managed.cookie, /^dsh_console_\d+=/);
  const makePreview = () => {
    const runtime = new DshRuntime({ ...f, store: new RuntimeStore(), workspaceRoot: f.workspace, preview: true });
    const http = createRuntimeHttp({ preview: true });
    http.attach(runtime);
    t.after(async () => { await http.close(); await runtime.close(); });
    return http;
  };
  const preview = makePreview();
  await listenConsolePreview(preview.server, f.config.port);
  assert.equal(preview.origin, `http://${CONSOLE_PREVIEW_HOST}:${f.config.port}`);
  assert.equal(daemon.origin, `http://127.0.0.1:${f.config.port}`);
  const session = await desktopLogin(new URL(preview.issueTicket().url));
  assert.match(session.cookie, /^dsh_preview_\d+=/);
  const mismatchedHost = await new Promise((resolve, reject) => {
    httpGet(preview.origin, { headers: { Host: new URL(daemon.origin).host } }, response => { response.resume(); resolve(response.statusCode); }).once('error', reject);
  });
  assert.equal(mismatchedHost, 403);
  assert.equal((await fetch(`${preview.origin}/api/snapshot`, { headers: { cookie: managed.cookie } })).status, 401);
  assert.equal((await fetch(`${daemon.origin}/api/snapshot`, { headers: { cookie: session.cookie } })).status, 401);
  assert.equal((await session.post('/api/session', { ticket: 'fixture' }, { origin: daemon.origin })).status, 403);
  assert.equal((await session.post('/internal/rpc', { method: 'ping' })).status, 404);
  assert.equal((await session.post('/inference/v1/chat/completions', {})).status, 404);

  let accepted = 0;
  const occupied = net.createServer(socket => { accepted++; socket.end(); });
  await new Promise(resolve => occupied.listen(0, CONSOLE_PREVIEW_HOST, resolve));
  t.after(() => new Promise(resolve => occupied.close(resolve)));
  const wanted = occupied.address().port;
  const fallback = makePreview();
  await listenConsolePreview(fallback.server, wanted);
  assert.equal(fallback.server.address().address, CONSOLE_PREVIEW_HOST);
  assert.notEqual(fallback.server.address().port, wanted);
  assert.equal(occupied.address().port, wanted);
  assert.equal(accepted, 0);
  const other = await desktopLogin(new URL(fallback.issueTicket().url));
  assert.equal((await other.snapshot()).preview, true);
  await fallback.close();
  assert.equal((await session.snapshot()).preview, true);
  assert.equal((await managed.snapshot()).preview, false);
});

test('desktop explicit config attaches to the existing authorized daemon and leaves it running', async t => {
  const f = await configs(t);
  const daemon = await startDaemon(f.config, { broker: f.broker, worker: f.worker, sessionsRoot: path.join(f.root, 'codex', 'sessions') });
  t.after(() => daemon.close());
  const desktop = await desktopChild(t, f.root, ['--config', f.configFile]);
  assert.equal(desktop.ready.origin, daemon.origin);
  const session = await desktopLogin(desktop.ready);
  assert.equal((await session.snapshot()).preview, false);
  assert.equal(await desktop.stop(), 0);
  assert.equal((await session.snapshot()).preview, false);
  assert.equal(f.calls.length, 0);
});

test('the console opens the Antigravity CLI only on an authenticated same-origin action', async t => {
  const f = fixture(t);
  const runtime = new DshRuntime({ ...f, store: new RuntimeStore(), workspaceRoot: f.workspace });
  t.after(() => runtime.close());
  let opened = 0, available = true;
  const http = createRuntimeHttp({ port: 0, launchAntigravity: async () => {
    opened++;
    if (!available) throw new RuntimeError('ANTIGRAVITY_CLI_UNAVAILABLE', 'Fixture CLI unavailable.', 409);
    return { opened: true };
  } });
  http.attach(runtime);
  await new Promise(resolve => http.server.listen(0, '127.0.0.1', resolve));
  t.after(() => http.close());
  const session = await desktopLogin(new URL(http.issueTicket().url));
  const { csrf } = await session.snapshot();
  const headers = { cookie: session.cookie, 'x-dsh-csrf': csrf };
  const endpoint = '/api/antigravity/open';
  assert.equal((await session.post(endpoint, {})).status, 401);
  assert.equal((await session.post(endpoint, {}, { cookie: session.cookie })).status, 403);
  assert.equal((await session.post(endpoint, {}, { ...headers, origin: 'https://example.invalid' })).status, 403);
  assert.equal((await session.post(endpoint, { arguments: ['--help'] }, headers)).status, 400);
  assert.equal(opened, 0);
  const accepted = await session.post(endpoint, {}, headers);
  assert.deepEqual(await accepted.json(), { opened: true });
  assert.equal(opened, 1);
  available = false;
  const unavailable = await session.post(endpoint, {}, headers);
  assert.equal(unavailable.status, 409);
  assert.equal((await unavailable.json()).error.code, 'ANTIGRAVITY_CLI_UNAVAILABLE');
  assert.equal(f.calls.length, 0);
});

async function mcp(t, entry, configPath, env) {
  const child = spawn(process.execPath, [entry, '--config', configPath], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const pending = new Map();
  let seq = 0;
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const closed = new Promise(resolve => child.once('close', (code, signal) => {
    for (const { timer, reject } of pending.values()) {
      clearTimeout(timer);
      reject(Error('MCP fixture closed before answering.'));
    }
    pending.clear();
    resolve({ code, signal, stderr });
  }));
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line);
    const waiter = pending.get(message.id);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    pending.delete(message.id);
    waiter.resolve(message);
  });
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(Error(`MCP fixture timeout for ${method}`)); }, 7000);
    pending.set(id, { resolve, reject, timer });
    send({ id, method, params });
  });
  const initialized = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'runtime-test', version: '1' } });
  assert.equal(initialized.result.protocolVersion, '2025-06-18');
  send({ method: 'notifications/initialized' });
  return { list: async () => (await rpc('tools/list')).result.tools, async call(name, args) {
    const { error, result } = await rpc('tools/call', { name, arguments: args });
    if (error || result.isError) throw Error(error?.message ?? result.content[0].text);
    return JSON.parse(result.content[0].text);
  }, async stop() { if (!child.stdin.writableEnded) child.stdin.end(); return closed; } };
}

test('managed pool MCP closes cleanly after an authenticated loopback status request', async t => {
  const f = await configs(t);
  const sessions = path.join(f.root, 'codex', 'sessions');
  const daemon = await startDaemon(f.config, { broker: f.broker, worker: f.worker, sessionsRoot: sessions });
  t.after(() => daemon.close());
  const client = new RuntimeClient(f.configFile);
  const before = await client.request('ping');
  const peer = await mcp(t, file('../bridges/pool/server.mjs'), f.poolFile, { CODEX_HOME: path.dirname(sessions) });
  assert.ok((await peer.list()).some(tool => tool.name === 'get_pool_status'));
  assert.equal((await peer.call('get_pool_status', {})).active_count, 0);
  assert.deepEqual(await peer.stop(), { code: 0, signal: null, stderr: '' });
  assert.equal((await client.request('ping')).pid, before.pid);
  assert.deepEqual(f.calls, []);
});

test('the same managed runtime admits verified projects and isolates their work while sharing one credential', async t => {
  const f = await configs(t);
  const solFile = setupManagedSol(f);
  const conf = loadRuntimeConfig(f.configFile);
  const make = (...parts) => {
    const directory = path.join(f.root, ...parts);
    fs.mkdirSync(directory, { recursive: true });
    return fs.realpathSync.native(directory);
  };
  const [first, second, third, unauthorized] = ['first', 'second', 'third', 'untrusted'].map(project => make(project));
  const childDirectory = make('first', 'subfolder');
  const codexProfile = make('codex-profile');
  const sessionsRoot = make('codex-profile', 'sessions');
  const registry = [first, second, third].map(project => ({ path: project, trusted: true }));
  const central = { homeDir: codexProfile, sessionsRoot, protectedRoots: [f.stateDir, f.workspace, codexProfile],
    readTrust: () => registry };
  const responses = [];
  const dsf = await startDaemon({ ...conf, central }, { broker: f.broker, worker: f.worker, sessionsRoot,
    solBroker: simulatedSolBroker(responses) });
  t.after(() => dsf.close());
  await eventually(() => dsf.runtime.managementReady && dsf.runtime.solReadiness.ready);
  const accountId = await account(dsf.runtime, 'shared protected Go');
  await eventually(() => dsf.runtime.snapshot().accounts[0]?.quota_status === 'ready');
  function rollout(cwd, { parent, workspaceWrite } = {}) {
    const id = randomUUID();
    const records = [{ type: 'session_meta', payload: { id, cwd, runtime_workspace_roots: [cwd],
      source: parent ? { subagent: { thread_spawn: { parent_thread_id: parent } } } : 'cli' } }];
    if (workspaceWrite !== undefined) records.push({ type: 'turn_context', payload: { cwd, model: 'gpt-6.2-sol', effort: 'max',
      sandbox_policy: { type: workspaceWrite ? 'workspace-write' : 'read-only' } } });
    fs.writeFileSync(path.join(sessionsRoot, `rollout-${id}.jsonl`), records.map(record => JSON.stringify(record)).join('\n') + '\n');
    return id;
  }
  const reference = id => issueContext({ config: conf.pool, sessionsRoot, env: { CODEX_THREAD_ID: id } }).context_ref;
  const [rootA, rootB, rootC, rootD] = [first, second, third, unauthorized].map((cwd, index) =>
    rollout(cwd, { workspaceWrite: index === 0 }));
  const [contextA, contextB, contextC, contextD] = [[first, rootA], [second, rootB], [third, rootC], [unauthorized, rootD]]
    .map(([cwd, parent], index) => reference(rollout(cwd, { parent, workspaceWrite: index === 0 })));
  const connect = () => mcp(t, file('../bridges/pool/server.mjs'), f.poolFile, { CODEX_HOME: codexProfile });
  const peer = await connect();
  const start = (context, cwd, key, more) => peer.call('start_pool_task', { context, backend:'DSH', ...task(cwd, key, more) });
  const one = await start(contextA, childDirectory, 'first-task', { title: 'First independently scoped task', permissionMode: 'workspace-write' });
  const two = await start(contextB, second, 'second-task');
  const three = await start(contextC, third, 'third-task');
  await eventually(() => f.active.size === 3);
  for (const received of [one, two, three]) assert.equal(received.binding.account_id, accountId);
  await assert.rejects(start(contextA, second, 'cross-project'), /trusted project/i);
  await assert.rejects(start(contextD, unauthorized, 'untrusted-project'), /trusted project/i);
  await assert.rejects(start(contextB, second, 'unexpected-write', { permissionMode: 'workspace-write' }), /read-only/i);
  await assert.rejects(peer.call('get_pool_task', { context: contextA, taskId: two.task_id, dsfId: two.dsf_id }), /original handle|not mapped to this root/i);
  const client = new RuntimeClient(f.configFile);
  await assert.rejects(client.call('get', { source: 'subscription', scope: rootB, session_id: rootB, context_ref: contextA },
    { taskId: two.task_id }), { code: 'DISPATCH_PATH_CALLER_DENIED' });
  const [viewA, viewB, anonymous] = await Promise.all([contextA, contextB, undefined].map(context =>
    peer.call('get_pool_status', context ? { context } : {})));
  assert.deepEqual(viewA.dsfs.map(item => item.project_directory), [first]);
  assert.deepEqual(viewB.dsfs.map(item => item.project_directory), [second]);
  assert.equal(anonymous.dsfs.length, 0);
  assert.deepEqual([viewA.accounts[0].id, viewB.accounts[0].id, anonymous.accounts[0].id], [accountId, accountId, accountId]);
  assert.equal((await peer.call('set_sol_coordinator_mode', { context: reference(rootA), mode: 'api' })).coordinator_mode, 'api');
  assert.equal((await peer.call('get_sol_coordinator_mode', { context: contextB })).coordinator_mode, 'subscription');
  assert.equal((await peer.call('set_pool_schedule', { context: contextA, scheduleMode: 3 })).schedule.mode, 3);
  assert.equal((await peer.call('get_pool_status', { context: contextB })).schedule.mode, 1);
  for (const row of f.active.values()) row.finish('completed');
  await eventually(() => dsf.runtime.snapshot().completed_count === 3);
  const solContext = issueContext({ config: loadSolConfig(solFile).contextConfig, purpose: 'sol-coordinator', sessionsRoot,
    env: { CODEX_THREAD_ID: rootA } }).context_ref;
  const solPeer = await mcp(t, file('../bridges/sol/server.mjs'), solFile, { CODEX_HOME: codexProfile });
  const request = { context: solContext, backend:'DSH', idempotencyKey: 'protected-project', goal: 'Verify the protected route',
    acceptance: 'Inspect the original result', permissionMode: 'read-only', acceptSolCharges: true };
  await assert.rejects(solPeer.call('start_sol_coordination', { ...request, cwd: second }), /trusted project/i);
  assert.equal(responses.length, 0);
  await peer.call('set_pool_schedule', { context: contextA, scheduleMode: 1 });
  const protectedTask = await solPeer.call('start_sol_coordination', { ...request, cwd: childDirectory });
  await eventually(() => f.active.size === 1);
  [...f.active.values()][0].finish('completed');
  const protectedResult = await solPeer.call('wait_sol_coordination', { context: solContext, taskId: protectedTask.task_id,
    idempotencyKey: request.idempotencyKey, waitMs: 2000 });
  assert.equal(protectedResult.status, 'completed', protectedResult.message);
  assert.equal(protectedResult.steps[0].receipt.binding.account_id, accountId);
  assert.equal(protectedResult.steps[0].receipt.dispatch_caller.evidence, 'protected_response');
  await solPeer.stop();
  await peer.stop();
});

test('central provider launch gives Claude Code the project directory and keeps AGY in the text workspace', async t => {
  const f = await configs(t);
  const textWorkspace = path.join(f.root, 'text-worker');
  const identity = { scope: randomUUID(), session_id: randomUUID(), source: 'subscription' };
  const host = { workspacePolicy: true, workspaceRoot: textWorkspace,
    taskWorkspace: () => ({ root: f.workspace, cwd: f.workspace, allowWrite: true, grant: { write: true } }),
    assertAvailableKey() {}, usesGeminiSettings: () => false,
    providers: { start: (_scope, req, _caller, options) => ({ cwd: req.cwd, ...options }) } };
  const launch = (backend, permissionMode) => DshRuntime.prototype.startProvider.call(host, identity,
    { backend, cwd: f.workspace, permissionMode }, null);
  const ordinary = launch('claude', 'workspace-write');
  assert.equal(ordinary.cwd, f.workspace);
  assert.equal(ordinary.workspaceRoot, f.workspace);
  assert.equal(ordinary.textWorkspace, undefined);
  assert.equal(typeof ordinary.checkWorkspaceGrant, 'function');
  for (const backend of ['gemini', 'antigravity-claude']) assert.equal(launch(backend, 'read-only').textWorkspace, textWorkspace);
  host.taskWorkspace = () => ({ allowWrite: false });
  assert.throws(() => launch('claude', 'workspace-write'), { code: 'PERMISSION_CHANGED' });
});

test('formal MCP persists per-root routes and tracks DSF plus both AGY providers through continuation and restart', async t => {
  const f = await configs(t);
  const bin = path.join(f.root, 'fixture-bin');
  fs.mkdirSync(bin);
  const windows = process.platform === 'win32';
  const executable = path.join(bin, windows ? 'agy.exe' : 'agy');
  if (windows) {
    const compiler = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    if (!fs.existsSync(compiler)) return t.skip('The Windows native fixture needs the .NET Framework compiler.');
    execFileSync(compiler, ['/nologo', `/out:${executable}`, '/reference:System.Web.Extensions.dll', file('./fake-agy-session.cs')], { windowsHide: true });
  } else {
    fs.copyFileSync(file('./fake-provider-cli.mjs'), executable);
    fs.chmodSync(executable, 0o755);
    fs.writeFileSync(path.join(bin, 'agy.strict'), '');
  }
  const agents = path.join(f.workspace, '.agents', 'agents');
  fs.mkdirSync(agents, { recursive: true });
  fs.mkdirSync(path.join(f.workspace, '.git'));
  const profile = 'ai-rule-worker-text.md';
  fs.copyFileSync(file(`../bridges/provider/antigravity/${profile}`), path.join(agents, profile));
  const pool = JSON.parse(fs.readFileSync(f.poolFile, 'utf8'));
  const configProvider = model => ({ executable, model, models: [model], version: '1.5.21', strictTextOnly: true, requireUsageConsent: true,
    capabilities: { readOnly: false, workspaceWrite: false, commands: false } });
  const geminiModel = 'gemini-4-neon-medium', claudeModel = 'claude-sonnet-fixture-low';
  const geminiDefault = 'gemini-4-hydrogen-low';
  pool.providers = { gemini: configProvider(geminiDefault), 'antigravity-claude': configProvider(claudeModel) };
  fs.writeFileSync(f.poolFile, JSON.stringify(pool));
  const solFile = setupManagedSol(f);
  const solConfig = loadSolConfig(solFile);
  const responses = [];
  const solBroker = simulatedSolBroker(responses);
  const config = loadRuntimeConfig(f.configFile);
  const codexHome = path.join(f.root, 'codex');
  const sessionsRoot = path.join(codexHome, 'sessions');
  fs.mkdirSync(sessionsRoot, { recursive: true });
  const rootId = randomUUID(), childId = randomUUID(), otherId = randomUUID();
  const rollout = (id, source, model, effort, cwd = f.workspace) => fs.writeFileSync(path.join(sessionsRoot, `rollout-${id}.jsonl`),
    JSON.stringify({ type: 'session_meta', payload: { id, source, cwd } }) + '\n' +
    JSON.stringify({ type: 'turn_context', payload: { model, effort } }) + '\n');
  rollout(rootId, 'cli', 'gpt-6.2-astra', 'max');
  const child = { subagent: { thread_spawn: { parent_thread_id: rootId } } };
  rollout(childId, child, 'gpt-6.2-sol', 'max');
  rollout(otherId, child, 'gpt-6.1-terra', 'max');
  const contextFor = id => issueContext({ config: config.pool, sessionsRoot, env: { CODEX_THREAD_ID: id } }).context_ref;
  const context = contextFor(childId), rootContext = contextFor(rootId), otherContext = contextFor(otherId);
  const open = () => startDaemon(config, { broker: f.broker, worker: f.worker, solBroker, sessionsRoot });
  let daemon = await open();
  t.after(() => daemon.close());
  await eventually(() => daemon.runtime.managementReady);
  const id = await account(daemon.runtime, 'isolated provider route test');
  await eventually(() => daemon.runtime.snapshot().accounts.find(item => item.id === id)?.quota_status === 'ready');
  const connect = () => mcp(t, file('../bridges/pool/server.mjs'), f.poolFile, { CODEX_HOME: codexHome });
  let peer = await connect();
  const choice = () => peer.call('get_pool_route', { context });
  const resolve = more => peer.call('resolve_layer_dispatch', { context, ...more });
  const start = (key, more) => peer.call('start_pool_task', { context, ...task(f.workspace, key, more) });
  const wait = idempotencyKey => peer.call('wait_pool_task', { context, idempotencyKey, waitMs: 3000 });
  const consent = { acceptAntigravityUsage: true, prompt: 'fixture:hold' };
  assert.equal((await choice()).backend, 'current-chat');
  assert.equal((await resolve()).executor, null);
  const readSettings = () => peer.call('get_executor_settings', { context });
  const setSettings = fields => peer.call('set_executor_settings', { context, ...fields });
  assert.equal((await readSettings()).dsh.reasoning_effort, 'max');
  await assert.rejects(peer.call('set_executor_settings', { context: otherContext, backend: 'DSH', reasoningEffort: 'low' }), /verified host caller/i);
  await setSettings({ backend: 'DSH', reasoningEffort: 'high', saveAs: '行情复核' });
  const inspect = (backend, fields = {}) => peer.call('preflight_pool_task', { context, cwd: f.workspace, backend, ...fields });
  const high = await setSettings({ backend: 'Gemini', model: 'Neon', reasoningEffort: 'high' });
  assert.equal(high.gemini_catalog_exhaustive, false);
  assert.ok(high.supported.gemini.includes('gemini-4-neon-xhigh'));
  const xhigh = await inspect('Gemini', { model: 'gemini-4-neon-xhigh', acceptAntigravityUsage: true });
  assert.equal(xhigh.configured_model, 'gemini-4-neon-xhigh');
  assert.equal(xhigh.model_availability, 'not_checked');
  assert.equal((await readSettings()).gemini.model, 'gemini-4-neon-high');
  await setSettings({ backend: 'Gemini', model: 'Neon', reasoningEffort: 'medium', saveAs: '文献复核' });
  const preview = await inspect('Gemini', { model: 'Neon', reasoningEffort: 'medium', capability: 'default', acceptAntigravityUsage: true });
  assert.equal(preview.configured_model, geminiModel);
  assert.equal(preview.task.permission_mode, 'read-only');
  assert.equal(preview.task.capability, 'text-only');
  assert.equal(preview.task_created, false);
  const sharedText = await inspect('Antigravity Claude', { permissionMode: 'workspace-write', capability: 'text-only', acceptAntigravityUsage: true });
  assert.equal(sharedText.task.permission_mode, 'read-only');
  await assert.rejects(inspect('Antigravity Claude', { reasoningEffort: 'medium', acceptAntigravityUsage: true }), /settings/);
  await assert.rejects(inspect('Gemini', { scheduleMode: 1, acceptAntigravityUsage: true }), /per-task schedule/);
  await assert.rejects(inspect('DSH', { reasoningEffort: 'medium' }), /low, high or max/i);
  const dsfPreview = await inspect('DSH');
  assert.equal(dsfPreview.scheduled_backend, 'dsh');
  assert.equal(dsfPreview.backend_source, 'explicit');
  assert.equal(dsfPreview.reasoning_effort, 'high');
  assert.equal(preview.reasoning_effort, 'medium');
  const directPreview = await inspect('DSH', { context: rootContext, dispatchVia: 'entry' });
  assert.equal(directPreview.scheduled_backend, 'dsh');
  assert.equal((await inspect(undefined, { purpose: 'writing' })).status,'host_execution');
  await assert.rejects(inspect('Antigravity Claude', { capability: 'workspace-write', acceptAntigravityUsage: true }), /limited to text-only/);
  await assert.rejects(inspect('Claude', { capability: 'text-only' }), /not enabled/);
  const dsf = await start('default-dsf', { backend:'DSH', title: '核对行情样本' });
  assert.equal(dsf.executor_settings.reasoning_effort, 'high');
  assert.equal(dsf.settings_ref, dsf.dsf_id);
  await setSettings({ backend: 'DSH', reasoningEffort: 'low' });
  await assert.rejects(setSettings({ backend: 'DSH', reasoningEffort: 'low', saveAs: '行情复核' }), /already identifies/i);
  await assert.rejects(setSettings({ backend: 'DSH', reasoningEffort: 'medium' }), /low, high or max/i);
  await eventually(() => f.active.has(dsf.task_id));

  await assert.rejects(peer.call('set_pool_route', { context: otherContext, backend: 'Gemini' }), /verified host caller/i);
  assert.equal((await peer.call('set_pool_route', { context, backend: 'Gemini' })).source, 'conversation');
  assert.equal((await resolve()).backend_source, 'conversation');
  assert.equal((await inspect(undefined, { acceptAntigravityUsage: true })).backend_source, 'conversation');
  assert.equal((await resolve({ backend: 'DSH' })).executor.backend, 'dsh');
  assert.equal((await resolve({ purpose: 'acceptance' })).executor, null);
  const explicit = await start('explicit-dsf', { backend: 'DSH' });
  assert.equal(explicit.executor_settings.reasoning_effort, 'low');
  assert.equal((await resolve({ backend: 'DSH' })).executor.reasoning_effort, 'low');
  const legacyClient = new RuntimeClient(f.configFile);
  const oldIdentity = { scope: rootId, session_id: childId, source: 'subscription', context_ref: context };
  const legacy = await legacyClient.call('submit', oldIdentity, task(f.workspace, 'legacy-stdio-dsf',{requestedBackend:'dsh'}));
  assert.equal(legacy.backend, 'dsh');
  for (const row of [explicit, legacy]) {
    await eventually(() => f.active.has(row.task_id));
    f.active.get(row.task_id).finish('completed');
  }
  await wait('explicit-dsf');
  await wait('legacy-stdio-dsf');
  assert.equal((await choice()).backend, 'gemini');
  await assert.rejects(start('no-google-consent', {}), /explicit consent/i);
  const gemini = await start('gemini-first', { ...consent, title: '整理测试结果' });

  assert.equal(gemini.executor_settings.model, geminiModel);
  await setSettings({ backend: 'Gemini', model: geminiDefault });
  const localConsole = await desktopLogin(new URL((await new RuntimeClient(f.configFile).call('console')).url));
  const { csrf, revision } = await localConsole.snapshot();
  const switchResponse = await localConsole.post('/api/command', {
    id: randomUUID(), expected_revision: revision, type: 'set-conversation-route', scope: rootId, backend: 'antigravity-claude'
  }, { cookie: localConsole.cookie, 'x-dsh-csrf': csrf });
  assert.equal(switchResponse.status, 200);
  assert.equal((await choice()).backend, 'antigravity-claude');
  assert.equal((await resolve()).executor.backend, 'antigravity-claude');
  const claude = await start('claude-first', { ...consent, title: '比较两版报告' });
  const active = await eventually(async () => {
    const view = await localConsole.snapshot();
    return view.active_count === 3 && view.provider_sessions.every(item => item.session_id) && view;
  });
  assert.deepEqual(active.backend_activity.map(row => [row.backend, row.active_count]), [['dsh', 1], ['gemini', 1], ['antigravity-claude', 1]]);
  assert.equal(active.queued_count, 0);
  assert.equal(active.capacity, null);
  assert.equal(JSON.stringify(active).includes('fixture:hold'), false);
  assert.equal(active.dsfs.find(row => row.id === dsf.dsf_id).name, '核对行情样本');
  assert.deepEqual(active.provider_sessions.map(({ name, name_source }) => [name, name_source]),
    [['整理测试结果', 'task'], ['比较两版报告', 'task']]);
  const geminiSession = active.provider_sessions.find(row => row.backend === 'gemini').session_id;
  await assert.rejects(start('gemini-busy', { backend: 'Gemini', sessionId: geminiSession, ...consent }), /outcome is unresolved/i);
  assert.equal((await start('gemini-first', { ...consent, title: '不能覆盖初次任务名' })).task_id, gemini.task_id);
  for (const model of [geminiModel, claudeModel]) fs.writeFileSync(path.join(f.workspace, `${model}.release`), '');
  f.active.get(dsf.task_id).finish('completed');
  const [doneDsf, doneGemini, doneClaude] = await Promise.all(['default-dsf', 'gemini-first', 'claude-first'].map(wait));
  assert.ok([doneDsf, doneGemini, doneClaude].every(row => row.status === 'completed'));
  assert.equal(doneGemini.session_id, geminiSession);
  assert.equal(doneClaude.returned_model, claudeModel);
  assert.equal(doneClaude.native_tool_permission, 'strict');
  assert.deepEqual(doneClaude.tool_requests, {});
  assert.equal((await localConsole.snapshot()).provider_sessions.filter(row => row.state === 'idle').length, 2);
  const renamed = await localConsole.snapshot();
  const geminiRow = renamed.provider_sessions.find(row => row.session_id === geminiSession);
  const renamedProvider = await localConsole.post('/api/command', {
    id: randomUUID(), expected_revision: renamed.revision, type: 'rename-provider-session', session_key: geminiRow.id, name: '人工命名的结果汇总'
  }, { cookie: localConsole.cookie, 'x-dsh-csrf': renamed.csrf });
  assert.equal(renamedProvider.status, 200);
  await command(daemon.runtime, 'rename-dsf', { dsf_id: dsf.dsf_id, name: '人工命名的行情记录' });

  const resumeDsf = { backend: 'DSH', dsfId: dsf.dsf_id, controllerEpoch: dsf.controller_epoch };
  await assert.rejects(start('wrong-dsf-settings', { ...resumeDsf, reasoningEffort: 'low' }), /original model/i);
  const resumedDsf = await start('resume-original-dsf', resumeDsf);
  assert.equal(resumedDsf.executor_settings.reasoning_effort, 'high');
  await eventually(() => f.active.has(resumedDsf.task_id));
  f.active.get(resumedDsf.task_id).finish('completed');
  await wait('resume-original-dsf');

  daemon.runtime.commit(next => { next.schedules.runtime = 3; });
  await peer.stop();
  await daemon.close();
  daemon = await open();
  peer = await connect();
  assert.equal((await choice()).backend, 'antigravity-claude');
  assert.equal((await choice()).provider_sessions.length, 2);
  assert.equal((await peer.call('get_pool_status', { context })).schedule.mode, 3);
  assert.equal((await peer.call('get_pool_task', { context, taskId: gemini.task_id })).session_id, geminiSession);
  assert.equal((await start('default-dsf')).task_id, dsf.task_id);
  assert.equal((await start('gemini-first', consent)).task_id, gemini.task_id);
  const continuation = prior => ({ acceptAntigravityUsage: true, sessionId: prior.session_id, prompt: 'fixture:resume' });
  assert.equal((await start('claude-next', continuation(doneClaude))).task_id === doneClaude.task_id, false);
  const claudeNext = await wait('claude-next');
  assert.equal(claudeNext.session_id, doneClaude.session_id);
  assert.equal(claudeNext.cumulative_usage.input_tokens, 15);
  await assert.rejects(start('gemini-conflict', { ...continuation(doneGemini), model: geminiDefault }), /original model/i);
  await start('gemini-next', { ...continuation(doneGemini), title: '提交第二轮任务' });
  const continuedGemini = await wait('gemini-next');
  assert.deepEqual([continuedGemini.session_id, continuedGemini.returned_model, continuedGemini.settings_ref],
    [geminiSession, geminiModel, gemini.settings_ref]);
  assert.equal((await readSettings()).gemini.model, geminiDefault);
  assert.equal((await choice()).backend, 'antigravity-claude');
  const after = await peer.call('get_pool_status', { context });
  assert.deepEqual(after.backend_activity.map(row => [row.backend, row.completed_count]), [['dsh', 4], ['gemini', 2], ['antigravity-claude', 2]]);
  assert.equal(after.provider_sessions.length, 2);
  assert.equal(after.active_count, 0);
  assert.equal(after.dsfs.find(row => row.id === dsf.dsf_id).name, '人工命名的行情记录');
  const namedGemini = after.provider_sessions.find(row => row.session_id === geminiSession);
  assert.deepEqual([namedGemini.name, namedGemini.name_source, namedGemini.tasks[0].title], ['人工命名的结果汇总', 'manual', '提交第二轮任务']);
  assert.equal(after.provider_sessions.find(row => row.backend === 'antigravity-claude').name, '比较两版报告');
  const stopId = 'fixture-sol-only';
  await peer.call('hold_dispatch_path', { context: rootContext, holdId: stopId, stopAt: 'sol' });
  assert.equal((await resolve()).executor, null);
  assert.equal((await choice()).backend, 'antigravity-claude');
  await peer.call('release_dispatch_path', { context: rootContext, holdId: stopId });
  assert.equal((await peer.call('set_pool_route', { context: rootContext, backend: 'DSH' })).backend, 'dsh');
  assert.equal((await resolve()).executor.backend, 'dsh');
  assert.equal((await start('claude-first', consent)).task_id, claude.task_id);
  const holdId = 'fixture-dsh-gemini-only';
  await peer.call('hold_dispatch_path', { context: rootContext, holdId, allowedAgents: ['dsh', 'gemini'] });
  await assert.rejects(start('blocked-claude', { ...consent, backend: 'Antigravity Claude' }), /does not allow antigravity-claude/i);
  await peer.call('release_dispatch_path', { context: rootContext, holdId });
  const solContext = issueContext({ config: solConfig.contextConfig, purpose: 'sol-coordinator', sessionsRoot,
    env: { CODEX_THREAD_ID: childId } }).context_ref;
  const protectedPeer = await mcp(t, file('../bridges/sol/server.mjs'), solFile, { CODEX_HOME: codexHome });
  assert.equal((await protectedPeer.call('get_executor_settings', { context: solContext })).dsh.reasoning_effort, 'low');
  await protectedPeer.call('set_executor_settings', { context: solContext, backend: 'DSH', settingsRef: '行情复核' });
  assert.equal((await readSettings()).dsh.reasoning_effort, 'high');
  const savedSource = await protectedPeer.call('set_sol_coordinator_mode', { context: solContext, mode: 'api' });
  assert.deepEqual([savedSource.coordinator_mode, savedSource.server_name], ['api', 'coordinator-for-this-project']);
  for (const [backend, display, sessionId] of [['antigravity-claude', 'Antigravity Claude', doneClaude.session_id], ['gemini', 'Gemini', geminiSession]]) {
    await peer.call('set_pool_route', { context: rootContext, backend: display });
    const selected = await protectedPeer.call('resolve_layer_dispatch', { context: solContext });
    assert.deepEqual([selected.source, selected.coordinator.server_name, selected.executor.backend], ['api', savedSource.server_name, backend]);
    const handoff = { context: solContext, idempotencyKey: `api-${backend}`, goal: '复核模拟结果', acceptance: 'Keep the original provider session.',
      cwd: f.workspace, sessionId, permissionMode: 'read-only', capability: 'text-only', acceptSolCharges: true };
    const charged = responses.length;
    await assert.rejects(protectedPeer.call('start_sol_coordination', handoff), /explicit consent/i);
    assert.equal(responses.length, charged);
    const done = await protectedPeer.call('run_sol_coordination', { ...handoff, acceptAntigravityUsage: true });
    assert.equal(done.status, 'completed', done.message);
    assert.equal(done.steps[0].receipt.session_id, sessionId);
    assert.equal(done.steps[0].receipt.backend, backend);
    assert.deepEqual(done.steps[0].receipt.tool_requests, {});
    assert.equal(done.steps[0].receipt.dispatch_caller.evidence, 'protected_response');
  }
  assert.equal(responses.length, 4);
  assert.equal((await peer.call('get_pool_status', { context })).schedule.mode, 3);
  await protectedPeer.stop();
  await peer.stop();
  await daemon.close();

  const textWorkspace = path.join(f.root, 'central-text');
  const textAgents = path.join(textWorkspace, '.agents', 'agents');
  fs.mkdirSync(textAgents, { recursive: true });
  fs.copyFileSync(path.join(agents, profile), path.join(textAgents, profile));
  const otherWorkspace = path.join(f.root, 'other-workspace');
  fs.mkdirSync(otherWorkspace);
  const anotherRoot = randomUUID(), anotherSol = randomUUID();
  rollout(anotherRoot, 'cli', 'gpt-6.2-astra', 'max', otherWorkspace);
  rollout(anotherSol, { subagent: { thread_spawn: { parent_thread_id: anotherRoot } } }, 'gpt-6.2-sol', 'max', otherWorkspace);
  const oldClient = { workspace_root: config.workspaceRoot, pool_config: config.poolFile };
  const central = { homeDir: codexHome, sessionsRoot, legacyClient: oldClient, protectedRoots: [textWorkspace, f.stateDir],
    readTrust: () => [f.workspace, otherWorkspace].map(dir => ({ path: dir, trusted: true })) };
  daemon = await startDaemon({ ...config, workspaceRoot: textWorkspace, central },
    { broker: f.broker, worker: f.worker, solBroker, sessionsRoot });
  peer = await connect();
  const legacyContinued = await start('legacy-provider-continuation', { ...continuation(doneGemini), coordinatorMode: 'subscription' });
  assert.equal((await wait('legacy-provider-continuation')).session_id, geminiSession);
  assert.equal(daemon.runtime.providers.records(daemon.runtime.providers.directory(rootId), rootId)
    .find(row => row.task_id === legacyContinued.task_id).worker_cwd, f.workspace);

  const otherContextRef = contextFor(anotherSol);
  const rootPath = { context: contextFor(anotherRoot) };
  const choosePath = fields => peer.call('set_dispatch_path', { ...rootPath, ...fields });
  const checkClaude = () => peer.call('preflight_pool_task', { ...rootPath, cwd: otherWorkspace,
    backend: 'Antigravity Claude', capability: 'text-only', acceptAntigravityUsage: true });
  await choosePath({ dispatchVia: 'entry' });
  assert.equal((await checkClaude()).backend, 'antigravity-claude');
  await peer.call('hold_dispatch_path', { ...rootPath, holdId: 'temporary-entry', stopAt: 'executor' });
  assert.equal((await checkClaude()).backend, 'antigravity-claude');
  await peer.call('release_dispatch_path', { ...rootPath, holdId: 'temporary-entry' });
  await peer.call('hold_dispatch_path', { ...rootPath, holdId: 'restricted-entry', allowedAgents: ['dsh', 'gemini'] });
  await assert.rejects(checkClaude(), /does not allow antigravity-claude/i);
  await peer.call('release_dispatch_path', { ...rootPath, holdId: 'restricted-entry' });
  assert.equal((await checkClaude()).backend, 'antigravity-claude');
  await choosePath({ dispatchVia: 'sol' });
  const foreign = async fields => peer.call('set_executor_settings', { context: otherContextRef, ...fields });
  const blank = await peer.call('get_executor_settings', { context: otherContextRef });
  assert.deepEqual([blank.dsh.reasoning_effort, blank.gemini.model], ['max', geminiDefault]);
  assert.equal((await foreign({ backend: 'DSH', settingsRef: dsf.dsf_id })).dsh.reasoning_effort, 'high');
  assert.equal((await foreign({ backend: 'Gemini', settingsRef: '文献复核' })).gemini.model, geminiModel);
  assert.equal((await foreign({ backend: 'Gemini', settingsRef: gemini.settings_ref })).gemini.model, geminiModel);
  await assert.rejects(peer.call('start_pool_task', { context: otherContextRef, ...task(otherWorkspace, 'foreign-session', {
    backend: 'Gemini', sessionId: geminiSession, acceptAntigravityUsage: true
  }) }), /matching prior receipt/i);
  const local = await peer.call('run_pool_task', { context: otherContextRef, ...task(otherWorkspace, 'fresh-gemini', {
    backend: 'Gemini', prompt: 'fixture:resume', acceptAntigravityUsage: true
  }) });
  assert.equal(local.returned_model, geminiModel);
  assert.notEqual(local.session_id, geminiSession);
  const newTask = await peer.call('start_pool_task', { context: otherContextRef, ...task(otherWorkspace, 'new-provider', {
    backend: 'Antigravity Claude', prompt: 'fixture:resume', title: '新项目文本任务', acceptAntigravityUsage: true
  }) });
  const done = await peer.call('wait_pool_task', { context: otherContextRef, idempotencyKey: 'new-provider', waitMs: 3000 });
  assert.equal(done.status, 'completed', done.message);
  assert.equal(done.session_id === doneClaude.session_id, false);
  const newRecord = daemon.runtime.providers.records(daemon.runtime.providers.directory(anotherRoot), anotherRoot)
    .find(row => row.task_id === newTask.task_id);
  assert.deepEqual([newRecord.cwd, newRecord.worker_cwd], [otherWorkspace, textWorkspace]);
  assert.equal((await peer.call('get_pool_status', { context: otherContextRef })).provider_sessions.find(row => row.backend === 'antigravity-claude').name, '新项目文本任务');
  assert.equal(responses.length, 4);

  await t.test('AGY receives unlisted IDs and only the native CLI can reject their availability', async () => {
    const relay = (key, model, backend = 'Gemini') => peer.call('run_pool_task', { context: otherContextRef,
      ...task(otherWorkspace, key, { backend, model, prompt: 'fixture:resume', newSession: true, acceptAntigravityUsage: true }) });
    const future = 'gemini-9-future-preview';
    const result = await relay('future-model', future);
    assert.deepEqual([result.status, result.configured_model, result.returned_model], ['completed', future, future]);
    assert.equal((await foreign({ backend: 'Gemini', settingsRef: result.settings_ref })).gemini.model, future);
    const other = await relay('future-claude', 'claude-sonnet-future-high', 'Antigravity Claude');
    assert.equal(other.returned_model, 'claude-sonnet-future-high');
    const readFailure = promise => promise.then(() => assert.fail('expected an MCP error receipt'), error => JSON.parse(error.message));
    const refused = await readFailure(relay('native-refusal', 'gemini-fixture-rejected'));
    assert.ok(refused.task_id);
    assert.equal(refused.exit_code, 2);
    assert.deepEqual([refused.status, refused.error_code, refused.configured_model],
      ['not_accepted', 'PROVIDER_MODEL_UNAVAILABLE', 'gemini-fixture-rejected']);
    const again = await readFailure(peer.call('get_pool_task', { context: otherContextRef, taskId: refused.task_id }));
    assert.equal(again.error_code, refused.error_code);
    assert.equal((await peer.call('get_executor_settings', { context: otherContextRef })).gemini.model, future);
    await foreign({ backend: 'Gemini', model: geminiModel });
  });

  await t.test('mode 4 admits once through the central MCP and console across exact calendar boundaries', async () => {
    let clock = Date.parse('2026-12-11T00:47:00Z');
    daemon.runtime.clock = () => clock;
    const panel = await desktopLogin(new URL((await legacyClient.call('console')).url));
    const apply = async (scope, mode) => {
      const { csrf, revision } = await panel.snapshot();
      const reply = await panel.post('/api/command', { id: randomUUID(), expected_revision: revision, type: 'set-schedule', scope, mode },
        { cookie: panel.cookie, 'x-dsh-csrf': csrf });
      assert.equal(reply.status, 200, await reply.text());
    };
    const status = async () => (await peer.call('get_pool_status', { context: otherContextRef })).schedule;
    const submit = (key, more = {}, method = 'start_pool_task') => peer.call(method, { context: otherContextRef,
      ...task(otherWorkspace, key, { ...(more.backend&&more.backend!=='DSH'?{}:{backend:'DSH',scheduleMode:4}), capability: 'text-only', newSession: true, ...more }) });
    const observe = key => peer.call('wait_pool_task', { context: otherContextRef, idempotencyKey: key, waitMs: 3000 });
    async function cli(input) {
      const child = spawn(process.execPath, [file('../bridges/pool/exec.mjs'), '--config', f.poolFile],
        { env: { ...process.env, CODEX_HOME: codexHome, CODEX_THREAD_ID: anotherSol }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      const closed = once(child, 'close');
      let output = '', errors = '';
      child.stdout.setEncoding('utf8').on('data', data => { output += data; });
      child.stderr.setEncoding('utf8').on('data', data => { errors += data; });
      child.stdin.end(JSON.stringify(input));
      const [code] = await closed;
      assert.equal(code, 0, errors || output);
      return JSON.parse(output);
    }
    const option = (await peer.list()).find(tool => tool.name === 'set_pool_schedule').inputSchema.properties.scheduleMode;
    assert.deepEqual(option.enum, [1, 2, 3, 4]);
    await apply('runtime', 4);
    assert.deepEqual([(await status()).mode, (await status()).inherited, (await status()).new_task_backend], [4, true, 'dsh']);
    await peer.call('set_pool_schedule', { context: otherContextRef, scheduleMode: 1 });
    assert.deepEqual([(await status()).mode, (await status()).inherited], [1, false]);
    await apply(anotherRoot, null);
    assert.equal((await status()).mode, 4);
    assert.equal((await cli({ action: 'set-schedule', scheduleMode: 4 })).schedule.inherited, false);
    assert.equal((await cli({ action: 'status' })).schedule.mode, 4);
    await apply(anotherRoot, null);
    const local=await peer.call('start_pool_task',{context:otherContextRef,...task(otherWorkspace,'ordinary-while-scheduled')});
    assert.equal(local.status,'host_execution');
    assert.equal(local.dispatched,false);
    const valley = await submit('mode4-valley', { acceptAntigravityUsage: true });
    assert.deepEqual([valley.backend, valley.schedule_at_admission.phase, valley.executor_settings.reasoning_effort], ['dsh', 'offpeak', 'high']);
    await eventually(() => f.active.has(valley.task_id));
    f.active.get(valley.task_id).finish('completed');
    assert.equal((await observe('mode4-valley')).status, 'completed');
    clock = Date.parse('2026-12-11T00:50:00Z');
    assert.equal((await status()).phase, 'prepeak');
    await assert.rejects(submit('mode4-prepeak', { acceptAntigravityUsage: true }), /calendar blocks/i);
    clock = Date.parse('2026-12-11T01:00:00Z');
    assert.deepEqual([(await status()).new_task_backend, (await status()).hard_stop_at], ['gemini', null]);
    const callsBefore = daemon.runtime.providers.records(daemon.runtime.providers.directory(anotherRoot), anotherRoot).length;
    const previewPeak = fields => peer.call('preflight_pool_task', { context: otherContextRef, cwd: otherWorkspace,
      backend: 'DSH',scheduleMode:4, capability: 'text-only', permissionMode: 'workspace-write', acceptAntigravityUsage: true, ...fields });
    const scheduled = await previewPeak();
    assert.deepEqual([scheduled.backend, scheduled.task.permission_mode, scheduled.task_created], ['gemini', 'read-only', false]);
    await assert.rejects(previewPeak({ model: 'deepseek-v4.1-flash' }), /blocks the requested OpenCode Go DSF model/);
    await assert.rejects(submit('mode4-named-dsf', { backend: 'DSH', model: 'deepseek-v4.1-flash' }), /blocks the requested OpenCode Go DSF model/);
    await assert.rejects(submit('mode4-provider-no-consent'), /authorized coordinator/i);
    await assert.rejects(submit('mode4-provider-no-tools', { capability: 'workspace-read', acceptAntigravityUsage: true }), /read-only, text-only/i);
    await assert.rejects(submit('mode4-provider-no-image', { acceptAntigravityUsage: true, acceptImageAttachments: true,
      imageAttachments: [{ relativePath: 'sample.png' }] }), /OpenCode Go executor explicitly/i);
    const anotherRootContext = contextFor(anotherRoot);
    const mode4Hold = 'mode4-dsh-only';
    await peer.call('hold_dispatch_path', { context: anotherRootContext, holdId: mode4Hold, allowedAgents: ['dsh'] });
    await assert.rejects(submit('mode4-provider-allowlist', { acceptAntigravityUsage: true }), /does not allow gemini/i);
    await peer.call('release_dispatch_path', { context: anotherRootContext, holdId: mode4Hold });
    assert.equal(daemon.runtime.providers.records(daemon.runtime.providers.directory(anotherRoot), anotherRoot).length, callsBefore);
    const availability = daemon.runtime.providers.scheduledGeminiAvailable;
    daemon.runtime.providers.scheduledGeminiAvailable = () => false;
    try {
      assert.equal((await status()).modes.find(row => row.mode === 4).selectable, false);
      await assert.rejects(submit('mode4-unavailable-provider', { acceptAntigravityUsage: true }), /(?:configured|available) Gemini strict text profile/i);
    } finally { daemon.runtime.providers.scheduledGeminiAvailable = availability; }
    const automatic = { acceptAntigravityUsage: true, prompt: 'fixture:resume', permissionMode: 'workspace-write' };
    const peak = await submit('mode4-explicit-dsh', { ...automatic, backend: 'DSH' }, 'run_pool_task');
    const implicit = await submit('mode4-implicit', automatic, 'run_pool_task');
    for (const receipt of [peak, implicit]) {
      assert.deepEqual([receipt.status, receipt.backend, receipt.schedule_at_admission.phase, receipt.returned_model],
        ['completed', 'gemini', 'peak', geminiModel]);
      assert.deepEqual(receipt.tool_requests, {});
    }
    assert.equal((await submit('mode4-valley', { acceptAntigravityUsage: true })).task_id, valley.task_id);
    const pinned = await submit('mode4-pinned-claude', { ...automatic, backend: 'Antigravity Claude' }, 'run_pool_task');
    assert.equal(pinned.backend, 'antigravity-claude');
    assert.equal(pinned.schedule_at_admission, undefined);
    const held = { ...automatic, prompt: 'fixture:hold' };
    const running = await submit('mode4-running-across-boundary', held);
    assert.equal(running.backend, 'gemini');
    const continuation = await peer.call('start_pool_task', { context, ...task(f.workspace, 'mode4-old-dsf-continues', {
      backend: 'DSH', dsfId: dsf.dsf_id, controllerEpoch: dsf.controller_epoch
    }) });
    assert.equal(continuation.dsf_id, dsf.dsf_id);
    await eventually(() => f.active.has(continuation.task_id));
    f.active.get(continuation.task_id).finish('completed');
    clock = Date.parse('2026-12-11T04:00:00Z');
    assert.equal((await status()).phase, 'offpeak');
    assert.equal((await submit('mode4-running-across-boundary', held)).task_id, running.task_id);
    fs.writeFileSync(path.join(textWorkspace, `${geminiModel}.release`), '');
    assert.equal((await observe('mode4-running-across-boundary')).status, 'completed');
    assert.equal((await submit('mode4-explicit-dsh', { ...automatic, backend: 'DSH' })).task_id, peak.task_id);
    assert.equal((await submit('mode4-implicit', automatic)).task_id, implicit.task_id);

    await peer.stop();
    await daemon.close();
    daemon = await startDaemon({ ...config, workspaceRoot: textWorkspace, central }, { broker: f.broker, worker: f.worker, solBroker, sessionsRoot });
    daemon.runtime.clock = () => clock;
    peer = await connect();
    assert.equal((await status()).mode, 4);
    assert.equal((await submit('mode4-explicit-dsh', { ...automatic, backend: 'DSH' })).task_id, peak.task_id);
    const weekend = Date.parse('2026-12-12T02:00:00Z');
    clock = weekend;
    assert.equal((await status()).new_task_backend, 'dsh');
    clock = Date.parse('2026-12-11T06:00:00Z');
    assert.equal((await status()).new_task_backend, 'gemini');
    clock = Date.parse('2026-12-11T10:00:00Z');
    assert.equal((await status()).new_task_backend, 'dsh');

    const protectedMode4 = await mcp(t, file('../bridges/sol/server.mjs'), solFile, { CODEX_HOME: codexHome });
    await peer.call('set_pool_route', { context: rootContext, backend: 'DSH' });
    const set = (await protectedMode4.list()).find(tool => tool.name === 'set_sol_schedule').inputSchema.properties.scheduleMode;
    assert.deepEqual(set.enum, [1, 2, 3, 4]);
    await protectedMode4.call('set_sol_schedule', { context: solContext, scheduleMode: 4 });
    clock = Date.parse('2026-12-11T01:00:00Z');
    assert.equal((await protectedMode4.call('get_sol_schedule', { context: solContext })).new_task_backend, 'gemini');
    const work = { context: solContext, backend: 'DSH', scheduleMode:4, idempotencyKey: 'api-mode4-peak', goal: 'Read supplied text',
      acceptance: 'Confirm the original protected child receipt', cwd: f.workspace, permissionMode: 'read-only', capability: 'text-only', acceptSolCharges: true };
    const count = responses.length;
    await assert.rejects(protectedMode4.call('start_sol_coordination', work), /authorized coordinator/i);
    assert.equal(responses.length, count);
    const completed = await protectedMode4.call('run_sol_coordination', { ...work, acceptAntigravityUsage: true });
    assert.equal(completed.status, 'completed', completed.message);
    assert.deepEqual([completed.executor_backend, completed.steps[0].receipt.backend, completed.steps[0].receipt.schedule_at_admission.mode],
      ['gemini', 'gemini', 4]);
    assert.equal(completed.steps[0].receipt.dispatch_caller.evidence, 'protected_response');
    assert.equal(responses.length, count + 2);
    await protectedMode4.stop();
  });
  await peer.stop();
});

test('real loopback management and restarted MCP client observe the same running task', async t => {
  const f = await configs(t);
  const d = await startDaemon(f.config, { broker: f.broker, worker: f.worker, sessionsRoot: path.join(f.root, 'codex', 'sessions') });
  t.after(() => d.close());
  const client = new RuntimeClient(f.configFile);
  assert.equal((await client.ensure()).pid, process.pid);
  const ticket = new URL((await client.call('console')).url).hash.slice('#ticket='.length);
  const base = d.origin;
  assert.equal((await fetch(`${base}/api/snapshot`)).status, 401);
  const json = 'application/json';
  const post = (endpoint, body, headers) => fetch(`${base}${endpoint}`, { method: 'POST', headers: { 'content-type': json, ...headers }, body: JSON.stringify(body) });
  assert.equal((await post('/api/session', { ticket }, { origin: 'https://example.invalid' })).status, 403);
  const login = await post('/api/session', { ticket }, { origin: base });
  assert.equal(login.status, 200);
  assert.match(login.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await post('/api/session', { ticket }, { origin: base })).status, 401);
  const snapshot = async () => (await fetch(`${base}/api/snapshot`, { headers: { cookie } })).json();
  const init = await eventually(async () => { const state = await snapshot(); return state.capabilities.account_management && state; });
  const create = { type: 'save-account', id: randomUUID(), expected_revision: init.revision, name: 'protected', extra_usage_disabled: true, api_key: fakeSecret };
  assert.equal((await post('/api/command', create, { origin: base, cookie })).status, 403);
  const saved = await post('/api/command', create, { origin: base, cookie, 'x-dsh-csrf': init.csrf });
  assert.equal(saved.status, 200);
  assert.equal((await saved.text()).includes(fakeSecret), false);
  assert.equal(f.calls.length, 0);
  await eventually(async () => (await snapshot()).accounts[0]?.quota_status === 'ready');
  const codexHome = path.join(f.root, 'codex');
  const sessions = path.join(codexHome, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const rootId = randomUUID(), childId = randomUUID();
  const rollout = (id, payload) => fs.writeFileSync(path.join(sessions, `rollout-${id}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id, ...payload } }) + '\n');
  rollout(rootId, { source: 'vscode', originator: 'codex_vscode' });
  rollout(childId, { source: { subagent: { thread_spawn: { parent_thread_id: rootId } } } });
  const ctx = issueContext({ config: f.config.pool, sessionsRoot: sessions, env: { CODEX_THREAD_ID: childId } }).context_ref;
  const peer = await mcp(t, file('../bridges/pool/server.mjs'), f.poolFile, { CODEX_HOME: codexHome });
  const started = await peer.call('start_pool_task', { context: ctx, backend:'DSH', ...task(f.workspace, 'attach') });
  await eventually(() => f.active.has(started.task_id));
  const waiting = new Promise(resolve => {
    const wait = d.runtime.wait.bind(d.runtime);
    d.runtime.wait = (identity, query, waitMs, signal) => {
      resolve(signal);
      return wait(identity, query, waitMs, signal);
    };
  });
  const detached = peer.call('wait_pool_task', { context: ctx, taskId: started.task_id, waitMs: 30000 }).catch(error => error);
  const waitSignal = await waiting;
  assert.deepEqual(await peer.stop(), { code: 0, signal: null, stderr: '' });
  const interrupted = await detached;
  assert.ok(interrupted instanceof Error);
  assert.match(interrupted.message, /MCP fixture closed|aborted/i);
  await eventually(() => waitSignal.aborted);
  const attach = await mcp(t, file('../bridges/pool/server.mjs'), f.poolFile, { CODEX_HOME: codexHome });
  assert.equal((await attach.call('get_pool_task', { context: ctx, taskId: started.task_id })).status, 'running');
  const events = await fetch(`${base}/api/events`, { headers: { cookie } });
  const reader = events.body.getReader();
  assert.match(Buffer.from((await reader.read()).value).toString(), /event: snapshot/);
  await reader.cancel();
  f.active.get(started.task_id).finish('completed');
  assert.equal((await attach.call('wait_pool_task', { context: ctx, taskId: started.task_id, waitMs: 3000 })).status, 'completed');
  await attach.stop();
});

test('a native Sol hold survives MCP reconnect, blocks root-pool and raw RPC dispatch, and leaves prior work observable', async t => {
  const f = await configs(t);
  const calls = [], records = new Map();
  const providerTasks = {
    start(scope, request, caller) {
      calls.push({ scope, ...request });
      const receipt = { status: 'completed', backend: request.backend, task_id: randomUUID(), session_id: randomUUID(), answer: 'fixture', dispatch_caller: caller };
      records.set(receipt.task_id, receipt);
      return receipt;
    },
    get(_scope, query) {
      const receipt = records.get(query.taskId);
      if (!receipt) throw Object.assign(Error('Provider fixture not found'), { code: 'PROVIDER_TASK_NOT_FOUND' });
      return receipt;
    },
    async close() {}
  };
  const daemon = await startDaemon(f.config, { broker: f.broker, worker: f.worker, providerTasks, sessionsRoot: path.join(f.root, 'codex', 'sessions') });
  t.after(() => daemon.close());
  const codexHome = path.join(f.root, 'codex');
  const sessions = path.join(codexHome, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const rootId = randomUUID(), childId = randomUUID();
  for (const [id, source] of [[rootId, 'cli'], [childId, { subagent: { thread_spawn: { parent_thread_id: rootId } } }]]) {
    fs.writeFileSync(path.join(sessions, `rollout-${id}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id, source } }) + '\n');
  }
  const context = thread => issueContext({ config: f.config.pool, sessionsRoot: sessions, env: { CODEX_THREAD_ID: thread } }).context_ref;
  const rootContext = context(rootId), childContext = context(childId);
  const connect = () => mcp(t, file('../bridges/pool/server.mjs'), f.poolFile, { CODEX_HOME: codexHome });
  const first = await connect();
  const direct = await first.call('run_pool_task', { context: rootContext, ...task(f.workspace, 'direct-gemini'), backend: 'Gemini', dispatchVia: 'entry' });
  assert.equal(direct.backend, 'gemini');
  assert.equal(calls[0].dispatchPath.dispatchVia, 'entry');
  for (const [backend, id] of [['Gemini', 'gemini'], ['Claude', 'claude']]) {
    const delegated = await first.call('run_pool_task', { context: childContext, ...task(f.workspace, `sol-${id}`), backend });
    assert.equal(delegated.backend, id);
  }
  await first.call('hold_dispatch_path', { context: rootContext, holdId: 'astra-sol-one-task', entryStructure: 'astra', stopAt: 'sol' });
  await first.stop();
  const resumed = await connect();
  assert.equal((await resumed.call('get_dispatch_path', { context: childContext })).path_source, 'one_task_hold');
  for (const backend of ['DSH', 'Gemini', 'Claude', 'Terra']) {
    await assert.rejects(resumed.call('start_pool_task', { context: childContext, ...task(f.workspace, 'denied'), backend }), /selected call path|terminates at sol|supported backend/);
  }
  await assert.rejects(resumed.call('start_pool_task', { context: childContext, ...task(f.workspace, 'override'), stopAt: 'executor' }), /Only the verified root/);
  await assert.rejects(resumed.call('release_dispatch_path', { context: childContext, holdId: 'astra-sol-one-task' }), /verified root/);
  const client = new RuntimeClient(f.configFile);
  const identity = { scope: rootId, session_id: childId, source: 'subscription', context_ref: childContext };
  await assert.rejects(client.call('submit', identity, task(f.workspace, 'raw-dsh',{requestedBackend:'dsh'})), { code: 'DISPATCH_PATH_AGENT_DENIED' });
  await assert.rejects(client.call('provider', identity, { action: 'start', input: { ...task(f.workspace, 'raw-provider'), backend: 'claude' } }), { code: 'DISPATCH_PATH_AGENT_DENIED' });
  assert.equal(calls.length, 3);
  assert.equal(f.active.size, 0);
  assert.equal((await resumed.call('get_pool_task', { context: childContext, taskId: direct.task_id })).task_id, direct.task_id);
  assert.equal((await resumed.call('release_dispatch_path', { context: rootContext, holdId: 'astra-sol-one-task' })).dispatch_path.stopAt, 'astra');
  await resumed.call('set_dispatch_path', { context: rootContext, stopAt: 'sol' });
  assert.equal((await resumed.call('get_dispatch_path', { context: childContext })).path_source, 'session');
  await assert.rejects(resumed.call('start_pool_task', { context: childContext, ...task(f.workspace, 'denied-continuation', { sessionId: direct.session_id }), backend: 'Gemini' }), /selected call path/);
  assert.equal((await resumed.call('start_pool_task', { context: rootContext, ...task(f.workspace, 'one-task-override'),
    backend: 'Claude', stopAt: 'executor', dispatchVia: 'entry' })).status, 'completed');
  assert.equal((await resumed.call('get_dispatch_path', { context: rootContext })).dispatch_path.stopAt, 'sol');
  await resumed.stop();
});

test('managed admission verifies the host caller and labels the legacy child route accurately', async t => {
  const f = await configs(t);
  const profile = path.join(f.root, 'codex');
  const sessionsRoot = path.join(profile, 'sessions');
  fs.mkdirSync(sessionsRoot, { recursive: true });
  const rootId = randomUUID();
  const rollout = (parent, model, effort, id = randomUUID()) => {
    const source = parent ? { subagent: { thread_spawn: { parent_thread_id: parent, agent_role: 'sol' } } } : 'cli';
    const records = [{ type: 'session_meta', payload: { id, source } }];
    if (model) records.push({ type: 'turn_context', payload: { model, effort } });
    fs.writeFileSync(path.join(sessionsRoot, `rollout-${id}.jsonl`), records.map(row => JSON.stringify(row)).join('\n') + '\n');
    const context = issueContext({ config: f.config.pool, sessionsRoot, env: { CODEX_THREAD_ID: id } }).context_ref;
    return { context, identity: { scope: parent ?? id, session_id: id, source: 'subscription', context_ref: context } };
  };
  const root = rollout(null, 'gpt-6.2-astra', 'max', rootId);
  const sol = rollout(rootId, 'gpt-6.2-sol', 'max');
  const other = rollout(rootId, 'gpt-6.1-terra', 'max');
  const nonMax = rollout(rootId, 'gpt-6.2-sol', 'high');
  const legacy = rollout(rootId);
  const topSol = rollout(null, 'gpt-6.2-sol', 'max');
  const topUnknown = rollout(null);
  const d = await startDaemon(f.config, { broker: f.broker, worker: f.worker, sessionsRoot });
  t.after(() => d.close());
  const peer = await mcp(t, file('../bridges/pool/server.mjs'), f.poolFile, { CODEX_HOME: profile });
  const start = (caller, key, extras = {}) => peer.call('start_pool_task', { context: caller.context,backend:'DSH', ...task(f.workspace, key), ...extras });
  await assert.rejects(start(root, 'astra-on-sol-path',{dispatchVia:'sol'}), /caller cannot dispatch/);
  await assert.rejects(start(other, 'different-model-with-sol-label'), /caller cannot dispatch/);
  await assert.rejects(start(nonMax, 'insufficient-effort'), /caller cannot dispatch/);
  await assert.rejects(start(topUnknown, 'top-without-model', { entryStructure: 'sol' }), /caller cannot dispatch/);
  await assert.rejects(start(legacy, 'self-asserted-role', { role: 'sol' }), /known task role|ROLE_INVALID/);
  const client = new RuntimeClient(f.configFile);
  await assert.rejects(client.call('submit', { ...root.identity, role: 'sol' }, task(f.workspace, 'raw-wrong-caller',{requestedBackend:'dsh',dispatchVia:'sol'})), { code: 'DISPATCH_PATH_CALLER_DENIED' });
  await assert.rejects(client.call('submit', { ...topSol.identity, context_ref: undefined, role: 'sol' },
    task(f.workspace, 'raw-unattached', { entryStructure: 'sol' })), { code: 'DISPATCH_PATH_CALLER_DENIED' });
  assert.equal(Object.keys(d.runtime.state.tasks).length, 0);

  const direct = await start(root, 'authorized-astra', { backend: 'DSH', dispatchVia: 'entry' });
  assert.deepEqual([direct.dispatch_caller.role, direct.dispatch_caller.route], ['astra', 'authorized_root_dispatch']);
  const coordinated = await start(sol, 'verified-child');
  assert.deepEqual([coordinated.dispatch_caller.role, coordinated.dispatch_caller.route], ['sol', 'verified_sol_child']);
  const compatible = await start(legacy, 'legacy-chain');
  assert.deepEqual([compatible.dispatch_caller.role, compatible.dispatch_caller.route], ['unverified', 'authorized_legacy_child']);
  const directSol = await start(topSol, 'verified-top', { entryStructure: 'sol' });
  assert.deepEqual([directSol.dispatch_caller.role, directSol.dispatch_caller.route], ['sol', 'verified_sol_root']);
  const saved = await peer.call('get_pool_task', { context: sol.context, taskId: coordinated.task_id });
  assert.deepEqual(saved.dispatch_caller, coordinated.dispatch_caller);

  // The same live MCP client, daemon and context reference must see the new turn.
  const thread = topSol.identity.session_id;
  const continued = path.join(sessionsRoot, `rollout-${thread}_${randomUUID()}.jsonl`);
  fs.writeFileSync(continued, JSON.stringify({ type: 'session_meta', payload: { id: thread, source: 'cli',
    history_base: { thread_id: thread, end_ordinal_exclusive: 3 } } }) + '\n');
  const addTurn = (model, effort) => fs.appendFileSync(continued, JSON.stringify({ ordinal: 5, type: 'turn_context', payload: { model, effort } }) + '\n');
  addTurn('gpt-6.3-astra', 'xhigh');
  const { DatabaseSync } = await import('node:sqlite');
  const index = new DatabaseSync(path.join(profile, 'state_5.sqlite'));
  try {
    index.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)');
    index.prepare('INSERT INTO threads VALUES (?, ?)').run(thread, continued);
  } finally { index.close(); }
  const updated = await start(topSol, 'continued-astra', { entryStructure: 'astra', dispatchVia: 'entry' });
  assert.equal(updated.dispatch_caller.role, 'astra');
  assert.equal(updated.dispatch_caller.model, 'gpt-6.3-astra');
  await assert.rejects(start(topSol, 'continued-wrong-sol', { entryStructure: 'sol' }), /caller cannot dispatch/);
  const original = await peer.call('get_pool_task', { context: topSol.context, taskId: directSol.task_id });
  assert.deepEqual(original.dispatch_caller, directSol.dispatch_caller);
  addTurn('gpt-6.2-sol', 'max');
  const returned = await start(topSol, 'continued-again-sol', { entryStructure: 'sol' });
  assert.equal(returned.dispatch_caller.route, 'verified_sol_root');
  await peer.stop();
});

test('schedule mutations freeze admitted modes and migrations import safe history once', async t => {
  const f = await configs(t);
  const root = randomUUID(), oldTask = randomUUID(), legacy = path.join(f.poolRoot, 'roots', poolRootKey(root));
  const receiptDir = path.join(legacy, 'dsh', oldTask);
  fs.mkdirSync(receiptDir, { recursive: true });
  fs.writeFileSync(path.join(f.poolRoot, 'bindings.json'), JSON.stringify({ schema: 3, roots: {}, schedule_choices: { [root]: 3 } }));
  fs.writeFileSync(path.join(receiptDir, 'RUN_RECEIPT.json'), JSON.stringify({ task_id: oldTask, status: 'completed', permission_mode: 'read-only',
    cwd: f.workspace, answer: 'retained checkpoint', session_id: randomUUID(), started_at: '2026-11-20T10:00:00Z', finished_at: '2026-11-20T10:01:00Z' }));
  let now = Date.parse('2026-11-30T11:00:00Z');
  const runtime = new DshRuntime({ store: new RuntimeStore(f.stateDir), ...f, workspaceRoot: f.workspace, calendar: loadSchedule(calendarFile), clock: () => now });
  t.after(() => runtime.close());
  attachLegacyImporter(runtime, f.config, f.legacyPaths);
  const plan = scanLegacy(f.config, f.legacyPaths);
  assert.equal(plan.dsfs.length, 1);
  assert.equal(runtime.importLegacy({ action: 'apply', expected: plan.fingerprint }).imported, true);
  assert.equal(runtime.importLegacy({ action: 'apply', expected: plan.fingerprint }).repeated, true);
  assert.equal(runtime.importLegacy({ action: 'verify' }).verified, true);
  assert.equal(runtime.schedule(root).mode, 3);
  assert.equal(runtime.schedule(root).ready, true);
  assert.equal(runtime.schedule(root).modes[2].fallback_ready, false);
  const legacyDsf = runtime.snapshot().dsfs[0];
  assert.equal(runtime.snapshot().accounts[0].name, 'legacy-default');
  assert.equal(legacyDsf.binding.version, null);
  assert.equal(runtime.get(actor(root), { taskId: oldTask }).receipt.answer, 'retained checkpoint');
  const dispatch = runtime.submit(actor(), task(f.workspace, 'queued-before-change'));
  runtime.routes.workbuddy = true;
  await command(runtime, 'set-schedule', { scope: 'runtime', mode: 2 });
  assert.equal(runtime.schedule().mode, 2);
  assert.equal(runtime.state.tasks[dispatch.task_id].schedule_mode, 1);
  assert.equal(runtime.state.tasks[dispatch.task_id].backend, 'dsh');
  now = Date.parse('2026-11-30T02:00:00Z');
  const peak = runtime.submit(actor(), task(f.workspace, 'accepted-at-peak'));
  assert.equal(peak.backend, 'workbuddy-dsf');
  assert.equal(runtime.state.tasks[dispatch.task_id].backend, 'dsh');
  assert.equal(f.calls.length, 0);
  fs.writeFileSync(path.join(legacy, 'dsh', 'active.lock'), '{}');
  const blocked = runtime.importLegacy({ action: 'plan' });
  assert.equal(blocked.ready, false);
  assert.throws(() => runtime.importLegacy({ action: 'apply', expected: blocked.fingerprint }), { code: 'LEGACY_MIGRATION_BLOCKED' });
});

test('migration selects standard instances while retaining the selected workspaces and original session', async t => {
  const f = await configs(t);
  const { legacyBase, oldHome } = f.legacyPaths;
  const inherited = JSON.parse(fs.readFileSync(f.configFile, 'utf8'));
  const updateConfig = legacy_instances => {
    fs.writeFileSync(f.configFile, JSON.stringify({ ...inherited, legacy_instances }));
    return loadRuntimeConfig(f.configFile);
  };
  const other = fs.mkdirSync(path.join(f.root, 'another-project'), { recursive: true });
  const sessionId = randomUUID(), selectedTask = randomUUID();
  const stash = (instance, cwd, taskId, session) => {
    const dir = path.join(legacyBase, 'dsh-instances', instance, taskId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'RUN_RECEIPT.json'), JSON.stringify({ task_id: taskId, session_id: session, cwd,
      status: 'completed', permission_mode: 'read-only', answer: 'isolated historical receipt' }));
  };
  stash('current-project', f.workspace, selectedTask, sessionId);
  stash('another-project', other, randomUUID(), randomUUID());
  assert.deepEqual(scanLegacy(f.config, f.legacyPaths).blockers, ['legacy-workspace-outside-approved-domain']);
  assert.throws(() => updateConfig(['current-project', 'current-project']), /distinct standard DSH instance/);
  assert.throws(() => updateConfig(['../other-project']), /DSH instance name/);
  const config = updateConfig(['current-project']);
  const isolated = scanLegacy(config, f.legacyPaths);
  assert.deepEqual(isolated.blockers, []);
  assert.deepEqual(isolated.tasks.map(row => row.id), [selectedTask]);
  const sessions = path.join(oldHome, 'sessions', 'project', `session-${sessionId}`);
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, 'session.jsonl'), '{}\n');
  const runtime = new DshRuntime({ store: new RuntimeStore(f.stateDir), ...f, workspaceRoot: f.workspace });
  t.after(() => runtime.close());
  attachLegacyImporter(runtime, config, f.legacyPaths);
  assert.deepEqual(runtime.importLegacy({ action: 'plan' }).legacy_instances, ['current-project']);
  assert.equal(runtime.importLegacy({ action: 'apply', expected: isolated.fingerprint }).imported, true);
  assert.equal(runtime.importLegacy({ action: 'verify' }).verified, true);
  assert.equal(runtime.state.dsfs[isolated.dsfs[0].id].harness_session_id, sessionId);
  assert.equal(scanLegacy(updateConfig([]), f.legacyPaths).tasks.length, 0);
  fs.writeFileSync(path.join(legacyBase, 'dsh-instances', 'current-project', 'active.lock'), '{}');
  assert.deepEqual(scanLegacy(config, f.legacyPaths).blockers, ['legacy-worker-lock']);
  assert.equal(runtime.importLegacy({ action: 'verify' }).verified, false);
});

test('console and project MCP share the verified Sol source and preserve original work across switching and reconnect', async t => {
  const f = await configs(t);
  const solFile = setupManagedSol(f);
  const model = 'gpt-6.2-sol';
  const responses = [];
  let brokerReady = true;
  const solBroker = simulatedSolBroker(responses, () => brokerReady);
  const config = loadRuntimeConfig(f.configFile);
  const codexHome = path.join(f.root, 'codex');
  const sessions = path.join(codexHome, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const open = () => startDaemon(config, { broker: f.broker, worker: f.worker, solBroker, sessionsRoot: sessions });
  let d = await open();
  t.after(() => d.close());
  await eventually(() => d.runtime.managementReady);
  await account(d.runtime, 'primary');
  await eventually(() => d.runtime.snapshot().accounts[0]?.quota_status === 'ready');
  const scope = randomUUID(), child = randomUUID();
  fs.writeFileSync(path.join(sessions, `rollout-${scope}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: scope, source: 'vscode' } }) + '\n');
  fs.writeFileSync(path.join(sessions, `rollout-${child}.jsonl`), [
    { type: 'session_meta', payload: { id: child, source: { subagent: { thread_spawn: { parent_thread_id: scope } } } } },
    { type: 'turn_context', payload: { model, effort: 'max' } }
  ].map(record => JSON.stringify(record)).join('\n') + '\n');
  const context = issueContext({ config: loadSolConfig(solFile).contextConfig, purpose: 'sol-coordinator', sessionsRoot: sessions,
    env: { CODEX_THREAD_ID: child } }).context_ref;
  const poolContext = issueContext({ config: config.pool, sessionsRoot: sessions, env: { CODEX_THREAD_ID: child } }).context_ref;
  const connectSol = () => mcp(t, file('../bridges/sol/server.mjs'), solFile, { CODEX_HOME: codexHome });
  const peer = await connectSol();
  const pool = await mcp(t, file('../bridges/pool/server.mjs'), f.poolFile, { CODEX_HOME: codexHome });
  const mode = () => peer.call('get_sol_coordinator_mode', { context });
  const native = (idempotencyKey, extra) => pool.call('start_pool_task', { context: poolContext, backend:'DSH', ...task(f.workspace, idempotencyKey, extra) });
  const handoff = { context, backend:'DSH', idempotencyKey: 'coord', goal: '核对 API 执行回执', title: '核对执行回执',
    acceptance: 'Read the original receipt', cwd: f.workspace, permissionMode: 'read-only' };
  assert.deepEqual([(await mode()).coordinator_mode, (await mode()).ready], ['subscription', true]);
  assert.equal((await peer.call('start_sol_coordination', handoff)).status, 'not_dispatched');
  const nativeTask = await native('native-first');
  await eventually(() => f.active.has(nativeTask.task_id));
  assert.equal(nativeTask.coordinator_mode, 'subscription');
  const client = new RuntimeClient(f.configFile);
  const consoleSession = await desktopLogin(new URL((await client.call('console')).url));
  const before = await consoleSession.snapshot();
  assert.equal(before.sol_coordinator.ready, true);
  const changed = await consoleSession.post('/api/command', { id: randomUUID(), expected_revision: before.revision,
    type: 'set-sol-coordinator-mode', scope, mode: 'api' }, { cookie: consoleSession.cookie, 'x-dsh-csrf': before.csrf });
  assert.equal(changed.status, 200);
  assert.equal((await mode()).coordinator_mode, 'api');
  const explicitDsh = await pool.call('resolve_layer_dispatch', { context: poolContext, backend: 'DSH' });
  assert.deepEqual([explicitDsh.source, explicitDsh.coordinator.server_name, explicitDsh.executor.backend],
    ['api', 'coordinator-for-this-project', 'dsh']);
  assert.equal((await peer.call('resolve_layer_dispatch', { context,backend:'DSH' })).executor.backend, 'dsh');
  assert.equal((await native('native-first')).task_id, nativeTask.task_id);
  await assert.rejects(native('new-native'), /selected protected API Sol/i);
  const legacyIdentity = { scope, session_id: child, source: 'subscription', context_ref: poolContext };
  await assert.rejects(client.call('submit', legacyIdentity, task(f.workspace, 'legacy-new',{requestedBackend:'dsh'})), { code: 'SOL_API_SELECTED' });
  assert.equal((await pool.call('resolve_layer_dispatch', { context: poolContext, backend: 'DSH', coordinatorMode: 'subscription' })).source, 'subscription');
  const once = await native('explicit-subscription', { coordinatorMode: 'subscription' });
  await eventually(() => f.active.has(once.task_id));
  assert.equal(once.coordinator_mode, 'subscription');
  f.active.get(once.task_id).finish('completed');
  assert.equal((await mode()).coordinator_mode, 'api');
  await assert.rejects(peer.call('start_sol_coordination', { ...handoff, idempotencyKey: 'native-first', acceptSolCharges: true }), /original executor receipt/i);
  assert.equal((await peer.call('start_sol_coordination', handoff)).error_code, 'SOL_BILLING_CONSENT_REQUIRED');
  brokerReady = false;
  assert.equal((await mode()).ready, false);
  assert.equal((await peer.call('start_sol_coordination', { ...handoff, acceptSolCharges: true })).error_code, 'SOL_BROKER_NOT_READY');
  assert.equal(responses.length, 0);
  brokerReady = true;
  f.active.get(nativeTask.task_id).finish('completed');
  await peer.call('set_executor_settings', { context, backend: 'DSH', reasoningEffort: 'high' });
  const first = await peer.call('start_sol_coordination', { ...handoff, acceptSolCharges: true });
  assert.equal(first.status, 'running');
  await peer.call('set_executor_settings', { context, backend: 'DSH', reasoningEffort: 'low' });
  await eventually(() => f.active.size === 1);
  const current = d.runtime.snapshot().dsfs.find(row => row.controller.source === 'api');
  assert.equal(current.name, '核对执行回执');
  assert.equal(current.controller.source, 'api');
  assert.equal(current.controller.session_id, child);
  assert.equal((await pool.call('set_sol_coordinator_mode', { context: poolContext, mode: 'subscription' })).coordinator_mode, 'subscription');
  assert.equal((await mode()).coordinator_mode, 'subscription');
  await assert.rejects(native('coord'), /original protected Sol receipt/i);
  await peer.stop();
  assert.equal(d.runtime.snapshot().active_count, 1);
  [...f.active.values()][0].finish('completed');
  const attached = await connectSol();
  const result = await attached.call('wait_sol_coordination', { context, idempotencyKey: 'coord', taskId: first.task_id, waitMs: 3000 });
  assert.equal(result.status, 'completed', result.message);
  assert.equal(result.steps[0].receipt.dsf_id, current.id);
  assert.equal(result.steps[0].receipt.executor_settings.reasoning_effort, 'high');
  assert.equal(result.steps[0].receipt.requested_route.reasoningEffort, 'high');
  assert.equal(result.steps[0].receipt.dispatch_caller.role, 'sol');
  assert.equal(result.steps[0].receipt.dispatch_caller.route, 'protected_api_coordination');
  assert.equal(result.steps[0].executed_via.service, 'dsh-runtime');
  assert.equal(responses.length, 2);
  const replay = await attached.call('start_sol_coordination', handoff);
  assert.deepEqual([replay.task_id, replay.coordinator_mode, replay.replayed], [first.task_id, 'api', true]);
  assert.equal((await native('native-first')).coordinator_mode, 'subscription');
  assert.equal((await attached.call('set_sol_coordinator_mode', { context, mode: 'api' })).coordinator_mode, 'api');
  await d.close();
  d = await open();
  assert.equal((await attached.call('get_sol_coordinator_mode', { context })).coordinator_mode, 'api');
  assert.equal((await attached.call('get_sol_coordination', { context, idempotencyKey: 'coord', taskId: first.task_id })).status, 'completed');
  assert.equal(d.runtime.snapshot().schedules[0].mode, 1);
  assert.equal(d.runtime.snapshot().active_count, 0);
  assert.equal(responses.length, 2);
  await pool.stop();
  await attached.stop();
});

test('managed headless launch passes only a local capability and logs a stream usage envelope', { skip: process.platform === 'win32' }, async t => {
  const f = await configs(t);
  const harness = path.join(f.root, 'fixture-dsh.mjs');
  fs.writeFileSync(harness, `
import assert from 'node:assert/strict';
import fs from 'node:fs';
const args = process.argv.slice(2);
assert.ok(args.includes('--patch'));
assert.ok(process.env.DSH_HOME);
if (args.includes('--version')) { console.log('fixture'); process.exit(0); }
if (args.includes('--help')) { console.log('--json --permission-mode --approval-policy'); process.exit(0); }
if (args.includes('--dump-config')) { console.log('- id: agent-default-model\\n  config:\\n    provider: opencode-go\\n    model: deepseek-v4.1-flash\\n    reasoningEffort: max'); process.exit(0); }
assert.equal(Object.values(process.env).join(' ').includes(${JSON.stringify(fakeSecret)}), false);
fs.readFileSync(0, 'utf8');
console.log(JSON.stringify({type:'session',sessionId:'owned-fixture-session'}));
const authorization = 'Bearer ' + process.env.AI_RULE_DSH_PROXY_CAPABILITY;
const url = new URL(process.env.AI_RULE_DSH_PROXY_URL);
assert.equal((await fetch(url.origin + '/api/snapshot', {headers:{authorization}})).status, 401);
assert.equal((await fetch(url.origin + '/internal/rpc', {method:'POST', headers:{authorization,'Content-Type':'application/json'}, body:'{}'})).status,403);
url.pathname += '/chat/completions';
const response = await fetch(url, {method:'POST', headers:{authorization,'Content-Type':'application/json'}, body:JSON.stringify({model:'deepseek-v4.1-flash',messages:[],stream:true})});
assert.equal(response.status, 200);
assert.match(await response.text(), /\\[DONE\\]/);
console.log(JSON.stringify({type:'tool_call'}));
console.log(JSON.stringify({type:'final', reason:{kind:'completed'},text:'proof from configured proxy'}));
`);
  const pool = JSON.parse(fs.readFileSync(f.poolFile, 'utf8'));
  fs.writeFileSync(f.poolFile, JSON.stringify({ ...pool, dsh_entry: harness }));
  f.broker.infer = async envelope => {
    f.calls.push(envelope);
    return { ok: true, status: 200, content_type: 'text/event-stream',
      body: 'data: {"usage":{"opencode":{"billing_source":"go","tokens":{"input":12,"output":8,"cache_read":6,"cache_write_5m":0,"cache_write_1h":0}}}}\n\ndata: [DONE]\n\n' };
  };
  const d = await startDaemon(loadRuntimeConfig(f.configFile), { broker: f.broker });
  t.after(() => d.close());
  await eventually(() => d.runtime.managementReady);
  await account(d.runtime, 'primary');
  await eventually(() => d.runtime.snapshot().accounts[0]?.quota_status === 'ready');
  const controller = actor();
  const start = d.runtime.submit(controller, task(f.workspace, 'real-managed-worker'));
  const finish = await d.runtime.wait(controller, { taskId: start.task_id }, 5000);
  assert.equal(finish.status, 'completed');
  assert.equal(finish.receipt.final_reason, 'completed');
  assert.equal(finish.receipt.usage.cache_hit_rate, 1 / 3);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].body.stream_options.include_usage, true);
  assert.equal(f.calls[0].session_id, start.dsf_id);
  assert.equal(f.calls[0].protocol, 'openai-chat-completions');
  assert.equal(fs.readFileSync(path.join(f.stateDir, 'state.json'), 'utf8').includes(fakeSecret), false);
});


test('retirement removes only a recognized redundant registration and keeps its backup', t => {
  const f = fixture(t);
  const configFile = path.join(f.root, 'codex.toml');
  const repo = file('..');
  const standalone = path.join(repo, 'bridges', 'dsh', 'server.mjs');
  const start = '# BEGIN isheach/ai_rule managed';
  const end = '# END isheach/ai_rule managed';
  const fileBefore = [
    '[mcp_servers.external]', 'command = "elsewhere"', '', start,
    '[mcp_servers.dsh-opencode-go]', `args = ${JSON.stringify([standalone])}`, 'enabled = true', '',
    '[mcp_servers.sol-coordinator]', 'command = "node"', '', end, ''
  ].join('\n');
  fs.writeFileSync(configFile, fileBefore);
  assert.deepEqual(retireLegacyMcp({ configFile, names: ['dsh-opencode-go'], defaultRepo: repo }), { removed: ['dsh-opencode-go'], changed: true });
  const fileAfter = fs.readFileSync(configFile, 'utf8');
  assert.ok(fileAfter.includes('[mcp_servers.external]'));
  assert.ok(fileAfter.includes('[mcp_servers.sol-coordinator]'));
  assert.equal(fileAfter.includes('[mcp_servers.dsh-opencode-go]'), false);
  assert.equal(fs.readFileSync(`${configFile}.pre-dsh-runtime.bak`, 'utf8'), fileBefore);
  assert.deepEqual(retireLegacyMcp({ configFile, names: ['dsh-opencode-go'], defaultRepo: repo }), { removed: [], changed: false });
});

test('configured peak routes run their own protocol adapters without a Go account', async t => {
  const f = await configs(t);
  const { sha256File } = await import('../bridges/hy4/manifest.mjs');
  const runtimeJson = JSON.parse(fs.readFileSync(f.configFile, 'utf8'));
  const pool = JSON.parse(fs.readFileSync(f.poolFile, 'utf8'));
  const solFile = path.join(f.root, 'workbuddy-sol.json');
  const hy4File = path.join(f.root, 'hy4.json');
  const hy4Profile = path.join(f.root, 'hy4-profile');
  fs.mkdirSync(hy4Profile);
  const hy4 = file('./fake-codebuddy-acp.mjs');
  fs.writeFileSync(hy4File, JSON.stringify({ schema: 1, node_path: process.execPath, cli_entry: hy4, config_dir: hy4Profile,
    workspace_root: f.workspace, expected_version: '2.184.0', expected_entry_sha256: sha256File(hy4), internet_environment: 'internal' }));
  fs.writeFileSync(f.poolFile, JSON.stringify({ ...pool, hy4_manifest: hy4File, fallback_authorization_ref: 'runtime-offline-fixture' }));
  fs.writeFileSync(solFile, JSON.stringify({ state_dir: path.join(f.root, 'optional-coordinator-state'), pool_config: f.poolFile,
    openai: { model: 'gpt-6.2-sol', reasoning_effort: 'max', credential_source: 'windows-broker' }, workbuddy: {
      command: process.execPath, cwd: f.workspace, args: [file('./fake-workbuddy-dsf.mjs')],
      profiles: { 'read-only': 'fixture-read-only' }, arguments: { task: 'task', cwd: 'directory', profile: 'profile', session: 'resumeSession' }
    } }));
  fs.writeFileSync(f.configFile, JSON.stringify({ ...runtimeJson, sol_config: solFile }));
  const d = await startDaemon(loadRuntimeConfig(f.configFile), { broker: f.broker, clock: () => Date.parse('2026-11-30T02:20:00Z') });
  t.after(() => d.close());
  const runtime = d.runtime;
  await eventually(() => runtime.schedule().modes[1].ready && runtime.schedule().modes[2].fallback_ready);
  const owner = actor();
  await command(runtime, 'set-schedule', { scope: 'runtime', mode: 2 });
  assert.equal(runtime.schedule().new_task_backend, 'workbuddy-dsf');
  const workbuddy = runtime.submit(owner, task(f.workspace, 'workbuddy-peak'));
  const wbResult = await runtime.wait(owner, { taskId: workbuddy.task_id }, 6000);
  assert.deepEqual([wbResult.backend, wbResult.status, wbResult.binding], ['workbuddy-dsf', 'completed', null]);
  runtime.paths.set(owner.scope, owner.scope, { allowedAgents: ['dsh'] });
  assert.throws(() => runtime.submit(owner, task(f.workspace, 'forbidden-peak-workbuddy')), { code: 'DISPATCH_PATH_AGENT_DENIED' });
  await command(runtime, 'set-schedule', { scope: 'runtime', mode: 3 });
  assert.throws(() => runtime.submit(owner, task(f.workspace, 'forbidden-peak-hy4', { capability: 'text-only' })), { code: 'DISPATCH_PATH_AGENT_DENIED' });
  runtime.paths.set(owner.scope, owner.scope, { allowedAgents: ['dsh', 'hy4'] });
  const fallback = runtime.submit(owner, task(f.workspace, 'only-authorized-hy4', { capability: 'text-only' }));
  const hy4Result = await runtime.wait(owner, { taskId: fallback.task_id }, 6000);
  assert.deepEqual([hy4Result.backend, hy4Result.status, hy4Result.binding], ['hy4', 'completed', null]);
  assert.equal(f.calls.length, 0);
});

test('credential confirmation survives an interrupted response without saving key material', async t => {
  const f = fixture(t);
  const realProvision = f.broker.provision;
  let installed;
  f.broker.provision = async input => {
    installed = await realProvision(input);
    throw Error('simulated connection close after broker write');
  };
  f.broker.status = async ({ credential_ref, version }) => installed?.credential_ref === credential_ref && installed?.version === version
    ? { ok: true, status: 200 } : { ok: false, status: 404 };
  const withStore = () => new DshRuntime({ store: new RuntimeStore(f.stateDir), ...f, workspaceRoot: f.workspace });
  const started = withStore();
  await started.readiness();
  const id = randomUUID();
  const raw = { id, type: 'save-account', expected_revision: started.state.revision, name: 'a verified version',
    api_key: fakeSecret, extra_usage_disabled: true };
  await assert.rejects(started.command(raw), { code: 'CREDENTIAL_UNCONFIRMED' });
  assert.equal(started.snapshot().accounts.length, 0);
  assert.equal(fs.readFileSync(path.join(f.stateDir, 'state.json'), 'utf8').includes(fakeSecret), false);
  await started.close();
  const reopened = withStore();
  await reopened.readiness();
  const [account] = reopened.snapshot().accounts;
  assert.equal(account.credential_version, 1);
  assert.deepEqual(await reopened.command(raw), { command_id: id, account_id: account.id });
});
