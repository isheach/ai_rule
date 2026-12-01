import http from 'node:http';
import fs from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { RuntimeError } from './store.mjs';

const random = () => randomBytes(32).toString('base64url');
const textType = 'text/plain; charset=utf-8';
const safeHeaders = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin', 'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" };
const files = new Map([['/', ['index.html', 'text/html; charset=utf-8']], ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']], ['/app.js', ['app.js', 'text/javascript; charset=utf-8']]]);

const equal = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length &&
  /^[A-Za-z0-9_-]+$/.test(a) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const browserError = (code, message, status) => new RuntimeError(code, message, status);

async function readJson(req, limit) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw browserError('CONTENT_TYPE', 'Send application/json.', 415);
  }
  if (Number(req.headers['content-length']) > limit) throw browserError('BODY_LIMIT', 'Request exceeds the local size limit.', 413);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > limit) throw browserError('BODY_LIMIT', 'Request exceeds the local size limit.', 413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')); }
  catch { throw browserError('MALFORMED_JSON', 'Send valid JSON.', 400); }
}

function reply(res, status, value, type = 'application/json; charset=utf-8', headers = {}) {
  res.writeHead(status, { ...safeHeaders, 'content-type': type, ...headers });
  res.end(type.startsWith('application/json') && !Buffer.isBuffer(value) ? JSON.stringify(value) : value);
}

