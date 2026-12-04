// Offline wall-clock acceptance. The native fake delays its one response past the former 180-second limit.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRuntimeHttp } from '../bridges/runtime/http.mjs';

const [testExecutable, sdkPath] = process.argv.slice(2);
if (!testExecutable || !sdkPath) throw Error('Supply the offline native test executable and the installed OpenAI SDK module.');
const { default: OpenAI } = await import(pathToFileURL(path.resolve(sdkPath)));
const native = path.resolve(testExecutable);
const http = createRuntimeHttp({ port: 0 });
let calls = 0;
const runtime = new EventEmitter();
runtime.infer = (_control, body, _protocol, signal) => new Promise((resolve, reject) => {
  calls++;
  const child = execFile(native, ['offline-long-inference'], { signal, windowsHide: true }, (error, output) => {
    if (error) return reject(error);
    try { resolve(JSON.parse(output)); } catch (error) { reject(error); }
  });
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify(body));
});
http.attach(runtime);
http.server.listen(0, '127.0.0.1');
await once(http.server, 'listening');
const endpoint = http.proxy.open({ abort: new AbortController() });
try {
  const start = performance.now();
  const client = new OpenAI({ apiKey: endpoint.capability, baseURL: endpoint.url, maxRetries: 0, timeout: 960000 });
  const stream = await client.chat.completions.create({ model: 'deepseek-v4.1-flash', stream: true, reasoning_effort: 'max',
    messages: [{ role: 'user', content: 'offline transport check' }] });
  const headersMs = performance.now() - start;
  let answer = '', finished = false;
  for await (const event of stream) {
    answer += event.choices?.[0]?.delta?.content ?? '';
    if (event.choices?.[0]?.finish_reason === 'stop') finished = true;
  }
  const elapsed = performance.now() - start;
  assert.ok(headersMs < 120000 && elapsed >= 185000);
  assert.equal(calls, 1); assert.equal(answer, 'LONG-OK'); assert.equal(finished, true);
  console.log(JSON.stringify({ offline: true, calls, headers_s: Math.round(headersMs / 1000), elapsed_s: Math.round(elapsed / 1000), complete_text: true }));
} finally { endpoint.close(); await http.close(); }
