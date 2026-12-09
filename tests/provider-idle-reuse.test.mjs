import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { ProviderTasks } from '../bridges/provider/tasks.mjs';
import { idleProviderSessions } from '../bridges/provider/session-reuse.mjs';

test('idle selection requires a recent successful receipt, trusted archive status and known context size', () => {
  const at = Date.parse('2026-12-08T00:00:00Z');
  const id = randomUUID();
  const completed = {
    backend: 'gemini', task_id: randomUUID(), session_id: id, status: 'completed',
    created_at: '2026-12-07T00:00:00Z', ended_at: '2026-12-07T00:00:01Z',
    configured_model: 'model', returned_model: 'model', reuse_proof: 'local-opaque-proof',
    cumulative_usage: { input_tokens: 1000, output_tokens: 200, cache_read_tokens: 25 }
  };
  const query = {
    backend: 'gemini', scope: 'verified-root', proof: completed.reuse_proof,
    model: 'model', prompt: 'short', at, isArchived: key => {
      assert.equal(key, 'provider:gemini:verified-root:' + id);
      return false;
    }
  };
  const lookup = (records = [completed], overrides = {}) => idleProviderSessions(records, { ...query, ...overrides });
  assert.deepEqual(lookup(), [completed]);
  assert.deepEqual(lookup([completed], { proof: null }), []);
  assert.deepEqual(lookup([completed], { isArchived: () => true }), []);
  assert.deepEqual(lookup([completed], { isArchived: () => undefined }), []);
  assert.deepEqual(lookup([completed], { at: Date.parse('2026-12-14T00:00:01Z') }), []);
  assert.deepEqual(lookup([{ ...completed, returned_model: 'unverified' }]), []);
  assert.deepEqual(lookup([{ ...completed, cumulative_usage: null }]), []);
  assert.deepEqual(lookup([completed], { prompt: '字'.repeat(20000) }), []);
  for (const status of ['running', 'unknown_after_disconnect', 'failed', 'cancelled', 'timed_out', 'refused']) {
    assert.deepEqual(lookup([completed, { ...completed, session_id: null, requested_session_id: id, status,
      task_id: randomUUID(), created_at: '2026-12-07T01:00:00Z', ended_at: '2026-12-07T01:00:01Z' }]), [], status);
  }
});