export function createRuntimeHttp({ port, rpcToken, clock = Date.now } = {}) {
  const host = `127.0.0.1:${port}`;
  const origin = `http://${host}`;
  const cookieName = `dsh_console_${port}=`;
  const tickets = new Map(), sessions = new Map(), proxies = new Map(), streams = new Set();
  let runtime;
  let sol;
  let flushTimer;
  const staticFiles = new Map([...files].map(([route, [name, type]]) => [route, [fs.readFileSync(new URL(`ui/${name}`, import.meta.url)), type]]));

  function issueTicket() {
    for (const [key, expire] of tickets) if (expire <= clock()) tickets.delete(key);
    if (tickets.size >= 64) throw browserError('TICKET_LIMIT', 'Too many pending console tickets.', 429);
    const ticket = random();
    tickets.set(ticket, clock() + 120000);
    return { url: `${origin}/#ticket=${ticket}`, expires_in_seconds: 120 };
  }
  function exchange(ticket) {
    if (typeof ticket !== 'string' || (tickets.get(ticket) ?? 0) <= clock()) throw browserError('TICKET_INVALID', 'Reopen the console with the local launcher.', 401);
    tickets.delete(ticket);
    for (const [key, session] of sessions) if (session.expire <= clock()) sessions.delete(key);
    if (sessions.size >= 64) throw browserError('SESSION_LIMIT', 'Too many console sessions.', 429);
    const id = random();
    sessions.set(id, { csrf: random(), expire: clock() + 12 * 3600000 });
    return id;
  }
  function browserSession(req) {
    const cookie = req.headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith(cookieName));
    const session = cookie && sessions.get(cookie.slice(cookieName.length));
    if (!session || session.expire <= clock()) throw browserError('LOGIN_REQUIRED', 'Open the local console from its launcher.', 401);
    return session;
  }
  function verifyOrigin(req, required = false) {
    if ((required || req.headers.origin) && req.headers.origin !== origin) throw browserError('ORIGIN_DENIED', 'The console requires its local origin.', 403);
    if (req.headers['sec-fetch-site'] === 'cross-site') throw browserError('ORIGIN_DENIED', 'The console requires its local origin.', 403);
  }
  function publish() {
    if (streams.size === 0 || flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      if (!streams.size) return;
      const view = `event: snapshot\ndata: ${JSON.stringify(runtime.snapshot())}\n\n`;
      for (const stream of streams) {
        if (stream.session.expire <= clock()) stream.res.end();
        else if (!stream.res.writableNeedDrain && !stream.res.destroyed) stream.res.write(view);
      }
    }, 20);
  }
  function open(control) {
    const capability = random();
    const entry = { control, pending: new Set() };
    proxies.set(capability, entry);
    return { url: `${origin}/inference/v1`, capability, close: () => proxies.delete(capability),
      drain: () => Promise.allSettled([...entry.pending]) };
  }
  async function proxy(req, res) {
    const auth = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/);
    const entry = auth && proxies.get(auth[1]);
    if (!entry || req.headers.origin || req.headers.cookie) throw browserError('INFERENCE_DENIED', 'Inference capability is unavailable.', 403);
    const body = await readJson(req, 4 * 1024 * 1024);
    if (!body || typeof body !== 'object' || Array.isArray(body) || body.model !== 'deepseek-v4.1-flash' || !Array.isArray(body.messages)
      || 'previous_response_id' in body || 'api_key' in body || 'base_url' in body) throw browserError('MODEL_DENIED', 'The worker requested an unsupported model or protocol.', 400);
    if (body.stream === true) body.stream_options = { ...body.stream_options, include_usage: true };
    const work = runtime.infer(entry.control, body, 'openai-chat-completions', AbortSignal.timeout(195000));
    entry.pending.add(work);
    try {
      const result = await work;
      if (!result.ok || result.status !== 200 || typeof result.body !== 'string') {
        const status = [400, 401, 403, 409, 429, 502, 503, 504].includes(result.status) ? result.status : 502;
        return reply(res, status, { error: { message: 'Local managed inference is unavailable.', type: 'managed_inference' } });
      }
      const type = result.content_type === 'text/event-stream' ? 'text/event-stream' : 'application/json';
      return reply(res, 200, Buffer.from(result.body), type);
    } finally { entry.pending.delete(work); }
  }
  async function rpc(req, res) {
    if (req.headers.origin || req.headers.cookie || !equal(req.headers.authorization?.slice(7), rpcToken)
      || !req.headers.authorization?.startsWith('Bearer ')) throw browserError('RPC_DENIED', 'The runtime client is unauthorized.', 403);
    const body = await readJson(req, 256000);
    const { method, identity, args } = body ?? {};
    if (method === 'ping') return reply(res, 200, { protocol: 1, pid: process.pid, capacity: 6 });
    if (method === 'console') return reply(res, 200, issueTicket());
    if (method === 'snapshot') return reply(res, 200, runtime.snapshot());
    if (method === 'sol') {
      if (!sol || identity?.source !== 'api' || typeof identity.scope !== 'string' || !/^[a-f0-9-]{36}$/i.test(identity.scope)) throw browserError('SOL_NOT_CONFIGURED', 'The persistent API Sol coordinator is unavailable.', 409);
      const { action, taskId, idempotencyKey, waitMs, input } = args;
      const scope = identity.scope;
      if (action === 'start') return reply(res, 200, await sol.start(scope, input, identity));
      if (action === 'get') return reply(res, 200, sol.get(scope, idempotencyKey, taskId));
      if (action === 'wait') return reply(res, 200, await sol.wait(scope, idempotencyKey, taskId, waitMs));
      if (action === 'cancel') return reply(res, 200, await sol.cancel(scope, idempotencyKey, taskId));
      throw browserError('METHOD_UNSUPPORTED', 'The local coordinator method is unavailable.', 404);
    }
    if (method === 'import-legacy' && runtime.importLegacy) return reply(res, 200, runtime.importLegacy(args));
    if (method === 'status') return reply(res, 200, { ...runtime.snapshot(), schedule: runtime.schedule(identity?.scope ?? 'runtime') });
    if (method === 'setSchedule') return reply(res, 200, await runtime.setSchedule(identity, args.mode));
    if (method === 'submit') return reply(res, 200, runtime.submit(identity, args));
    if (method === 'provider') {
      const stopped = new AbortController();
      res.once('close', () => stopped.abort());
      const result = await runtime.provider(identity, args, stopped.signal);
      if (!res.destroyed) return reply(res, 200, result);
      return;
    }
    if (method === 'get') return reply(res, 200, runtime.get(identity, args));
    if (method === 'cancel') return reply(res, 200, await runtime.cancel(identity, args));
    if (method === 'takeover') return reply(res, 200, runtime.takeover(identity, args));
    if (method === 'transfer') return reply(res, 200, runtime.transfer(identity, args));
    if (method === 'wait') {
      const stopped = new AbortController();
      res.once('close', () => stopped.abort());
      const result = await runtime.wait(identity, args, args.waitMs, stopped.signal);
      if (!res.destroyed) return reply(res, 200, result);
      return;
    }
    throw browserError('METHOD_UNSUPPORTED', 'The local runtime method is unavailable.', 404);
  }
  async function serve(req, res) {
    if (req.headers.host !== host) return reply(res, 403, 'The service accepts its exact loopback host.', textType);
    if (!runtime) return reply(res, 503, { error: { code: 'STARTING', message: 'Runtime startup in progress.' } });
    const route = req.url.split('?')[0];
    if (route === '/internal/rpc' && req.method === 'POST') return rpc(req, res);
    if (route === '/inference/v1/chat/completions' && req.method === 'POST' && route === req.url) return proxy(req, res);
    if (req.method === 'GET' && staticFiles.has(route)) {
      const [content, type] = staticFiles.get(route);
      return reply(res, 200, content, type);
    }
    if (route === '/api/session' && req.method === 'POST') {
      verifyOrigin(req, true);
      const body = await readJson(req, 2048);
      return reply(res, 200, { ready: true }, undefined, { 'set-cookie': `${cookieName}${exchange(body?.ticket)}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=43200` });
    }
    if (route === '/api/snapshot' && req.method === 'GET') {
      verifyOrigin(req);
      const session = browserSession(req);
      return reply(res, 200, { ...runtime.snapshot(), csrf: session.csrf });
    }
    if (route === '/api/events' && req.method === 'GET') {
      verifyOrigin(req);
      const session = browserSession(req);
      if (streams.size >= 24) throw browserError('STREAM_LIMIT', 'Too many console event listeners.', 429);
      res.writeHead(200, { ...safeHeaders, 'content-type': 'text/event-stream', connection: 'keep-alive' });
      res.write(`event: snapshot\ndata: ${JSON.stringify(runtime.snapshot())}\n\n`);
      const stream = { res, session };
      streams.add(stream);
      res.once('close', () => streams.delete(stream));
      res.on('drain', publish);
      return;
    }
    if (route === '/api/command' && req.method === 'POST') {
      verifyOrigin(req, true);
      const session = browserSession(req);
      if (!equal(req.headers['x-dsh-csrf'], session.csrf)) throw browserError('CSRF_DENIED', 'Refresh the console session.', 403);
      const command = await readJson(req, 12000);
      const result = await runtime.command(command);
      return reply(res, 200, { ...result, snapshot: runtime.snapshot() });
    }
    return reply(res, 404, { error: { code: 'NOT_FOUND', message: 'Local route not found.' } });
  }
  const server = http.createServer({ requestTimeout: 210000, headersTimeout: 12000, maxHeaderSize: 12000 }, (req, res) => {
    void serve(req, res).catch(error => {
      if (res.headersSent || res.destroyed) { if (!res.destroyed) res.end(); return; }
      const safe = error instanceof RuntimeError;
      const structured = typeof error?.code === 'string' && /^(?:DSH_|HY4_|WORKBUDDY_|DISPATCH_PATH_|PROVIDER_)[A-Z0-9_]+$/.test(error.code);
      reply(res, safe ? error.status : structured ? 409 : 500, { error: {
        code: safe || structured ? error.code : 'RUNTIME_REQUEST_FAILED',
        message: safe || error?.admission_state === 'not_accepted' && structured ? error.message
          : structured ? 'The executor could not accept this request.' : 'The local runtime could not complete this request.'
      } });
    });
  });
  const heartbeat = setInterval(() => {
    for (const stream of streams) {
      if (stream.session.expire <= clock()) stream.res.end();
      else if (!stream.res.writableNeedDrain) stream.res.write(': keep-alive\n\n');
    }
  }, 12000).unref();
  return { server, origin, proxy: { open }, attach(service, coordinator) { runtime = service; sol = coordinator; service.on('change', publish); },
    async close() {
      clearInterval(heartbeat);
      clearTimeout(flushTimer);
      for (const stream of streams) stream.res.end();
      runtime?.off('change', publish);
      await new Promise(resolve => server.close(resolve));
    }
  };
}
