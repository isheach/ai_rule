import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { loadRuntimeConfig } from './config.mjs';
import { createRuntimeHttp } from './http.mjs';
import { installedBroker, openCodeBroker } from './broker.mjs';
import { RuntimeStore } from './store.mjs';
import { DshRuntime } from './runtime.mjs';
import { RuntimeWorker } from './worker.mjs';
import { ResponsesClient } from '../sol/responses.mjs';
import { SolService } from '../sol/service.mjs';
import { ProviderTasks } from '../provider/tasks.mjs';
import { DispatchPaths } from '../dispatch/path-store.mjs';

const primitives = /^[A-Za-z0-9_-]{43}$/;
export const accessFile = config => path.join(config.stateDir, 'local-client.json');

function readAccess(config) {
  const value = JSON.parse(fs.readFileSync(accessFile(config), 'utf8'));
  if (value.schema !== 1 || !primitives.test(value.token) || value.port !== config.port || value.workspace_root !== config.workspaceRoot || value.pool_config !== config.poolFile) {
    throw Error('Runtime state belongs to a different port or approved workspace.');
  }
  return value.token;
}

function localToken(config) {
  fs.mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32' && (fs.statSync(config.stateDir).mode & 0o077)) throw Error('The runtime state directory must be private to its owner.');
  try { return readAccess(config); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const token = randomBytes(32).toString('base64url');
  const temporary = path.join(config.stateDir, `.access-${randomBytes(12).toString('hex')}`);
  try {
    fs.writeFileSync(temporary, JSON.stringify({ schema: 1, token, port: config.port,
      workspace_root: config.workspaceRoot, pool_config: config.poolFile }) + '\n', { flag: 'wx', mode: 0o600 });
    fs.linkSync(temporary, accessFile(config));
    return token;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return readAccess(config);
  } finally { fs.rmSync(temporary, { force: true }); }
}

export function readRuntimeToken(config) { return readAccess(config); }

export async function startDaemon(config, { broker, worker, clock, installMigration, solBroker, providerTasks } = {}) {
  const token = localToken(config);
  const http = createRuntimeHttp({ port: config.port, rpcToken: token, clock });
  await new Promise((resolve, reject) => {
    http.server.once('error', reject);
    http.server.listen({ host: '127.0.0.1', port: config.port, exclusive: true }, () => {
      http.server.off('error', reject);
      resolve();
    });
  });
  let runtime;
  let sol;
  let providers;
  try {
    const executable = installedBroker();
    const store = new RuntimeStore(config.stateDir);
    providers = providerTasks ?? new ProviderTasks({ stateDir: path.join(config.pool.pool_root, 'provider-tasks'), config: config.pool.providers,
      workspaceRoot: config.workspaceRoot, allowWrite: config.pool.allow_write });
    runtime = new DshRuntime({ store, workspaceRoot: config.workspaceRoot, allowWrite: config.pool.allow_write,
      providers, paths: new DispatchPaths(config.pool, config.sol?.stateDir ?? config.pool.legacy_sol_state_dir),
      calendar: config.calendar, broker: broker ?? openCodeBroker(executable),
      worker: worker ?? new RuntimeWorker(config, http.proxy, executable), ...(clock ? { clock } : {}) });
    if (installMigration) installMigration(runtime);
    if (config.sol) {
      const responses = new ResponsesClient({ config: config.sol, ...(solBroker ? { callBroker: solBroker } : {}) });
      sol = new SolService({ config: config.sol, responses, runtime });
    }
    http.attach(runtime, sol);
  } catch (error) {
    await http.close();
    throw error;
  }
  runtime.setMaxListeners(0);
  const tick = () => { runtime.pollQuota(); runtime.emit('change'); };
  const poll = setInterval(tick, 5000);
  const readiness = setInterval(() => { void runtime.readiness().catch(() => {}); }, 60000);
  void runtime.readiness().catch(() => {});
  let closing;
  return { runtime, origin: http.origin, close() {
    closing ??= (async () => {
      clearInterval(poll); clearInterval(readiness);
      await sol?.close();
      await providers.close();
      await runtime.close();
      await http.close();
    })();
    return closing;
  } };
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invoked) {
  const index = process.argv.indexOf('--config');
  try {
    const config = loadRuntimeConfig(index < 0 ? undefined : process.argv[index + 1]);
    const { attachLegacyImporter } = await import('./migration.mjs');
    const daemon = await startDaemon(config, { installMigration: runtime => attachLegacyImporter(runtime, config) });
    for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => { void daemon.close().then(() => process.exit(0)); });
  } catch (error) {
    if (error.code !== 'EADDRINUSE') process.stderr.write('Local runtime startup failed. Check the local configuration and service ownership.\n');
    process.exitCode = error.code === 'EADDRINUSE' ? 0 : 1;
  }
}
