import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { RuntimeStore, emptyState, writePrivateJson } from '../bridges/runtime/store.mjs';
import { DshRuntime } from '../bridges/runtime/runtime.mjs';
import { startDaemon } from '../bridges/runtime/daemon.mjs';
import { loadSchedule } from '../bridges/dsh/schedule.mjs';
import { ProviderTasks } from '../bridges/provider/tasks.mjs';

const start = Date.parse('2026-11-01T13:00:00Z');
const day = 24 * 3600000, week = 7 * day;
const iso = value => new Date(value).toISOString();
const hash = text => createHash('sha256').update(text).digest('hex');
const actor = () => ({ scope: randomUUID(), session_id: randomUUID(), source: 'subscription' });

function fixture(t) {
  const tmp = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, 'dsh-expiry-test-'));
  t.after(() => {
    assert.equal(path.dirname(root), tmp);
    assert.match(path.basename(root), /^dsh-expiry-test-[a-z0-9]+$/i);
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const sub of ['state', 'project', 'recovery']) fs.mkdirSync(path.join(root, sub), { mode: 0o700 });
  const workspaceRoot = fs.realpathSync.native(path.join(root, 'project'));
  let time = start;
  const clock = () => time;
  const at = value => { time = value; };
  const broker = { ready: async () => false, usage: async () => ({ ok: false, status: 401 }) };
  const worker = { readiness: async () => ({}), run: () => assert.fail('Expiry fixtures must not start a model') };
  const stateDir = path.join(root, 'state');
  const calendar = loadSchedule(new URL('../config/offpeak.schedule.json', import.meta.url));
  const runtime = (providers, store = new RuntimeStore(stateDir)) => new DshRuntime({ store, broker, worker, workspaceRoot, calendar, clock, providers });
  return { root, workspaceRoot, stateDir, recoveryDir: path.join(root, 'recovery'), calendar, broker, worker, clock, at, runtime };
}

function seed(runtime, identity, ms, { status = 'completed', completed = true, finish = true, ...flags } = {}) {
  const id = randomUUID(), taskId = randomUUID();
  runtime.store.commit(next => {
    next.dsfs[id] = { id, scope: identity.scope, name: 'test session', cwd: runtime.workspaceRoot, permission_mode: 'read-only',
      backend: 'dsh', run_epoch: 0, binding_epoch: 0, controller: { ...identity, epoch: 1 }, last_activity_at: iso(ms),
      ...flags };
    next.tasks[taskId] = { id: taskId, dsf_id: id, scope: identity.scope, status, backend: 'dsh',
      accepted_at: iso(ms - 1000), ...(finish ? { finished_at: iso(ms) } : {}),
      receipt: completed ? { label: 'original test receipt' } : null };
  });
  return { id, taskId };
}

const dshTask = (f, key, extra = {}) => ({ prompt: 'offline archive-check fixture', cwd: f.workspaceRoot, idempotencyKey: key,
  permissionMode: 'read-only', timeoutMs: 10000, ...extra });

test('a DSF archives at exactly seven days, keeps original receipts and frees its account binding', async t => {
  const f = fixture(t), runtime = f.runtime(), identity = actor();
  const firstArgs = dshTask(f, 'first-test-archive-key');
  const first = runtime.submit(identity, firstArgs);
  const oldBinding = { account_id: randomUUID(), version: 1, pool_id: 'first', epoch: 1 };
  runtime.store.commit(next => {
    next.accounts[oldBinding.account_id] = { id: oldBinding.account_id, pool_id: 'first', extra_usage_disabled: true, credential_version: 1 };
    next.dsfs[first.dsf_id].binding = oldBinding;
    next.dsfs[first.dsf_id].binding_epoch = 1;
    next.dsfs[first.dsf_id].harness_session_id = 'fixture-harness-context';
    next.tasks[first.task_id].account = oldBinding;
    next.conversation_routes[identity.scope] = 'dsh';
  });
  runtime.finish(first.task_id, null, { status: 'completed', receipt: { label: 'fixture original' } });
  f.at(start + week - 1);
  const revision = runtime.state.revision;
  assert.equal(runtime.checkSessionRetention().archived, 0);
  assert.equal(runtime.state.revision, revision);
  f.at(start + week);
  assert.equal(runtime.checkSessionRetention().archived, 1);
  assert.equal(runtime.state.dsfs[first.dsf_id].binding, null);
  assert.deepEqual(runtime.get(identity, { idempotencyKey: firstArgs.idempotencyKey }).binding, oldBinding);
  assert.equal(runtime.get(identity, { taskId: first.task_id }).receipt.label, 'fixture original');
  assert.equal(runtime.state.dsfs[first.dsf_id].harness_session_id, 'fixture-harness-context');
  const snapshot = runtime.snapshot();
  assert.equal(snapshot.dsfs.length, 0);
  assert.equal(snapshot.archived_sessions[0].id, first.dsf_id);
  assert.equal(snapshot.session_retention.idle_hours, 168);
  assert.deepEqual(runtime.state.session_retention.audit[0].by_backend, { dsh: 1 });
  assert.equal(runtime.state.session_retention.audit[0].sessions[0].binding_released, true);
  assert.equal(runtime.state.conversation_routes[identity.scope], 'dsh');
  runtime.workspacePolicy = {};
  assert.equal(runtime.status(identity).archived_sessions.length, 1);
  assert.equal(runtime.status(actor()).archived_sessions.length, 0);
  runtime.workspacePolicy = null;
  assert.equal(runtime.submit(identity, firstArgs).replayed, true);
  assert.equal(runtime.checkSessionRetention().archived, 0);
  assert.equal(runtime.state.session_retention.audit.length, 1);

  const next = runtime.submit(identity, dshTask(f, 'next-test-archive-key', { dsfId: first.dsf_id, controllerEpoch: 1 }));
  assert.equal(next.dsf_id, first.dsf_id);
  assert.equal(runtime.snapshot().archived_sessions.length, 0);
  assert.deepEqual(runtime.state.dsfs[first.dsf_id].binding, oldBinding);
  assert.equal(runtime.state.session_retention.audit.at(-1).source, 'continuation');
  f.at(start + 2 * week);
  assert.equal(runtime.checkSessionRetention().archived, 0, 'a queued continuation protects the session');
  runtime.finish(next.task_id, null, { status: 'completed' });
  f.at(start + 3 * week - 1);
  assert.equal(runtime.checkSessionRetention().archived, 0);
  f.at(start + 3 * week);
  assert.equal(runtime.checkSessionRetention().archived, 1);
});

