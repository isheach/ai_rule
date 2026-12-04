import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { CONSOLE_PREVIEW_PORT, createRuntimeHttp, listenConsolePreview } from './http.mjs';
import { RuntimeClient } from './client.mjs';
import { DshRuntime } from './runtime.mjs';
import { RuntimeStore } from './store.mjs';
import { loadSchedule } from '../dsh/schedule.mjs';

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

async function preview() {
  const store = new RuntimeStore();
  const runtime = new DshRuntime({ store, workspaceRoot: fileURLToPath(new URL('../..', import.meta.url)),
    broker: {}, worker: {}, preview: true, calendar: loadSchedule(fileURLToPath(new URL('../../config/offpeak.schedule.json', import.meta.url))) });
  runtime.routes = { workbuddy: true, hy4: true };
  const scopeA = id(10), scopeB = id(20);
  const dsf = (n, name, scope, source = 'subscription') => ({ id: id(n), name, scope,
    controller: { scope, source, session_id: id(n + 100), epoch: 1 }, backend: 'dsh' });
  for (const item of [dsf(1, '市场数据整理', scopeA), dsf(2, '研究结果复核', scopeA), dsf(3, '独立回测检查', scopeB, 'api')]) {
    store.state.dsfs[item.id] = item;
  }
  store.state.schedules[scopeB] = 3;
  store.state.tasks[id(1000)] = { id: id(1000), dsf_id: id(1), scope: scopeA, status: 'running', backend: 'dsh',
    schedule_mode: 1, started_at: new Date().toISOString(), usage: [] };
  const http = createRuntimeHttp({ port: CONSOLE_PREVIEW_PORT, preview: true });
  http.attach(runtime);
  await listenConsolePreview(http.server);
  const refresh = setInterval(() => runtime.emit('change'), 5000).unref();
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    clearInterval(refresh);
    await runtime.close();
    await http.close();
  };
  process.stdin.once('end', () => { void close(); });
  process.stdin.once('error', () => { void close(); });
  const input = createInterface({ input: process.stdin, terminal: false });
  input.on('line', line => {
    if (line === 'ticket' && !closed) process.stdout.write(http.issueTicket().url + '\n');
  });
  process.stdout.write(`${http.issueTicket().url}\n`);
}

try {
  const args = process.argv.slice(2);
  if (!args.length) await preview();
  else if (args.length === 2 && args[0] === '--config' && path.isAbsolute(args[1])) {
    const client = new RuntimeClient(args[1]);
    const ready = await client.request('ping', null, null, 4000);
    if (ready.protocol !== 1) throw Error('已运行的本地服务协议不匹配。');
    const ticket = await client.request('console', null, null, 4000);
    process.stdout.write(`${ticket.url}\n`);
  } else throw Error('请选择已获授权且正在运行的本机配置。');
} catch (error) {
  if (['RUNTIME_RECOVERY_REQUIRED', 'RUNTIME_ACCESS_MISSING'].includes(error.code)) {
    process.stdout.write('recovery-required\n');
  }
  process.stderr.write('无法打开本地控制台。预览需要 Node 22+；连接模式需要已经在运行的本机服务和正确配置。\n');
  process.exitCode = 1;
}
