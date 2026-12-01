import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { loadRuntimeConfig } from './config.mjs';
import { readRuntimeToken } from './daemon.mjs';
import { RuntimeError } from './store.mjs';
import { WAIT_MS } from '../task-lifecycle.mjs';

const entry = fileURLToPath(new URL('./daemon.mjs', import.meta.url));

export class RuntimeClient {
  constructor(file) {
    this.config = typeof file === 'string' ? loadRuntimeConfig(file) : file;
    this.origin = `http://127.0.0.1:${this.config.port}`;
    this.starting = null;
  }

  async request(method, identity, args, wait = 15000) {
    const token = readRuntimeToken(this.config);
    const response = await fetch(`${this.origin}/internal/rpc`, { method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ method, identity, args }), signal: AbortSignal.timeout(wait) });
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

  async start() {
    try {
      const ready = await this.request('ping', null, null, 1500);
      if (ready.protocol !== 1) throw Error('The local runtime protocol does not match.');
      return ready;
    } catch (error) {
      if (![undefined, 'ENOENT', 'STARTING'].includes(error.code) && error.cause?.code !== 'ECONNREFUSED') throw error;
      if (error instanceof SyntaxError) throw error;
    }
    const child = process.platform === 'win32'
      ? spawn(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'schtasks.exe'),
        ['/Run', '/TN', `\\AiRuleDshRuntime-${this.config.port}`], { windowsHide: true, stdio: 'ignore' })
      : spawn(process.execPath, [entry, '--config', this.config.file], { windowsHide: true, detached: true, stdio: 'ignore' });
    child.once('error', () => {});
    child.unref();
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        const ready = await this.request('ping', null, null, 1500);
        if (ready.protocol !== 1) throw Error('The local runtime protocol does not match.');
        return ready;
      } catch (error) {
        if (![undefined, 'ENOENT', 'STARTING'].includes(error.code) && error.cause?.code !== 'ECONNREFUSED') throw error;
      }
      if (child.exitCode && attempt > 4) break;
      await delay(60);
    }
    throw new RuntimeError('RUNTIME_UNAVAILABLE', 'The local runtime did not start. Check the demand service and configuration from the local shell.', 503);
  }

  async call(method, identity, args) {
    await this.ensure();
    const waiting = method === 'wait' || (['sol', 'provider'].includes(method) && args.action === 'wait');
    return this.request(method, identity, args, waiting ? (args.waitMs ?? args.input?.waitMs ?? WAIT_MS.default) + 7000 : 35000);
  }
}

// Source and session are derived by the host bridge after its normal rollout
// chain check. The daemon transport token is never passed to a worker.
export const identityFor = (context, source = 'subscription', allowWrite = true) => ({
  scope: context.rootId, session_id: context.childId, source, allow_write: allowWrite
});
