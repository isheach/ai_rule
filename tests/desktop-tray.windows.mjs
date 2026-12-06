// Launches only an isolated panel and a loopback fixture. The real scheduled service is never used.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createRuntimeHttp } from '../bridges/runtime/http.mjs';
import { loadRuntimeConfig } from '../bridges/runtime/config.mjs';
import { readRuntimeToken } from '../bridges/runtime/daemon.mjs';

if (process.platform !== 'win32') throw Error('This test needs a Windows desktop.');
const file = name => fileURLToPath(new URL(name, import.meta.url));
const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'dsh-tray-fixture-'));
const workspace = path.join(root, 'project'), state = path.join(root, 'state');
fs.mkdirSync(workspace); fs.mkdirSync(state);
const runtimePath = path.join(root, 'runtime.json'), pool = path.join(root, 'pool.json');
const inspectBrowser = !process.argv.includes('--without-inspector');
const [binary] = process.argv.slice(2).filter(arg => arg !== '--without-inspector');
const exe = binary ? path.resolve(binary) : file('../dist/DSH Console.exe'), probe = path.join(root, 'probe.exe');
const key = randomBytes(32).toString('base64url');
const runtime = new EventEmitter();
let ticks = 0, geminiState = 'running', archived = true;
const scope = '00000000-0000-4000-8000-000000000001';
const worker = (id, name, state, backend) => ({ id, name, state, backend, schedule_scope: scope, tasks: [] });
const archiveFixture = { ...worker('old-dsf', '已结束七天', 'archived', 'dsh'), archive: {
  key: 'dsh:old-dsf', at: '2026-11-08T10:00:00Z', last_activity_at: '2026-11-01T10:00:00Z' } };
runtime.snapshot = () => ({ revision: ticks, active_count: geminiState === 'running' ? 2 : 1, queued_count: 1, unknown_count: 1,
  accounts: [], schedules: [], dsfs: [worker('dsf-one', '市场数据', 'running', 'dsh'),
    worker('dsf-two', '队列', 'wait_quota', 'dsh'), worker('dsf-three', '核对', 'unknown-live', 'dsh'),
    ...(archived ? [] : [worker('old-dsf', '已结束七天', 'idle', 'dsh')])],
  archived_sessions: archived ? [archiveFixture] : [],
  session_retention: { idle_hours: 168, last_archive: { at: '2026-11-08T10:00:00Z', count: 1 }, last_check: { archived: 1 } },
  provider_sessions: [{ ...worker('gemini-one', '文字修订', geminiState, 'gemini'), kind: 'provider', model: 'Neon',
    tasks: [{ title: '交叉校读', id: 'proof-task' }] }, { ...worker('claude-one', '图表', 'idle', 'antigravity-claude'), kind: 'provider' }] });