test('recent work, unconfirmed tasks, missing end times and pending bindings prevent expiry', t => {
  const f = fixture(t), runtime = f.runtime(), identity = actor();
  const aged = seed(runtime, identity, start);
  const recent = seed(runtime, identity, start + day);
  const never = ['running', 'queued', 'wait_quota', 'unknown-live', 'unknown_after_disconnect', 'tools', 'stopping']
    .map(status => seed(runtime, identity, start, { status }));
  never.push(seed(runtime, identity, start, { finish: false }), seed(runtime, identity, start, { scope_known: false }),
    seed(runtime, identity, start, { pending_binding: { account_id: randomUUID() } }));
  f.at(start + week);
  assert.equal(runtime.checkSessionRetention().archived, 1);
  assert.deepEqual(runtime.snapshot().archived_sessions.map(item => item.id), [aged.id]);
  f.at(start + week + day);
  assert.equal(runtime.checkSessionRetention().archived, 1);
  const current = new Set(runtime.snapshot().dsfs.map(item => item.id));
  assert.ok(never.every(item => current.has(item.id)));
  assert.ok(!current.has(recent.id));
});

test('restoring a session is idempotent and grants it seven days of visible history', async t => {
  const f = fixture(t), runtime = f.runtime(), identity = actor();
  const archived = seed(runtime, identity, start, { binding: { account_id: randomUUID(), pool_id: 'original', version: 1 } });
  f.at(start + week);
  runtime.checkSessionRetention();
  assert.throws(() => runtime.assertContinuation(identity, archived.id, 1, f.workspaceRoot, 'read-only'),
    { code: 'ARCHIVE_BINDING_CHANGED' });
  const key = runtime.snapshot().archived_sessions[0].archive.key;
  const fields = { id: randomUUID(), expected_revision: runtime.state.revision, type: 'restore-session', session_key: key };
  assert.deepEqual(await runtime.command(fields), await runtime.command(fields));
  assert.equal(runtime.snapshot().archived_sessions.length, 0);
  assert.equal(runtime.state.dsfs[archived.id].retention_rebind_required, true);
  assert.throws(() => runtime.submit(identity, dshTask(f, 'no-account-switch', { dsfId: archived.id, controllerEpoch: 1 })),
    { code: 'ARCHIVE_BINDING_CHANGED' });
  assert.equal(runtime.state.session_retention.audit.filter(event => event.action === 'restore').length, 1);
  f.at(start + 2 * week - 1);
  assert.equal(runtime.checkSessionRetention().archived, 0);
  f.at(start + 2 * week);
  assert.equal(runtime.checkSessionRetention().archived, 1);
});

function providerFixture(f, scope) {
  const stateDir = path.join(f.root, 'provider-tasks');
  const folder = path.join(stateDir, 'root-' + hash(scope));
  fs.mkdirSync(folder, { recursive: true });
  const write = (backend, sessionId, extra = {}) => {
    const task = { schema: 1, scope, backend, task_id: randomUUID(), idempotency_key: 'fixture-' + randomUUID(),
      created_at: iso(start - 1000), ended_at: iso(start), status: 'completed', session_id: sessionId,
      answer: 'fixture receipt', requested_session_id: null, ...extra };
    const file = path.join(folder, 'task-' + hash(task.idempotency_key) + '.json');
    writePrivateJson(file, task);
    return { task, file };
  };
  const create = () => new ProviderTasks({ stateDir, workspaceRoot: f.workspaceRoot, config: {} });
  const lock = (backend, id) => path.join(folder, 'session-' + hash(backend + ':' + id) + '.lock');
  return { write, create, lock };
}

