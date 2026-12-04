import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createRuntimeHttp } from '../bridges/runtime/http.mjs';

async function fixture(t) {
  const http = createRuntimeHttp({ port: 0, inferenceKeepAliveMs: 10 });
  const service = new EventEmitter();
  const calls = [];
  service.infer = (control, body, protocol, signal) => new Promise(resolve => {
    calls.push({ resolve, signal });
    signal.addEventListener('abort', () => resolve({ ok: false, status: 502, code: 'OPENCODE_GO_UPSTREAM_UNKNOWN' }), { once: true });
  });
  http.attach(service);
  http.server.listen(0, '127.0.0.1'); await once(http.server, 'listening');
  const control = { abort: new AbortController() };
  const capability = http.proxy.open(control);
  t.after(async () => { control.abort.abort(); capability.close(); http.server.closeAllConnections(); await http.close(); });
  const send = signal => fetch(capability.url + '/chat/completions', { method: 'POST', signal,
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + capability.capability },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash', stream: true, messages: [] }) });
  return { service, control, calls, send, capability };
}

test('slow inference sends only comments before the verified result, without issuing another request', async t => {
  const f = await fixture(t);
  const res = await f.send();
  assert.equal(res.headers.get('content-type').split(';')[0], 'text/event-stream');
  const reader = res.body.getReader();
  const head = new TextDecoder().decode((await reader.read()).value);
  assert.match(head, /: waiting/); assert.doesNotMatch(head, /data:|DONE/);
  const stream = 'data: {"choices":[{"delta":{"content":"verified"}}]}\n\ndata: [DONE]\n\n';
  f.calls[0].resolve({ ok: true, status: 200, content_type: 'text/event-stream', body: stream });
  let body = '';
  for (;;) { const item = await reader.read(); if (item.done) break; body += new TextDecoder().decode(item.value); }
  assert.ok(body.endsWith(stream)); assert.equal(f.calls.length, 1);
});

test('timeouts and upstream errors stay distinct both before and after a heartbeat', async t => {
  const f = await fixture(t);
  const error = { status: 502, code: 'OPENCODE_GO_UPSTREAM_HTTP' };
  const response = await f.send();
  f.calls[0].resolve(error);
  const text = await response.text();
  assert.match(text, /"code":"OPENCODE_GO_UPSTREAM_HTTP"/); assert.match(text, /HTTP 502/);
  assert.doesNotMatch(text, /\[DONE\]/); assert.equal(f.calls.length, 1);
  f.service.infer = async () => ({ status: 504, code: 'OPENCODE_GO_LOCAL_TIMEOUT' });
  const timed = await f.send();
  assert.equal(timed.status, 504); assert.equal((await timed.json()).error.code, 'OPENCODE_GO_LOCAL_TIMEOUT');
  f.service.infer = async () => error;
  const immediate = await f.send();
  assert.equal(immediate.status, 502); assert.equal((await immediate.json()).error.code, 'OPENCODE_GO_UPSTREAM_HTTP');
});

test('closing a waiting worker cancels its pending request without resubmission', async t => {
  const f = await fixture(t);
  const user = new AbortController();
  const res = await f.send(user.signal);
  await res.body.getReader().read();
  const cancelled = once(f.calls[0].signal, 'abort', { signal: AbortSignal.timeout(5000) });
  user.abort(); await cancelled; await f.capability.drain();
  assert.equal(f.calls.length, 1);
});

test('an explicit task stop also cancels the single pending inference', async t => {
  const f = await fixture(t);
  const response = await f.send();
  f.control.abort.abort();
  const body = await response.text(); assert.doesNotMatch(body, /\[DONE\]/);
  assert.ok(f.calls[0].signal.aborted); assert.equal(f.calls.length, 1);
});
