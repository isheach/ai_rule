import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { startDaemon } from '../bridges/runtime/daemon.mjs';
import { RuntimeClient } from '../bridges/runtime/client.mjs';
import { loadSchedule } from '../bridges/dsh/schedule.mjs';
import { emptyState, writePrivateJson } from '../bridges/runtime/store.mjs';
import { initializeProtectedRuntime } from '../bridges/runtime/storage.mjs';

async function loopback() {
  const server = net.createServer(socket => socket.end());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

async function fixture(t) {
  const temp = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, 'dsh-recovery-test-'));
  t.after(() => {
    assert.equal(path.dirname(root), temp);
    assert.match(path.basename(root), /^dsh-recovery-test-[a-z0-9]+$/i);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const probe = await loopback();
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const workspaceRoot = path.join(root, 'workspace');
  const stateDir = path.join(root, 'cache');
  const recoveryDir = path.join(root, 'recovery');
  for (const directory of [workspaceRoot, stateDir, recoveryDir]) fs.mkdirSync(directory, { mode: 0o700 });
  const config = { port, stateDir, recoveryDir, workspaceRoot, poolFile: path.join(root, 'pool.json'),
    pool: { pool_root: path.join(root, 'pool'), allow_write: false },
    calendar: loadSchedule(new URL('../config/offpeak.schedule.json', import.meta.url)) };
  const clientFile = path.join(stateDir, 'local-client.json');
  const stateFile = path.join(stateDir, 'state.json');
  const checkpointFile = path.join(recoveryDir, 'runtime-checkpoint.json');
  const access = { schema: 1, token: randomBytes(32).toString('base64url'), port, workspace_root: workspaceRoot, pool_config: config.poolFile };
  const state = { ...emptyState(), revision: 72, model_settings: { fixture: { effort: 'high' } } };
  const start = () => startDaemon(config, { broker: { ready: async () => false }, worker: { readiness: async () => ({}) } });
  return { config, clientFile, stateFile, checkpointFile, access, state, start };
}

test('a slow loopback probe is retried once and concurrent callers send only their own RPC', async t => {
  const f = await fixture(t);
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { method } = JSON.parse(body);
    calls.push(method);
    if (calls.length === 1) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{'); // even a timeout while reading a partial reply should recover
      return;
    }
    res.end(JSON.stringify(method === 'ping' ? { protocol: 1 } : { method }));
  });
  server.listen(f.config.port, '127.0.0.1');
  await once(server, 'listening');
  try {
    writePrivateJson(f.clientFile, f.access);
    const client = new RuntimeClient(f.config);
    client.startDemandService = () => assert.fail('must not restart a busy service');
    assert.deepEqual(await Promise.all([client.call('wait', {}, { waitMs: 5 }), client.call('get', {}, {})]),
      [{ method: 'wait' }, { method: 'get' }]);
    assert.deepEqual(calls.slice(0, 2), ['ping', 'ping']);
    assert.deepEqual(calls.slice(2).sort(), ['get', 'wait']);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('probe timeouts stop before dispatch and task timeouts never replay a submission', async () => {
  const client = new RuntimeClient({ port: 1 });
  const calls = [];
  const timeout = new DOMException('timeout', 'TimeoutError');
  client.startDemandService = () => assert.fail('busy never means stopped');
  client.request = async method => { calls.push(method); throw timeout; };
  await assert.rejects(client.call('start'), { code: 'RUNTIME_PROBE_TIMEOUT' });
  assert.deepEqual(calls, ['ping', 'ping']);
  calls.length = 0;
  client.request = async method => {
    calls.push(method);
    if (method === 'ping') return { protocol: 1 };
    throw timeout;
  };
  await assert.rejects(client.call('start'), error => error === timeout);
  assert.deepEqual(calls, ['ping', 'start']);
});

test('caller cancellation and protocol mismatches stop probe recovery immediately', async () => {
  const control = new AbortController();
  const client = new RuntimeClient({ port: 1 }, { signal: control.signal });
  let count = 0;
  client.request = async () => { count++; return { protocol: 2 }; };
  await assert.rejects(client.call('wait'), { code: 'RUNTIME_PROTOCOL_MISMATCH' });
  assert.equal(count, 1);
  client.request = async () => {
    count++;
    control.abort(new DOMException('caller timeout', 'TimeoutError'));
    throw control.signal.reason;
  };
  await assert.rejects(client.call('wait'), error => error === control.signal.reason);
  assert.equal(count, 2);
});

test('a second daemon cannot write a local credential or an empty ledger on an occupied port', async t => {
  const f = await fixture(t);
  const listener = await loopback();
  f.config.port = listener.address().port;
  f.config.recoveryDir = null;
  try {
    await assert.rejects(f.start(), { code: 'EADDRINUSE' });
    assert.deepEqual(fs.readdirSync(f.config.stateDir), []);
  } finally { await new Promise(resolve => listener.close(resolve)); }
});

test('explicit first installation initializes one protected pair and preserves it on retry', async t => {
  const f = await fixture(t);
  assert.deepEqual(await initializeProtectedRuntime(f.config), { initialized: true, existing_storage: false });
  const files = [f.clientFile, f.stateFile, f.checkpointFile];
  const before = files.map(filename => fs.readFileSync(filename));
  assert.deepEqual(await initializeProtectedRuntime(f.config), { initialized: false, existing_storage: true });
  assert.deepEqual(files.map(filename => fs.readFileSync(filename)), before);
  const daemon = await f.start();
  try {
    assert.equal((await new RuntimeClient(f.config).ping()).protocol, 1);
    assert.equal(daemon.runtime.state.revision, 0);
    await assert.rejects(initializeProtectedRuntime(f.config), { code: 'EADDRINUSE' });
    assert.deepEqual(files.map(filename => fs.readFileSync(filename)), before);
  } finally { await daemon.close(); }
});

test('recovering a fresh installation preserves both files byte for byte before a route is chosen', async t => {
  const f = await fixture(t);
  await initializeProtectedRuntime(f.config);
  const files = [f.clientFile, f.stateFile];
  const original = files.map(file => fs.readFileSync(file));
  for (const file of files) fs.renameSync(file, file + '.before');
  const daemon = await f.start();
  try {
    for (const [i, file] of files.entries()) {
      assert.ok(fs.readFileSync(file).equals(original[i]), path.basename(file) + ' changed during recovery');
    }
  } finally { await daemon.close(); }
});

test('the installer leaves both folders untouched if the port is occupied or old storage is incomplete', async t => {
  const f = await fixture(t);
  const listener = await loopback();
  const originalPort = f.config.port;
  f.config.port = listener.address().port;
  try {
    await assert.rejects(initializeProtectedRuntime(f.config), { code: 'EADDRINUSE' });
    assert.deepEqual(fs.readdirSync(f.config.stateDir), []);
    assert.deepEqual(fs.readdirSync(f.config.recoveryDir), []);
  } finally { await new Promise(resolve => listener.close(resolve)); }
  f.config.port = originalPort;
  writePrivateJson(f.stateFile, f.state);
  const before = fs.readFileSync(f.stateFile);
  await assert.rejects(initializeProtectedRuntime(f.config), { code: 'RUNTIME_RECOVERY_REQUIRED' });
  assert.deepEqual(fs.readFileSync(f.stateFile), before);
  assert.deepEqual(fs.readdirSync(f.config.recoveryDir), []);
  assert.equal(fs.existsSync(f.clientFile), false);
});

test('the formal startup guard preserves incomplete state and makes no demand request', async t => {
  const f = await fixture(t);
  const client = new RuntimeClient(f.config);
  client.startDemandService = () => assert.fail('Missing runtime files must never launch another service');
  await assert.rejects(client.ensure(), { code: 'RUNTIME_RECOVERY_REQUIRED' });
  await assert.rejects(f.start(), { code: 'RUNTIME_RECOVERY_REQUIRED' });
  assert.deepEqual(fs.readdirSync(f.config.stateDir), []);
  writePrivateJson(f.stateFile, f.state);
  const stateBefore = fs.readFileSync(f.stateFile);
  await assert.rejects(f.start(), { code: 'RUNTIME_RECOVERY_REQUIRED' });
  assert.deepEqual(fs.readFileSync(f.stateFile), stateBefore);
  assert.equal(fs.existsSync(f.clientFile), false);
  fs.unlinkSync(f.stateFile);
  writePrivateJson(f.clientFile, f.access);
  const accessBefore = fs.readFileSync(f.clientFile);
  await assert.rejects(client.ensure(), { code: 'RUNTIME_RECOVERY_REQUIRED' });
  await assert.rejects(f.start(), { code: 'RUNTIME_RECOVERY_REQUIRED' });
  assert.deepEqual(fs.readFileSync(f.clientFile), accessBefore);
  assert.equal(fs.existsSync(f.stateFile), false);
  assert.equal(fs.existsSync(f.checkpointFile), false);
});

test('a valid checkpoint preserves the binding and next revision after both cache files disappear', async t => {
  const f = await fixture(t);
  writePrivateJson(f.clientFile, f.access);
  writePrivateJson(f.stateFile, f.state);
  const client = new RuntimeClient(f.config);
  const first = await f.start();
  try {
    first.runtime.store.commit(next => { next.model_settings.fixture.effort = 'max'; });
    assert.equal(first.runtime.state.revision, 73);
    const checkpoint = fs.readFileSync(f.checkpointFile);
    fs.unlinkSync(f.clientFile);
    fs.unlinkSync(f.stateFile);
    assert.equal((await client.ping()).pid, process.pid);
    await assert.rejects(f.start(), { code: 'EADDRINUSE' });
    assert.deepEqual(fs.readdirSync(f.config.stateDir), []);
    assert.deepEqual(fs.readFileSync(f.checkpointFile), checkpoint);
  } finally { await first.close(); }
  const restored = await f.start();
  try {
    assert.equal((await client.ping()).protocol, 1);
    assert.equal(restored.runtime.state.revision, 73);
    assert.equal(restored.runtime.state.model_settings.fixture.effort, 'max');
    assert.deepEqual(JSON.parse(fs.readFileSync(f.clientFile, 'utf8')), f.access);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.stateFile, 'utf8')), restored.runtime.state);
  } finally { await restored.close(); }
  fs.unlinkSync(f.clientFile);
  fs.unlinkSync(f.stateFile);
  const corrupt = JSON.parse(fs.readFileSync(f.checkpointFile, 'utf8'));
  corrupt.state.revision++;
  writePrivateJson(f.checkpointFile, corrupt);
  await assert.rejects(client.ensure(), { code: 'RUNTIME_RECOVERY_REQUIRED' });
  await assert.rejects(f.start(), { code: 'RUNTIME_RECOVERY_REQUIRED' });
  assert.deepEqual(fs.readdirSync(f.config.stateDir), []);
});

test('a write that cannot be checkpointed does not advance the ledger', async t => {
  const f = await fixture(t);
  writePrivateJson(f.clientFile, f.access);
  writePrivateJson(f.stateFile, f.state);
  const daemon = await f.start();
  const aside = path.join(path.dirname(f.config.recoveryDir), 'withheld');
  try {
    const original = fs.readFileSync(f.stateFile);
    fs.renameSync(f.config.recoveryDir, aside);
    try {
      assert.throws(() => daemon.runtime.store.commit(next => { next.model_settings.fixture.effort = 'max'; }), { code: 'RUNTIME_CHECKPOINT_UNAVAILABLE' });
      assert.equal(daemon.runtime.state.revision, 72);
      assert.deepEqual(fs.readFileSync(f.stateFile), original);
    } finally { fs.renameSync(aside, f.config.recoveryDir); }
  } finally { await daemon.close(); }
});
