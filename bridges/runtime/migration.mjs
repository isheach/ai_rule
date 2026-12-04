import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { poolRootKey } from '../pool/core.mjs';
import { contextDirFor } from '../pool/context.mjs';
import { runtimeBase, redact, validateInstanceName, instanceFromServerName, runtimeForInstance, pathKey } from '../dsh/core.mjs';
import { normalizeScheduleMode } from '../dsh/schedule.mjs';
import { contains } from './config.mjs';
import { LIVE, TERMINAL } from './runtime.mjs';
import { RuntimeError, writePrivate, writePrivateJson } from './store.mjs';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const safeSession = /^[A-Za-z0-9_.:-]{1,160}$/;
const keyPattern = /^[A-Za-z0-9_.:-]{1,100}$/;
const hash = value => createHash('sha256').update(value).digest('hex');
const stableId = key => hash(`runtime-import-v1:${key}`).slice(0, 32).replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5');
const blocked = message => new RuntimeError('LEGACY_MIGRATION_BLOCKED', message, 409);
const managedHeader = '# BEGIN isheach/ai_rule managed';
const managedFooter = '# END isheach/ai_rule managed';
const LEGACY_ACCOUNT = stableId('legacy-default-account');

function entries(directory) {
  try {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw blocked('Legacy state contains an unexpected directory link.');
    return fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

function load(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024) throw Error();
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) { if (error.code === 'ENOENT') return null; throw blocked('A legacy receipt is unreadable. Inspect the original files before cutover.'); }
}

function legacyRecord(receipt) {
  const fields = ['backend', 'configured_route', 'actual_route', 'session_id', 'cwd', 'permission_mode', 'approval_policy',
    'started_at', 'finished_at', 'exit_code', 'status', 'timed_out', 'native_tool_calls', 'final_reason', 'files_changed', 'verification'];
  const clean = Object.fromEntries(fields.filter(key => Object.hasOwn(receipt, key)).map(key => [key, receipt[key]]));
  if (typeof receipt.answer === 'string') clean.answer = redact(receipt.answer).slice(0, 60000);
  return clean;
}

