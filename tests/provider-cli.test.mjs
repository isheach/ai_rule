import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import test from 'node:test';
import { ProviderTasks, validateProviderConfig } from '../bridges/provider/tasks.mjs';
import { providerPermissions, validateProviderAdmission } from '../bridges/provider/config.mjs';
import { ProviderStream } from '../bridges/provider/protocol.mjs';
import { dispatchPath } from '../bridges/dispatch/path.mjs';
import { sha256 } from '../bridges/hy4/policy.mjs';

const scope = 'provider-test-root';
const workspaceWrite = { permissionMode: 'workspace-write', capability: 'workspace-write' };
const skip = process.platform === 'win32' ? 'The subprocess fixture has a POSIX executable shebang.' : false;
const query = value => ({ taskId: value.task_id, idempotencyKey: value.idempotency_key, waitMs: 5000 });

function setup(t, alter = value => value) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rule-provider-'));
  const stateDir = path.join(base, 'state');
  const cwd = fs.mkdirSync(path.join(base, 'workspace'), { recursive: true });
  const bin = fs.mkdirSync(path.join(base, 'bin'), { recursive: true });
  const providers = {};
  const readers = [];
  t.after(async () => {
    await Promise.all(readers.map(tasks => tasks.close()));
    fs.rmSync(base, { recursive: true, force: true });
  });
  for (const [backend, binary] of [['gemini', 'agy'], ['claude', 'claude']]) {
    const executable = path.join(bin, binary);
    fs.copyFileSync(new URL('./fake-provider-cli.mjs', import.meta.url), executable);
    fs.chmodSync(executable, 0o755);
    providers[backend] = { executable, capabilities: { workspaceWrite: true, ...(backend === 'claude' ? { commands: true } : {}) } };
  }
  const agents = path.join(cwd, '.agents', 'agents');
  fs.mkdirSync(agents, { recursive: true });
  const shipped = fileURLToPath(new URL('../bridges/provider/antigravity/', import.meta.url));
  for (const entry of fs.readdirSync(shipped)) fs.copyFileSync(path.join(shipped, entry), path.join(agents, entry));
  const options = { stateDir, config: alter(providers), workspaceRoot: cwd, allowWrite: true };
  function open() {
    const tasks = new ProviderTasks(options);
    readers.push(tasks);
    return tasks;
  }
  return { cwd, base, agents, stateDir, options, open, tasks: open(),
    calls: binary => {
      const log = path.join(bin, `${binary}.calls`);
      return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    },
    start: (backend, key, prompt, extras) => ({ cwd, backend, idempotencyKey: key, prompt, ...extras }) };
}

test('provider configuration is opt-in and checks the native CLI name and explicit scope capabilities', () => {
  assert.deepEqual(validateProviderConfig(), {});
  assert.deepEqual(validateProviderConfig({ claude: {} }).claude.capabilities,
    { readOnly: true, workspaceWrite: false, commands: false });
  assert.throws(() => validateProviderConfig({ gemini: { executable: 'gemini' } }), /native agy/);
  assert.throws(() => validateProviderConfig({ claude: { args: ['--any'] } }), /only enabled/);
  assert.throws(() => validateProviderConfig({ claude: { capabilities: { commands: true } } }), /workspaceWrite/);
});

test('new provider work inherits eligible writes, explicit text stays read-only, and replay keeps the original mode', () => {
  const config = validateProviderConfig({ claude: { capabilities: { workspaceWrite: true } } }).claude;
  const task = { backend: 'claude' };
  assert.deepEqual(providerPermissions(task, config, true), workspaceWrite);
  assert.equal(providerPermissions(task, config, true, 'read-only').permissionMode, 'read-only');
  assert.deepEqual(providerPermissions({ ...task, capability: 'workspace-write' }, config, true), workspaceWrite);
  assert.equal(providerPermissions({ ...task, capability: 'text-only' }, config, true).permissionMode, 'read-only');
  assert.equal(providerPermissions(task, config, false).permissionMode, 'read-only');
  const strict = { ...config, strictTextOnly: true, requireUsageConsent: true };
  const writeTask = { backend: 'gemini', commands: [], acceptAntigravityUsage: true, ...workspaceWrite };
  assert.equal(providerPermissions({ backend: 'gemini', capability: 'default' }, strict, true).capability, 'text-only');
  assert.deepEqual(providerPermissions({ backend: 'gemini', commands: ['npm test'] }, strict, true), workspaceWrite);
  assert.throws(() => validateProviderAdmission(writeTask, strict, true), { code: 'PROVIDER_SCOPE_UNSUPPORTED' });
});

