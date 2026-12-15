import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { createAgyCandidateQualifier, verifyGoogleAgyPublisher } from '../bridges/provider/agy-candidate-qualification.mjs';

const executable = 'C:\\host\\verified\\agy.exe';
const cwd = path.resolve(path.sep, 'host', 'temporary', 'qualification');
const digest = 'a'.repeat(64);
const generation = 'b'.repeat(64);
const registry = '87c25834bedc27f810079b457e6425c7b4c54e3fc0bacd74ccead610fd82c997';
const first = '12345678-1111-2222-3333-444444444444';
const second = '22345678-1111-2222-3333-444444444444';
const providers = Object.fromEntries([
  ['gemini', 'gemini-4-hydrogen-low'], ['antigravity-claude', 'claude-sonnet-5-5-low']
].map(([backend, model]) => [backend, {
  model, version: '1.5.25', enabled: true, strictTextOnly: true, proxy: 'http://127.0.0.1:3128',
  capabilities: { readOnly: false, workspaceWrite: false, commands: false }
}]));
const settings = { toolPermission: 'strict', allowNonWorkspaceAccess: false, modelProvider: '',
  permissions: { allow: [], ask: [], deny: ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'] } };
const usagePayload = () => ({
  status: 'SUCCESS', num_turns: 0, usage: { total_tokens: 0 },
  command: { name: 'usage', data: { groups: ['gemini', '3p'].map(group => ({
    buckets: ['5h', 'weekly'].map(window => ({
      id: group + '-' + window, window, remaining_fraction: 0.5
    }))
  })) } }
});

function fixture(overrides = {}) {
  const events = [];
  const input = [];
  const modelCalls = [];
  let stamp = 'file-stable';
  let alive = false;
  let launches = 0;
  let workspaces = 0;
  const qualify = createAgyCandidateQualifier({
    platform: 'win32',
    inspect: () => stamp,
    publisher: async () => { events.push('publisher'); return overrides.signed ?? true; },
    hash: async () => { events.push('hash'); return overrides.hash ?? digest; },
    scratch: () => {
      const directory = path.join(cwd, String(workspaces++));
      events.push('scratch');
      return { cwd: directory, dispose: () => events.push('dispose') };
    },
    prepare: (task, configured, root, allowWrite) => {
      assert.equal(task.prompt, '');
      assert.equal(task.sessionId, undefined);
      assert.equal(task.cwd, root);
      assert.equal(allowWrite, false);
      assert.equal(configured.pinnedTextProgram, true);
      const model = task.model;
      events.push('preflight:' + model);
      modelCalls.push(model);
      return { executable, version: '1.5.30', model, agent: 'ai-rule-worker-text', permissionMode: 'strict',
        defaultWindowsLogin: overrides.defaultWindowsLogin ?? true, confirmDefaultWindowsLogin: () => true,
        env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
        args: ['--input-format', 'stream-json', '--output-format', 'stream-json', '--mode', 'default',
          '--disable-slash-commands', '--model', model, '--agent', 'ai-rule-worker-text', '--settings', JSON.stringify(settings)],
        input: 'fixture sentinel never sent',
        tools: ['ask_question']
      };
    },
    start: (program, args, options) => {
      assert.equal(program, executable);
      assert.equal(alive, false);
      assert.equal(options.shell, false);
      assert.equal(options.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
      alive = true;
      const ordinal = launches++;
      assert.equal(options.cwd, path.join(cwd, String(ordinal)));
      const label = ordinal === 0 ? 'gemini' : 'claude';
      events.push('start:' + label);
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new Writable({ write(chunk, encoding, done) { input.push(chunk.toString()); done(); } });
      const finish = (exitSignal = null) => {
        if (!alive) return;
        alive = false;
        events.push('exit:' + label);
        child.emit('close', exitSignal ? null : overrides.exitCode ?? 0, exitSignal);
      };
      child.kill = () => { finish('SIGTERM'); return true; };
      child.stdin.once('finish', () => {
        if (overrides.slowFirstExit && ordinal === 0) setTimeout(finish, 1500);
        else finish();
      });
      queueMicrotask(() => {
        if (overrides.noInit) { finish(); return; }
        const model = args[args.indexOf('--model') + 1];
        const frame = { event: 'init', conversation_id: ordinal === 0 ? first : second,
          init: { model, cwd: options.cwd, agent: 'ai-rule-worker-text', permission_mode: 'strict', tools: ['ask_question'] } };
        const offered = overrides.frame?.(frame, ordinal) ?? frame;
        if (overrides.programChanges) stamp = 'different-inode';
        const extra = overrides.extraFrame ? '\n' + JSON.stringify(overrides.extraFrame) : '';
        child.stdout.write(JSON.stringify(offered) + extra + '\n');
      });
      return child;
    },
    run: async (program, args, options) => {
      assert.equal(program, executable);
      assert.equal(alive, false);
      assert.deepEqual(args, ['usage', '--json']);
      assert.equal(options.cwd, path.join(cwd, '2'));
      assert.equal(options.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
      events.push('quota');
      const value = usagePayload();
      overrides.modifyQuota?.(value);
      return overrides.quotaError ?? { stdout: JSON.stringify(value) };
    },
    clock: () => Date.parse('2026-12-09T00:00:00Z')
  });
  const request = { executable, sha256: digest, providers, accountProof: overrides.proof ?? (() => generation),
    signal: overrides.signal };
  return { qualify: () => qualify(request), events, input, modelCalls };
}

test('the unknown signed version qualifies with both strict zero-input witnesses and four quota windows', async () => {
  const local = fixture();
  assert.deepEqual(await local.qualify(), { version: '1.5.30', compatibilityRegistryHash: registry });
  assert.deepEqual(local.modelCalls, ['gemini-4-hydrogen-low', 'claude-sonnet-5-5-low']);
  assert.deepEqual(local.events.filter(event => !event.startsWith('preflight:')),
    ['publisher', 'hash', 'scratch', 'start:gemini', 'exit:gemini', 'scratch', 'start:claude', 'exit:claude',
      'scratch', 'quota', 'dispose', 'dispose', 'dispose']);
  assert.deepEqual(local.input, []);
});

test('a compatible signed update still qualifies when AGY returns an elapsed quota boundary', async () => {
  const local = fixture({ modifyQuota(value) {
    const window = value.command.data.groups[1].buckets.find(bucket => bucket.id === '3p-5h');
    window.remaining_fraction = 1;
    window.reset_time = '1970-01-01T00:00:00Z';
  } });
  assert.deepEqual(await local.qualify(), { version: '1.5.30', compatibilityRegistryHash: registry });
  assert.deepEqual(local.input, []);
});

test('valid strict init permits a slow natural exit after EOF without sending a prompt', async () => {
  const local = fixture({ slowFirstExit: true });
  assert.equal((await local.qualify()).version, '1.5.30');
  assert.deepEqual(local.input, []);
});

test('an untrusted publisher or wrong digest cannot launch the installed program', async () => {
  const unsigned = fixture({ signed: false });
  await assert.rejects(unsigned.qualify, { code: 'AGY_CANDIDATE_UNTRUSTED' });
  assert.deepEqual(unsigned.events, ['publisher']);
  const changed = fixture({ hash: 'c'.repeat(64) });
  await assert.rejects(changed.qualify, { code: 'AGY_CANDIDATE_UNTRUSTED' });
  assert.deepEqual(changed.events, ['publisher', 'hash']);
  assert.equal(await verifyGoogleAgyPublisher('\\\\remote\\program\\agy.exe'), false);
});

test('changed model, cwd, permission, agent, or registry fails the original strict stream gate', async () => {
  for (const [init, difference] of [
    [{ model: 'gemini-other' }, 'model'], [{ cwd: path.join(cwd, 'unapproved') }, 'working-directory'],
    [{ permission_mode: 'always-proceed' }, 'permission-mode'], [{ agent: 'other-agent' }, 'agent'],
    [{ tools: ['ask_question', 'read_file'] }, 'tool-registry']
  ]) {
    const local = fixture({ frame: frame => ({ ...frame, init: { ...frame.init, ...init } }) });
    await assert.rejects(local.qualify, { code: 'AGY_CANDIDATE_INCOMPATIBLE', difference });
    assert.ok(!local.events.includes('quota'));
    assert.deepEqual(local.input, []);
  }
});

test('exit zero without init and exit nonzero after init both fail closed', async () => {
  for (const spec of [{ noInit: true }, { exitCode: 1 }]) {
    const local = fixture(spec);
    await assert.rejects(local.qualify, { code: 'AGY_CANDIDATE_INCOMPATIBLE' });
    assert.ok(!local.events.includes('start:claude'));
  }
});

test('unexpected tool work or generated text after init cannot qualify', async () => {
  for (const extraFrame of [
    { event: 'step_update', step_update: { step_type: 'tool', tool_name: 'read_file' } },
    { event: 'result', result: { status: 'SUCCESS', response: 'unexpected', num_turns: 0, usage: { total_tokens: 0 } } }
  ]) {
    const local = fixture({ extraFrame });
    await assert.rejects(local.qualify, { code: 'AGY_CANDIDATE_INCOMPATIBLE' });
    assert.deepEqual(local.input, []);
  }
});

test('a repeated native session, changed candidate or changed login proof blocks promotion', async () => {
  const old = fixture({ frame: frame => ({ ...frame, conversation_id: first }) });
  await assert.rejects(old.qualify, { code: 'AGY_CANDIDATE_INCOMPATIBLE' });
  const changed = fixture({ programChanges: true });
  await assert.rejects(changed.qualify, { code: 'AGY_CANDIDATE_UNTRUSTED' });
  let read = 0;
  const switched = fixture({ proof: () => read++ === 0 ? generation : 'c'.repeat(64) });
  await assert.rejects(switched.qualify, { code: 'AGY_CANDIDATE_LOGIN_REQUIRED' });
  assert.ok(!switched.events.includes('quota'));
});

test('missing default Windows login or an unavailable approved proof blocks native init', async () => {
  for (const spec of [{ defaultWindowsLogin: false }, { proof: () => null }, { proof: () => { throw Error('private'); } }]) {
    const local = fixture(spec);
    await assert.rejects(local.qualify, { code: 'AGY_CANDIDATE_LOGIN_REQUIRED' });
    assert.ok(!local.events.includes('start:gemini'));
  }
});

test('partial quota, any paid turn, nonzero tokens, or missing counters do not qualify', async () => {
  const cases = [x => x.command.data.groups[0].buckets.pop(), x => { x.num_turns = 1; },
    x => { x.usage.total_tokens = 20; }, x => { x.usage.input_tokens = 1; }, x => { delete x.num_turns; }];
  for (const modifyQuota of cases) {
    const local = fixture({ modifyQuota });
    await assert.rejects(local.qualify, { code: 'AGY_CANDIDATE_QUOTA_UNVERIFIED' });
  }
});

test('quota errors expose only fixed login, network, and timeout classifications', async () => {
  for (const [quotaError, code] of [
    [{ error: { code: 1 }, stderr: 'Please sign in private account' }, 'AGY_CANDIDATE_LOGIN_REQUIRED'],
    [{ error: { code: 'ECONNREFUSED' }, stderr: 'private proxy' }, 'AGY_CANDIDATE_NETWORK'],
    [{ error: { killed: true }, stderr: 'private trace' }, 'AGY_CANDIDATE_TIMEOUT']
  ]) {
    const local = fixture({ quotaError });
    await assert.rejects(local.qualify, error => error.code === code && !error.message.includes('private'));
  }
});

test('abort cannot leave a candidate qualified or start a process', async () => {
  const controller = new AbortController();
  controller.abort(new Error('private cancellation message'));
  const local = fixture({ signal: controller.signal });
  await assert.rejects(local.qualify, { code: 'AGY_CANDIDATE_ABORTED' });
  assert.deepEqual(local.events, []);
});
