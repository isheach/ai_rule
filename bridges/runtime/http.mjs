import http from 'node:http';
import { QUOTA_HOLD_MS } from './quota.mjs';
import fs from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { RuntimeError } from './store.mjs';
import { ExecutionPermissionError } from '../execution-permissions.mjs';
import { DispatchPolicyError } from '../dispatch/policy.mjs';
import { openAntigravityWindow } from './antigravity-window.mjs';
import { ROUTE } from '../dsh/core.mjs';

export const CONSOLE_PREVIEW_HOST = '127.0.0.2';
export const CONSOLE_PREVIEW_PORT = 47887;

const random = () => randomBytes(32).toString('base64url');
const textType = 'text/plain; charset=utf-8';
const safeHeaders = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin', 'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" };
const files = new Map([['/', ['index.html', 'text/html; charset=utf-8']], ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']], ['/connection.js', ['connection.js', 'text/javascript; charset=utf-8']], ['/app.js', ['app.js', 'text/javascript; charset=utf-8']]]);

const equal = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length &&
  /^[A-Za-z0-9_-]+$/.test(a) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
import {localExecution} from '../dispatch/policy.mjs';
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

import {roles} from '../studio/evidence.mjs';
function reply(res, status, value, type = 'application/json; charset=utf-8', headers = {}) {
  if(status===200&&value?.task_id&&res.deliveryHook)value=res.deliveryHook(value);
  res.writeHead(status, { ...safeHeaders, 'content-type': type, ...headers });
  res.end(type.startsWith('application/json') && !Buffer.isBuffer(value) ? JSON.stringify(value) : value);
}

export async function listenConsolePreview(server, preferredPort = CONSOLE_PREVIEW_PORT) {
  const listen = port => new Promise((resolve, reject) => {
    const failed = error => { server.off('listening', ready); reject(error); };
    const ready = () => { server.off('error', failed); resolve(); };
    server.once('error', failed);
    server.once('listening', ready);
    server.listen({ host: CONSOLE_PREVIEW_HOST, port, exclusive: true });
  });
  try { await listen(preferredPort); }
  catch (error) {
    if (!['EADDRINUSE', 'EACCES'].includes(error.code)) throw error;
    await listen(0);
  }
}

export function createRuntimeHttp({ port, rpcToken, preview = false, scoped = false, clock = Date.now, verifyAdmission, inferenceKeepAliveMs = 15000, launchAntigravity = openAntigravityWindow } = {}) {
  const hostname = preview ? CONSOLE_PREVIEW_HOST : '127.0.0.1';
  const listeningPort = () => server.address()?.port ?? port;
  const host = () => `${hostname}:${listeningPort()}`;
  const origin = () => `http://${host()}`;
  const cookieName = () => `${preview ? 'dsh_preview' : 'dsh_console'}_${listeningPort()}=`;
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
    return { url: `${origin()}/#ticket=${ticket}`, expires_in_seconds: 120 };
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
    const name = cookieName();
    const cookie = req.headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith(name));
    const session = cookie && sessions.get(cookie.slice(name.length));
    if (!session || session.expire <= clock()) throw browserError('LOGIN_REQUIRED', 'Open the local console from its launcher.', 401);
    return session;
  }
  function verifyOrigin(req, required = false) {
    if ((required || req.headers.origin) && req.headers.origin !== origin()) throw browserError('ORIGIN_DENIED', 'The console requires its local origin.', 403);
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
    return { url: `${origin()}/inference/v1`, capability, close: () => proxies.delete(capability),
      drain: () => Promise.allSettled([...entry.pending]) };
  }
  async function proxy(req, res) {
    const auth = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/);
    const entry = auth && proxies.get(auth[1]);
    if (!entry || req.headers.origin || req.headers.cookie) throw browserError('INFERENCE_DENIED', 'Inference capability is unavailable.', 403);
    // Bound the full inline image and tool envelope before parsing.
    const body = await readJson(req, 24 * 1024 * 1024);
    if (!body || typeof body !== 'object' || Array.isArray(body) || body.model !== ROUTE.model || !Array.isArray(body.messages)
      || 'previous_response_id' in body || 'api_key' in body || 'base_url' in body) throw browserError('MODEL_DENIED', 'The worker requested an unsupported model or protocol.', 400);
    if (body.stream === true) body.stream_options = { ...body.stream_options, include_usage: true };
    const disconnected = new AbortController();
    const onClose = () => disconnected.abort();
    res.once('close', onClose);
    const signal = AbortSignal.any([disconnected.signal, entry.control.abort.signal, AbortSignal.timeout(930000 + QUOTA_HOLD_MS)]);
    if (res.destroyed) disconnected.abort();
    const streamHeaders = { ...safeHeaders, 'content-type': 'text/event-stream; charset=utf-8' };
    // The worker can keep its HTTP connection alive while the credential broker validates the full reply.
    const heartbeat = body.stream === true ? setInterval(() => {
      if (res.destroyed || res.writableEnded || res.writableNeedDrain) return;
      if (!res.headersSent) res.writeHead(200, streamHeaders);
      res.write(': waiting for verified inference\n\n');
    }, inferenceKeepAliveMs).unref() : null;
    const work = Promise.resolve().then(() => runtime.infer(entry.control, body, 'openai-chat-completions', signal));
    entry.pending.add(work);
    try {
      const result = await work.catch(() => ({ status: 502 }));
      if (res.destroyed) return;
      const streaming = result.content_type === 'text/event-stream';
      if (!result.ok || result.status !== 200 || typeof result.body !== 'string' || (res.headersSent && !streaming)) {
        const status = [400, 401, 403, 409, 429, 502, 503, 504].includes(result.status) ? result.status : 502;
        const messages = {
          DSH_IMAGE_MESSAGE_INVALID: 'DSF requires inline image content within the authorized turn.',
          PROVIDER_IMAGE_READ_REFUSED: 'Could not read an authorized image attachment.',
          BROKER_POLICY_DENIED: '本机 Broker 拒绝请求，未发往上游。请检查原任务的请求格式和本机策略。',
          BROKER_INPUT_LIMIT: '本机 Broker 拒绝过大的请求，未发往上游。',
          BROKER_PROTOCOL: '本机 Broker 协议不匹配，未发往上游。',
          OPENCODE_GO_QUOTA_UNVERIFIED: '无法核实实时额度，本次推理未发送。',
          OPENCODE_GO_QUOTA_INVALID_KEY: 'OpenCode Go 拒绝了额度查询的密钥。',
          OPENCODE_GO_QUOTA_NO_ENTITLEMENT: '当前凭据无权查询 OpenCode Go 额度。',
          OPENCODE_GO_QUOTA_NOT_CONFIGURED: '当前账号未满足套餐额度保护条件。',
          OPENCODE_GO_BALANCE_BLOCKED: '已阻止使用 OpenCode Go 余额计费。',
          OPENCODE_GO_RATE_LIMITED: 'OpenCode Go 额度或请求受到限制。',
          OPENCODE_GO_INFERENCE_BUSY: '当前会话已有一条推理请求。',
          OPENCODE_GO_LOCAL_TIMEOUT: 'DSF 达到本机单次推理的等待上限。',
          OPENCODE_GO_UPSTREAM_HTTP: `OpenCode Go 返回 HTTP ${Number.isInteger(result.status) ? result.status : 502}。`,
          OPENCODE_GO_RESPONSE_INVALID: 'OpenCode Go 的响应未通过完整性检查。',
          OPENCODE_GO_UPSTREAM_UNKNOWN: '未能确认 OpenCode Go 是否完成了本次推理。'
        };
        const known = Object.hasOwn(messages, result.code);
        const error = { type: 'managed_inference', message: known ? messages[result.code] : 'Local managed inference is unavailable.',
          ...(known ? { code: result.code } : {}) };
        if (res.headersSent) return res.end('data: ' + JSON.stringify({ error }) + '\n\n');
        return reply(res, status, { error });
      }
      if (res.headersSent) return res.end(Buffer.from(result.body));
      return reply(res, 200, Buffer.from(result.body), streaming ? 'text/event-stream' : 'application/json');
    } finally {
      clearInterval(heartbeat);
      res.off('close', onClose);
      entry.pending.delete(work);
    }
  }
  async function rpc(req, res) {
    if (typeof rpcToken !== 'string' || req.headers.origin || req.headers.cookie || !equal(req.headers.authorization?.slice(7), rpcToken)
      || !req.headers.authorization?.startsWith('Bearer ')) throw browserError('RPC_DENIED', 'The runtime client is unauthorized.', 403);
    const body = await readJson(req, 256000);
    const { method, identity, args } = body ?? {};
    const caller = () => scoped ? verifyAdmission(identity, identity?.source) : identity;
    if(method==='studio'){
      if(!scoped||!runtime.studio)throw browserError('STUDIO_NOT_CONFIGURED','This entry needs the central workspace host.',409);
      return reply(res,200,await runtime.studio.call(verifyAdmission(identity,'subscription'),args.action,args.input));
    }
    if(['image','submit','provider','get','wait','cancel','sol'].includes(method)&&identity?.scope){
      const input=args?.input??args??{};
      if(input.role!==undefined&&!Object.hasOwn(roles,input.role))throw browserError('ROLE_INVALID','Select a known task role.',400);
      const assignment={...input};
      delete input.role;delete input.parentId;
      if(runtime.ledger)res.deliveryHook=value=>{
        try{return runtime.ledger.record(identity.scope,assignment,value);}
        catch{return {...value,delivery_error:'DELIVERY_LEDGER_UNAVAILABLE'};}
      };
    }
    if (method==='image') {
      if (!scoped || !runtime.images) throw browserError('PROVIDER_IMAGE_PROFILE_UNVERIFIED','The dedicated image host is not ready. No image was opened.',409);
      const result=await runtime.images.call(caller(),args.action,args.input);
      if (!result) throw browserError('PROVIDER_TASK_NOT_FOUND','The requested image review does not exist.',404);
      return reply(res,200,result);
    }
    if (scoped && runtime.images && (['get','wait','cancel'].includes(method) ||
        (method==='sol' && ['get','wait','cancel'].includes(args?.action)))) {
      const actor=caller();
      if ((method==='sol') !== (actor.source==='api')) throw browserError('DISPATCH_PATH_CALLER_DENIED','Use the original entry.',403);
      const image=runtime.images.call(actor,method==='sol'?args.action:method,args);
      if (image) return reply(res,200,await image);
    }
    if (method === 'ping') return reply(res, 200, { protocol: 1, pid: process.pid, capacity: null });
    if (method === 'console') return reply(res, 200, issueTicket());
    if (method === 'snapshot') return reply(res, 200, runtime.snapshot());
    if (method === 'sol') {
      if (!sol || identity?.source !== 'api' || typeof identity.scope !== 'string' || !/^[a-f0-9-]{36}$/i.test(identity.scope)) throw browserError('SOL_NOT_CONFIGURED', 'The persistent API Sol coordinator is unavailable.', 409);
      const { action, taskId, idempotencyKey, waitMs, input } = args;
      const scope = identity.scope;
      if (action === 'start') return reply(res, 200, await sol.start(scope, input, verifyAdmission(identity, 'api')));
      if (action === 'resolve') return reply(res, 200, sol.resolve(scope, input, verifyAdmission(identity, 'api').session_id));
      if (scoped) caller();
      if (action === 'get') return reply(res, 200, sol.get(scope, idempotencyKey, taskId));
      if (action === 'wait') return reply(res, 200, await sol.wait(scope, idempotencyKey, taskId, waitMs));
      if (action === 'cancel') return reply(res, 200, await sol.cancel(scope, idempotencyKey, taskId));
      throw browserError('METHOD_UNSUPPORTED', 'The local coordinator method is unavailable.', 404);
    }
    if (method === 'import-legacy' && runtime.importLegacy) return reply(res, 200, runtime.importLegacy(args));
    if (method === 'status') return reply(res, 200, runtime.status(identity ? caller() : null));
    if (method === 'getExecutorSettings') return reply(res, 200, runtime.getExecutorSettings(verifyAdmission(identity, identity?.source)));
    if (method === 'setExecutorSettings') return reply(res, 200, runtime.setExecutorSettings(verifyAdmission(identity, identity?.source), args));
    if (method === 'getRoute') return reply(res, 200, runtime.conversationRoute(caller()));
    if (method === 'taskRoute') return reply(res, 200, runtime.taskRoute(caller(), args));
    if (method === 'setRoute') return reply(res, 200, runtime.setConversationRoute(verifyAdmission(identity, 'subscription'), args.backend));
    if (method === 'getSolMode') return reply(res, 200, await runtime.getSolMode(verifyAdmission(identity, identity?.source)));
    if (method === 'setSolMode') return reply(res, 200, await runtime.setSolMode(verifyAdmission(identity, identity?.source), args.mode));
    if (method === 'setSchedule') return reply(res, 200, await runtime.setSchedule(caller(), args.mode));
    if (method === 'preflight') return reply(res, 200, runtime.preflight(verifyAdmission(identity, 'subscription'), args));
    if (method === 'submit') {
      const actor=verifyAdmission(identity,'subscription');
      const scheduled=args.calendarRequested===true&&[1,2,3,4].includes(args.scheduleMode);
      delete args.calendarRequested;
      if(!scheduled&&!args.requestedBackend && !args.dsfId && !args.sessionId){
        const route=runtime.taskRoute(actor,{idempotencyKey:args.idempotencyKey});
        if(route.source!=='receipt')return reply(res,200,localExecution());
      }
      return reply(res,200,runtime.submit(actor,args));
    }
    if (method === 'provider') {
      const stopped = new AbortController();
      res.once('close', () => stopped.abort());
      const actor = args.action === 'start' ? verifyAdmission(identity, 'subscription') : caller();
      const result = await runtime.provider(actor, args, stopped.signal);
      if (!res.destroyed) return reply(res, 200, result);
      return;
    }
    if (method === 'get') return reply(res, 200, runtime.get(caller(), args));
    if (method === 'cancel') return reply(res, 200, await runtime.cancel(caller(), args));
    if (method === 'takeover') return reply(res, 200, runtime.takeover(caller(), args));
    if (method === 'transfer') return reply(res, 200, runtime.transfer(caller(), scoped ? { ...args, target: verifyAdmission(args.target, args.target?.source) } : args));
    if (method === 'wait') {
      const stopped = new AbortController();
      res.once('close', () => stopped.abort());
      const result = await runtime.wait(caller(), args, args.waitMs, stopped.signal);
      if (!res.destroyed) return reply(res, 200, result);
      return;
    }
    throw browserError('METHOD_UNSUPPORTED', 'The local runtime method is unavailable.', 404);
  }
  async function serve(req, res) {
    if (req.headers.host !== host()) return reply(res, 403, 'The service accepts its exact loopback host.', textType);
    if (!runtime) return reply(res, 503, { error: { code: 'STARTING', message: 'Runtime startup in progress.' } });
    const route = req.url.split('?')[0];
    if (!preview && route === '/internal/rpc' && req.method === 'POST') return rpc(req, res);
    if (!preview && route === '/inference/v1/chat/completions' && req.method === 'POST' && route === req.url) return proxy(req, res);
    if (req.method === 'GET' && staticFiles.has(route)) {
      const [content, type] = staticFiles.get(route);
      return reply(res, 200, content, type);
    }
    if (route === '/api/session' && req.method === 'POST') {
      verifyOrigin(req, true);
      const body = await readJson(req, 2048);
      return reply(res, 200, { ready: true }, undefined, { 'set-cookie': `${cookieName()}${exchange(body?.ticket)}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=43200` });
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
    if (['/api/command', '/api/antigravity/open', '/api/antigravity/refresh'].includes(route) && req.method === 'POST') {
      verifyOrigin(req, true);
      const session = browserSession(req);
      if (!equal(req.headers['x-dsh-csrf'], session.csrf)) throw browserError('CSRF_DENIED', 'Refresh the console session.', 403);
      const command = await readJson(req, 12000);
      if (route !== '/api/command') {
        if (!command || Array.isArray(command) || typeof command !== 'object' || Object.keys(command).length) {
          throw browserError('INVALID_REQUEST', 'Antigravity console actions do not accept arguments.', 400);
        }
        if (route === '/api/antigravity/open') return reply(res, 200, await launchAntigravity());
        const result = await runtime.refreshAntigravityQuotas();
        return reply(res, 200, { ...result, snapshot: runtime.snapshot() });
      }
      const result = await runtime.command(command);
      return reply(res, 200, { ...result, snapshot: runtime.snapshot() });
    }
    return reply(res, 404, { error: { code: 'NOT_FOUND', message: 'Local route not found.' } });
  }
  const server = http.createServer({ requestTimeout: 210000, headersTimeout: 12000, maxHeaderSize: 12000 }, (req, res) => {
    void serve(req, res).catch(error => {
      if (res.headersSent || res.destroyed) { if (!res.destroyed) res.end(); return; }
      const safe = error instanceof RuntimeError;
      const policy = error instanceof ExecutionPermissionError || error instanceof DispatchPolicyError;
      const structured = policy || error?.code === 'EXECUTOR_INTERVENTION_REQUIRED'
        || typeof error?.code === 'string' && /^(?:DSH_|HY4_|WORKBUDDY_|DISPATCH_PATH_|PROVIDER_|WORKSPACE_|CODEX_PROJECT_)[A-Z0-9_]+$/.test(error.code);
      const rejected = policy || structured && error?.admission_state === 'not_accepted';
      reply(res, safe ? error.status : structured ? 409 : 500, { error: {
        code: safe || structured ? error.code : 'RUNTIME_REQUEST_FAILED',
        ...(rejected ? { admission_state: 'not_accepted' } : {}),
        message: safe || rejected ? error.message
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
  return { server, get origin() { return origin(); }, issueTicket, proxy: { open }, attach(service, coordinator, boundToken) {
    if (boundToken !== undefined) rpcToken = boundToken;
    runtime = service; sol = coordinator; service.on('change', publish);
  },
    async close() {
      clearInterval(heartbeat);
      clearTimeout(flushTimer);
      for (const stream of streams) stream.res.end();
      runtime?.off('change', publish);
      await new Promise(resolve => server.close(resolve));
    }
  };
}
