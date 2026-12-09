import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPoolConfig } from '../pool/service.mjs';
import { validateInstanceName } from '../dsh/core.mjs';
import { loadSchedule } from '../dsh/schedule.mjs';
import { loadSolConfig } from '../sol/config.mjs';
import { loadCodexProjects } from './codex-projects.mjs';

const real = value => fs.realpathSync.native(value);
export const contains = (parent, candidate) => {
  const rel = path.relative(parent, candidate);
  return !rel || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

function absolute(value, label) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw Error(`${label} must be an absolute local path.`);
  return path.normalize(value);
}

export function physicalPath(filename) {
  try { return real(filename); }
  catch (error) {
    const parent = path.dirname(filename);
    if (error.code !== 'ENOENT' || parent === filename) throw error;
    return path.join(physicalPath(parent), path.basename(filename));
  }
}

export function loadRuntimeConfig(filename) {
  const file = real(absolute(filename, '--config'));
  if (fs.statSync(file).size > 32000) throw Error('Runtime config exceeds the local size limit.');
  let config;
  try { config = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { throw Error('Runtime config must contain valid JSON.'); }
  const options = ['state_dir', 'recovery_dir', 'pool_config', 'port', 'sol_config', 'workbuddy_probe_cwd', 'legacy_instances', 'central_codex'];
  if (!config || typeof config !== 'object' || Array.isArray(config) || Object.keys(config).some(key => !options.includes(key))) {
    throw Error('Runtime config contains unsupported fields.');
  }
  const stateDir = physicalPath(absolute(config.state_dir, 'state_dir'));
  const poolFile = real(absolute(config.pool_config, 'pool_config'));
  const pool = loadPoolConfig(poolFile);
  const workspaceRoot = real(pool.workspace_root);
  const protectedRoots = [workspaceRoot, physicalPath(pool.pool_root), ...(pool.context_dir ? [physicalPath(pool.context_dir)] : [])];
  if (protectedRoots.some(root => contains(root, stateDir) || contains(stateDir, root))) throw Error('Runtime state must be disjoint from the workspaces and former root pool.');
  const port = config.port ?? 47831;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('port must be a nonprivileged local port.');
  const sol = config.sol_config ? loadSolConfig(absolute(config.sol_config, 'sol_config')) : null;
  if (sol && (real(sol.pool.workspace_root) !== workspaceRoot || physicalPath(sol.pool.pool_root) !== physicalPath(pool.pool_root)
    || sol.pool.allow_write !== pool.allow_write || real(sol.pool.schedule_config) !== real(pool.schedule_config))) {
    throw Error('The Sol and DSH runtime configurations must share one approved workspace, permission mode, pool and calendar.');
  }
  if (sol?.managedSourceSelection && (real(sol.pool.runtime_config) !== file || contains(stateDir, sol.stateDir) || contains(sol.stateDir, stateDir))) {
    throw Error('The managed Sol coordinator must use this runtime and a disjoint protected state directory.');
  }
  const recoveryDir = config.recovery_dir === undefined ? null : physicalPath(absolute(config.recovery_dir, 'recovery_dir'));
  const installation = fileURLToPath(new URL('../..', import.meta.url));
  const disjointRoots = [...protectedRoots, stateDir, path.dirname(file), installation, ...(sol ? [sol.stateDir] : [])];
  if (recoveryDir && disjointRoots.some(root => contains(root, recoveryDir) || contains(recoveryDir, root))) {
    throw Error('The recovery directory must be disjoint from runtime, workspaces, coordination state and installed programs.');
  }
  const workbuddyProbeCwd = config.workbuddy_probe_cwd ? real(absolute(config.workbuddy_probe_cwd, 'workbuddy_probe_cwd')) : workspaceRoot;
  if (!contains(workspaceRoot, workbuddyProbeCwd) || !fs.statSync(workbuddyProbeCwd).isDirectory()) throw Error('WorkBuddy readiness must use an approved workspace directory.');
  const legacyInstances = config.legacy_instances;
  if (legacyInstances !== undefined) {
    if (!Array.isArray(legacyInstances) || new Set(legacyInstances).size !== legacyInstances.length) {
      throw Error('legacy_instances must contain distinct standard DSH instance names.');
    }
    for (const name of legacyInstances) if (name !== 'default') validateInstanceName(name);
  }
  const central = config.central_codex === undefined ? null : loadCodexProjects(config.central_codex);
  if (central) {
    central.protectedRoots = [...disjointRoots, central.profile, path.join(central.homeDir,'.codex-api'),path.join(central.homeDir,'.ai-rule-framework-recovery'), path.join(central.homeDir, '.agents'),
      path.dirname(central.python), ...(recoveryDir ? [recoveryDir] : [])];
    central.readTrust();
  }
  return { file, stateDir, recoveryDir, poolFile, pool, workspaceRoot, port, sol, workbuddyProbeCwd, central,
    ...(legacyInstances === undefined ? {} : { legacyInstances: [...legacyInstances].sort() }), calendar: loadSchedule(pool.schedule_config) };
}