export function scanLegacy(config, { legacyBase = runtimeBase() } = {}) {
  const { pool, workspaceRoot, legacyInstances } = config;
  const groups = [], blockers = [], schedules = {}, archives = [];
  const rootIds = new Map();
  const bindingState = load(path.join(pool.pool_root, 'bindings.json'));
  if (bindingState && (![1, 2, 3].includes(bindingState.schema) || !bindingState.roots || typeof bindingState.roots !== 'object')) {
    throw blocked('The legacy pool bindings schema is unsupported.');
  }
  for (const binding of Object.values(bindingState?.roots ?? {})) {
    if (!UUID.test(binding.root_id ?? '')) throw blocked('Legacy root identity cannot be verified.');
    rootIds.set(poolRootKey(binding.root_id), binding.root_id);
    if (binding.state !== 'idle') blockers.push('legacy-root-task-active-or-unknown');
  }
  for (const [scope, mode] of Object.entries(bindingState?.schedule_choices ?? {})) {
    if (!UUID.test(scope)) throw blocked('Legacy schedule scope cannot be verified.');
    rootIds.set(poolRootKey(scope), scope);
    schedules[scope] = normalizeScheduleMode(mode);
  }
  if (fs.existsSync(path.join(pool.pool_root, 'bindings.lock'))) blockers.push('legacy-pool-lock');
  for (const row of entries(contextDirFor(pool))) {
    if (!row.isFile() || !/^[A-Za-z0-9_-]{43}\.json$/.test(row.name)) continue;
    const context = load(path.join(contextDirFor(pool), row.name));
    if (context?.schema === 1 && UUID.test(context.root_chat_id ?? '')) rootIds.set(poolRootKey(context.root_chat_id), context.root_chat_id);
  }
  const rootDirectory = path.join(pool.pool_root, 'roots');
  for (const row of entries(rootDirectory)) {
    if (!row.isDirectory() || !/^[a-f0-9]{16}$/.test(row.name)) continue;
    const root = path.join(rootDirectory, row.name);
    const scope = rootIds.get(row.name) ?? stableId(`old-root:${row.name}`);
    const route = new Map();
    for (const file of entries(path.join(root, 'routing'))) {
      if (!file.isFile() || !/^[a-f0-9]{64}\.json$/.test(file.name)) continue;
      const decision = load(path.join(root, 'routing', file.name));
      if (!decision || decision.schema !== 1) continue;
      if (['dispatching', 'unknown'].includes(decision.admission_state)) blockers.push('legacy-routing-admission-unknown');
      if (UUID.test(decision.task_id ?? '') && keyPattern.test(decision.idempotency_key ?? '')) route.set(decision.task_id, decision.idempotency_key);
    }
    groups.push({ dir: path.join(root, 'dsh'), scope, scope_known: rootIds.has(row.name), route, backend: 'dsh' });
    groups.push({ dir: path.join(root, 'hy4', 'requests'), scope, scope_known: rootIds.has(row.name), route, backend: 'hy4' });
    for (const worker of entries(path.join(root, 'workers'))) if (worker.isDirectory() && /^[1-9]\d*$/.test(worker.name)) {
      groups.push({ dir: path.join(root, 'workers', worker.name, 'dsh'), scope, scope_known: rootIds.has(row.name), route, backend: 'dsh' });
    }
    readWorkBuddyArchive(path.join(root, 'workbuddy-dsf'), scope, archives, blockers);
  }
  const addStandalone = (dir, instance) => groups.push({ dir, scope: stableId(`legacy-instance:${instance}`), scope_known: false, route: new Map(), backend: 'dsh' });
  const instancesRoot = path.join(legacyBase, 'dsh-instances');
  if (legacyInstances !== undefined) {
    if (legacyInstances.some(name => name !== 'default')) entries(instancesRoot);
    for (const name of legacyInstances) {
      const directory = name === 'default' ? path.join(legacyBase, 'dsh') : path.join(instancesRoot, name);
      addStandalone(directory, name);
    }
  } else {
    addStandalone(path.join(legacyBase, 'dsh'), 'default');
    for (const row of entries(instancesRoot)) if (row.isDirectory()) {
      try { validateInstanceName(row.name); } catch { continue; }
      addStandalone(path.join(instancesRoot, row.name), row.name);
    }
  }
  const sessions = new Map();
  const tasks = new Map();
  for (const group of groups) {
    if (!group.scope_known && group.backend === 'dsh') readWorkBuddyArchive(path.join(group.dir, 'workbuddy-dsf'), group.scope, archives, blockers);
    if (fs.existsSync(path.join(group.dir, 'active.lock'))) blockers.push('legacy-worker-lock');
    for (const row of entries(group.dir)) {
      const dsh = group.backend === 'dsh';
      if (dsh ? (!row.isDirectory() || !UUID.test(row.name)) : (!row.isFile() || !/^[a-f0-9]{64}\.json$/.test(row.name))) continue;
      const file = dsh ? path.join(group.dir, row.name, 'RUN_RECEIPT.json') : path.join(group.dir, row.name);
      const receipt = load(file);
      if (!receipt || !UUID.test(receipt.task_id ?? '') || typeof receipt.cwd !== 'string' || !path.isAbsolute(receipt.cwd)) continue;
      if (!TERMINAL.has(receipt.status)) { blockers.push('legacy-task-terminal-unconfirmed'); continue; }
      let cwd;
      try { cwd = fs.realpathSync.native(receipt.cwd); } catch { cwd = path.resolve(receipt.cwd); }
      if (!contains(workspaceRoot, cwd)) { blockers.push('legacy-workspace-outside-approved-domain'); continue; }
      const session = (safeSession.test(receipt.session_id ?? '') && receipt.session_id) || null;
      const key = `${group.scope}:${group.backend}:${group.dir}:${session ?? receipt.task_id}`;
      const dsfId = stableId(key);
      const latest = receipt.finished_at ?? receipt.started_at;
      const dsf = sessions.get(dsfId) ?? { id: dsfId, name: `DSF ${dsfId.slice(0, 8)}`, scope: group.scope,
        scope_known: group.scope_known, cwd, backend: group.backend, legacy_session_id: session, controller: null,
        permission_mode: receipt.permission_mode === 'workspace-write' ? 'workspace-write' : 'read-only', pending_binding: null,
        binding: dsh ? { account_id: LEGACY_ACCOUNT, pool_id: 'opencode-go', version: null, epoch: 1 } : null,
        run_epoch: 0, binding_epoch: dsh ? 1 : 0 };
      if (!dsf.last_activity_at || (latest && latest >= dsf.last_activity_at)) {
        dsf.last_activity_at = latest;
        dsf.checkpoint = { task_id: receipt.task_id, at: latest, session_id: session,
          note: legacyRecord(receipt).answer ?? null, kind: 'legacy_receipt' };
      }
      sessions.set(dsfId, dsf);
      tasks.set(receipt.task_id, { id: receipt.task_id, dsf_id: dsfId, scope: group.scope, backend: group.backend,
        idempotency_key: group.route.get(receipt.task_id) ?? `legacy:${receipt.task_id}`, receipt: legacyRecord(receipt),
        cwd, permission_mode: dsf.permission_mode, schedule_mode: schedules[group.scope] ?? 1,
        status: receipt.status, started_at: receipt.started_at, finished_at: receipt.finished_at,
        account: dsf.binding, usage: [], legacy_receipt: file });
    }
  }
  if (config.sol?.stateDir) for (const root of entries(config.sol.stateDir)) {
    if (!root.isDirectory() || !/^root-[a-f0-9]{64}$/.test(root.name)) continue;
    const dir = path.join(config.sol.stateDir, root.name);
    for (const file of entries(dir)) {
      if (!file.isFile() || !/^task-[a-f0-9]{64}\.json$/.test(file.name)) continue;
      const receiptFile = path.join(dir, file.name);
      const receipt = load(receiptFile);
      if (['running', 'unknown_after_disconnect'].includes(receipt?.status)) blockers.push('legacy-coordination-active-or-unknown');
      else if (UUID.test(receipt?.task_id ?? '')) archives.push({ id: receipt.task_id, scope: receipt.root_id, backend: 'sol', status: receipt.status, receipt: receiptFile });
    }
  }
  const result = { schedules, archives, dsfs: [...sessions.values()], tasks: [...tasks.values()], blockers: [...new Set(blockers)],
    ...(legacyInstances === undefined ? {} : { legacy_instances: legacyInstances }) };
  return { ...result, fingerprint: hash(JSON.stringify(result)) };
}