test('Gemini and Claude retain receipt bytes and protect original sessions during unresolved continuations', async t => {
  const f = fixture(t), identity = actor(), records = providerFixture(f, identity.scope);
  const providers = ['gemini', 'claude', 'antigravity-claude'];
  const ready = providers.map(backend => records.write(backend, randomUUID()));
  const old = records.write('gemini', randomUUID());
  records.write('gemini', null, { requested_session_id: old.task.session_id, status: 'running', ended_at: null });
  const unknown = records.write('claude', randomUUID(), { status: 'unknown_after_disconnect' });
  const pinned = records.write('antigravity-claude', randomUUID());
  const lock = records.lock(pinned.task.backend, pinned.task.session_id);
  fs.writeFileSync(lock, pinned.task.task_id, { flag: 'wx' });
  const management = records.create();
  const runtime = f.runtime(management);
  const exactReceipts = ready.map(({ file }) => fs.readFileSync(file));
  f.at(start + week);
  assert.equal(runtime.checkSessionRetention().archived, 3);
  const archived = runtime.snapshot().archived_sessions;
  assert.deepEqual(archived.map(item => item.backend).sort(), [...providers].sort());
  assert.ok([old, unknown, pinned].every(item => !archived.some(session => session.session_id === item.task.session_id)));
  assert.equal(fs.existsSync(lock), true);
  assert.deepEqual(ready.map(({ file }) => fs.readFileSync(file)), exactReceipts);
  assert.deepEqual(ready.map(({ task }) => management.get(identity.scope, { taskId: task.task_id }).answer), Array(3).fill('fixture receipt'));
  const routes = runtime.conversationRoute(identity);
  assert.ok(ready.every(item => routes.provider_sessions.some(session => session.archive && session.session_id === item.task.session_id)));
  const completed = ready[0].task;
  const nativeResume = { ...completed, task_id: randomUUID(), requested_session_id: completed.session_id, session_id: null,
    created_at: iso(start + week + day), ended_at: null, status: 'running' };
  management.changed(nativeResume);
  assert.ok(!runtime.snapshot().archived_sessions.some(item => item.session_id === completed.session_id));
  nativeResume.session_id = completed.session_id;
  nativeResume.ended_at = iso(start + week + day);
  nativeResume.status = 'completed';
  management.changed(nativeResume);
  f.at(start + 2 * week);
  assert.equal(runtime.checkSessionRetention().archived, 0);
  f.at(start + 2 * week + day);
  assert.equal(runtime.checkSessionRetention().archived, 1);
});

test('the daemon timer archives with no panel or new jobs and the checkpoint preserves the result across restart', async t => {
  const f = fixture(t), identity = actor();
  const seeded = f.runtime();
  const history = seed(seeded, identity, start);
  assert.deepEqual(seeded.state.accounts, emptyState().accounts);
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const config = { port, workspaceRoot: f.workspaceRoot, stateDir: f.stateDir, recoveryDir: f.recoveryDir,
    poolFile: path.join(f.root, 'pool.json'), pool: { pool_root: path.join(f.root, 'pool'), allow_write: false }, calendar: f.calendar };
  const access = path.join(f.stateDir, 'local-client.json');
  const ledger = path.join(f.stateDir, 'state.json');
  const checkpoint = path.join(f.recoveryDir, 'runtime-checkpoint.json');
  writePrivateJson(access, { schema: 1, token: randomBytes(32).toString('base64url'), port, workspace_root: f.workspaceRoot, pool_config: config.poolFile });
  await seeded.close();
  f.at(start + week - 1);
  const open = () => startDaemon(config, { worker: f.worker, broker: f.broker, clock: f.clock, retentionIntervalMs: 25 });
  const daemon = await open();
  try {
    assert.equal(daemon.runtime.snapshot().archived_sessions.length, 0);
    f.at(start + week);
    for (let i = 0; i < 100 && !daemon.runtime.state.session_retention?.audit.length; i++) await delay(15);
    assert.equal(daemon.runtime.snapshot().archived_sessions[0].id, history.id);
    assert.equal(JSON.parse(fs.readFileSync(checkpoint)).state.session_retention.audit.length, 1);
  } finally { await daemon.close(); }
  fs.unlinkSync(access);
  fs.unlinkSync(ledger);
  const restored = await open();
  try {
    assert.equal(restored.runtime.snapshot().archived_sessions[0].id, history.id);
    assert.equal(restored.runtime.get(identity, { taskId: history.taskId }).receipt.label, 'original test receipt');
    assert.equal(restored.runtime.state.session_retention.audit.length, 1);
  } finally { await restored.close(); }
});
