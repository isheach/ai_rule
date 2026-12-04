import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { setImmediate as flush } from 'node:timers/promises';
const sandbox = { window: {}, crypto: webcrypto, AbortSignal };
vm.runInNewContext(fs.readFileSync(new URL('../bridges/runtime/ui/connection.js', import.meta.url), 'utf8'), sandbox);

function harness({ snapshot, initialTicket, exchange, native = true, credential = () => 'grant' }) {
  const calls = [], states = [], accepted = [], streams = [], pending = new Map();
  let seq = 0, now = 0, listener;
  const timers = { setTimeout(fn, ms) { pending.set(++seq, { fn, due: now + ms }); return seq; }, clearTimeout(id) { pending.delete(id); } };
  const host = native ? {
    addEventListener(_, handler) { listener = handler; },
    removeEventListener() { listener = undefined; },
    postMessage(msg) {
      calls.push(msg.split(':')[0]);
      queueMicrotask(() => listener?.({ data: credential() + ':' + msg.slice(7) + ':' + 'a'.repeat(43) }));
    }
  } : null;
  const connection = sandbox.window.createConsoleConnection({
    timers, host, initialTicket, clock: () => now, accept: data => accepted.push(data), status: (state, sec) => states.push([state, sec]),
    async fetcher(url, options) {
      calls.push([url, options.method ?? 'GET']);
      const status = url === '/api/session' ? exchange() : snapshot();
      return { ok: status === 200, status, json: async () => ({ revision: 0, csrf: 'test' }) };
    },
    newStream() { const s = { addEventListener() {}, close() { this.closed = true; } }; streams.push(s); return s; }
  });
  async function next() {
    const [entry] = [...pending].sort((a, b) => a[1].due - b[1].due); assert.ok(entry, 'expected a retry');
    pending.delete(entry[0]); now = entry[1].due; entry[1].fn(); await flush();
  }
  return { connection, next, calls, states, streams, accepted, pending, poke: () => listener?.({ data: 'reconnect' }) };
}

test('an offline launch recovers and a native credential expiry renews once without replaying a command', async () => {
  let status = 503;
  const h = harness({ snapshot: () => status, exchange: () => { status = 200; return 200; } });
  h.connection.start(); await h.next(); assert.deepEqual(h.states.at(-1), ['offline', 1]);
  status = 401; h.poke(); h.poke(); h.connection.refresh(); await h.next();
  assert.equal(h.calls.filter(c => c === 'ticket').length, 1); assert.equal(h.accepted.length, 1);
  h.streams[0].onopen(); assert.equal(h.states.at(-1)[0], 'live');
  h.streams[0].onerror(); await h.next(); assert.equal(h.states.at(-1)[0], 'polling');
  assert.ok(h.streams[0].closed); await h.next(); assert.equal(h.streams.length, 2);
  assert.ok(h.calls.every(c => c === 'ticket' || ['/api/snapshot', '/api/session'].includes(c[0])));
  h.connection.stop(); assert.equal(h.pending.size, 0);
});

test('browser retries a transient first ticket exchange and waits for local login on expiry', async () => {
  let count = 0, status = 200;
  const h = harness({ native: false, initialTicket: 'initial', snapshot: () => status, exchange: () => ++count === 1 ? 503 : 200 });
  h.connection.start(); await h.next(); await h.next();
  assert.equal(count, 2); assert.equal(h.accepted.length, 1);
  status = 401; h.connection.expired(); await h.next();
  assert.equal(h.states.at(-1)[0], 'locked'); assert.equal(h.pending.size, 0);
  h.connection.stop();
});

test('the native panel reports a missing connection record and continues read-only reconnection', async () => {
  let credential = 'recovery', response = 401;
  const h = harness({ snapshot: () => response, credential: () => credential,
    exchange: () => { response = 200; return 200; } });
  h.connection.start(); await h.next();
  assert.deepEqual(h.states.at(-1), ['recovery', 1]);
  assert.equal(h.accepted.length, 0);
  assert.ok(h.calls.every(call => call === 'ticket' || call[0] === '/api/snapshot'));
  credential = 'grant'; await h.next();
  assert.equal(h.accepted.length, 1);
  assert.equal(h.streams.length, 1);
  h.connection.stop();
});