function readWorkBuddyArchive(dir, scope, archives, blockers) {
  for (const file of entries(dir)) {
    if (!file.isFile() || !/^[a-f0-9]{64}\.json(?:\.lock)?$/.test(file.name)) continue;
    if (file.name.endsWith('.lock')) { blockers.push('legacy-workbuddy-lock'); continue; }
    const receiptPath = path.join(dir, file.name);
    const receipt = load(receiptPath);
    if (['workbuddy_pending', 'workbuddy_claimed', 'unknown_after_disconnect'].includes(receipt?.status)) blockers.push('legacy-workbuddy-active-or-unknown');
    else if (UUID.test(receipt?.dispatch_id ?? '')) archives.push({ id: receipt.dispatch_id, scope, backend: 'workbuddy-dsf', status: receipt.status, receipt: receiptPath });
  }
}

export function migrationView(plan) {
  return { fingerprint: plan.fingerprint, dsfs: plan.dsfs.length, tasks: plan.tasks.length, schedule_scopes: Object.keys(plan.schedules).length,
    archived_receipts: plan.archives.length, native_session_handles: plan.dsfs.filter(dsf => dsf.legacy_session_id).length, blockers: plan.blockers,
    ...(plan.legacy_instances === undefined ? {} : { legacy_instances: plan.legacy_instances }), ready: plan.blockers.length === 0 };
}

