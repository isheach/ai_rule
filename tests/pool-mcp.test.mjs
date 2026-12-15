import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sha256File } from '../bridges/hy4/manifest.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fakeAcp = path.join(root, 'tests', 'fake-codebuddy-acp.mjs');
const mockDsh = path.join(root, 'tests', 'mock-dsh.mjs');
const fakeWorkBuddy = path.join(root, 'tests', 'fake-workbuddy-dsf.mjs');
const temp = () => fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'ai-rule-pool-mcp-'));
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OFFPEAK = '2026-11-16T00:30:00.000Z';
const PEAK = '2026-11-16T02:00:00.000Z';
const PREPEAK = '2026-11-16T00:55:00.000Z';
const HOOK_SHELL = (() => {
  const candidates = process.platform === 'win32'
    ? ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe']
    : ['/bin/bash', '/bin/sh'];
  return candidates.find(value => { try { return fs.statSync(value).isFile(); } catch { return false; } }) ?? null;
})();
const COMMAND_TOOL = process.platform === 'win32' ? 'PowerShell' : 'Bash';
const EXACT_COMMAND = 'Write-Output HY4_OK';
const COMMANDS_TEST = Boolean(HOOK_SHELL) && process.env.HY4_TEST_COMMANDS === '1';

function writeRollout(base, child, parent, hostWrite = true) {
  const day = path.join(base, 'sessions', '2026', '11', '16');
  fs.mkdirSync(day, { recursive: true });
  const cwd = path.join(base, 'workspace');
  const turn = JSON.stringify({ type: 'turn_context', payload: { cwd,
    sandbox_policy: { type: hostWrite ? 'workspace-write' : 'read-only' } } });
  fs.writeFileSync(path.join(day, `rollout-2026-11-16T00-00-00-${child}.jsonl`),
    JSON.stringify({ type: 'session_meta', payload: { id: child, cwd, source: { subagent: { thread_spawn: { parent_thread_id: parent } } } } }) + '\n' + turn + '\n');
  fs.writeFileSync(path.join(day, `rollout-2026-11-16T00-00-01-${parent}.jsonl`),
    JSON.stringify({ type: 'session_meta', payload: { id: parent, cwd, source: 'vscode', originator: 'codex_work_desktop' } }) + '\n' + turn + '\n');
}

function fixture({ clock = OFFPEAK, hy4 = false, runningCap = 3, acpMode = 'normal', allowWrite = false, allowCommands = false } = {}) {
  const base = temp();
  const child = id(41), parent = id(42);
  writeRollout(base, child, parent);
  const workspace = path.join(base, 'workspace'); fs.mkdirSync(workspace);
  const schedule = path.join(base, 'schedule.json');
  fs.writeFileSync(schedule, JSON.stringify({
    enabled: true, timezone: 'Asia/Shanghai', weekdayPeakWindows: ['09:00-12:00', '14:00-18:00'],
    stopNewTasksBeforePeakMinutes: 10, checkpointNoticeMinutes: 5,
    rejectTaskIfBudgetExceedsWindow: true, hardStopAtPeak: true, resumeAutomatically: false
  }));
  const config = {
    pool_root: path.join(base, 'pool'), dsh_entry: mockDsh, schedule_config: schedule,
    workspace_root: workspace, context_dir: path.join(base, 'contexts'), allow_write: allowWrite,
    running_cap: runningCap, ttl_hours: 24
  };
  if (hy4) {
    const configDir = path.join(base, 'hy4-config'), hy4Workspace = path.join(base, 'hy4-workspace');
    fs.mkdirSync(configDir); fs.mkdirSync(hy4Workspace);
    fs.writeFileSync(path.join(configDir, 'mode.txt'), acpMode);
    const manifest = path.join(base, 'hy4-manifest.json');
    fs.writeFileSync(manifest, JSON.stringify({
      schema: 1, node_path: process.execPath, cli_entry: fakeAcp, config_dir: configDir,
      workspace_root: workspace, expected_version: '2.184.0', expected_entry_sha256: sha256File(fakeAcp),
      internet_environment: 'internal',
      ...(allowWrite ? { allow_workspace_write: true } : {}),
      ...(allowCommands ? { allow_commands: true, hook_shell_path: HOOK_SHELL } : {})
    }));
    config.hy4_manifest = manifest;
    config.fallback_authorization_ref = 'test-pool-approval';
  }
  const configPath = path.join(base, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config));
  return { base, child, parent, workspace, config, configPath, clock };
}

function run(file, args, env) {
  const p = spawn(process.execPath, [file, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = '', err = '';
  p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
  return new Promise(resolve => p.on('close', code => resolve({ code, out, err })));
}

async function issueContext(f, child = f.child) {
  const result = await run(path.join(root, 'tests', 'pool-context-fixture.mjs'),
    ['--config', f.configPath, '--clock', f.clock], { CODEX_HOME: f.base, CODEX_THREAD_ID: child });
  assert.equal(result.code, 0, result.err);
  return JSON.parse(result.out).context_ref;
}

function mcpClient(child) {
  let buffer = '', seq = 0;
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let pos;
    while ((pos = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, pos); buffer = buffer.slice(pos + 1);
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      const waiter = pending.get(message.id);
      if (!waiter) continue;
      pending.delete(message.id);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
  });
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const idValue = ++seq;
    const timer = setTimeout(() => { pending.delete(idValue); reject(Error(`MCP timeout: ${method}`)); }, 20000);
    pending.set(idValue, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: idValue, method, params }) + '\n');
  });
  return {
    rpc,
    async init() { return rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'pool-test', version: '1' } }); },
    async call(name, args) {
      if(['run_pool_task','start_pool_task','preflight_pool_task'].includes(name))args={backend:'DSH',...args};
      const message = await rpc('tools/call', { name, arguments: args });
      assert.ok(message.result, JSON.stringify(message.error));
      let parsed;
      try { parsed = JSON.parse(message.result.content[0].text); } catch { parsed = null; }
      if (message.result.isError) {
        if (message.result.structuredContent?.error) {
          const error = Error(message.result.content[0].text);
          error.code = message.result.structuredContent.error.code;
          error.admission_state = message.result.structuredContent.error.admission_state;
          error.structured = message.result.structuredContent;
          throw error;
        }
        // A JSON status receipt (cancel/unknown/failed) is a domain result, not
        // a typed protocol/admission error. Non-JSON text is a tool error.
        if (!parsed || typeof parsed !== 'object') throw Error(message.result.content[0].text);
      }
      return { ...message.result, parsed };
    }
  };
}

