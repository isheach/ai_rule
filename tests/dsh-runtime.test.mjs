import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { DshRuntime } from '../bridges/runtime/runtime.mjs';
import { attachLegacyImporter, retireLegacyMcp, scanLegacy } from '../bridges/runtime/migration.mjs';
import { RuntimeStore } from '../bridges/runtime/store.mjs';
import { combineUsage, normalizeUsage, usageFromResponse } from '../bridges/runtime/usage.mjs';
import { RuntimeClient } from '../bridges/runtime/client.mjs';
import { startDaemon } from '../bridges/runtime/daemon.mjs';
import { loadRuntimeConfig } from '../bridges/runtime/config.mjs';
import { issueContext } from '../bridges/pool/context.mjs';
import { poolRootKey } from '../bridges/pool/core.mjs';
import { loadSchedule } from '../bridges/dsh/schedule.mjs';

const file = name => fileURLToPath(new URL(name, import.meta.url));
const calendarFile = file('../config/offpeak.schedule.json');
const fakeSecret = 'sk-offline-test-only-credential';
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

test('six active slots, multi-account sticky versions, safe rebinding and transfer survive reopen', async t => {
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
  await eventually(() => f.active.size === 6);
  assert.equal(runtime.snapshot().active_count, 6);
  assert.equal(runtime.snapshot().queued_count, 1);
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
  await assert.rejects(runtime.cancel(alice, { taskId: old.task_id, controllerEpoch: 1 }), { code: 'CONTROLLER_CHANGED' });
  a.finish('completed');
  await eventually(() => f.active.has(tasks.at(-1).task_id));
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
  assert.equal(recovered.snapshot().active_count, 1);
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
  return { ...f, configFile, poolFile, poolRoot, config: loadRuntimeConfig(configFile) };
}

async function mcp(t, entry, configPath, env) {
  const child = spawn(process.execPath, [entry, '--config', configPath], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const pending = new Map();
  let seq = 0;
  const closed = new Promise(resolve => child.once('close', resolve));
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line);
    pending.get(message.id)?.(message);
  });
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => reject(Error(`MCP fixture timeout for ${method}`)), 7000);
    pending.set(id, value => { clearTimeout(timer); pending.delete(id); resolve(value); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  await rpc('initialize', { protocolVersion: '2025-06-18' });
  return { async call(name, args) {
    const { error, result } = await rpc('tools/call', { name, arguments: args });
    if (error || result.isError) throw Error(error?.message ?? result.content[0].text);
    return JSON.parse(result.content[0].text);
  }, async stop() { child.stdin.end(); await closed; } };
}

test('real loopback management and restarted MCP client observe the same running task', async t => {
  const f = await configs(t);
  const d = await startDaemon(f.config, { broker: f.broker, worker: f.worker });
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
  const started = await peer.call('start_pool_task', { context: ctx, ...task(f.workspace, 'attach') });
  await eventually(() => f.active.has(started.task_id));
  await peer.stop();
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
    start(scope, request) {
      calls.push({ scope, ...request });
      const receipt = { status: 'completed', backend: request.backend, task_id: randomUUID(), session_id: randomUUID(), answer: 'fixture' };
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
  const daemon = await startDaemon(f.config, { broker: f.broker, worker: f.worker, providerTasks });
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
  for (const backend of [undefined, 'Gemini', 'Claude', 'Terra']) {
    await assert.rejects(resumed.call('start_pool_task', { context: childContext, ...task(f.workspace, 'denied'), backend }), /selected call path|terminates at sol|supported backend/);
  }
  await assert.rejects(resumed.call('start_pool_task', { context: childContext, ...task(f.workspace, 'override'), stopAt: 'executor' }), /Only the verified root/);
  await assert.rejects(resumed.call('release_dispatch_path', { context: childContext, holdId: 'astra-sol-one-task' }), /verified root/);
  const client = new RuntimeClient(f.configFile);
  const identity = { scope: rootId, session_id: childId, source: 'subscription' };
  await assert.rejects(client.call('submit', identity, task(f.workspace, 'raw-dsh')), { code: 'DISPATCH_PATH_AGENT_DENIED' });
  await assert.rejects(client.call('provider', identity, { action: 'start', input: { ...task(f.workspace, 'raw-provider'), backend: 'claude' } }), { code: 'DISPATCH_PATH_AGENT_DENIED' });
  assert.equal(calls.length, 3);
  assert.equal(f.active.size, 0);
  assert.equal((await resumed.call('get_pool_task', { context: childContext, taskId: direct.task_id })).task_id, direct.task_id);
  assert.equal((await resumed.call('release_dispatch_path', { context: rootContext, holdId: 'astra-sol-one-task' })).dispatch_path.stopAt, 'executor');
  await resumed.call('set_dispatch_path', { context: rootContext, stopAt: 'sol' });
  assert.equal((await resumed.call('get_dispatch_path', { context: childContext })).path_source, 'session');
  await assert.rejects(resumed.call('start_pool_task', { context: childContext, ...task(f.workspace, 'denied-continuation', { sessionId: direct.session_id }), backend: 'Gemini' }), /selected call path/);
  assert.equal((await resumed.call('start_pool_task', { context: rootContext, ...task(f.workspace, 'one-task-override'), backend: 'Claude', stopAt: 'executor' })).status, 'completed');
  assert.equal((await resumed.call('get_dispatch_path', { context: rootContext })).dispatch_path.stopAt, 'sol');
  await resumed.stop();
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
  attachLegacyImporter(runtime, f.config);
  const plan = scanLegacy(f.config);
  assert.equal(plan.dsfs.length, 1);
  assert.equal(runtime.importLegacy({ action: 'apply', expected: plan.fingerprint }).imported, true);
  assert.equal(runtime.importLegacy({ action: 'apply', expected: plan.fingerprint }).repeated, true);
  assert.equal(runtime.importLegacy({ action: 'verify' }).verified, true);
  assert.equal(runtime.schedule(root).mode, 3);
  assert.equal(runtime.schedule(root).ready, false);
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

test('API Sol coordination survives stdio disconnect and completes its original managed DSF', async t => {
  const f = await configs(t);
  const { loadSolConfig } = await import('../bridges/sol/config.mjs');
  const solFile = path.join(f.root, 'sol.json');
  const model = 'gpt-6.2-sol';
  fs.writeFileSync(solFile, JSON.stringify({ state_dir: path.join(f.root, 'sol-state'), pool_config: f.poolFile,
    openai: { model, reasoning_effort: 'max', credential_source: 'windows-broker' }, limits: { task_timeout_ms: 10000, api_timeout_ms: 3000 } }));
  const runtimeJson = JSON.parse(fs.readFileSync(f.configFile, 'utf8'));
  fs.writeFileSync(f.configFile, JSON.stringify({ ...runtimeJson, sol_config: solFile }));
  const responses = [];
  const solBroker = async ({ op, body }) => {
    if (op === 'status') return { ok: true, status: 200, body: { ready: true, model, reasoning_effort: 'max' } };
    responses.push(body);
    const n = responses.length;
    const call = n === 1 ? { name: 'delegate_work', args: { plan: 'Verify the approved project', instructions: 'Report real evidence.' } }
      : { name: 'finish_coordination', args: { verdict: 'accepted', report: 'Verified original runtime receipt.' } };
    return { ok: true, status: 200, request_id: `fixture_${n}`, body: { id: `resp_runtime_${n}`, model, status: 'completed',
      reasoning: { effort: 'max' }, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      output: [{ type: 'function_call', id: `fn_${n}`, call_id: `call_${n}`, status: 'completed', name: call.name, arguments: JSON.stringify(call.args) }] } };
  };
  const config = loadRuntimeConfig(f.configFile);
  const d = await startDaemon(config, { broker: f.broker, worker: f.worker, solBroker });
  t.after(() => d.close());
  await eventually(() => d.runtime.managementReady);
  await account(d.runtime, 'primary');
  await eventually(() => d.runtime.snapshot().accounts[0]?.quota_status === 'ready');
  const codexHome = path.join(f.root, 'codex');
  const sessions = path.join(codexHome, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const scope = randomUUID();
  fs.writeFileSync(path.join(sessions, `rollout-${scope}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: scope, source: 'vscode' } }) + '\n');
  const context = issueContext({ config: loadSolConfig(solFile).contextConfig, purpose: 'sol-coordinator', sessionsRoot: sessions,
    env: { CODEX_THREAD_ID: scope } }).context_ref;
  const peer = await mcp(t, file('../bridges/sol/server.mjs'), solFile, { CODEX_HOME: codexHome });
  const first = await peer.call('start_sol_coordination', { context, coordinatorMode: 'api', idempotencyKey: 'coord', goal: 'Verify the fixture',
    acceptance: 'Read the original receipt', cwd: f.workspace, permissionMode: 'read-only' });
  assert.equal(first.status, 'running');
  await eventually(() => f.active.size === 1);
  const [current] = d.runtime.snapshot().dsfs;
  assert.equal(current.controller.source, 'api');
  assert.equal(current.controller.session_id, scope);
  await peer.stop();
  assert.equal(d.runtime.snapshot().active_count, 1);
  [...f.active.values()][0].finish('completed');
  const attached = await mcp(t, file('../bridges/sol/server.mjs'), solFile, { CODEX_HOME: codexHome });
  const result = await attached.call('wait_sol_coordination', { context, idempotencyKey: 'coord', taskId: first.task_id, waitMs: 3000 });
  assert.equal(result.status, 'completed', result.message);
  assert.equal(result.steps[0].receipt.dsf_id, current.id);
  assert.equal(result.steps[0].executed_via.service, 'dsh-runtime');
  assert.equal(responses.length, 2);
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
  await eventually(() => runtime.schedule().modes.every(mode => mode.ready));
  const owner = actor();
  await command(runtime, 'set-schedule', { scope: 'runtime', mode: 2 });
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