function copyNativeSession(config, dsf, oldHome) {
  if (!dsf.legacy_session_id || dsf.backend !== 'dsh' || !UUID.test(dsf.legacy_session_id)) return false;
  const sessions = path.join(oldHome, 'sessions');
  const name = `session-${dsf.legacy_session_id}`;
  const sources = entries(sessions).filter(row => row.isDirectory()).flatMap(row => {
    const project = path.join(sessions, row.name);
    return entries(project).find(entry => entry.name === name && entry.isDirectory()) ? [path.join(project, name)] : [];
  });
  if (sources.length !== 1) return false;
  const directory = path.join(config.stateDir, 'workers', dsf.id);
  const target = path.join(directory, 'home', 'sessions', path.basename(path.dirname(sources[0])), name);
  const files = entries(sources[0]);
  if (!files.length || files.some(entry => !entry.isFile() || !/^session(?:[-.][\w.-]+)?\.jsonl(?:[.-][\w.-]+)?$/i.test(entry.name))) return false;
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  for (const file of files) {
    const dest = path.join(target, file.name);
    if (!fs.existsSync(dest)) {
      fs.copyFileSync(path.join(sources[0], file.name), dest, fs.constants.COPYFILE_EXCL);
      if (process.platform !== 'win32') fs.chmodSync(dest, 0o600);
    }
  }
  const bridge = path.join(directory, 'bridge');
  fs.mkdirSync(bridge, { recursive: true, mode: 0o700 });
  writePrivateJson(path.join(bridge, 'sessions.json'), { schema: 1, sessions: { [dsf.legacy_session_id]: {
    instance: `dsf-${dsf.id.replaceAll('-', '').slice(0, 24)}`, cwd: dsf.cwd, owner_task_id: null, last_task_id: null
  } } });
  return true;
}

export function attachLegacyImporter(runtime, config, { legacyBase, oldHome } = {}) {
  runtime.importLegacy = ({ action, expected } = {}) => {
    const plan = scanLegacy(config, { legacyBase });
    const view = migrationView(plan);
    if (action === 'plan') return view;
    if (action === 'verify') {
      const imported = runtime.state.imports[plan.fingerprint];
      return { ...view, imported: Boolean(imported), verified: Boolean(imported) && view.ready && plan.dsfs.every(dsf => Object.hasOwn(runtime.state.dsfs, dsf.id))
        && plan.tasks.every(task => Object.hasOwn(runtime.state.tasks, task.id)), broker_ready: runtime.managementReady };
    }
    if (action !== 'apply' || expected !== plan.fingerprint || !view.ready) throw blocked('The legacy inventory changed or includes unconfirmed work. Rerun the migration plan.');
    if (runtime.state.imports[plan.fingerprint]) return { ...view, imported: true, repeated: true };
    if (Object.values(runtime.state.tasks).some(task => LIVE.has(task.status))) throw blocked('Wait for the active managed runtime tasks to finish before migration.');
    const sessionHome = oldHome ?? (process.env.DSH_HOME || path.join(os.homedir(), '.dsh'));
    for (const dsf of plan.dsfs) {
      if (Object.hasOwn(runtime.state.dsfs, dsf.id)) continue;
      if (copyNativeSession(config, dsf, sessionHome)) dsf.harness_session_id = dsf.legacy_session_id;
    }
    if (scanLegacy(config, { legacyBase }).fingerprint !== expected) throw blocked('Legacy tasks changed during import. Keep the old services idle and rerun the plan.');
    runtime.commit(next => {
      if (plan.dsfs.some(dsf => dsf.binding) && !Object.hasOwn(next.accounts, LEGACY_ACCOUNT)) next.accounts[LEGACY_ACCOUNT] = {
        id: LEGACY_ACCOUNT, name: 'legacy-default', provider: 'opencode-go', pool_id: 'opencode-go', max_parallel: null,
        credential_ref: `ocg_${LEGACY_ACCOUNT.replaceAll('-', '')}`, credential_version: 0, extra_usage_disabled: false
      };
      for (const [scope, mode] of Object.entries(plan.schedules)) if (!Object.hasOwn(next.schedules, scope)) next.schedules[scope] = mode;
      for (const dsf of plan.dsfs) if (!Object.hasOwn(next.dsfs, dsf.id)) next.dsfs[dsf.id] = dsf;
      for (const task of plan.tasks) if (!Object.hasOwn(next.tasks, task.id)) next.tasks[task.id] = task;
      next.imports[plan.fingerprint] = { dsfs: view.dsfs, tasks: view.tasks, archives: plan.archives };
    });
    return { ...view, imported: true };
  };
}


