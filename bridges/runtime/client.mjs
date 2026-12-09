import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { loadRuntimeConfig } from './config.mjs';
import { assertRuntimeStartable, readRuntimeToken } from './storage.mjs';
import { RuntimeError } from './store.mjs';
import { WAIT_MS } from '../task-lifecycle.mjs';

const entry = fileURLToPath(new URL('./daemon.mjs', import.meta.url));
const startingError = error => ['RUNTIME_ACCESS_MISSING', 'STARTING'].includes(error.code) || error.cause?.code === 'ECONNREFUSED';

function listenerPresent(port, signal) {
  signal?.throwIfAborted();
  const socket = net.createConnection({ host: '127.0.0.1', port, signal });
  socket.setTimeout(1000);
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(true));
    socket.once('error', error => { if (error.code === 'ECONNREFUSED') resolve(false); else reject(error); });
    socket.once('timeout', () => reject(new RuntimeError('RUNTIME_UNAVAILABLE', 'The existing loopback listener could not be verified.', 503)));
  }).finally(() => socket.destroy());
}

export class RuntimeClient {
  constructor(file, { signal } = {}) {
    this.config = typeof file === 'string' ? loadRuntimeConfig(file) : file;
    this.origin = `http://127.0.0.1:${this.config.port}`;
    this.signal = signal;
    this.starting = null;
  }

  async request(method, identity, args, wait = 15000) {
    const timeout = AbortSignal.timeout(wait);
    const signal = this.signal ? AbortSignal.any([this.signal, timeout]) : timeout;
    signal.throwIfAborted();
    const token = readRuntimeToken(this.config);
    const response = await fetch(`${this.origin}/internal/rpc`, { method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ method, identity, args }), signal });
    let payload;
    try { payload = await response.json(); } catch { throw Error('The local runtime returned an invalid answer.'); }
    if (!response.ok) throw new RuntimeError(payload.error?.code ?? 'RUNTIME_UNAVAILABLE',
      payload.error?.message ?? 'The local runtime rejected this request.', response.status);
    return payload;
  }

  async ensure() {
    if (this.starting) return this.starting;
    const current = this.start();
    this.starting = current;
    try { return await current; } finally { if (this.starting === current) this.starting = null; }
  }

  startDemandService() {
    const child = process.platform === 'win32'
      ? spawn(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'schtasks.exe'),
        ['/Run', '/TN', `\\AiRuleDshRuntime-${this.config.port}`], { windowsHide: true, stdio: 'ignore' })
      : spawn(process.execPath, [entry, '--config', this.config.file], { windowsHide: true, detached: true, stdio: 'ignore' });
    child.once('error', () => {});
    child.unref();
    return child;
  }

  async ping(wait = 1500) {
    const ready = await this.request('ping', null, null, wait);
    if (ready.protocol !== 1) throw new RuntimeError('RUNTIME_PROTOCOL_MISMATCH', 'The local runtime protocol does not match.', 503);
    return ready;
  }

  async start() {
    let last;
    try { return await this.ping(); }
    catch (error) {
      this.signal?.throwIfAborted();
      if (!startingError(error)) throw error;
      last = error;
    }
    let child;
    if (last.code !== 'STARTING' && !await listenerPresent(this.config.port, this.signal)) {
      assertRuntimeStartable(this.config);
      child = this.startDemandService();
    }
    const deadline = performance.now() + 8000;
    while (performance.now() < deadline) {
      try {
        return await this.ping(Math.max(1, Math.min(1500, Math.ceil(deadline - performance.now()))));
      } catch (error) {
        this.signal?.throwIfAborted();
        if (!startingError(error)) throw error;
        last = error;
      }
      if (child?.exitCode) break;
      await delay(60, undefined, { signal: this.signal });
    }
    if (last.code === 'RUNTIME_ACCESS_MISSING') throw last;
    throw new RuntimeError('RUNTIME_UNAVAILABLE', 'The local runtime did not start. Check the demand service and configuration from the local shell.', 503);
  }

  async call(method, identity, args) {
    await this.ensure();
    const waiting = method === 'wait' || (['sol', 'provider', 'image'].includes(method) && args?.action === 'wait');
    return this.request(method, identity, args, waiting ? (args?.waitMs ?? args?.input?.waitMs ?? WAIT_MS.default) + 7000 : 35000);
  }
}

// Source and session are derived by the host bridge after its normal rollout
// chain check. The daemon transport token is never passed to a worker.
export const identityFor = (context, source = 'subscription', allowWrite = true) => ({
  scope: context.rootId, session_id: context.childId, source, allow_write: allowWrite, context_ref: context.contextId
});