test('provider retry history counts rejected continuations but uses an accepted session to prove identity', t => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'provider-attempt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tasks = new ProviderTasks({ stateDir: dir, config: {}, workspaceRoot: dir });
  const directory = tasks.directory(scope, true);
  const session = 'a0000000-0000-4000-8000-000000000000';
  const request = { backend: 'gemini', cwd: dir, capability: 'text-only', permissionMode: 'read-only', sessionId: session };
  const original = 'b0000000-0000-4000-8000-000000000001';
  const write = (n, status, session_id) => {
    const key = 'attempt-' + n;
    fs.writeFileSync(path.join(directory, 'task-' + sha256(key) + '.json'), JSON.stringify({ schema: 1, scope, idempotency_key: key,
      task_id: original.slice(0, -1) + n, requested_session_id: n === 1 ? null : session, session_id,
      backend: 'gemini', cwd: dir, capability: 'text-only', permission_mode: 'read-only', status,
      created_at: new Date(n * 1000).toISOString(), attempt_number: n, original_task_id: original }));
  };
  write(1, 'failed', session);
  assert.throws(() => tasks.start(scope, { backend: 'gemini', cwd: dir, sessionId: session, prompt: 'continue',
    idempotencyKey: 'inherit-session-access' }), { code: 'PROVIDER_NOT_CONFIGURED' });
  write(2, 'not_accepted', null);
  const { previous, attempt } = tasks.previous(directory, scope, request);
  assert.equal(previous.task_id, original);
  assert.deepEqual(attempt, { attempt_number: 3, original_task_id: original });
  write(3, 'not_accepted', null);
  assert.throws(() => tasks.previous(directory, scope, request), { code: 'EXECUTOR_INTERVENTION_REQUIRED' });
});

test('a native tool registry mismatch identifies the field before the task prompt is released', () => {
  const fields = [];
  const stream = new ProviderStream({ backend: 'gemini', cwd: process.cwd() },
    { tools: ['read_file'], model: 'gemini-fixture', agent: 'agent' },
    { onScopeMismatch: field => fields.push(field), onReady: () => assert.fail('sent prompt'), onSession: () => assert.fail('accepted session') });
  stream.gemini({ event: 'init', init: { cwd: process.cwd(), tools: ['unexpected'], model: 'gemini-fixture', agent: 'agent' } });
  assert.deepEqual(fields, ['tool_registry']);
});

test('Gemini and both Claude text routes deliver answers despite catalog changes and incidental diagnostics', () => {
  const session = 'a0000000-0000-4000-8000-000000000013';
  for (const backend of ['gemini', 'antigravity-claude', 'claude']) {
    const agy = backend !== 'claude';
    const task = { backend, capability: 'text-only', cwd: process.cwd() };
    const launch = { agent: 'text-worker', model: 'chosen', permissionMode: agy ? 'strict' : undefined, tools: agy ? ['ask_question'] : [] };
    const fields = [];
    let ready = 0;
    const stream = new ProviderStream(task, launch, { onReady: () => ready++, onSession() {}, onScopeMismatch: field => fields.push(field) });
    const init = { cwd: task.cwd, model: launch.model, agent: launch.agent, permission_mode: 'strict', tools: ['extra_builtin'] };
    if (agy) stream.gemini({ event: 'init', init, conversation_id: session });
    else stream.claude({ type: 'system', subtype: 'init', ...init, session_id: session, permissionMode: 'dontAsk' });
    assert.equal(ready, 1);
    stream.diagnostic('An optional integration reports: permission denied.');
    if (agy) stream.gemini({ event: 'result', result: { status: 'SUCCESS', response: 'answer', conversation_id: session } });
    else stream.claude({ type: 'result', subtype: 'success', is_error: false, result: 'answer', session_id: session });
    const receipt = stream.finish(0, null);
    assert.deepEqual([receipt.status, receipt.answer, receipt.permission_denials], ['completed', 'answer', 0]);
    assert.deepEqual(fields, []);
    stream.tool('extra_builtin');
    assert.deepEqual(fields, ['tool_event']);
  }
});

