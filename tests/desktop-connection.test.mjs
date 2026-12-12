import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { setImmediate as flush } from 'node:timers/promises';
const sandbox = { window: {}, crypto: webcrypto, AbortSignal, AbortController,
  EventSource: class { constructor() { assert.fail('The panel must not open a streaming response'); } } };
vm.runInNewContext(fs.readFileSync(new URL('../bridges/runtime/ui/connection.js', import.meta.url), 'utf8'), sandbox);

function harness({ hidden = () => false, snapshot = () => 200, exchange = () => 200, initialTicket, native = true,
  credential = () => 'grant', snapshotBody = () => ({ revision: 0, csrf: 'test' }), autoTicket = true } = {}) {
  const calls = [], states = [], accepted = [], pending = new Map(), hostMessages = [], ticketIds = [];
  let seq = 0, now = 0, listener, releaseBody, lastSnapshotSignal;
  const timers = {
    setTimeout(fn, ms) { const id = ++seq; pending.set(id, { fn, due: now + Math.max(0, ms) }); return id; },
    clearTimeout(id) { pending.delete(id); }
  };
  const host = native ? {
    addEventListener(_, handler) { listener = handler; },
    removeEventListener() { listener = undefined; },
    postMessage(msg) {
      hostMessages.push(msg);
      if (!msg.startsWith('ticket:')) return;
      calls.push('ticket'); ticketIds.push(msg.slice(7));
      if (!autoTicket) return;
      const kind = credential(), id = msg.slice(7);
      const reply = kind === 'grant' ? 'grant:' + id + ':' + 'a'.repeat(43) : kind + ':' + id;
      queueMicrotask(() => listener?.({ data: reply }));
    }
  } : null;
  const connection = sandbox.window.createConsoleConnection({
    timers, host, initialTicket, hidden, accept: data => accepted.push(data), status: (state, sec) => states.push([state, sec]),
    async fetcher(url, options) {
      calls.push([url, options.method ?? 'GET']);
      if (url === '/api/session') {
        const status = exchange();
        return { ok: status === 200, status, json: async () => ({ ready: status === 200 }) };
      }
      lastSnapshotSignal = options.signal;
      const status = snapshot();
      if (status === 'hang-fetch') return new Promise(() => {});
      if (status === 'hang-body') return { ok: true, status: 200, json: () => new Promise(() => {}) };
      if (status === 'controlled-body') return { ok: true, status: 200, json: () => new Promise(resolve => { releaseBody = resolve; }) };
      return { ok: status === 200, status, json: async () => snapshotBody() };
    }
  });
  function earliest() { return [...pending].sort((a, b) => a[1].due - b[1].due || a[0] - b[0])[0]; }
  async function next() {
    const entry = earliest(); assert.ok(entry, 'expected a retry');
    pending.delete(entry[0]); now = Math.max(now, entry[1].due); entry[1].fn(); await flush();
  }
  async function advance(ms) {
    const end = now + ms;
    for (let count = 0; count < 100; count++) {
      const entry = earliest();
      if (!entry || entry[1].due > end) break;
      pending.delete(entry[0]); now = Math.max(now, entry[1].due); entry[1].fn(); await flush();
    }
    now = Math.max(now, end);
  }
  return { connection, next, advance, calls, states, accepted, pending, hostMessages, ticketIds,
    lastSnapshotSignal: () => lastSnapshotSignal,
    poke: () => listener?.({ data: 'reconnect' }),
    probe: () => listener?.({ data: 'probe' }),
    deliverTicket: (index, action = 'grant', token = 'b'.repeat(43)) => listener?.({ data: action + ':' + ticketIds[index] + (action === 'grant' ? ':' + token : '') }),
    releaseBody: value => releaseBody?.(value) };
}

test('an offline launch recovers and a native credential expiry renews once without replaying a command', async () => {
  let status = 503;
  const h = harness({ snapshot: () => status, exchange: () => { status = 200; return 200; } });
  h.connection.start(); await h.next(); assert.deepEqual(h.states.at(-1), ['offline', 1]);
  status = 401; h.poke(); h.poke(); h.connection.refresh(); await h.next();
  assert.equal(h.calls.filter(c => c === 'ticket').length, 1); assert.equal(h.accepted.length, 1);
  assert.equal(h.states.at(-1)[0], 'polling');
  assert.ok(h.calls.every(c => c === 'ticket' || ['/api/snapshot', '/api/session'].includes(c[0])));
  assert.ok(h.hostMessages.some(message => message.startsWith('data:auth:')));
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
  h.connection.stop();
});

