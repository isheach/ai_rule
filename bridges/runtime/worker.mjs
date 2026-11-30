import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { discoverDsh, redact, TaskManager } from '../dsh/core.mjs';
import { AdmissionCode, PreAdmissionRejection, RoutingCoordinator } from '../dsh/routing.mjs';
import { loadManifest } from '../hy4/manifest.mjs';
import { Hy4AcpManager } from '../hy4/acp.mjs';
import { WorkBuddyConnection } from '../sol/workbuddy.mjs';
import { contains } from './config.mjs';
import { TERMINAL } from './runtime.mjs';
import { writePrivateJson } from './store.mjs';

const patch = fileURLToPath(new URL('dsh.patch.yml', import.meta.url));
const hostEnv = /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|TEMP|TMP|TMPDIR|LANG|LC_.+|NUMBER_OF_PROCESSORS)$/i;
function bootIdentity() {
  if (process.platform === 'linux') {
    try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch {}
  }
  return null;
}

const rejected = code => new PreAdmissionRejection(code, 'The local executor could not admit this task.', { allowFallback: false });

function workerEnvironment(home, proxy) {
  return { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => hostEnv.test(name))),
    DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1',
    AI_RULE_DSH_PROXY_URL: proxy.url, AI_RULE_DSH_PROXY_CAPABILITY: proxy.capability,
    OPENCODE_GO_API_KEY: proxy.capability };
}

async function drainProcessGroup(pid) {
  if (!pid || process.platform === 'win32') return true;
  const groupEmpty = () => {
    try { process.kill(-pid, 0); return false; }
    catch (error) { return error.code === 'ESRCH'; }
  };
  if (groupEmpty()) return true;
  try { process.kill(-pid, 'SIGKILL'); } catch {}
  for (let attempt = 0; attempt < 20; attempt++) {
    if (groupEmpty()) return true;
    await delay(25);
  }
  return false;
}

export class RuntimeWorker {
  constructor(config, proxy, jobLauncher) {
    this.config = config;
    this.proxy = proxy;
    this.jobLauncher = jobLauncher;
    this.cli = discoverDsh(config.pool.dsh_entry);
    this.root = path.join(config.stateDir, 'workers');
    this.workbuddy = config.sol?.workbuddy;
    this.boot = bootIdentity();
    this.hy4Manifest = config.pool.hy4_manifest && config.pool.fallback_authorization_ref ? loadManifest(config.pool.hy4_manifest) : null;
  }

  hy4(runtime) { return new Hy4AcpManager({ manifest: this.hy4Manifest, runtime }); }

  async readiness() {
    const wb = async () => {
      if (!this.workbuddy) return false;
      const connection = new WorkBuddyConnection({ config: this.workbuddy, sanitize: redact });
      try {
        const permissionMode = this.config.pool.allow_write && !this.workbuddy.projectContract && !this.workbuddy.profiles?.['read-only']
          ? 'workspace-write' : 'read-only';
        await connection.prepare({ prompt: 'Check local WorkBuddy readiness', cwd: this.config.workbuddyProbeCwd,
          permissionMode, capability: 'default', timeoutMs: 60000, idempotencyKey: 'dsh-runtime-readiness' }, AbortSignal.timeout(15000));
        return true;
      } catch { return false; }
      finally { await connection.close(); }
    };
    const hy4 = async () => {
      if (!this.hy4Manifest) return false;
      const manager = this.hy4(path.join(this.root, 'hy4-readiness'));
      try { return Boolean((await manager.probe()).ready); }
      finally { await manager.close(); }
    };
    const [workbuddy, hy4Ready] = await Promise.allSettled([wb(), hy4()]);
    return { workbuddy: workbuddy.value === true, hy4: hy4Ready.value === true };
  }

  bootStamp() { return { id: this.boot, uptime: Math.floor(os.uptime()) }; }

  recover(task) {
    const marker = path.join(this.root, task.dsf_id, `closed-${task.id}.json`);
    try {
      const proof = JSON.parse(fs.readFileSync(marker, 'utf8'));
      if (proof.task_id === task.id && proof.run_epoch === task.run_epoch && TERMINAL.has(proof.result?.status)) return proof.result;
    } catch {}
    const prior = task.boot;
    if (prior && ((this.boot && prior.id && this.boot !== prior.id) || (Number.isInteger(prior.uptime) && os.uptime() + 60 < prior.uptime))) {
      return { status: 'failed', error_code: 'ORIGINAL_WORKER_STOPPED_BY_REBOOT' };
    }
    return null;
  }

  async run({ task, dsf, control, update }) {
    if (control.abort.signal.aborted) return { status: 'cancelled' };
    // Recheck the exact directory immediately before running the external tool.
    try {
      if (fs.realpathSync.native(task.cwd) !== task.cwd || !contains(this.config.workspaceRoot, task.cwd)) throw Error();
    } catch { throw rejected(AdmissionCode.PERMISSION_REFUSED); }
    const directory = path.join(this.root, dsf.id);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    let result;
    if (task.backend === 'workbuddy-dsf') result = await this.runWorkBuddy({ task, dsf, control, update });
    else if (task.backend === 'hy4') result = await this.runHy4({ task, control, update, directory });
    else result = await this.runDsh({ task, dsf, control, update, directory });
    if (TERMINAL.has(result?.status)) writePrivateJson(path.join(directory, `closed-${task.id}.json`), {
      task_id: task.id, run_epoch: task.run_epoch, result
    });
    return result;
  }