test('a clean exit with blank text is a reportable failure, not a completed answer', () => {
  const session = 'a0000000-0000-4000-8000-000000000012';
  const task = { backend: 'gemini', capability: 'text-only', cwd: process.cwd() };
  const stream = new ProviderStream(task, { permissionMode: 'strict', tools: [], model: 'chosen', agent: 'worker' },
    { onReady() {}, onSession() {}, onScopeMismatch: assert.fail });
  stream.gemini({ event: 'init', conversation_id: session,
    init: { cwd: task.cwd, permission_mode: 'strict', agent: 'worker', model: 'chosen', tools: [] } });
  stream.gemini({ event: 'result', result: { status: 'SUCCESS', response: '  ', conversation_id: session } });
  const outcome = stream.finish(0, null);
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.error_code, 'PROVIDER_EMPTY_RESPONSE');
});

test('Claude write hook enforces nested host read-only paths even when the parent scope permits edits', t => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'provider-hook-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const readonly = path.join(dir, 'readonly');
  fs.mkdirSync(readonly);
  const grant = { cwd: dir, commands: [], writes: [], writeScopes: [{ path: dir, operations: ['create'] }],
    hostWriteRules: [[{ path: dir, write: true }, { path: readonly, write: false }]] };
  for (const [folder, expected] of [[dir, undefined], [readonly, 'deny']]) {
    const event = { cwd: dir, hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path.join(folder, 'file.txt'), content: 'ok' } };
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../bridges/provider/claude-scope-hook.mjs', import.meta.url))],
      { input: JSON.stringify(event), encoding: 'utf8', env: { ...process.env, AI_RULE_CLAUDE_SCOPE: JSON.stringify(grant) } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).hookSpecificOutput?.permissionDecision, expected);
  }
});

test('Antigravity runs the native workspace profile, recovers and resumes the exact conversation with usage deltas', { skip }, async t => {
  const { cwd, tasks, calls, open, start } = setup(t);
  const route = dispatchPath({ dispatchVia: 'entry', allowedAgents: ['gemini'] });
  const initialInput = start('gemini', 'gemini-first', 'fixture:write', { ...workspaceWrite, dispatchPath: route, parentIdempotencyKey: 'parent' });
  const initial = tasks.start(scope, initialInput);
  assert.equal(initial.status, 'running');
  const done = await tasks.wait(scope, query(initial));
  assert.equal(done.status, 'completed');
  assert.equal(done.configured_model, 'gemini-3.6-flash-medium');
  assert.equal(done.model, done.configured_model);
  assert.equal(done.cli_version, '1.5.14');
  assert.deepEqual(done.dispatch_path, route);
  assert.equal(done.parent_idempotency_key, 'parent');
  assert.deepEqual(done.usage, { input_tokens: 8, output_tokens: 2, cache_read_tokens: 1 });
  assert.equal(done.tool_requests.write_file, 1);
  assert.match(fs.readFileSync(path.join(cwd, 'worker-output.txt'), 'utf8'), /synthetic provider process/);
  assert.equal(calls('agy').length, 2);
  const firstArgs = calls('agy')[1];
  assert.equal(firstArgs.includes('--dangerously-skip-permissions'), false);
  assert.equal(firstArgs.includes(initialInput.prompt), false);
  await tasks.close();

  const reopened = open();
  assert.equal(reopened.get(scope, { taskId: done.task_id }).session_id, done.session_id);
  assert.equal(reopened.start(scope, initialInput).replayed, true);
  assert.equal(calls('agy').length, 2);
  assert.throws(() => reopened.start(scope, { ...initialInput, prompt: 'different' }), { code: 'PROVIDER_IDEMPOTENCY_CONFLICT' });
  const resumed = reopened.start(scope, start('gemini', 'gemini-resume', 'fixture:resume', { ...workspaceWrite, sessionId: done.session_id }));
  const end = await reopened.wait(scope, query(resumed));
  assert.equal(end.status, 'completed');
  assert.equal(end.session_id, done.session_id);
  assert.deepEqual(end.cumulative_usage, { input_tokens: 15, output_tokens: 5, cache_read_tokens: 10 });
  assert.deepEqual(end.usage, { input_tokens: 7, output_tokens: 3, cache_read_tokens: 9 });
  assert.equal(end.num_turns, 1);
  assert.equal(end.duration_ms, 1000);
  assert.deepEqual(calls('agy').at(-1).slice(-2), ['--conversation', done.session_id]);
  assert.throws(() => reopened.get('other-root', query(resumed)), { code: 'PROVIDER_TASK_NOT_FOUND' });
  assert.throws(() => reopened.start('other-root', start('gemini', 'wrong-root', 'go', { ...workspaceWrite, sessionId: done.session_id })),
    { code: 'PROVIDER_SESSION_SCOPE_MISMATCH' });
});