test('text provider starts use native continuation flags only for a matching verified idle session', async t => {
  const temp = fs.realpathSync.native(os.tmpdir());
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(temp, 'dsh-provider-idle-')));
  assert.equal(path.dirname(dir), temp);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profile = path.join(dir, '.gemini', 'config', 'agents');
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'ai-rule-worker-text.md'), 'offline worker profile');
  t.mock.method(os, 'homedir', () => dir);
  const readFile = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (filename, ...args) =>
    filename instanceof URL && filename.pathname.endsWith('/antigravity/ai-rule-worker-text.md')
      ? 'offline worker profile' : readFile(filename, ...args));

  const suffix = process.platform === 'win32' ? '.exe' : '';
  const agy = path.join(dir, 'agy' + suffix);
  const claude = path.join(dir, 'claude' + suffix);
  fs.writeFileSync(agy, '', { mode: 0o700 });
  fs.writeFileSync(claude, '', { mode: 0o700 });
  const nativeStarts = [];
  const turns = new Map();
  let beforeInit = null;
  let hold = false;
  t.mock.method(childProcess, 'spawnSync', (filename, args) => {
    assert.deepEqual(args, ['--version']);
    return { status: 0, stdout: filename === agy ? '1.5.25' : '2.1.314', stderr: '' };
  });
  t.mock.method(childProcess, 'spawn', (filename, args, { cwd }) => {
    const isAgy = filename === agy;
    const option = isAgy ? '--conversation' : '--resume';
    const index = args.indexOf(option);
    const resumed = index < 0 ? null : args[index + 1];
    const id = resumed ?? randomUUID();
    const model = args[args.indexOf('--model') + 1];
    const activity = { resumed, id, input: [], argv: args };
    nativeStarts.push(activity);
    const child = new EventEmitter();
    child.exitCode = child.signalCode = null;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new Writable({ write(chunk, encoding, done) { activity.input.push(chunk.toString()); done(); } });
    const send = object => child.stdout.write(JSON.stringify(object) + '\n');
    const waiting = hold;
    const event = beforeInit;
    hold = false;
    beforeInit = null;
    activity.finish = () => {
      if (activity.input.length) {
        const turn = (turns.get(id) ?? 0) + 1;
        turns.set(id, turn);
        const usage = { input_tokens: turn * 10, output_tokens: turn };
        if (isAgy) send({ event: 'result', result: { conversation_id: id, status: 'SUCCESS',
          response: 'stub', model, usage, duration_seconds: turn, num_turns: turn } });
        else send({ type: 'result', subtype: 'success', session_id: id, is_error: false, result: 'stub', model, usage });
      }
      child.exitCode = activity.input.length ? 0 : 1;
      child.emit('close', child.exitCode, null);
    };
    queueMicrotask(() => {
      child.emit('spawn');
      event?.();
      if (isAgy) send({ event: 'init', conversation_id: id,
        init: { cwd, agent: args[args.indexOf('--agent') + 1], model, permission_mode: 'strict', tools: ['ask_question'] } });
      else send({ type: 'system', subtype: 'init', session_id: id, cwd, model, permissionMode: 'dontAsk', tools: [] });
      if (!waiting) activity.finish();
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  const definitions = {
    gemini: { model: 'gemini-4-hydrogen-low', executable: agy, version: '1.5.25', strictTextOnly: true },
    'antigravity-claude': { model: 'claude-opus-4-8-thinking', models: ['claude-opus-4-8-thinking'],
      executable: agy, version: '1.5.25', strictTextOnly: true },
    claude: { model: 'claude-sonnet-4-6', executable: claude, version: '2.1.314' }
  };
  const config = Object.fromEntries(Object.entries(definitions).map(([backend, definition]) => [backend, {
    ...definition, enabled: true, capabilities: { readOnly: false }
  }]));
  const provider = new ProviderTasks({ stateDir: path.join(dir, 'provider'), config, workspaceRoot: dir });
  const archived = new Set();
  let account = 'fixture-account-generation-one';
  const options = { sessionReuse: { workspaceRoot: dir, controllerSessionId: 'verified-chat', source: 'subscription',
    accountKeyForLaunch: () => account, isArchived: key => archived.has(key) } };
  const args = (backend, idempotencyKey, extra) => ({
    backend, idempotencyKey, cwd: dir, capability: 'text-only', permissionMode: 'read-only', prompt: 'offline stub',
    ...(backend !== 'claude' ? { acceptAntigravityUsage: true } : {}), ...extra
  });
  const submit = (scope, backend, key, extra = {}, taskOptions = options) => provider.start(scope, args(backend, key, extra), null, taskOptions);
  const wait = (scope, idempotencyKey) => provider.wait(scope, { idempotencyKey, waitMs: 1000 });

  for (const backend of Object.keys(definitions)) {
    const root = 'root-' + backend;
    submit(root, backend, 'seed');
    const first = await wait(root, 'seed');
    assert.equal(first.status, 'completed', backend);
    assert.equal(nativeStarts.at(-1).resumed, null);
    submit(root, backend, 'auto');
    const second = await wait(root, 'auto');
    assert.equal(second.session_id, first.session_id);
    assert.equal(second.session_reused, true);
    assert.equal(nativeStarts.at(-1).argv.includes(backend === 'claude' ? '--resume' : '--conversation'), true);
    assert.equal(Object.hasOwn(second, 'reuse_proof'), false);
    const starts = nativeStarts.length;
    assert.equal(submit(root, backend, 'auto', { newSession: false }).replayed, true);
    assert.equal(nativeStarts.length, starts);
    assert.throws(() => submit(root, backend, 'conflict', { newSession: true, sessionId: first.session_id }),
      { code: 'PROVIDER_INVALID_PARAMS' });

    hold = true;
    submit(root, backend, 'busy-owner');
    assert.equal(nativeStarts.at(-1).resumed, first.session_id);
    const held = nativeStarts.at(-1);
    submit(root, backend, 'parallel');
    assert.equal(nativeStarts.at(-1).resumed, null);
    const parallel = await wait(root, 'parallel');
    held.finish();
    await wait(root, 'busy-owner');
    archived.add('provider:' + backend + ':' + root + ':' + first.session_id);
    archived.add('provider:' + backend + ':' + root + ':' + parallel.session_id);
    submit(root, backend, 'after-archive');
    assert.equal(nativeStarts.at(-1).resumed, null);
    await wait(root, 'after-archive');
    submit(root, backend, 'fresh', { newSession: true });
    assert.equal(nativeStarts.at(-1).resumed, null);
    await wait(root, 'fresh');
  }

  const root = 'source-bound-root';
  submit(root, 'gemini', 'seed');
  const seed = await wait(root, 'seed');
  submit(root, 'gemini', 'different-source', {}, { sessionReuse: { ...options.sessionReuse, source: 'api' } });
  assert.equal(nativeStarts.at(-1).resumed, null);
  await wait(root, 'different-source');
  submit(root, 'gemini', 'different-owner', {}, { sessionReuse: { ...options.sessionReuse, controllerSessionId: 'other-chat' } });
  assert.equal(nativeStarts.at(-1).resumed, null);
  await wait(root, 'different-owner');
  submit(root, 'gemini', 'missing-proof', {}, {});
  assert.equal(nativeStarts.at(-1).resumed, null);
  const oldStyle = await wait(root, 'missing-proof');
  submit(root, 'gemini', 'explicit-old', { sessionId: oldStyle.session_id });
  assert.equal(nativeStarts.at(-1).resumed, oldStyle.session_id);
  assert.equal((await wait(root, 'explicit-old')).session_reused, undefined);
  beforeInit = () => { account = 'fixture-account-generation-two'; };
  submit(root, 'gemini', 'account-change-in-flight');
  const blocked = await wait(root, 'account-change-in-flight');
  assert.equal(nativeStarts.at(-1).resumed, seed.session_id);
  assert.deepEqual(nativeStarts.at(-1).input, []);
  assert.equal(blocked.status, 'not_accepted');
  assert.equal(blocked.error_code, 'PROVIDER_ACCOUNT_CHANGED');
  submit(root, 'gemini', 'new-account');
  assert.equal(nativeStarts.at(-1).resumed, null);
  await wait(root, 'new-account');
  await provider.close();
});
