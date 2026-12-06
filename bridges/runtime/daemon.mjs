import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadRuntimeConfig } from './config.mjs';
import { createRuntimeHttp } from './http.mjs';
import { createAntigravityQuotaReader, openAntigravityWindow } from './antigravity-window.mjs';
import { installedBroker, openCodeBroker } from './broker.mjs';
import { RuntimeError } from './store.mjs';
import { openRuntimeStorage } from './storage.mjs';
import { DshRuntime } from './runtime.mjs';
import { RuntimeWorker } from './worker.mjs';
import { ResponsesClient } from '../sol/responses.mjs';
import { SolService } from '../sol/service.mjs';
import { ProviderTasks } from '../provider/tasks.mjs';
import { DispatchPaths } from '../dispatch/path-store.mjs';
import { resolveContext } from '../pool/context.mjs';
import { createWorkspacePolicy } from './workspaces.mjs';
import { SESSION_RETENTION_INTERVAL_MS } from './session-retention.mjs';

export { accessFile, readRuntimeToken } from './storage.mjs';

export async function startDaemon(config, { broker, worker, clock, installMigration, solBroker, providerTasks, sessionsRoot, readAntigravityQuota,
  autoRefreshAntigravity = false, retentionIntervalMs = SESSION_RETENTION_INTERVAL_MS } = {}) {
  const policy = config.central ? createWorkspacePolicy(config.central) : null;
  const verifyAdmission = (identity, source) => {
    const denied = () => new RuntimeError('DISPATCH_PATH_CALLER_DENIED', 'Use a current verified host context for this dispatch entry.', 403);
    const registry = source === 'api' ? config.sol?.contextConfig : { ...config.pool, runtime_config: config.file };
    if (!['api', 'subscription'].includes(source) || !registry || identity?.source !== source) throw denied();
    let context;
    try {
      context = resolveContext({ config: registry, reference: identity.context_ref, sessionsRoot: sessionsRoot ?? config.central?.sessionsRoot, inspectCaller: true,
        purpose: source === 'api' ? 'sol-coordinator' : 'dsh-root-pool', ...(clock ? { clock } : {}) });
    } catch { throw denied(); }
    if (context.rootId !== identity.scope || context.childId !== identity.session_id) throw denied();
    return { scope: context.rootId, session_id: context.childId, source, allow_write: identity.allow_write !== false,
      hostContext: context, role: context.caller.role };
  };
  const agyProvider = [config.pool.providers?.gemini, config.pool.providers?.['antigravity-claude']].find(provider => provider?.enabled === true);
  const agyProxy = agyProvider?.proxy ?? config.pool.providers?.gemini?.proxy ?? config.pool.providers?.['antigravity-claude']?.proxy;
  const agyConnection = { proxy: agyProxy, executable: agyProvider?.executable };
  const http = createRuntimeHttp({ port: config.port, clock, verifyAdmission, scoped: Boolean(policy),
    launchAntigravity: () => openAntigravityWindow(agyConnection) });
  try {
    await new Promise((resolve, reject) => {
      http.server.once('error', reject);
      http.server.listen({ host: '127.0.0.1', port: config.port, exclusive: true }, () => {
        http.server.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
    await http.close();
    throw error;
  }
  let runtime;
  let sol;
  let providers;
  try {
    const { token, store } = openRuntimeStorage(config);
    const executable = installedBroker();
    providers = providerTasks ?? new ProviderTasks({ stateDir: path.join(config.pool.pool_root, 'provider-tasks'), config: config.pool.providers,
      workspaceRoot: config.workspaceRoot, allowWrite: config.pool.allow_write });
    const legacySolState = config.sol?.managedSourceSelection ? config.pool.legacy_sol_state_dir : config.sol?.stateDir;
    runtime = new DshRuntime({ store, workspaceRoot: config.workspaceRoot, allowWrite: config.pool.allow_write,
      providers, paths: new DispatchPaths(config.pool, legacySolState ?? config.pool.legacy_sol_state_dir),
      readAntigravityQuota: readAntigravityQuota ?? createAntigravityQuotaReader(agyConnection),
      autoRefreshAntigravity: autoRefreshAntigravity && Boolean(agyProvider),
      calendar: config.calendar, broker: broker ?? openCodeBroker(executable),
      worker: worker ?? new RuntimeWorker(config, http.proxy, executable, { workspacePolicy: policy }), workspacePolicy: policy,
      originalWorkspace: config.central?.legacyClient?.workspace_root,
      ...(clock ? { clock } : {}) });
    if (installMigration) installMigration(runtime);
    if (config.sol) {
      const responses = new ResponsesClient({ config: config.sol, ...(solBroker ? { callBroker: solBroker } : {}) });
      sol = new SolService({ config: config.sol, responses, runtime });
      if (config.sol.managedSourceSelection) runtime.attachSol(sol);
    }
    http.attach(runtime, sol, token);
  } catch (error) {
    await http.close();
    throw error;
  }
  runtime.setMaxListeners(0);
  const tick = () => { runtime.pollQuota(); runtime.emit('change'); };
  const poll = setInterval(tick, 5000);
  const readiness = setInterval(() => { void runtime.readiness().catch(() => {}); }, 60000);
  runtime.checkSessionRetention();
  const retention = setInterval(() => runtime.checkSessionRetention(), retentionIntervalMs);
  void runtime.readiness().catch(() => {});
  let closing;
  return { runtime, origin: http.origin, close() {
    closing ??= (async () => {
      clearInterval(poll); clearInterval(readiness); clearInterval(retention);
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
    const daemon = await startDaemon(config, { autoRefreshAntigravity: true,
      installMigration: runtime => attachLegacyImporter(runtime, config) });
    const stop = () => { void daemon.close().then(() => process.exit(0), () => process.exit(1)); };
    for (const event of ['SIGINT', 'SIGTERM']) process.once(event, stop);
    if (process.argv.includes('--supervised')) {
      process.stdin.once('end', stop);
      process.stdin.resume();
    }
  } catch (error) {
    if (error instanceof RuntimeError) process.stderr.write(`${error.code}: ${error.message}\n`);
    else if (error.code !== 'EADDRINUSE') process.stderr.write('Local runtime startup failed. Check the local configuration and service ownership.\n');
    process.exitCode = error.code === 'EADDRINUSE' ? 0 : 1;
  }
}
