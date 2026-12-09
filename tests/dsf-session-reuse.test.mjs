import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DshRuntime } from '../bridges/runtime/runtime.mjs';
import { RuntimeStore } from '../bridges/runtime/store.mjs';
import { preparePoolTask } from '../bridges/pool/service.mjs';

const fakeSecret = 'sk-' + 'offline-reuse-fixture-only';
const actor = (scope = randomUUID(), source = 'subscription', session = randomUUID()) => ({ scope, session_id: session, source });
const windows = percent => ({ usage: Object.fromEntries(['rolling', 'weekly', 'monthly'].map(key => [key, {
  status: percent === 100 ? 'rate-limited' : 'ok', percent, resetsAt: '2026-12-07T00:00:00Z'
}])) });
const eventually = async read => {
  for (let index = 0; index < 150; index++) {
    const value = await read();
    if (value) return value;
    await delay(20);
  }
  throw Error('Timed out waiting for test state.');
};
const command = (runtime, type, fields) => runtime.command({ id: randomUUID(), expected_revision: runtime.state.revision, type, ...fields });
const account = async (runtime, name, fields) => (await command(runtime, 'save-account', {
  name, api_key: fakeSecret, extra_usage_disabled: true, ...fields
})).account_id;
const task = (workspace, key, more) => ({ prompt: `offline reuse fixture ${key}`, cwd: workspace,
  idempotencyKey: key, permissionMode: 'read-only', timeoutMs: 10000, ...more });

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'ai-rule-dsf-reuse-test-'));
  const workspace = path.join(root, 'project');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(workspace);
  fs.mkdirSync(stateDir, { mode: 0o700 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const active = new Map(), runs = [], calls = [];
  const broker = {
    ready: async () => true,
    async provision({ account_ref, expected_version, credential }) {
      assert.equal(credential, fakeSecret);
      return { ok: true, status: 200, credential_ref: account_ref, version: expected_version + 1 };
    },
    async usage() { return { ok: true, status: 200, ...windows(25) }; },
    async infer(input) {
      calls.push(input);
      return { ok: true, status: 200, content_type: 'application/json',
        body: JSON.stringify({ usage: { prompt_tokens: 1000, completion_tokens: 5 } }) };
    }
  };
  const worker = {
    readiness: async () => ({ workbuddy: false, hy4: false }),
    run({ task, dsf, control, update }) {
      runs.push({ taskId: task.id, dsfId: dsf.id, sessionId: dsf.harness_session_id ?? null });
      update('running');
      return new Promise(resolve => {
        active.set(task.id, { control, finish: status => {
          active.delete(task.id);
          resolve({ status, receipt: { status, session_id: `harness-${task.dsf_id}`, answer: 'offline reuse proof' } });
        } });
        control.abort.signal.addEventListener('abort', () => active.get(task.id)?.finish('cancelled'), { once: true });
      });
    }
  };
  return { root, workspace, stateDir, broker, worker, active, runs, calls };
}

async function setup(t) {
  const f = fixture(t);
  const runtime = new DshRuntime({ ...f, store: new RuntimeStore(f.stateDir), workspaceRoot: f.workspace });
  t.after(() => runtime.close());
  await runtime.readiness();
  const accountId = await account(runtime, 'offline reuse account');
  await eventually(() => runtime.snapshot().accounts.find(item => item.id === accountId)?.quota_status === 'ready');
  return { f, runtime, accountId };
}

async function complete(runtime, f, owner, submitted, { input = 1000, infer = true } = {}) {
  const entry = await eventually(() => f.active.get(submitted.task_id));
  if (infer) {
    f.broker.infer = async () => ({ ok: true, status: 200, content_type: 'application/json',
      body: JSON.stringify({ usage: { prompt_tokens: input, completion_tokens: 5 } }) });
    assert.equal((await runtime.infer(entry.control, {}, 'openai-chat-completions')).status, 200);
  }
  entry.finish('completed');
  return eventually(() => {
    const receipt = runtime.get(owner, { taskId: submitted.task_id });
    return receipt.status === 'completed' && receipt;
  });
}

async function seed(runtime, f, owner, key = 'seed', options) {
  const submitted = runtime.submit(owner, task(f.workspace, key));
  await complete(runtime, f, owner, submitted, options);
  return submitted;
}

test('default submission reuses one idle fully successful DSF without adding its ID to the request fingerprint', async t => {
  const { f, runtime } = await setup(t);
  const owner = actor();
  const first = await seed(runtime, f, owner, 'seed');
  const fingerprint = runtime.state.dsfs[first.dsf_id].auto_reuse_scope;
  assert.match(fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(runtime.state.dsfs[first.dsf_id].auto_reuse_invalidated, undefined);

  const next = runtime.submit(owner, task(f.workspace, 'next'));
  assert.equal(next.dsf_id, first.dsf_id);
  assert.deepEqual(next.session_reuse, { mode: 'automatic', reused: true, reason: 'matching_idle_dsf' });
  const prepared = preparePoolTask({ workspaceRoot: f.workspace, allowWrite: true },
    task(f.workspace, 'next'), owner.scope);
  const expectedHash = createHash('sha256').update(JSON.stringify([null, null, prepared.requestHash])).digest('hex');
  assert.equal(runtime.state.tasks[next.task_id].request_hash, expectedHash);
  const replay = runtime.submit(owner, task(f.workspace, 'next'));
  assert.deepEqual([replay.task_id, replay.dsf_id, replay.replayed, replay.session_reuse],
    [next.task_id, first.dsf_id, true, next.session_reuse]);
  const legacyReplay = runtime.submit(owner, task(f.workspace, 'next', { newSession: false }));
  assert.equal(legacyReplay.task_id, next.task_id);
  assert.throws(() => runtime.submit(owner, task(f.workspace, 'next', { newSession: true })), { code: 'TASK_KEY_CONFLICT' });

  await eventually(() => f.active.has(next.task_id));
  const run = f.runs.find(item => item.taskId === next.task_id);
  assert.equal(run.sessionId, `harness-${first.dsf_id}`);
  assert.equal(f.runs.filter(item => item.taskId === next.task_id).length, 1);
  await complete(runtime, f, owner, next);
});

test('newSession is a structural boolean, blocks automatic reuse, and explicit continuations remain exclusive', async t => {
  const { f, runtime } = await setup(t);
  const owner = actor();
  const first = await seed(runtime, f, owner, 'seed');

  assert.throws(() => runtime.submit(owner, task(f.workspace, 'bad-new-session', { newSession: 'false' })),
    { code: 'SESSION_SELECTION_INVALID' });

  const fresh = runtime.submit(owner, task(f.workspace, 'fresh', { newSession: true }));
  assert.notEqual(fresh.dsf_id, first.dsf_id);
  assert.deepEqual(fresh.session_reuse, { mode: 'new', reused: false, reason: 'new_session_requested' });
  const replay = runtime.submit(owner, task(f.workspace, 'fresh', { newSession: true }));
  assert.deepEqual([replay.task_id, replay.replayed], [fresh.task_id, true]);
  assert.throws(() => runtime.submit(owner, task(f.workspace, 'fresh')), { code: 'TASK_KEY_CONFLICT' });

  assert.throws(() => runtime.submit(owner, task(f.workspace, 'conflict', {
    dsfId: first.dsf_id, controllerEpoch: 1, newSession: true
  })), { code: 'SESSION_SELECTION_CONFLICT' });

  const explicit = runtime.submit(owner, task(f.workspace, 'explicit', {
    dsfId: first.dsf_id, controllerEpoch: 1, newSession: false
  }));
  assert.equal(explicit.dsf_id, first.dsf_id);
  assert.deepEqual(explicit.session_reuse, { mode: 'explicit', reused: true, reason: 'explicit_continuation' });
});

test('automatic reuse requires the same root, controller, declared scope, permission tier and effort', async t => {
  const { f, runtime } = await setup(t);
  const owner = actor();
  const first = await seed(runtime, f, owner, 'scope-seed');

  for (const [name, identity] of [
    ['root', actor()],
    ['controller', actor(owner.scope)],
    ['source', actor(owner.scope, 'api', owner.session_id)]
  ]) {
    const submitted = runtime.submit(identity, task(f.workspace, `other-${name}`));
    assert.notEqual(submitted.dsf_id, first.dsf_id, name);
  }

  const capability = runtime.submit(owner, task(f.workspace, 'text-only', { capability: 'text-only' }));
  assert.notEqual(capability.dsf_id, first.dsf_id);
  const permission = runtime.submit(owner, task(f.workspace, 'workspace-write', { permissionMode: 'workspace-write' }));
  assert.notEqual(permission.dsf_id, first.dsf_id);
  const effort = runtime.submit(owner, task(f.workspace, 'high-effort', { reasoningEffort: 'high' }));
  assert.notEqual(effort.dsf_id, first.dsf_id);
  assert.equal(runtime.state.dsfs[effort.dsf_id].executor_settings.reasoning_effort, 'high');

  const matching = runtime.submit(owner, task(f.workspace, 'matching'));
  assert.equal(matching.dsf_id, first.dsf_id);
  assert.equal(matching.session_reuse.reused, true);
});

test('a busy candidate falls back to a new DSF and a second synchronous submit cannot select its queued placeholder', async t => {
  const { f, runtime } = await setup(t);
  const owner = actor();
  const first = await seed(runtime, f, owner, 'busy-seed');

  const reserved = runtime.submit(owner, task(f.workspace, 'reserved'));
  assert.equal(reserved.dsf_id, first.dsf_id);
  const second = runtime.submit(owner, task(f.workspace, 'second'));
  assert.notEqual(second.dsf_id, first.dsf_id);
  assert.notEqual(second.task_id, reserved.task_id);
  const third = runtime.submit(owner, task(f.workspace, 'third'));
  assert.notEqual(third.dsf_id, first.dsf_id);
  assert.notEqual(third.dsf_id, second.dsf_id);
  for (const submitted of [reserved, second, third]) {
    assert.equal(runtime.state.tasks[submitted.task_id].status === 'queued'
      || ['starting', 'running', 'wait_quota'].includes(runtime.state.tasks[submitted.task_id].status), true);
  }
});

test('recent valid input and missing-usage success counts bound automatic reuse', async t => {
  const { f, runtime } = await setup(t);
  const longOwner = actor();
  const long = await seed(runtime, f, longOwner, 'long-seed', { input: 96001 });
  const afterLong = runtime.submit(longOwner, task(f.workspace, 'after-long'));
  assert.notEqual(afterLong.dsf_id, long.dsf_id);
  assert.equal(afterLong.session_reuse.reason, 'no_idle_match');

  const boundedOwner = actor();
  const bounded = await seed(runtime, f, boundedOwner, 'bounded-seed', { infer: false });
  for (let index = 0; index < 6; index++) {
    const continuation = await seed(runtime, f, boundedOwner, `within-bound-${index}`, { infer: false });
    assert.equal(continuation.dsf_id, bounded.dsf_id);
  }
  const afterMissing = runtime.submit(boundedOwner, task(f.workspace, 'after-missing'));
  assert.notEqual(afterMissing.dsf_id, bounded.dsf_id);
  assert.equal(afterMissing.session_reuse.reason, 'no_idle_match');
});

test('old, archived, expired, failed, unknown, pending, waiting and stale-account sessions stay out of reuse', async t => {
  const { f, runtime, accountId } = await setup(t);
  const cases = [];
  const create = async (name, mutate) => {
    const owner = actor();
    const submitted = await seed(runtime, f, owner, `${name}-seed`);
    runtime.commit(next => mutate(next, owner, submitted));
    const nextTask = runtime.submit(owner, task(f.workspace, `${name}-next`));
    assert.notEqual(nextTask.dsf_id, submitted.dsf_id, name);
    assert.equal(nextTask.session_reuse.reason, 'no_idle_match', name);
    cases.push(nextTask);
  };

  await create('legacy-unverified', (next, owner, submitted) => {
    delete next.dsfs[submitted.dsf_id].auto_reuse_scope;
    delete next.tasks[submitted.task_id].capability;
  });
  await create('archive', (next, owner, submitted) => {
    next.session_retention ??= { records: {}, audit: [] };
    next.session_retention.records[`dsh:${submitted.dsf_id}`] = { kind: 'dsf', id: submitted.dsf_id, backend: 'dsh',
      archived_at: new Date().toISOString(), last_activity_at: new Date(Date.now() + 60000).toISOString(), previous_binding: null };
  });
  await create('expired', (next, owner, submitted) => {
    const at = new Date(Date.now() - 169 * 3600000).toISOString();
    next.tasks[submitted.task_id].finished_at = at;
    next.dsfs[submitted.dsf_id].last_activity_at = at;
    next.dsfs[submitted.dsf_id].checkpoint.at = at;
  });
  await create('failed', (next, owner, submitted) => {
    next.tasks[submitted.task_id].status = 'failed';
    next.tasks[submitted.task_id].receipt.status = 'failed';
    next.tasks[submitted.task_id].error_code = 'FIXTURE_FAILED';
  });
  await create('unknown', (next, owner, submitted) => {
    next.tasks[submitted.task_id].status = 'unknown_after_disconnect';
    next.tasks[submitted.task_id].receipt.status = 'unknown_after_disconnect';
  });
  await create('checkpoint', (next, owner, submitted) => {
    next.dsfs[submitted.dsf_id].checkpoint.session_id = randomUUID();
  });
  await create('pending', (next, owner, submitted) => {
    next.dsfs[submitted.dsf_id].pending_binding = { account_id: accountId, version: 1, pool_id: 'opencode-go' };
  });
  await create('waiting', (next, owner, submitted) => {
    next.dsfs[submitted.dsf_id].idle_state = 'wait_quota';
  });
  await create('rebind', (next, owner, submitted) => {
    next.dsfs[submitted.dsf_id].retention_rebind_required = true;
  });
  await create('different-binding-epoch', (next, owner, submitted) => {
    next.dsfs[submitted.dsf_id].binding.epoch++;
  });
  await create('different-controller-epoch', (next, owner, submitted) => {
    next.dsfs[submitted.dsf_id].controller.epoch++;
  });
  await create('import', (next, owner, submitted) => {
    next.dsfs[submitted.dsf_id].import_blocked = true;
  });

  const staleOwner = actor();
  const stale = await seed(runtime, f, staleOwner, 'stale-account-seed');
  await command(runtime, 'save-account', { account_id: accountId, name: 'rotated offline account',
    api_key: fakeSecret, extra_usage_disabled: true });
  const afterRotation = runtime.submit(staleOwner, task(f.workspace, 'after-rotation'));
  assert.notEqual(afterRotation.dsf_id, stale.dsf_id);
  assert.equal(afterRotation.session_reuse.reason, 'no_idle_match');
  assert.equal(cases.length, 12);
});

test('an older managed read-only session can reuse its retained admission proof, while older write scope stays unproved', async t => {
  const { f, runtime } = await setup(t);
  const owner = actor();
  const first = await seed(runtime, f, owner, 'old-managed-read');
  runtime.commit(next => { delete next.dsfs[first.dsf_id].auto_reuse_scope; });
  const reuse = runtime.submit(owner, task(f.workspace, 'resume-old-managed-read'));
  assert.equal(reuse.dsf_id, first.dsf_id);
  await complete(runtime, f, owner, reuse);

  const permissionMode = 'workspace-write';
  const write = runtime.submit(owner, task(f.workspace, 'old-managed-write', { permissionMode }));
  await complete(runtime, f, owner, write);
  runtime.commit(next => { delete next.dsfs[write.dsf_id].auto_reuse_scope; });
  const fresh = runtime.submit(owner, task(f.workspace, 'new-managed-write', { permissionMode }));
  assert.notEqual(fresh.dsf_id, write.dsf_id);
});

test('an explicit continuation that changes declared scope permanently invalidates later automatic reuse', async t => {
  const { f, runtime } = await setup(t);
  const owner = actor();
  const first = await seed(runtime, f, owner, 'invalidate-seed');

  const same = runtime.submit(owner, task(f.workspace, 'same-scope-explicit', {
    dsfId: first.dsf_id, controllerEpoch: 1
  }));
  await complete(runtime, f, owner, same);
  const autoAfterSame = runtime.submit(owner, task(f.workspace, 'auto-after-same'));
  assert.equal(autoAfterSame.dsf_id, first.dsf_id);
  await complete(runtime, f, owner, autoAfterSame);

  const changed = runtime.submit(owner, task(f.workspace, 'changed-scope-explicit', {
    dsfId: first.dsf_id, controllerEpoch: 1, capability: 'text-only'
  }));
  assert.equal(changed.dsf_id, first.dsf_id);
  await complete(runtime, f, owner, changed);
  assert.equal(runtime.state.dsfs[first.dsf_id].auto_reuse_invalidated, true);

  const back = runtime.submit(owner, task(f.workspace, 'back-to-original-explicit', {
    dsfId: first.dsf_id, controllerEpoch: 1
  }));
  await complete(runtime, f, owner, back);
  const after = runtime.submit(owner, task(f.workspace, 'after-invalidation'));
  assert.notEqual(after.dsf_id, first.dsf_id);
  assert.equal(after.session_reuse.reason, 'no_idle_match');
});