async function startServer(f, clock = f.clock, extra = []) {
  const child = spawn(process.execPath, [path.join(root, 'tests', 'pool-mcp-fixture.mjs'),
    '--config', f.configPath, '--clock', clock, '--sessions-root', path.join(f.base, 'sessions'), ...extra],
  { env: { ...process.env, CODEX_HOME: f.base }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.on('data', d => stderr += d);
  const client = mcpClient(child);
  await client.init();
  return { child, client, get stderr() { return stderr; } };
}

async function stop(server) {
  if (server.child.exitCode !== null) return;
  server.child.stdin.end();
  await Promise.race([
    new Promise(resolve => server.child.once('close', resolve)),
    new Promise(resolve => setTimeout(resolve, 8000))
  ]);
  if (server.child.exitCode === null) server.child.kill('SIGKILL');
}

async function startFixturePeer(t, args, env = {}) {
  const child = spawn(process.execPath, args, {
    env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true
  });
  t.after(() => stop({ child }));
  const client = mcpClient(child);
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  const initialized = await Promise.race([
    client.init(),
    new Promise((_, reject) => child.once('close', code => reject(Error('Fixture exited during initialization (' + code + '): ' + stderr))))
  ]);
  assert.ok(initialized.result, JSON.stringify(initialized.error));
  return client;
}

async function runWorkBuddyHandoff({ scheduler, provider, route, task, context }) {
  assert.equal(route.status, 'workbuddy_pending');
  assert.equal(route.admission_state, 'not_accepted');
  assert.equal(route.task_id, null);
  const dispatch = route.workbuddy_dispatch;
  assert.equal(dispatch.server_name, 'deepseek-v4-flash-workbuddy');
  const discovery = await provider.rpc('tools/list');
  const providerTools = discovery.result.tools;
  assert.ok(providerTools.some(tool => tool.name === dispatch.status_tool));
  const runTool = providerTools.find(tool => tool.name === dispatch.run_tool);
  assert.ok(runTool.inputSchema.properties.profile);

  const { parsed: readiness } = await provider.call(dispatch.status_tool, {});
  assert.equal(readiness.model, dispatch.model);
  assert.equal(readiness.ready, true);
  assert.equal(dispatch.permission_mode, 'read-only');
  const locator = { idempotencyKey: task.idempotencyKey, dispatchId: dispatch.dispatch_id, ...(context ? { context } : {}) };
  const claims = await Promise.all([
    scheduler.call('claim_workbuddy_dsf_dispatch', locator),
    scheduler.call('claim_workbuddy_dsf_dispatch', locator)
  ]);
  const successfulClaims = claims.map(result => result.parsed).filter(result => result.claimed);
  assert.equal(successfulClaims.length, 1);
  assert.equal(claims.filter(result => Object.hasOwn(result.parsed, 'claimToken')).length, 1);
  const { claimToken } = successfulClaims[0];
  const { parsed: actual } = await provider.call(runTool.name, {
    task: task.prompt, directory: task.cwd, profile: readiness.profile,
    ...(dispatch.continuation ? { resumeSession: dispatch.continuation.backend_session_id } : {})
  });
  assert.equal(actual.status, 'completed');
  await assert.rejects(scheduler.call('finish_workbuddy_dsf_dispatch', { ...locator, status: actual.status }), /claim token/);
  const { parsed: final } = await scheduler.call('finish_workbuddy_dsf_dispatch', {
    ...locator, claimToken, status: actual.status, backendTaskId: actual.task_id, backendSessionId: actual.session_id, answer: actual.answer
  });
  assert.equal(final.status, 'completed');
  assert.equal(final.workbuddy_dispatch.backend_task_id, actual.task_id);
  assert.equal(final.workbuddy_dispatch.answer, actual.answer);
  assert.equal(Object.hasOwn(final, 'claimToken'), false);
  return final.workbuddy_dispatch;
}

test('mode 2 pool dispatch reaches the WorkBuddy stdio fixture exactly once, with replay and continuation', async t => {
  const f = fixture({ clock: PEAK, hy4: true });
  const server = await startServer(f);
  t.after(() => stop(server));
  const provider = await startFixturePeer(t, [fakeWorkBuddy]);
  const context = await issueContext(f);
  const { client } = server;
  const state = await client.call('set_pool_schedule', { context, scheduleMode: 2 });
  assert.equal(state.parsed.schedule.mode, 2);
  assert.equal(state.parsed.schedule.new_task_backend, 'workbuddy-dsf');
  assert.equal(state.parsed.schedule.accept_new_tasks, false);

  const task = { context, cwd: f.workspace, prompt: 'peak work', idempotencyKey: 'workbuddy-peak', permissionMode: 'read-only' };
  const { parsed: route } = await client.call('run_pool_task', task);
  assert.deepEqual(taskDirs(f), []);
  assert.equal((await client.call('get_pool_status', { context })).parsed.running, 0);
  assert.equal((await client.call('cancel_pool_task', { context, idempotencyKey: task.idempotencyKey })).parsed.cancelled, false);
  const final = await runWorkBuddyHandoff({ scheduler: client, provider, route, task, context });
  const { parsed: observed } = await client.call('get_pool_task', { context, idempotencyKey: task.idempotencyKey });
  assert.equal(observed.workbuddy_dispatch.backend_task_id, final.backend_task_id);
  const { parsed: replay } = await client.call('start_pool_task', task);
  assert.equal(replay.replayed, true);
  assert.equal(replay.status, 'completed');
  await assert.rejects(client.call('start_pool_task', { ...task, prompt: 'different input' }), /different WorkBuddy/);

  const next = { ...task, prompt: 'peak follow-up', idempotencyKey: 'workbuddy-follow-up', workBuddyContinuationKey: task.idempotencyKey };
  const { parsed: continuation } = await client.call('start_pool_task', next);
  const nextFinal = await runWorkBuddyHandoff({ scheduler: client, provider, route: continuation, task: next, context });
  assert.equal(nextFinal.backend_session_id, final.backend_session_id);
  assert.equal((await provider.call('get_task_bridge_status', {})).parsed.runs, 2);
  assert.deepEqual(taskDirs(f), []);
  await assert.rejects(client.call('start_pool_task', { ...task, idempotencyKey: 'foreign-dsh-session', sessionId: 'foreign' }),
    error => error.code === 'DSH_SESSION_CONFLICT');

  const blockedTask = { ...task, idempotencyKey: 'workbuddy-unavailable' };
  const { parsed: blocked } = await client.call('start_pool_task', blockedTask);
  const { parsed: unavailable } = await client.call('finish_workbuddy_dsf_dispatch', {
    context, idempotencyKey: blockedTask.idempotencyKey, dispatchId: blocked.workbuddy_dispatch.dispatch_id, status: 'unavailable'
  });
  assert.equal(unavailable.admission_state, 'not_accepted');
  assert.equal((await client.call('start_pool_task', blockedTask)).parsed.status, 'unavailable');
  assert.equal((await provider.call('get_task_bridge_status', {})).parsed.runs, 2);

  const unknownTask = { ...task, idempotencyKey: 'workbuddy-transport-unknown' };
  const { parsed: unknownOffer } = await client.call('start_pool_task', unknownTask);
  const unknownLocator = { context, idempotencyKey: unknownTask.idempotencyKey, dispatchId: unknownOffer.workbuddy_dispatch.dispatch_id };
  const { parsed: unknownClaim } = await client.call('claim_workbuddy_dsf_dispatch', unknownLocator);
  const { parsed: unknown } = await client.call('finish_workbuddy_dsf_dispatch', {
    ...unknownLocator, claimToken: unknownClaim.claimToken, status: 'unknown_after_disconnect'
  });
  assert.equal(unknown.admission_state, 'unknown');
  assert.equal((await client.call('claim_workbuddy_dsf_dispatch', unknownLocator)).parsed.claimed, false);
  assert.equal((await client.call('start_pool_task', unknownTask)).parsed.status, 'unknown_after_disconnect');

  const pending = { ...task, idempotencyKey: 'workbuddy-switch-mode' };
  const { parsed: offered } = await client.call('start_pool_task', pending);
  await client.call('set_pool_schedule', { context, enabled: false });
  const locator = { context, idempotencyKey: pending.idempotencyKey, dispatchId: offered.workbuddy_dispatch.dispatch_id };
  const { parsed: expired } = await client.call('claim_workbuddy_dsf_dispatch', locator);
  assert.equal(expired.claimed, false);
  assert.equal(expired.status, 'expired');
  assert.equal((await client.call('run_pool_task', pending)).parsed.replayed, true);
  assert.equal((await client.call('run_pool_task', { ...task, idempotencyKey: 'unrestricted-after-switch' })).parsed.backend, 'dsh');
  const inFlight = { ...task, idempotencyKey: 'hot-enable-active-dsh', prompt: 'hang', timeoutMs: 15000 };
  const { parsed: live } = await client.call('start_pool_task', inFlight);
  assert.equal(live.backend, 'dsh');
  await client.call('set_pool_schedule', { context, scheduleMode: 2 });
  const { parsed: stopped } = await client.call('wait_pool_task', { context, taskId: live.task_id, waitMs: 10000 });
  assert.equal(stopped.status, 'schedule_stopped');
  assert.equal((await client.call('run_pool_task', inFlight)).parsed.status, 'schedule_stopped');
  assert.equal((await provider.call('get_task_bridge_status', {})).parsed.runs, 2);
});

test('mode 2 uses DSH in the valley and preserves its prepeak and budget gates in real pool stdio', async t => {
  const f = fixture({ hy4: true });
  const valley = await startServer(f);
  t.after(() => stop(valley));
  let context = await issueContext(f);
  await valley.client.call('set_pool_schedule', { context, scheduleMode: 2 });
  const task = { context, idempotencyKey: 'workbuddy-mode-valley', cwd: f.workspace, prompt: 'valley DSH', timeoutMs: 6000 };
  const { parsed: accepted } = await valley.client.call('run_pool_task', task);
  assert.equal(accepted.backend, 'dsh');
  assert.equal(accepted.status, 'completed');
  assert.equal(accepted.receipt.schedule_at_start.mode, 2);
  await assert.rejects(valley.client.call('start_pool_task', { ...task, idempotencyKey: 'too-long', timeoutMs: 3600000 }),
    error => error.code === 'DSH_SCHEDULE_GATE');

  const prepeak = await startServer(f, PREPEAK);
  t.after(() => stop(prepeak));
  context = await issueContext({ ...f, clock: PREPEAK });
  const { parsed: reopened } = await prepeak.client.call('get_pool_status', { context });
  assert.equal(reopened.schedule.mode, 2);
  assert.equal(reopened.schedule.phase, 'prepeak');
  assert.equal(reopened.schedule.new_task_backend, null);
  await assert.rejects(prepeak.client.call('start_pool_task', { ...task, context, idempotencyKey: 'too-late' }),
    error => error.code === 'DSH_SCHEDULE_GATE');
});

test('default and named DSH stdio expose the same WorkBuddy handoff without a DSH child', async t => {
  const provider = await startFixturePeer(t, [fakeWorkBuddy]);
  const legacy = path.join(root, 'bridges', 'dsh', 'server.mjs');
  const clock = path.join(root, 'tests', 'dsh-clock-fixture.mjs');
  for (const instance of ['default', 'named']) {
    const runtime = temp();
    const scheduler = await startFixturePeer(t, ['--import', pathToFileURL(clock).href, legacy, '--dsh-entry', mockDsh, '--runtime', runtime,
      ...(instance === 'default' ? [] : ['--instance', instance])], { AI_RULE_FIXTURE_CLOCK: PEAK });
    const task = { cwd: runtime, prompt: instance + ' peak work', idempotencyKey: 'workbuddy-peak', permissionMode: 'read-only', scheduleMode: 2 };
    assert.equal((await scheduler.call('get_dsh_schedule_status', {})).parsed.mode, 1);
    assert.equal((await scheduler.call('get_dsh_schedule_status', { scheduleMode: 2 })).parsed.phase, 'peak');
    const { parsed: route } = await scheduler.call(instance === 'default' ? 'run_dsh_task' : 'start_dsh_task', task);
    assert.equal((await scheduler.call('get_dsh_bridge_status', {})).parsed.active_task_id, null);
    assert.equal(fs.readdirSync(path.join(runtime, 'requests')).length, 0);
    const final = await runWorkBuddyHandoff({ scheduler, provider, route, task });
    const { parsed: lookup } = await scheduler.call('get_workbuddy_dsf_dispatch', { idempotencyKey: task.idempotencyKey });
    assert.equal(lookup.workbuddy_dispatch.backend_task_id, final.backend_task_id);
    assert.equal((await scheduler.call('run_dsh_task', task)).parsed.replayed, true);
    const { scheduleMode, ...legacyTask } = task;
    await assert.rejects(scheduler.call('start_dsh_task', { ...legacyTask, idempotencyKey: 'old-scheduled', scheduleEnabled: true }),
      error => error.code === 'DSH_SCHEDULE_GATE');
    const noSchedule = { ...legacyTask, idempotencyKey: 'original-unscheduled-key', timeoutMs: 5000 };
    const { parsed: legacyReceipt } = await scheduler.call('run_dsh_task', noSchedule);
    assert.equal(legacyReceipt.status, 'completed');
    const { parsed: explicitReplay } = await scheduler.call('start_dsh_task', { ...noSchedule, scheduleMode: 1 });
    assert.equal(explicitReplay.task_id, legacyReceipt.task_id);
    assert.equal(explicitReplay.replayed, true);
    const lockPath = path.join(runtime, 'active.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ owner_pid: 1, task_id: null }));
    await assert.rejects(scheduler.call('start_dsh_task', { ...task, idempotencyKey: 'locked-at-peak' }),
      error => error.code === 'DSH_LOCKED');
    fs.unlinkSync(lockPath);

    const idempotencyKey = 'legacy-switch-before-claim';
    const { parsed: endOfMode } = await scheduler.call('start_dsh_task', { ...task, idempotencyKey });
    const locator = { idempotencyKey, dispatchId: endOfMode.workbuddy_dispatch.dispatch_id };
    const { parsed: cancelled } = await scheduler.call('finish_workbuddy_dsf_dispatch', { ...locator, status: 'cancelled' });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal((await scheduler.call('claim_workbuddy_dsf_dispatch', locator)).parsed.claimed, false);
  }
  assert.equal((await provider.call('get_task_bridge_status', {})).parsed.runs, 2);
});

test('mode 2 returns to DSH at the peak end and old handoffs cannot restart across the boundary', async t => {
  const f = fixture({ clock: PEAK });
  const peak = await startServer(f);
  t.after(() => stop(peak));
  let context = await issueContext(f);
  await peak.client.call('set_pool_schedule', { context, scheduleMode: 2 });
  const task = { idempotencyKey: 'workbuddy-across-peak-boundary', cwd: f.workspace, prompt: 'new work', timeoutMs: 5000 };
  const { parsed: pending } = await peak.client.call('start_pool_task', { ...task, context });
  assert.equal(pending.status, 'workbuddy_pending');
  const nextValley = pending.workbuddy_dispatch.expires_at;
  await stop(peak);
  const valley = await startServer(f, nextValley);
  t.after(() => stop(valley));
  context = await issueContext({ ...f, clock: nextValley });
  const { parsed: expired } = await valley.client.call('claim_workbuddy_dsf_dispatch', {
    context, idempotencyKey: task.idempotencyKey, dispatchId: pending.workbuddy_dispatch.dispatch_id
  });
  assert.equal(expired.claimed, false);
  assert.equal(expired.status, 'expired');
  assert.equal((await valley.client.call('start_pool_task', { ...task, context })).parsed.status, 'expired');
  const { parsed: next } = await valley.client.call('run_pool_task', { ...task, context, idempotencyKey: 'first-valley-dsh' });
  assert.equal(next.status, 'completed');
  assert.equal(next.backend, 'dsh');
});

function taskDirs(f, backend = 'dsh') {
  const state = JSON.parse(fs.readFileSync(path.join(f.config.pool_root, 'bindings.json'), 'utf8'));
  const binding = state.roots[f.parent];
  if (!binding) return [];
  const dir = path.join(binding.runtime_path, backend);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^[a-f0-9-]{36}$/i.test(entry.name))
    .map(entry => entry.name);
}

async function waitForBinding(f, predicate, timeoutMs = 8000) {
  const file = path.join(f.config.pool_root, 'bindings.json');
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const state = JSON.parse(fs.readFileSync(file, 'utf8'));
      last = state.roots[f.parent];
      if (last && predicate(last)) return last;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(`binding did not reach the expected state: ${JSON.stringify(last)}`);
}

test('local helper issues only an opaque, short-lived context from a synthetic CODEX_HOME', async () => {
  const f = fixture();
  const env = { CODEX_HOME: f.base, CODEX_THREAD_ID: f.child };
  const issued = await run(path.join(root, 'bridges', 'pool', 'cli.mjs'), ['context', '--config', f.configPath], env);
  assert.equal(issued.code, 0, issued.err);
  const out = JSON.parse(issued.out);
  assert.match(out.context_ref, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(out.root_chat_id, undefined);
  assert.ok(!issued.out.includes('lease'));
  const verified = await run(path.join(root, 'bridges', 'pool', 'cli.mjs'),
    ['verify-context', '--config', f.configPath, '--context', out.context_ref], env);
  assert.equal(verified.code, 0, verified.err);
  assert.equal(JSON.parse(verified.out).root_chat_id, f.parent);
});

test('actual stdio MCP: initialize/list/status/run, replay does not start a second task', async () => {
  const f = fixture();
  const context = await issueContext(f);
  const server = await startServer(f);
  try {
    const listed = await server.client.rpc('tools/list', {});
    const names = listed.result.tools.map(tool => tool.name);
    for (const name of ['get_pool_status', 'set_pool_schedule', 'start_pool_task', 'run_pool_task', 'get_pool_task', 'wait_pool_task', 'cancel_pool_task']) {
      assert.ok(names.includes(name), name);
    }
    const status = await server.client.call('get_pool_status', { context });
    assert.equal(status.parsed.schedule.configured, true);
    assert.equal(status.parsed.schedule.enabled, false);
    assert.equal(status.parsed.write_enabled, false);
    assert.ok(!JSON.stringify(status.parsed).includes('lease'));

    const args = { context, prompt: 'first pooled task', cwd: f.workspace, idempotencyKey: 'same-key', timeoutMs: 5000 };
    const first = await server.client.call('run_pool_task', args);
    assert.equal(first.parsed.status, 'completed');
    assert.match(first.parsed.task_id, /^[a-f0-9-]{36}$/);
    assert.equal(first.parsed.receipt.receipt_path, undefined);
    assert.equal(first.parsed.receipt.runtime, undefined);
    assert.ok(!JSON.stringify(first.parsed).includes(f.config.pool_root));
    const second = await server.client.call('run_pool_task', args);
    assert.equal(second.parsed.task_id, first.parsed.task_id);
    assert.equal(second.parsed.status, 'completed');
    assert.equal(second.parsed.replayed, true);
    assert.equal(taskDirs(f).length, 1);
    const state = JSON.parse(fs.readFileSync(path.join(f.config.pool_root, 'bindings.json'), 'utf8'));
    assert.equal(state.roots[f.parent].state, 'idle');
    assert.ok(!JSON.stringify(state).includes('first pooled task'));
  } finally { await stop(server); }
});

test('actual stdio MCP: same-root continuation, root2 isolation and parallel runtimes', async () => {
  const f = fixture();
  const child2 = id(51), parent2 = id(52);
  writeRollout(f.base, child2, parent2);
  const context1 = await issueContext(f);
  const context2 = await issueContext(f, child2);
  const server = await startServer(f);
  try {
    const first = await server.client.call('run_pool_task', { context: context1, prompt: 'root one', cwd: f.workspace, idempotencyKey: 'root1-key', timeoutMs: 5000 });
    assert.equal(first.parsed.status, 'completed');
    const sessionId = first.parsed.receipt.session_id;
    assert.ok(sessionId);
    const continued = await server.client.call('run_pool_task', {
      context: context1, prompt: 'continuation', cwd: f.workspace, idempotencyKey: 'root1-cont',
      sessionId, timeoutMs: 5000
    });
    assert.equal(continued.parsed.status, 'completed');
    assert.equal(continued.parsed.receipt.session_resume, true);

    const other = await server.client.call('run_pool_task', { context: context2, prompt: 'root two', cwd: f.workspace, idempotencyKey: 'root2-key', timeoutMs: 5000 });
    assert.equal(other.parsed.status, 'completed');
    assert.notEqual(other.parsed.task_id, first.parsed.task_id);

    for (const method of ['get_pool_task', 'cancel_pool_task']) {
      await assert.rejects(() => server.client.call(method, { context: context2, taskId: first.parsed.task_id }), /not mapped|No routing decision/i);
    }
    const state = JSON.parse(fs.readFileSync(path.join(f.config.pool_root, 'bindings.json'), 'utf8'));
    assert.ok(state.roots[f.parent] && state.roots[parent2]);
    assert.notEqual(state.roots[f.parent].runtime_path, state.roots[parent2].runtime_path);
    assert.equal(state.roots[f.parent].state, 'idle');
    assert.equal(state.roots[parent2].state, 'idle');
  } finally { await stop(server); }
});

test('actual stdio MCP: peak schedule rejects before admission with no Hy4 fallback and no capacity leak', async () => {
  const f = fixture({ clock: PEAK });
  const context = await issueContext(f);
  const server = await startServer(f, PEAK);
  try {
    const args = { context, prompt: 'blocked', cwd: f.workspace, idempotencyKey: 'peak-key', timeoutMs: 5000 };
    await server.client.call('set_pool_schedule', { context, enabled: true });
    await assert.rejects(() => server.client.call('run_pool_task', args), error => {
      assert.equal(error.admission_state, 'not_accepted');
      assert.ok(['DSH_SCHEDULE_GATE', 'DSH_PERMISSION_REFUSED'].includes(error.code));
      return true;
    });
    await assert.rejects(() => server.client.call('run_pool_task', args), /already not_accepted|no resubmission/i);
    assert.equal(taskDirs(f).length, 0);
    const state = JSON.parse(fs.readFileSync(path.join(f.config.pool_root, 'bindings.json'), 'utf8'));
    assert.equal(state.roots[f.parent].state, 'idle');
    assert.equal(state.roots[f.parent].active_task_id, null);
  } finally { await stop(server); }
});

test('actual stdio MCP: proven pre-admission schedule gate uses the HY4 fixture once', async () => {
  const f = fixture({ clock: PEAK, hy4: true });
  const context = await issueContext(f);
  const server = await startServer(f, PEAK);
  try {
    await server.client.call('set_pool_schedule', { context, enabled: true });
    const result = await server.client.call('run_pool_task', {
      context, prompt: 'fallback task', cwd: f.workspace, idempotencyKey: 'hy4-key',
      capability: 'text-only', timeoutMs: 5000
    });
    assert.equal(result.parsed.status, 'completed');
    assert.equal(result.parsed.backend, 'hy4');
    assert.equal(result.parsed.receipt.answer, 'HY4_OK');
    assert.equal(taskDirs(f, 'dsh').length, 0);
    const binding = JSON.parse(fs.readFileSync(path.join(f.config.pool_root, 'bindings.json'), 'utf8')).roots[f.parent];
    const hy4Files = fs.readdirSync(path.join(binding.runtime_path, 'hy4', 'requests')).filter(name => name.endsWith('.json'));
    assert.equal(hy4Files.length, 1);
    const state = JSON.parse(fs.readFileSync(path.join(f.config.pool_root, 'bindings.json'), 'utf8'));
    assert.equal(state.roots[f.parent].state, 'idle');
    assert.equal(state.roots[f.parent].active_backend, null);
  } finally { await stop(server); }
});

test('actual stdio MCP: one root runs separate workers, preserves session ownership and shares the machine cap', async () => {
  const f = fixture({ runningCap: 2 });
  const child2 = id(61), root2 = id(62);
  writeRollout(f.base, child2, root2);
  const [context, otherContext] = await Promise.all([issueContext(f), issueContext(f, child2)]);
  const server = await startServer(f);
  try {
    const first = { context, cwd: f.workspace, prompt: 'hang', idempotencyKey: 'parallel-primary', timeoutMs: 15000 };
    const second = { ...first, prompt: 'independent\n\nsleep:2500', idempotencyKey: 'parallel-secondary' };
    const [a, b] = await Promise.all([
      server.client.call('start_pool_task', first), server.client.call('start_pool_task', second)
    ]);
    assert.notEqual(a.parsed.task_id, b.parsed.task_id);
    const status = (await server.client.call('get_pool_status', { context })).parsed;
    assert.equal(status.running, 2);
    assert.equal(status.bindings, 1);
    assert.deepEqual(status.root.workers.map(worker => worker.state), ['active', 'active']);
    assert.notEqual(status.root.workers[0].dsh_instance, status.root.workers[1].dsh_instance);
    await assert.rejects(server.client.call('start_pool_task', { ...first, context: otherContext }), /global running capacity/);
    for (const name of ['get_pool_task', 'wait_pool_task', 'cancel_pool_task']) {
      await assert.rejects(server.client.call(name, { context: otherContext, taskId: b.parsed.task_id }), /not mapped to this root/);
    }
    const replay = (await server.client.call('start_pool_task', second)).parsed;
    assert.equal(replay.task_id, b.parsed.task_id);
    assert.equal(replay.replayed, true);
    const completed = (await server.client.call('wait_pool_task', { context, taskId: b.parsed.task_id, waitMs: 8000 })).parsed;
    assert.equal(completed.status, 'completed');
    assert.ok(completed.receipt.session_id);
    await assert.rejects(server.client.call('run_pool_task', {
      ...second, context: otherContext, idempotencyKey: 'foreign-session', sessionId: completed.receipt.session_id
    }), error => error.code === 'DSH_SESSION_CONFLICT' && error.admission_state === 'not_accepted');
    const resumed = (await server.client.call('start_pool_task', {
      ...first, idempotencyKey: 'resume-secondary', sessionId: completed.receipt.session_id
    })).parsed;
    const forResume = (await server.client.call('get_pool_status', { context })).parsed.root.workers;
    assert.equal(forResume.find(worker => worker.active_task_id === resumed.task_id)?.worker,
      status.root.workers.find(worker => worker.active_task_id === b.parsed.task_id)?.worker);
    const cancelled = (await server.client.call('cancel_pool_task', { context, idempotencyKey: 'resume-secondary' })).parsed;
    assert.equal(cancelled.task_id, resumed.task_id);
    assert.equal(cancelled.status, 'cancelled');
    const unaffected = (await server.client.call('get_pool_task', { context, taskId: a.parsed.task_id })).parsed;
    assert.equal(unaffected.status, 'running');
    await server.client.call('cancel_pool_task', { context, taskId: a.parsed.task_id });
  } finally { await stop(server); }
});

test('actual stdio MCP: a Windows spelling of the same active runtime preserves the owner and admits another worker', { skip: process.platform !== 'win32' }, async t => {
  const f = fixture({ runningCap: 2 });
  const context = await issueContext(f);
  let owner, observer;
  t.after(async () => {
    if (observer) await stop(observer);
    if (owner) await stop(owner);
    fs.rmSync(f.base, { recursive: true, force: true });
  });
  owner = await startServer(f);
  const request = { context, cwd: f.workspace, permissionMode: 'read-only', timeoutMs: 60000 };
  const first = (await owner.client.call('start_pool_task', { ...request, prompt: 'hang', idempotencyKey: 'alias-original' })).parsed;
  assert.equal(first.admission_state, 'accepted');
  const file = path.join(f.config.pool_root, 'bindings.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const original = data.roots[f.parent];
  assert.equal(original.state, 'active');
  const lock = path.join(original.runtime_path, 'dsh', 'active.lock');
  const lockBytes = fs.readFileSync(lock);
  assert.equal(JSON.parse(lockBytes).task_id, first.task_id);
  const alternate = path.toNamespacedPath(original.runtime_path);
  assert.notEqual(path.resolve(alternate).toLowerCase(), path.resolve(original.runtime_path).toLowerCase());
  original.runtime_path = alternate;
  fs.writeFileSync(file, JSON.stringify(data));

  observer = await startServer(f);
  const state = (await observer.client.call('get_pool_status', { context })).parsed;
  assert.equal(state.running, 1);
  assert.equal(state.root.active_task_id, first.task_id);
  const nonOwner = (await observer.client.call('cancel_pool_task', { context, taskId: first.task_id })).parsed;
  assert.deepEqual([nonOwner.status, nonOwner.owner, nonOwner.cancelled], ['unknown_after_disconnect', false, false]);
  const next = (await observer.client.call('run_pool_task', { ...request, prompt: 'read an independent fixture', idempotencyKey: 'alias-independent' })).parsed;
  assert.deepEqual([next.admission_state, next.status, next.receipt.final_reason], ['accepted', 'completed', 'completed']);
  const retained = JSON.parse(fs.readFileSync(file, 'utf8')).roots;
  const sibling = retained[`${f.parent}:2`];
  const siblingReceipt = JSON.parse(fs.readFileSync(path.join(sibling.runtime_path, 'dsh', next.task_id, 'RUN_RECEIPT.json'), 'utf8'));
  assert.equal(siblingReceipt.instance, sibling.dsh_instance);
  assert.notEqual(siblingReceipt.instance, original.dsh_instance);
  assert.deepEqual(retained[f.parent], original);
  assert.deepEqual(fs.readFileSync(lock), lockBytes);

  const originalCancellation = (await owner.client.call('cancel_pool_task', { context, taskId: first.task_id })).parsed;
  assert.deepEqual([originalCancellation.status, originalCancellation.owner], ['cancelled', true]);
  const session = originalCancellation.receipt.session_id;
  assert.ok(session);
  const continued = (await owner.client.call('run_pool_task', { ...request, prompt: 'continue original fixture',
    idempotencyKey: 'alias-continue', sessionId: session })).parsed;
  assert.deepEqual([continued.status, continued.receipt.session_id], ['completed', session]);
  const originalReceipt = JSON.parse(fs.readFileSync(path.join(alternate, 'dsh', continued.task_id, 'RUN_RECEIPT.json'), 'utf8'));
  assert.equal(originalReceipt.instance, original.dsh_instance);
});

test('ordinary DSH defaults to workspace-write while explicit read-only and old pooled replays remain valid', async () => {
  const f = fixture();
  delete f.config.allow_write;
  fs.writeFileSync(f.configPath, JSON.stringify(f.config));
  const context = await issueContext(f);
  const server = await startServer(f);
  try {
    const args = { context, cwd: f.workspace, prompt: 'DSH permission check', idempotencyKey: 'write-default', timeoutMs: 5000 };
    const writable = (await server.client.call('run_pool_task', args)).parsed;
    assert.equal(writable.receipt.permission_mode, 'workspace-write');
    const oldArgs = { ...args, idempotencyKey: 'previous-read-only-default' };
    const restricted = (await server.client.call('run_pool_task', { ...oldArgs, permissionMode: 'read-only' })).parsed;
    assert.equal(restricted.receipt.permission_mode, 'read-only');
    const stateFile = path.join(f.config.pool_root, 'bindings.json');
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    state.schema = 2;
    delete state.schedule_choices;
    fs.writeFileSync(stateFile, JSON.stringify(state));
    const decisions = path.join(state.roots[f.parent].runtime_path, 'routing');
    for (const name of fs.readdirSync(decisions).filter(name => name.endsWith('.pool.json'))) {
      const file = path.join(decisions, name);
      const proof = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (proof.task_id !== restricted.task_id) continue;
      proof.schema = 1;
      delete proof.worker;
      fs.writeFileSync(file, JSON.stringify(proof));
    }
    const replay = (await server.client.call('run_pool_task', oldArgs)).parsed;
    assert.equal(replay.replayed, true);
    assert.equal(replay.task_id, restricted.task_id);
    assert.equal(replay.receipt.permission_mode, 'read-only');
  } finally { await stop(server); }
});

test('two live MCP connections cannot claim the same root request twice', async () => {
  const f = fixture();
  const context = await issueContext(f);
  const a = await startServer(f);
  const b = await startServer(f);
  try {
    const request = { context, cwd: f.workspace, prompt: 'hang', idempotencyKey: 'one-cross-connection-key', timeoutMs: 10000 };
    const attempts = await Promise.allSettled([
      a.client.call('start_pool_task', request), b.client.call('start_pool_task', request)
    ]);
    const accepted = attempts.filter(attempt => attempt.status === 'fulfilled').map(attempt => attempt.value.parsed);
    assert.ok(accepted.length > 0);
    assert.equal(new Set(accepted.map(result => result.task_id)).size, 1);
    assert.equal(taskDirs(f).length, 1);
    const status = (await a.client.call('get_pool_status', { context })).parsed;
    assert.equal(status.running, 1);
    assert.equal(status.root.workers.length, 1);
  } finally { await Promise.all([stop(a), stop(b)]); }
});

test('actual stdio MCP: normalized writeScopes reach the pooled HY4 fallback and create a file', async () => {
  const f = fixture({ clock: PEAK, hy4: true, allowWrite: true, acpMode: 'write-create' });
  const context = await issueContext(f);
  const server = await startServer(f, PEAK, ['--allow-write']);
  try {
    await server.client.call('set_pool_schedule', { context, enabled: true });
    const result = await server.client.call('run_pool_task', {
      context, prompt: 'pooled native write', cwd: f.workspace, idempotencyKey: 'pool-write-scope',
      timeoutMs: 6000, capability: 'workspace-write', permissionMode: 'workspace-write',
      authorizationNote: 'pool write approval', writeScopes: [{ path: f.workspace, operations: ['create'] }]
    });
    assert.equal(result.parsed.status, 'completed');
    assert.equal(result.parsed.backend, 'hy4');
    assert.equal(result.parsed.receipt.write_scope_count, 1);
    assert.equal(fs.readFileSync(path.join(f.workspace, 'created.txt'), 'utf8'), 'CREATED\n');
    const state = JSON.parse(fs.readFileSync(path.join(f.config.pool_root, 'bindings.json'), 'utf8'));
    assert.equal(state.roots[f.parent].state, 'idle');
  } finally { await stop(server); }
});

test('actual stdio MCP: DSH receives approved structured scopes as task instructions in the valley', async t => {
  const f = fixture({ clock: OFFPEAK, allowWrite: true });
  const context = await issueContext(f);
  const server = await startServer(f, OFFPEAK, ['--allow-write']);
  t.after(() => stop(server));
  await server.client.call('set_pool_schedule', { context, scheduleMode: 2 });
  const authorization = {
    writes: [{ path: path.join(f.workspace, 'review.txt'), mode: 'create' }],
    writeScopes: [{ path: f.workspace, operations: ['edit'] }],
    commands: ['node --version']
  };
  const args = { context, cwd: f.workspace, prompt: 'Review the workspace',
    idempotencyKey: 'dsh-approved-scope', permissionMode: 'workspace-write', capability: 'workspace-write',
    authorizationNote: 'fixture project approval', timeoutMs: 6000, ...authorization };
  const { parsed: first } = await server.client.call('run_pool_task', args);
  assert.equal(first.backend, 'dsh');
  assert.equal(first.status, 'completed');
  assert.equal(first.receipt.scope_handling, 'task_instructions');
  assert.ok(first.receipt.answer.includes(JSON.stringify({
    ...authorization, writes: [{ ...authorization.writes[0], content_sha256: null }]
  })));
  assert.ok(first.receipt.answer.endsWith(args.prompt));

  const { parsed: replay } = await server.client.call('run_pool_task', args);
  assert.equal(replay.task_id, first.task_id);
  assert.equal(replay.replayed, true);
  assert.equal(taskDirs(f, 'dsh').length, 1);
});

test('actual stdio MCP: approved workspace-write inherits host write rights without authorizationNote and preserves read-only', async t => {
  const f = fixture({ clock: OFFPEAK, allowWrite: true });
  const context = await issueContext(f);
  const server = await startServer(f, OFFPEAK, ['--allow-write']);
  t.after(() => stop(server));
  const { parsed: writeTask } = await server.client.call('run_pool_task', {
    context, cwd: f.workspace, prompt: 'Edit approved workspace file',
    idempotencyKey: 'dsh-write-no-note', permissionMode: 'workspace-write', capability: 'workspace-write', timeoutMs: 6000
  });
  assert.equal(writeTask.backend, 'dsh');
  assert.equal(writeTask.status, 'completed');
  const { parsed: readOnlyTask } = await server.client.call('run_pool_task', {
    context, cwd: f.workspace, prompt: 'Read approved workspace file',
    idempotencyKey: 'dsh-explicit-ro', permissionMode: 'read-only', timeoutMs: 6000
  });
  assert.equal(readOnlyTask.backend, 'dsh');
  assert.equal(readOnlyTask.status, 'completed');
});

test('actual stdio MCP: exact command rules reach the pooled HY4 fallback only with local enablement', { skip: !COMMANDS_TEST }, async () => {
  const f = fixture({ clock: PEAK, hy4: true, allowWrite: true, allowCommands: true, acpMode: 'command-allow' });
  const context = await issueContext(f);
  const server = await startServer(f, PEAK, ['--allow-write']);
  try {
    await server.client.call('set_pool_schedule', { context, enabled: true });
    const result = await server.client.call('run_pool_task', {
      context, prompt: 'pooled native command', cwd: f.workspace, idempotencyKey: 'pool-command',
      timeoutMs: 6000, capability: 'workspace-write', permissionMode: 'workspace-write',
      authorizationNote: 'pool command approval', commands: [EXACT_COMMAND]
    });
    assert.equal(result.parsed.status, 'completed');
    assert.equal(result.parsed.receipt.command_count, 1);
    assert.equal(result.parsed.receipt.command_tool, COMMAND_TOOL);
    assert.equal(result.parsed.receipt.allowed_operations, 1);
    assert.equal(result.parsed.receipt.completed_operations, 1);
  } finally { await stop(server); }
});

test('actual stdio MCP: the owning server cancels only its child and releases the exact task', async () => {
  const f = fixture();
  const context = await issueContext(f);
  const server = await startServer(f);
  try {
    const started = await server.client.call('start_pool_task', {
      context, prompt: 'hang', cwd: f.workspace, idempotencyKey: 'owner-cancel', timeoutMs: 60000
    });
    const taskId = started.parsed.task_id;
    const cancelled = await server.client.call('cancel_pool_task', { context, taskId });
    assert.equal(cancelled.parsed.cancelled, true);
    assert.equal(cancelled.parsed.owner, true);
    assert.equal(cancelled.parsed.status, 'cancelled');
    const state = JSON.parse(fs.readFileSync(path.join(f.config.pool_root, 'bindings.json'), 'utf8'));
    assert.equal(state.roots[f.parent].state, 'idle');
    assert.equal(state.roots[f.parent].active_task_id, null);
  } finally { await stop(server); }
});

test('actual stdio MCP: start without get/wait settles terminal and running_cap=1 admits the next task', async () => {
  const f = fixture({ runningCap: 1 });
  const context = await issueContext(f);
  const server = await startServer(f);
  try {
    const first = await server.client.call('start_pool_task', {
      context, prompt: 'p0\n\nsleep:400', cwd: f.workspace, idempotencyKey: 'p0-first', timeoutMs: 5000
    });
    assert.equal(first.parsed.status, 'accepted');
    const taskId = first.parsed.task_id;
    // Deliberately no get/wait: the live server attaches to the backend's own
    // finished promise and settles the reservation independently.
    await waitForBinding(f, binding => binding.state === 'idle', 8000);
    const observed = await server.client.call('get_pool_task', { context, taskId });
    assert.equal(observed.parsed.status, 'completed');
    const second = await server.client.call('run_pool_task', {
      context, prompt: 'next task', cwd: f.workspace, idempotencyKey: 'p0-second', timeoutMs: 5000
    });
    assert.equal(second.parsed.status, 'completed');
    assert.notEqual(second.parsed.task_id, taskId);
    assert.equal(taskDirs(f).length, 2);
  } finally { await stop(server); }
});

test('actual stdio MCP: overlapping accepted lifetimes, independent runtimes and cross-root denial', async () => {
  const f = fixture();
  const child2 = id(61), parent2 = id(62);
  writeRollout(f.base, child2, parent2);
  const context1 = await issueContext(f);
  const context2 = await issueContext(f, child2);
  const server = await startServer(f);
  try {
    const one = await server.client.call('start_pool_task', {
      context: context1, prompt: 'one\n\nsleep:4000', cwd: f.workspace, idempotencyKey: 'overlap-1', timeoutMs: 12000
    });
    const two = await server.client.call('start_pool_task', {
      context: context2, prompt: 'two\n\nsleep:4000', cwd: f.workspace, idempotencyKey: 'overlap-2', timeoutMs: 12000
    });
    assert.equal(one.parsed.status, 'accepted');
    assert.equal(two.parsed.status, 'accepted');
    assert.notEqual(one.parsed.task_id, two.parsed.task_id);
    const own = await server.client.call('get_pool_task', { context: context1, taskId: one.parsed.task_id });
    assert.ok(['starting', 'running', 'accepted'].includes(own.parsed.status));
    for (const method of ['get_pool_task', 'wait_pool_task', 'cancel_pool_task']) {
      await assert.rejects(() => server.client.call(method, { context: context2, taskId: one.parsed.task_id }), /not mapped|No routing decision/i);
    }
    const state = JSON.parse(fs.readFileSync(path.join(f.config.pool_root, 'bindings.json'), 'utf8'));
    assert.equal(state.roots[f.parent].state, 'active');
    assert.equal(state.roots[parent2].state, 'active');
    assert.notEqual(state.roots[f.parent].runtime_path, state.roots[parent2].runtime_path);
    const waitedOne = await server.client.call('wait_pool_task', { context: context1, taskId: one.parsed.task_id, waitMs: 10000 });
    assert.equal(waitedOne.parsed.status, 'completed');
    const waitedTwo = await server.client.call('wait_pool_task', { context: context2, taskId: two.parsed.task_id, waitMs: 10000 });
    assert.equal(waitedTwo.parsed.status, 'completed');
    await waitForBinding(f, binding => binding.state === 'idle', 8000);
    const state2 = JSON.parse(fs.readFileSync(path.join(f.config.pool_root, 'bindings.json'), 'utf8'));
    assert.equal(state2.roots[f.parent].state, 'idle');
    assert.equal(state2.roots[parent2].state, 'idle');
  } finally { await stop(server); }
});

test('actual stdio MCP: new cwd gets a fresh session in the same instance, original session plus other cwd is refused', async () => {
  const f = fixture();
  const sub = path.join(f.workspace, 'sub'); fs.mkdirSync(sub);
  const context = await issueContext(f);
  const server = await startServer(f);
  try {
    const first = await server.client.call('run_pool_task', {
      context, prompt: 'session base', cwd: f.workspace, idempotencyKey: 'session-base', timeoutMs: 5000
    });
    assert.equal(first.parsed.status, 'completed');
    const sessionId = first.parsed.receipt.session_id;
    assert.ok(sessionId);
    const fresh = await server.client.call('run_pool_task', {
      context, prompt: 'fresh cwd', cwd: sub, idempotencyKey: 'session-fresh', timeoutMs: 5000
    });
    assert.equal(fresh.parsed.status, 'completed');
    assert.notEqual(fresh.parsed.receipt.session_id, sessionId);
    assert.equal(fresh.parsed.receipt.session_resume, false);
    const binding = JSON.parse(fs.readFileSync(path.join(f.config.pool_root, 'bindings.json'), 'utf8')).roots[f.parent];
    const raw = JSON.parse(fs.readFileSync(path.join(binding.runtime_path, 'dsh', fresh.parsed.task_id, 'RUN_RECEIPT.json'), 'utf8'));
    assert.equal(raw.instance, binding.dsh_instance);
    await assert.rejects(() => server.client.call('run_pool_task', {
      context, prompt: 'wrong cwd resume', cwd: sub, idempotencyKey: 'session-bad', sessionId, timeoutMs: 5000
    }), error => {
      assert.equal(error.code, 'DSH_SESSION_CONFLICT');
      assert.equal(error.admission_state, 'not_accepted');
      return true;
    });
    const state = JSON.parse(fs.readFileSync(path.join(f.config.pool_root, 'bindings.json'), 'utf8'));
    assert.equal(state.roots[f.parent].state, 'idle');
    assert.equal(taskDirs(f).length, 2);
  } finally { await stop(server); }
});

test('actual stdio MCP: a second live server is a non-owner and cannot cancel or free the pin', async () => {
  const f = fixture();
  const context = await issueContext(f);
  const serverA = await startServer(f);
  let taskId = null;
  try {
    const started = await serverA.client.call('start_pool_task', {
      context, prompt: 'hang', cwd: f.workspace, idempotencyKey: 'two-servers', timeoutMs: 60000
    });
    taskId = started.parsed.task_id;
    const serverB = await startServer(f);
    try {
      const snapshot = await serverB.client.call('cancel_pool_task', { context, taskId });
      assert.equal(snapshot.parsed.cancelled, false);
      assert.equal(snapshot.parsed.owner, false);
      assert.equal(snapshot.parsed.status, 'unknown_after_disconnect');
      const status = await serverB.client.call('get_pool_status', { context });
      assert.equal(status.parsed.root.state, 'active');
      assert.equal(status.parsed.root.active_task_id, taskId);
    } finally { await stop(serverB); }
    const cancelled = await serverA.client.call('cancel_pool_task', { context, taskId });
    assert.equal(cancelled.parsed.cancelled, true);
    assert.equal(cancelled.parsed.owner, true);
    const state = JSON.parse(fs.readFileSync(path.join(f.config.pool_root, 'bindings.json'), 'utf8'));
    assert.equal(state.roots[f.parent].state, 'idle');
  } finally { await stop(serverA); }
});