test('a response body that never settles is bounded and a later authenticated snapshot advances', async () => {
  let reads = 0;
  const h = harness({ snapshot: () => ++reads === 1 ? 'hang-body' : 200,
    snapshotBody: () => ({ revision: reads, csrf: 'test' }) });
  h.connection.start(); await h.next();
  assert.equal(h.accepted.length, 0);
  assert.equal(h.lastSnapshotSignal().aborted, false);
  await h.advance(7000);
  assert.equal(h.lastSnapshotSignal().aborted, true);
  await h.next();
  assert.equal(h.accepted.at(-1).revision, 2);
  assert.equal(h.states.at(-1)[0], 'polling');
  h.connection.stop();
});

test('a late body from an abandoned read cannot replace a newer snapshot', async () => {
  let reads = 0;
  const h = harness({ snapshot: () => ++reads === 1 ? 'controlled-body' : 200,
    snapshotBody: () => ({ revision: 5, csrf: 'test' }) });
  h.connection.start(); await h.next();
  await h.advance(7000); await h.next();
  assert.equal(h.accepted.at(-1).revision, 5);
  h.releaseBody({ revision: 1, csrf: 'test' }); await flush(); await flush();
  assert.equal(h.accepted.length, 1);
  assert.equal(h.accepted[0].revision, 5);
  h.connection.stop();
});

test('a timed-out ticket request ignores its late native grant and uses only the new request', async () => {
  let authorized = false;
  const h = harness({ autoTicket: false, snapshot: () => authorized ? 200 : 401,
    exchange: () => { authorized = true; return 200; } });
  h.connection.start(); await h.next();
  assert.equal(h.ticketIds.length, 1);
  await h.advance(13000); await h.next();
  assert.equal(h.ticketIds.length, 2);
  h.deliverTicket(0); await flush();
  assert.equal(h.accepted.length, 0);
  h.deliverTicket(1); await flush(); await flush();
  assert.equal(h.accepted.length, 1);
  assert.equal(h.calls.filter(c => c === 'ticket').length, 2);
  h.connection.stop();
});

test('visible and hidden panels use only finite reads, coalesce wakes and keep one timer', async () => {
  let revision = 0, hidden = false;
  const h = harness({ hidden: () => hidden, snapshotBody: () => ({ revision: ++revision, csrf: 'test' }) });
  h.connection.start(); await h.next();
  await h.advance(4999); assert.equal(h.accepted.length, 1);
  hidden = true; await h.advance(1); assert.equal(h.accepted.length, 2);
  await h.advance(59999); assert.equal(h.accepted.length, 2);
  await h.advance(1); assert.equal(h.accepted.length, 3);
  for (let i = 0; i < 1440; i++) await h.next();
  assert.equal(h.accepted.length, 1443);
  assert.equal(h.pending.size, 1);
  hidden = false;
  h.connection.refresh(); h.poke(); await h.advance(0);
  assert.equal(h.accepted.length, 1444);
  assert.equal(h.calls.length, 1444);
  assert.ok(h.calls.every(c => c[0] === '/api/snapshot' && c[1] === 'GET'));
  h.connection.stop(); assert.equal(h.pending.size, 0);
});

test('same-session stale revisions are ignored and browser snapshots never open an event stream', async () => {
  let revision = 5;
  const h = harness({native:false, snapshotBody: () => ({ revision, csrf: 'browser' })});
  h.connection.start(); await h.next();
  revision = 3; await h.next();
  assert.deepEqual(h.accepted.map(v => v.revision), [5]);
  revision = 6; await h.next();
  assert.deepEqual(h.accepted.map(v => v.revision), [5,6]);
  h.connection.stop(); assert.equal(h.pending.size, 0);
});

test('an in-flight read coalesces refreshes into one follow-up without overlap', async () => {
  let reads = 0;
  const h = harness({snapshot: () => ++reads === 1 ? 'controlled-body' : 200,
    snapshotBody: () => ({ revision: 2, csrf: 'test' })});
  h.connection.start(); await h.next();
  h.poke(); h.poke(); h.connection.refresh();
  await h.advance(5100); assert.equal(reads, 1);
  h.releaseBody({revision: 1, csrf: 'test'}); await flush();
  await h.advance(0); assert.equal(reads, 2);
  assert.deepEqual(h.accepted.map(v => v.revision), [1,2]);
  assert.equal(h.pending.size, 1);
  h.connection.stop(); assert.equal(h.pending.size, 0);
});

test('native probe receives liveness and failed reads advertise a bounded retry', async () => {
  let fail = true;
  const h = harness({ snapshot: () => fail ? 503 : 200 });
  h.connection.start(); await h.next();
  assert.equal(h.states.at(-1)[0], 'offline');
  assert.ok(h.hostMessages.includes('retry:1000'));
  fail = false; h.probe(); await flush();
  assert.ok(h.hostMessages.some(message => message.startsWith('state:')));
  await h.next();
  assert.equal(h.accepted.length, 1);
  h.connection.stop();
});