  async runDsh({ task, dsf, control, update, directory }) {
    const runtime = path.join(directory, 'bridge');
    const home = path.join(directory, 'home');
    const proxy = this.proxy.open(control);
    const env = workerEnvironment(home, proxy);
    const cli = { ...this.cli, prefix: [...this.cli.prefix, '--patch', patch], env };
    if (this.jobLauncher) cli.launch = { command: this.jobLauncher, prefix: ['launch-job', cli.command, ...cli.prefix] };
    else if (process.platform === 'win32') { proxy.close(); throw rejected('WORKER_CONTAINMENT_UNAVAILABLE'); }
    let manager;
    let stop;
    try {
      manager = new TaskManager({ cli, runtime, instance: `dsf-${dsf.id.replaceAll('-', '').slice(0, 24)}`, allowWrite: this.config.pool.allow_write,
        schedule: this.config.calendar, scheduleModeForRoot: () => task.schedule_mode,
        onState: (state, receipt) => {
          // The child was already spawned. If persisting this projection fails,
          // the durable reservation stays pinned until the confirmed close.
          try { update(state, { harness_session_id: receipt.session_id }); } catch {}
        } });
      const { capability, writes, writeScopes, commands, workBuddyContinuationKey, ...input } = task.input;
      const note = !dsf.harness_session_id && dsf.checkpoint?.kind === 'legacy_receipt' && dsf.checkpoint.note;
      if (note) input.prompt = `[Local checkpoint from the legacy receipt. Review existing workspace evidence.]\n${note.slice(0, 3000)}\n\n${input.prompt}`.slice(0, 59000);
      const started = await manager.start({ ...input, idempotencyKey: task.id, scheduleMode: task.schedule_mode,
        ...(dsf.harness_session_id ? { sessionId: dsf.harness_session_id } : {}) }, { writes, writeScopes, commands });
      if (!started?.task_id) throw rejected(AdmissionCode.SCHEDULE_GATE);
      stop = () => manager.cancel(started.task_id, 'user_cancelled');
      control.abort.signal.addEventListener('abort', stop, { once: true });
      if (control.abort.signal.aborted) stop();
      const receipt = await (manager.pending.get(started.task_id) ?? manager.get(started.task_id));
      if (!TERMINAL.has(receipt.status) || (this.jobLauncher && receipt.job_contained !== true) || !await drainProcessGroup(receipt.pid)) return { status: 'unknown-live', error_code: 'WORKER_NOT_DRAINED' };
      await proxy.drain();
      return { status: receipt.status, receipt };
    } finally {
      proxy.close();
      if (stop) control.abort.signal.removeEventListener('abort', stop);
    }
  }

  async runWorkBuddy({ task, dsf, control, update }) {
    if (!this.workbuddy) throw rejected('WORKBUDDY_NOT_CONFIGURED');
    const connection = new WorkBuddyConnection({ config: this.workbuddy, sanitize: redact });
    const signal = AbortSignal.any([control.abort.signal, AbortSignal.timeout(task.input.timeoutMs)]);
    let sent = false;
    try {
      const args = await connection.prepare({ ...task.input, capability: task.capability, idempotencyKey: task.id,
        ...(dsf.harness_session_id ? { sessionId: dsf.harness_session_id } : {}) }, signal);
      const receipt = await connection.run(args, signal, () => { sent = true; update('running'); });
      return { status: receipt.status, receipt };
    } catch {
      if (sent) return { status: 'unknown-live', error_code: 'WORKBUDDY_OUTCOME_UNKNOWN' };
      throw rejected('WORKBUDDY_NOT_ADMITTED');
    } finally { await connection.close(); }
  }

  async runHy4({ task, control, update, directory }) {
    if (!this.hy4Manifest) throw rejected('HY4_UNAVAILABLE');
    const hy4 = this.hy4(path.join(directory, 'hy4'));
    const router = new RoutingCoordinator({ runtime: directory, hy4, liveMcpDispatchWired: true,
      authorization: { schema: 1, enabled: true, authorization_ref: this.config.pool.fallback_authorization_ref,
        scope: 'pre_admission_only', max_attempts: 1 },
      dsh: { submit() { throw new PreAdmissionRejection(AdmissionCode.SCHEDULE_GATE, 'DSH was blocked by its frozen calendar before execution.'); } } });
    const decision = await router.submit({ ...task.input, idempotencyKey: task.id }, {
      taskCapability: task.capability, sessionMode: 'DSH', allowWorkspaceWrite: this.config.pool.allow_write && task.permission_mode === 'workspace-write'
    });
    const runId = decision?.task_id;
    if (!runId || decision.selected_backend !== 'hy4') throw rejected('HY4_NOT_ADMITTED');
    const stop = () => { void hy4.cancel(runId).catch(() => {}); };
    control.abort.signal.addEventListener('abort', stop, { once: true });
    try {
      update('running');
      if (control.abort.signal.aborted) stop();
      const receipt = await (hy4.active.get(runId)?.finished ?? hy4.get(runId));
      return { status: receipt.status, receipt };
    } finally { control.abort.signal.removeEventListener('abort', stop); await hy4.close(); }
  }
}