test('Claude restricts tool availability, records per-turn usage and resuming never double counts cumulative estimates', { skip }, async t => {
  const { tasks, calls, start } = setup(t);
  process.env.FIXTURE_ACCESS_TOKEN = 'do-not-publish-fixture';
  t.after(() => { delete process.env.FIXTURE_ACCESS_TOKEN; });
  const initial = tasks.start(scope, start('claude', 'claude-first', 'fixture:redaction', { capability: 'text-only' }));
  const done = await tasks.wait(scope, query(initial));
  assert.equal(done.status, 'completed');
  assert.equal(done.answer, 'API_KEY=[REDACTED]; escaped=false');
  assert.equal(done.returned_model, 'claude-sonnet-fixture');
  assert.deepEqual(done.usage, { input_tokens: 8, output_tokens: 2 });
  assert.equal(done.cumulative_estimated_cost_usd, 0.01);
  assert.equal(done.estimated_cost_usd, 0.01);
  const args = calls('claude')[1];
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.ok(args.includes('--restricted'));
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(args.includes('mcp__*'));
  assert.equal(args.includes('--bare'), false);
  const resume = tasks.start(scope, start('claude', 'claude-resume', 'fixture:resume', { sessionId: done.session_id, capability: 'text-only' }));
  const result = await tasks.wait(scope, query(resume));
  assert.equal(result.session_id, done.session_id);
  assert.equal(result.cumulative_estimated_cost_usd, 0.03);
  assert.ok(Math.abs(result.estimated_cost_usd - 0.02) < 1e-9);
  assert.deepEqual(result.usage, done.usage);
  assert.deepEqual(calls('claude').at(-1).slice(-2), ['--resume', done.session_id]);
});

test('Claude executes only explicit approved Bash calls and enforces exact file content and operation authorizations', { skip }, async t => {
  const { tasks, cwd, calls, start } = setup(t);
  const target = path.join(cwd, 'worker-output.txt');
  const goodHash = sha256('workspace write from the synthetic provider process\n');
  const command = 'node --version';
  let started = tasks.start(scope, start('claude', 'guarded-write', 'fixture:write', { ...workspaceWrite,
    writes: [{ path: target, mode: 'create', content_sha256: goodHash }], commands: [command] }));
  const good = await tasks.wait(scope, query(started));
  assert.equal(good.status, 'completed');
  assert.equal(fs.existsSync(target), true);
  assert.equal(JSON.parse(calls('claude')[1][calls('claude')[1].indexOf('--settings') + 1]).hooks.PreToolUse[0].hooks[0].onFailure, 'block');
  started = tasks.start(scope, start('claude', 'denied-write', 'fixture:write', { ...workspaceWrite,
    writes: [{ path: target, mode: 'create', content_sha256: goodHash }] }));
  assert.equal((await tasks.wait(scope, query(started))).status, 'refused');
  started = tasks.start(scope, start('claude', 'guarded-command', `fixture:command\n${command}`, { ...workspaceWrite, commands: [command] }));
  assert.equal((await tasks.wait(scope, query(started))).status, 'completed');
  assert.equal(fs.readFileSync(path.join(cwd, 'approved-command.txt'), 'utf8'), command);
  started = tasks.start(scope, start('claude', 'denied-command', 'fixture:command\nls', { ...workspaceWrite, commands: [command] }));
  const denied = await tasks.wait(scope, query(started));
  assert.equal(denied.status, 'refused');
  assert.equal(denied.permission_denials, 1);
  assert.equal(fs.readFileSync(path.join(cwd, 'approved-command.txt'), 'utf8'), command);
});