// Restrict removal to exact, already migrated adapters in the ai_rule block.
// Keep the root pool, Sol coordinator, WorkBuddy route and broker registrations.
export function retireLegacyMcp({ configFile, names, defaultRepo }) {
  if (!path.isAbsolute(configFile) || !fs.lstatSync(configFile).isFile()) throw Error('Use the exact local Codex config file.');
  const bytes = fs.readFileSync(configFile, 'utf8');
  const a = bytes.indexOf(managedHeader), b = bytes.indexOf(managedFooter);
  if (a < 0 || b < a || bytes.indexOf(managedHeader, a + 1) >= 0 || bytes.indexOf(managedFooter, b + 1) >= 0) {
    throw Error('The managed legacy registration block could not be identified.');
  }
  const blockStart = bytes.indexOf('\n', a) + 1;
  const block = bytes.slice(blockStart, b);
  const removed = [];
  const sections = block.split(/(?=^\[mcp_servers\.[a-z0-9-]+\][ \t]*\r?$)/m);
  const kept = sections.filter(section => {
    const name = section.match(/^\[mcp_servers\.([a-z0-9-]+)\]/)?.[1];
    if (!names.includes(name)) return true;
    const instance = instanceFromServerName(name);
    if (!instance) throw Error('Only existing ai_rule standalone DSH registrations can be retired by this command.');
    if (section.split(/\r?\n/).slice(1).some(line => line.trim() && !/^(?:command|args|cwd|startup_timeout_sec|tool_timeout_sec|enabled|env_vars)\s*=/.test(line))) {
      throw Error('This section contains settings outside the recognized ai_rule registration.');
    }
    let args;
    try { args = JSON.parse(section.match(/^args\s*=\s*(\[[^\r\n]*\])\s*$/m)?.[1]); } catch { throw Error('The legacy registration arguments could not be verified.'); }
    const entry = path.join(defaultRepo, 'bridges', 'dsh', 'server.mjs');
    if (!Array.isArray(args) || !path.isAbsolute(args[0] ?? '') || pathKey(args[0]) !== pathKey(entry)) throw Error('The legacy registration targets a different entry.');
    const option = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
    if ((option('--instance') ?? 'default') !== instance || (option('--runtime') && pathKey(option('--runtime')) !== pathKey(runtimeForInstance(instance)))) {
      throw Error('The legacy registration has a custom runtime. Preserve it until its receipts are migrated explicitly.');
    }
    removed.push(name);
    return false;
  });
  if (!removed.length) return { removed, changed: false };
  const backup = `${configFile}.pre-dsh-runtime.bak`;
  if (!fs.existsSync(backup)) writePrivate(backup, bytes);
  writePrivate(configFile, bytes.slice(0, blockStart) + kept.join('') + bytes.slice(b));
  return { removed, changed: true };
}
