import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { emptyState, RuntimeError, RuntimeStore, validateRuntimeState, writePrivateJson } from './store.mjs';

const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
export const accessFile = config => path.join(config.stateDir, 'local-client.json');
const stateFile = config => path.join(config.stateDir, 'state.json');
const checkpointFile = config => path.join(config.recoveryDir, 'runtime-checkpoint.json');
const checksum = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function recoveryRequired(message = 'Recover the original local runtime state and connection credential before starting the service.') {
  return new RuntimeError('RUNTIME_RECOVERY_REQUIRED', message, 503);
}

function existing(read) {
  try { return read(); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function readRecord(file, validate) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw Error('Invalid runtime record');
    return validate(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (error) {
    if (error.code === 'ENOENT') throw error;
    throw recoveryRequired('A local runtime record is invalid or unreadable. Preserve the original files for recovery.');
  }
}

function validateAccess(config, value) {
  const original = config.central?.legacyClient;
  const current = value?.workspace_root === config.workspaceRoot && value?.pool_config === config.poolFile;
  const compatible = original && value?.workspace_root === original.workspace_root && value?.pool_config === original.pool_config;
  if (value?.schema !== 1 || typeof value.token !== 'string' || !tokenPattern.test(value.token)
    || value.port !== config.port || (!current && !compatible)) throw Error('Invalid runtime credential');
  return value;
}

const readAccess = config => existing(() => readRecord(accessFile(config), value => validateAccess(config, value)));
const binding = config => ({ port: config.port, state_dir: config.stateDir, workspace_root: config.workspaceRoot, pool_config: config.poolFile });
const newAccess = config => ({ schema: 1, token: randomBytes(32).toString('base64url'), port: config.port,
  workspace_root: config.workspaceRoot, pool_config: config.poolFile });

function writeCheckpoint(config, access, state, { replace = true } = {}) {
  const record = { schema: 1, runtime: binding(config), access, state };
  try { writePrivateJson(checkpointFile(config), { ...record, sha256: checksum(record) }, { replace }); }
  catch { throw new RuntimeError('RUNTIME_CHECKPOINT_UNAVAILABLE', 'The private runtime checkpoint could not be updated.', 503); }
}

function readCheckpoint(config) {
  if (!config.recoveryDir) return;
  return existing(() => readRecord(checkpointFile(config), value => {
    const { schema, runtime, access, state, sha256 } = value ?? {};
    if (schema !== 1 || checksum(runtime ?? null) !== checksum(binding(config))
      || sha256 !== checksum({ schema, runtime, access, state })) throw Error('Invalid runtime checkpoint');
    return { access: validateAccess(config, access), state: validateRuntimeState(state) };
  }));
}

export function readRuntimeToken(config) {
  const access = readAccess(config);
  if (access) return access.token;
  if (config.recoveryDir) {
    const saved = readCheckpoint(config);
    if (saved) return saved.access.token;
    throw recoveryRequired();
  }
  throw new RuntimeError('RUNTIME_ACCESS_MISSING', 'The local runtime connection credential is missing.', 503);
}

function assertPrivateDirectory(directory) {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (process.platform !== 'win32' && (stat.mode & 0o077))) {
    throw recoveryRequired('Runtime storage must be a private local directory.');
  }
}

function inspectStorage(config) {
  const cacheAccess = readAccess(config);
  const cacheState = existing(() => readRecord(stateFile(config), validateRuntimeState));
  const saved = readCheckpoint(config);
  if (saved) {
    if ((cacheAccess && cacheAccess.token !== saved.access.token) ||
      (cacheState?.revision === saved.state.revision && checksum(cacheState) !== checksum(saved.state))) {
      throw recoveryRequired('The runtime files and the private checkpoint disagree. Preserve both for review.');
    }
    const useCache = cacheState && cacheState.revision >= saved.state.revision;
    return { access: saved.access, state: useCache ? cacheState : saved.state,
      writeAccess: !cacheAccess, writeState: !useCache, replaceState: Boolean(cacheState),
      writeCheckpoint: cacheState?.revision > saved.state.revision };
  }
  if (cacheAccess && cacheState) {
    return { access: cacheAccess, state: cacheState, writeCheckpoint: Boolean(config.recoveryDir) };
  }
  const entries = existing(() => fs.readdirSync(config.stateDir));
  if (config.recoveryDir || cacheAccess || cacheState || entries?.length) throw recoveryRequired();
  return { access: newAccess(config), state: emptyState(), writeAccess: true, writeState: true };
}

export function assertRuntimeStartable(config) { inspectStorage(config); }

// Used only by a deliberate first installation. Normal demand startup has no initialization override.
export async function initializeProtectedRuntime(config) {
  if (!config.recoveryDir) throw recoveryRequired('Create separate private runtime and recovery directories before initializing a new runtime.');
  const listener = net.createServer(socket => socket.destroy());
  try {
    listener.listen({ host: '127.0.0.1', port: config.port, exclusive: true });
    await once(listener, 'listening');
    assertPrivateDirectory(config.stateDir);
    assertPrivateDirectory(config.recoveryDir);
    if ([config.stateDir, config.recoveryDir].some(dir => fs.readdirSync(dir).length)) {
      assertRuntimeStartable(config);
      return { initialized: false, existing_storage: true };
    }
    const access = newAccess(config);
    const state = emptyState();
    // Write the paired checkpoint first so an interrupted install can finish through normal recovery.
    writeCheckpoint(config, access, state, { replace: false });
    writePrivateJson(accessFile(config), access, { replace: false });
    writePrivateJson(stateFile(config), state, { replace: false });
    return { initialized: true, existing_storage: false };
  } finally {
    if (listener.listening) await new Promise(resolve => listener.close(resolve));
  }
}

// The caller owns the loopback listener before any of these writes can occur.
export function openRuntimeStorage(config) {
  const plan = inspectStorage(config);
  if (!config.recoveryDir) fs.mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
  assertPrivateDirectory(config.stateDir);
  let checkpoint;
  if (config.recoveryDir) {
    assertPrivateDirectory(config.recoveryDir);
    checkpoint = state => writeCheckpoint(config, plan.access, state);
    if (plan.writeCheckpoint) checkpoint(plan.state);
  }
  if (plan.writeAccess) writePrivateJson(accessFile(config), plan.access, { replace: false });
  if (plan.writeState) writePrivateJson(stateFile(config), plan.state, { replace: plan.replaceState === true });
  return { token: plan.access.token, store: new RuntimeStore(config.stateDir, { state: plan.state, checkpoint }) };
}