runtime.command = command => {
  assert.equal(command.type, 'restore-session');
  assert.equal(command.session_key, 'dsh:old-dsf');
  assert.ok(archived);
  archived = false;
  return { command_id: command.id };
};
const pulse = setInterval(() => { ticks++; runtime.emit('change'); }, 160);
let clock = Date.now(), api, primary, primaryExit, firstHandle;
const log = { exchanges: 0, snapshots: 0, streams: 0, mutations: 0, requests: 0, outcomes: {} };
async function listen(port) {
  api = createRuntimeHttp({ port, rpcToken: key, clock: () => clock });
  api.attach(runtime);
  api.server.prependListener('request', (req,res) => {
    log.requests++;
    if (req.url === '/api/events') log.streams++;
    if (req.url === '/api/command' || req.url.startsWith('/api/antigravity/')) log.mutations++;
    res.on('finish', () => {
      const outcome = req.url.split('?')[0] + ' ' + res.statusCode;
      log.outcomes[outcome] = (log.outcomes[outcome] || 0) + 1;
      if (res.statusCode !== 200) return;
      if (req.url === '/api/session') log.exchanges++;
      if (req.url === '/api/snapshot') log.snapshots++;
    });
  });
  api.server.listen(port,'127.0.0.1'); await once(api.server,'listening');
  return api.server.address().port;
}
async function until(label, check, timeout = 22000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (primary?.exitCode != null) throw Error('Panel exited during ' + label + ', code ' + primary.exitCode);
    if (check()) return;
    await delay(150);
  }
  throw Error('Timed out: ' + label + ' ' + JSON.stringify(log));
}
function windows(action) {
  const text = execFileSync(probe, [String(primary.pid), ...(action ? [action] : [])], { encoding: 'utf8', windowsHide: true }).trim();
  return text ? text.split(';').map(row => row.split(',').map(Number)) : [];
}
function visibleOnMonitor() {
  const rows = windows('geometry');
  return rows.length === 1 && rows[0][1] === 1 && rows[0][3] === 1;
}
let inspectorPort;
function launch(args) {
  return spawn(exe,args,{ cwd:root, stdio:'ignore', windowsHide:args.includes('--tray'),
    env:{ ...process.env, WEBVIEW2_USER_DATA_FOLDER:path.join(root,'webview'),
      ...(inspectBrowser ? { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:'--remote-debugging-port='+inspectorPort+' --remote-debugging-address=127.0.0.1' } : {}) } });
}
async function checkFilters(port) {
  const deadline = Date.now() + 8000;
  let target;
  while (!target && Date.now() < deadline) {
    try {
      const reply = await fetch('http://127.0.0.1:'+inspectorPort+'/json/list', { signal: AbortSignal.timeout(1000) });
      if (reply.ok) target = (await reply.json()).find(item => item.type === 'page' && item.url.startsWith('http://127.0.0.1:'+port+'/?desktop=1'));
    } catch (error) {
      if (error.cause?.code !== 'ECONNREFUSED' && error.name !== 'TimeoutError') throw error;
    }
    if (!target) await delay(150);
  }
  assert.ok(target, 'the isolated test panel must be the inspected page');
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await once(socket,'open');
  let seq = 0;
  function evaluate(expression) {
    return new Promise((resolve,reject) => {
      const id = ++seq;
      const timer = setTimeout(() => { socket.removeEventListener('message',listen); reject(Error('UI check timed out')); },7000);
      function listen(event) {
        const packet=JSON.parse(event.data);
        if (packet.id!==id) return;
        clearTimeout(timer);socket.removeEventListener('message',listen);
        if (packet.error || packet.result?.exceptionDetails) reject(Error('Isolated UI action failed'));
        else resolve(packet.result.result.value);
      }
      socket.addEventListener('message',listen);
      socket.send(JSON.stringify({ id,method:'Runtime.evaluate',params:{expression,awaitPromise:true,returnByValue:true} }));
    });
  }
  const visible = "Array.from(document.querySelectorAll('[data-session]')).filter(e=>e.getClientRects().length).map(e=>e.dataset.session).sort()";
  const click = name => evaluate("document.querySelector('[data-session-state="+name+"]').click()");
  const value = (id,text,event) => evaluate("(()=>{const e=document.getElementById("+JSON.stringify(id)+");e.value="+JSON.stringify(text)+";e.dispatchEvent(new Event("+JSON.stringify(event)+"));})()");
  try {
    assert.equal((await evaluate(visible)).length,5);
    await click('waiting'); assert.deepEqual(await evaluate(visible),['dsf-two']);
    await click('attention'); assert.deepEqual(await evaluate(visible),['dsf-three']);
    await click('idle'); assert.deepEqual(await evaluate(visible),['claude-one']);
    await click('running'); assert.deepEqual(await evaluate(visible),['dsf-one','gemini-one']);
    await value('executor-filter','gemini','change'); await value('session-search','NeOn 交叉','input');
    assert.deepEqual(await evaluate(visible),['gemini-one']);
    geminiState='idle'; runtime.emit('change');
    const end=Date.now()+5000;
    while(Date.now()<end && (await evaluate(visible)).length) await delay(90);
    assert.deepEqual(await evaluate(visible),[]);
    assert.equal(await evaluate("document.getElementById('session-empty').hidden"),false);
    await click('idle'); assert.deepEqual(await evaluate(visible),['gemini-one']);
    await value('session-search','no-match','input');
    await evaluate("document.getElementById('clear-session-filters').click()");
    assert.equal((await evaluate(visible)).length,5);
    await click('archived');
    assert.deepEqual(await evaluate(visible),['old-dsf']);
    assert.match(await evaluate("document.getElementById('retention-status').textContent"), /闲置满 7 天后自动归档/);
    assert.equal(await evaluate("document.querySelector('[data-action=restore-session]').disabled"),false);
    await evaluate("document.querySelector('[data-action=restore-session]').click()");
    const restored = Date.now()+5000;
    while(Date.now()<restored && (await evaluate(visible)).length) await delay(90);
    assert.deepEqual(await evaluate(visible),[]);
    await click('idle');
    assert.deepEqual(await evaluate(visible),['claude-one','gemini-one','old-dsf']);
  } finally { socket.close(); }
}
async function again() {
  const child=launch(['--config',runtimePath]);
  const timeout = AbortSignal.timeout(8000);
  try { const [code]=await once(child,'exit',{signal:timeout});assert.equal(code,0); }
  finally { if (child.exitCode===null) child.kill(); }
}
try {
  const compiler = path.join(process.env.SystemRoot,'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  execFileSync(compiler,['/nologo','/codepage:65001','/out:'+probe,file('desktop-window-probe.cs')],{windowsHide:true});
  if (inspectBrowser) {
    const probePort = net.createServer();
    probePort.listen(0,'127.0.0.1'); await once(probePort,'listening'); inspectorPort=probePort.address().port;
    await new Promise(resolve=>probePort.close(resolve));
  }
  const port = await listen(0);
  fs.writeFileSync(pool,JSON.stringify({pool_root:path.join(root,'pool'),workspace_root:workspace,dsh_entry:file('mock-dsh.mjs'),schedule_config:file('../config/offpeak.schedule.json'),runtime_config:runtimePath}));
  fs.writeFileSync(runtimePath,JSON.stringify({state_dir:state,pool_config:pool,port}));
  fs.writeFileSync(path.join(state,'local-client.json'),JSON.stringify({schema:1,token:key,port,workspace_root:workspace,pool_config:pool}));
  assert.equal(readRuntimeToken(loadRuntimeConfig(runtimePath)),key);
  primary=launch(['--tray','--config',runtimePath]);primaryExit=once(primary,'exit');
  await until('hidden panel login',()=>log.exchanges===1 && log.streams===1,35000);
  const [initial]=windows();assert.ok(initial);firstHandle=initial[0];assert.equal(initial[1],0);
  await again();
  await until('first open restores on a monitor',visibleOnMonitor);
  await Promise.all([again(),again(),again()]);
  await until('restore one window',()=>windows().length===1 && windows()[0][1]===1);
  const restored=windows()[0][0];assert.equal(restored,firstHandle);
  const originalBounds=windows('geometry')[0].slice(4);
  windows('fixture-offscreen');
  await until('reproduce a visible window outside every monitor',()=>windows('geometry')[0]?.[3]===0);
  await again();
  await until('recover a reachable title bar on the same window',visibleOnMonitor);
  assert.deepEqual(windows('geometry')[0].slice(4),originalBounds);
  if (inspectBrowser) await checkFilters(port);
  windows('close');await until('close to tray',()=>windows().length===1 && windows()[0][1]===0);
  await again();await until('reopen on a monitor',visibleOnMonitor);
  windows('minimize');await until('minimize to tray',()=>windows()[0]?.[1]===0);
  await again();await until('restore on a monitor after minimize',visibleOnMonitor);
  assert.deepEqual(windows('geometry')[0].slice(4),originalBounds);
  windows('close');await until('return to tray',()=>windows()[0]?.[1]===0);
  clock+=13*3600000;runtime.emit('change');
  await until('expired session renewed without reopening',()=>log.exchanges>=2 && log.streams>=2);
  const oldStreams=log.streams, oldTickets=log.exchanges, before=ticks;
  await api.close();api=null;
  await delay(3600);
  assert.equal(windows()[0][0],firstHandle);
  await listen(port);
  await until('same-window reconnection after outage',()=>log.exchanges>oldTickets && log.streams>oldStreams);
  assert.ok(ticks>before && windows().length===1 && windows()[0][0]===firstHandle);
  assert.equal(log.mutations, inspectBrowser ? 1 : 0);
  const activeApi = api;
  const beforeQuit = ticks;
  windows('quit-hidden');
  const [quitCode] = await Promise.race([primaryExit, delay(5000).then(() => { throw Error('Panel did not quit'); })]);
  assert.equal(quitCode, 0);
  assert.equal(api, activeApi);
  assert.equal((await fetch('http://127.0.0.1:'+port+'/')).status,200);
  await delay(200);
  assert.ok(ticks>beforeQuit, 'the same background runtime kept publishing after tray exit');
  console.log(JSON.stringify({realWebView:true,singleInstance:true,closeToTray:true,minimizeToTray:true,
    recoveredOffscreenBounds:true,restoredMinimizedBounds:true,expiredSessionRenewed:true,recoveredAfterOutage:true,sameWindow:true,simulationKeptRunning:true,
    explicitExitKeptRuntime:true,filtersSearchAndLiveCounts:inspectBrowser,archivedViewAndRestore:inspectBrowser,...log}));
} finally {
  clearInterval(pulse);
  if(primary?.exitCode===null){
    windows('quit-hidden');
    const timer=setTimeout(()=>{if(primary.exitCode===null) primary.kill();},5000);
    try { await primaryExit; } finally { clearTimeout(timer); }
  }
  if(api) await api.close();
  assert.equal(path.dirname(root),fs.realpathSync.native(os.tmpdir()));
  assert.match(path.basename(root),/^dsh-tray-fixture-[\w-]+$/);
  await fs.promises.rm(root,{recursive:true,force:true,maxRetries:12,retryDelay:300});
}