test('scope disagreements and configured absences reject before even probing a CLI', { skip }, t => {
  const { tasks, cwd, base, calls, agents, start } = setup(t, config => {
    config.claude.executable = path.join(path.dirname(config.claude.executable), 'missing', 'claude');
    return config;
  });
  assert.throws(() => tasks.start(scope, start('gemini', 'scoped-command', 'try', { ...workspaceWrite, commands: ['node --version'] })),
    { code: 'PROVIDER_SCOPE_UNSUPPORTED', admission_state: 'not_accepted' });
  assert.throws(() => tasks.start(scope, start('gemini', 'cutoff', 'try', { dispatchPath: dispatchPath({ stopAt: 'sol' }) })),
    { code: 'DISPATCH_PATH_AGENT_DENIED' });
  assert.throws(() => tasks.start(scope, start('gemini', 'outside', 'try', { cwd: base })), { code: 'PROVIDER_INVALID_PARAMS' });
  assert.throws(() => tasks.start(scope, start('claude', 'missing', 'try')), { code: 'PROVIDER_CLI_UNAVAILABLE' });
  fs.writeFileSync(path.join(agents, 'ai-rule-worker-read.md'), 'different profile');
  assert.throws(() => tasks.start(scope, start('gemini', 'modified-read-profile', 'try',
    { cwd, permissionMode: 'read-only', capability: 'workspace-read' })), { code: 'PROVIDER_PROFILE_UNVERIFIED' });
  fs.writeFileSync(path.join(agents, 'ai-rule-worker-write.md'), 'different profile');
  assert.throws(() => tasks.start(scope, start('gemini', 'modified-write-profile', 'try', { cwd })),
    { code: 'PROVIDER_PROFILE_UNVERIFIED' });
  assert.deepEqual(calls('agy'), []);
  assert.deepEqual(calls('claude'), []);
});

test('soft permission denials, authentication and unconfirmed outcomes preserve distinct states and the original key', { skip }, async t => {
  const { cwd, tasks, calls, open, start } = setup(t);
  const denied = tasks.start(scope, start('gemini', 'soft-denial', 'fixture:denied'));
  const soft = await tasks.wait(scope, query(denied));
  assert.equal(soft.status, 'refused');
  assert.equal(soft.exit_code, 0);
  assert.equal(soft.final.reason.code, 'PROVIDER_PERMISSION_DENIED');
  const login = tasks.start(scope, start('claude', 'needs-login', 'fixture:unauthenticated'));
  const refused = await tasks.wait(scope, query(login));
  assert.equal(refused.status, 'not_accepted');
  assert.equal(refused.error_code, 'PROVIDER_AUTH_REQUIRED');
  assert.doesNotMatch(JSON.stringify(refused), /do-not-publish-fixture/);
  const risky = start('claude', 'lost-outcome', 'fixture:disconnect');
  const issued = tasks.start(scope, risky);
  const lost = await tasks.wait(scope, query(issued));
  assert.equal(lost.status, 'unknown_after_disconnect');
  assert.equal(lost.admission_state, 'unknown');
  assert.match(lost.session_id, /^[a-f0-9-]+$/);
  const second = open();
  assert.equal(second.start(scope, risky).task_id, issued.task_id);
  assert.equal(calls('claude').length, 3);
  const bad = tasks.start(scope, start('gemini', 'wrong-toolset', 'fixture:bad-scope', { model: 'gemini-fixture-wrong-profile' }));
  const mismatch = await tasks.wait(scope, query(bad));
  assert.equal(mismatch.error_code, 'PROVIDER_SCOPE_MISMATCH');
  assert.equal(mismatch.status, 'not_accepted');
  assert.equal(fs.existsSync(path.join(cwd, 'incorrectly-forwarded-prompt.txt')), false);
});

test('a live owner cancels only its child, times out and records terminal outcomes across reconnect', { skip }, async t => {
  const { tasks, open, start } = setup(t);
  const running = tasks.start(scope, start('claude', 'will-cancel', 'fixture:hold'));
  const observer = open();
  assert.equal(observer.get(scope, query(running)).status, 'unknown_after_disconnect');
  assert.equal(observer.cancel(scope, query(running)).cancellation_requested, false);
  assert.equal(tasks.cancel(scope, query(running)).cancellation_requested, true);
  assert.equal((await tasks.wait(scope, query(running))).status, 'cancelled');
  assert.equal(observer.get(scope, query(running)).status, 'cancelled');
  const time = tasks.start(scope, start('gemini', 'will-time-out', 'fixture:hold', { timeoutMs: 1000 }));
  const end = await tasks.wait(scope, query(time));
  assert.equal(end.status, 'timed_out');
  assert.equal(end.error_code, 'PROVIDER_TIMEOUT');
  assert.equal(tasks.hasLiveChildren(), false);
});
