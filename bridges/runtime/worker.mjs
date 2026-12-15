import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { discoverDsh, redact, ROUTE, TaskManager } from '../dsh/core.mjs';
import { resolveSettings } from '../model-settings.mjs';
import { AdmissionCode, PreAdmissionRejection, RoutingCoordinator } from '../dsh/routing.mjs';
import { ScheduleMode } from '../dsh/schedule.mjs';
import { loadManifest } from '../hy4/manifest.mjs';
import { Hy4AcpManager } from '../hy4/acp.mjs';
import { WorkBuddyConnection } from '../sol/workbuddy.mjs';
import { contains } from './config.mjs';
import { TERMINAL } from './runtime.mjs';
import { writePrivate, writePrivateJson } from './store.mjs';

const patch = fileURLToPath(new URL('dsh.patch.yml', import.meta.url));
const hostEnv = /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|TEMP|TMP|TMPDIR|LANG|LC_.+|NUMBER_OF_PROCESSORS)$/i;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const windowsBoot = /^windows:([1-9]\d{0,19}):([1-9]\d{0,19})$/;
const dshActive = new Set(['starting', 'running', 'cancelling']);
const instanceFor = dsfId => `dsf-${dsfId.replaceAll('-', '').slice(0, 24)}`;

function bootIdentity() {
  if (process.platform === 'win32') {
    const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    // Kernel-General event 12 records OS startup. Its record ID and time do
    // not change when the daemon restarts or the system clock is adjusted.
    const query = "$event = Get-WinEvent -FilterHashtable @{LogName='System';ProviderName='Microsoft-Windows-Kernel-General';Id=12} -MaxEvents 1 -ErrorAction Stop; "
      + "if ($event.RecordId -and $event.TimeCreated) { 'windows:{0}:{1}' -f $event.RecordId,$event.TimeCreated.ToUniversalTime().Ticks }";
    const probe = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', query], {
      encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 4096, stdio: ['ignore', 'pipe', 'ignore']
    });
    const identity = probe.stdout?.trim();
    return probe.status === 0 && windowsBoot.test(identity) ? identity : null;
  }
  if (process.platform === 'linux') {
    try {
      const identity = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      if (uuid.test(identity)) return identity;
    } catch {}
  }
  return null;
}

function provedRestart(before, after) {
  if (typeof before !== 'string' || typeof after !== 'string' || before === after) return false;
  const oldEvent = windowsBoot.exec(before), newEvent = windowsBoot.exec(after);
  if (oldEvent && newEvent) return BigInt(newEvent[1]) > BigInt(oldEvent[1]) && BigInt(newEvent[2]) > BigInt(oldEvent[2]);
  return uuid.test(before) && uuid.test(after);
}

function readEvidence(file, parse = JSON.parse, limit = 256 * 1024) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > limit) throw Error('Invalid worker evidence file');
    return { stat, value: parse(fs.readFileSync(file, 'utf8')) };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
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
  constructor(config, proxy, jobLauncher, { readBootIdentity = bootIdentity, workspacePolicy } = {}) {
    this.workspacePolicy = workspacePolicy;
    this.config = config;
    this.proxy = proxy;
    this.jobLauncher = jobLauncher;
    this.cli = discoverDsh(config.pool.dsh_entry);
    this.root = path.join(config.stateDir, 'workers');
    this.workbuddy = config.sol?.workbuddy;
    this.boot = readBootIdentity();
    this.hy4Manifest = config.pool.hy4_manifest && config.pool.fallback_authorization_ref ? loadManifest(config.pool.hy4_manifest) : null;
  }

  hy4(runtime) { return new Hy4AcpManager({ manifest: this.hy4Manifest, runtime }); }

  configuredRoutes() { return {workbuddy:!!this.workbuddy,hy4:!!this.hy4Manifest}; }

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

  bootStamp() { return { id: this.boot }; }

  recover(task) {
    if (!uuid.test(task.id) || !uuid.test(task.dsf_id) || !Number.isSafeInteger(task.run_epoch) || task.run_epoch < 1) return null;
    const directory = path.join(this.root, task.dsf_id);
    try {
      const closed = readEvidence(path.join(directory, `closed-${task.id}.json`), JSON.parse, 2 * 1024 * 1024)?.value;
      const job = task.backend === 'dsh' && readEvidence(path.join(directory, `job-closed-${task.id}.txt`), text => text.trim(), 128)?.value;
      let result;
      if (closed?.task_id === task.id && closed.run_epoch === task.run_epoch && TERMINAL.has(closed.result?.status)) result = closed.result;
      else if (job === `AI_RULE_DSH_JOB_EMPTY_v1:${task.run_epoch}`) result = { status: 'failed', error_code: 'ORIGINAL_WORKER_JOB_STOPPED' };
      else if (task.backend === 'dsh' && provedRestart(task.boot?.id, this.boot)) result = { status: 'failed', error_code: 'ORIGINAL_WORKER_STOPPED_BY_REBOOT' };
      else return null;
      return task.backend === 'dsh' ? this.reconcileDsh(task, directory, result) : result;
    } catch {}
    return null;
  }

  reconcileDsh(task, directory, result) {
    const bridge = path.join(directory, 'bridge');
    try {
      if (path.relative(bridge, fs.realpathSync.native(bridge))) return null;
    } catch (error) {
      if (error.code === 'ENOENT') return result;
      throw error;
    }
    const lockFile = path.join(bridge, 'active.lock');
    const lock = readEvidence(lockFile);
    const requestKey = createHash('sha256').update(task.id).digest('hex');
    const request = readEvidence(path.join(bridge, 'requests', `${requestKey}.json`))?.value;
    if (request && (request.schema !== 2 || !uuid.test(request.task_id))) return null;
    const instance = instanceFor(task.dsf_id);
    if (lock) {
      const owner = lock.value;
      const managed = owner.managed_run;
      if (owner.schema !== 1 || owner.instance !== instance || owner.runtime !== bridge
        || (managed && (managed.task_id !== task.id || managed.run_epoch !== task.run_epoch))
        || (owner.task_id === null ? !managed : owner.task_id !== request?.task_id)) return null;
    }
    if (request) {
      const receiptDirectory = path.join(bridge, request.task_id);
      if (path.relative(receiptDirectory, fs.realpathSync.native(receiptDirectory))) return null;
      const receiptFile = path.join(receiptDirectory, 'RUN_RECEIPT.json');
      const receipt = readEvidence(receiptFile)?.value;
      if (!receipt || receipt.task_id !== request.task_id || receipt.instance !== instance || receipt.runtime !== bridge || receipt.cwd !== task.cwd) return null;
      if (dshActive.has(receipt.status)) {
        Object.assign(receipt, { status: 'failed', finished_at: new Date().toISOString(), recovery_code: result.error_code ?? 'ORIGINAL_WORKER_STOPPED' });
        writePrivateJson(receiptFile, receipt);
      } else if (!TERMINAL.has(receipt.status)) return null;
      result = result.receipt ? result : { ...result, status: receipt.status, receipt };
    }
    if (lock) {
      const current = fs.lstatSync(lockFile);
      if (current.dev !== lock.stat.dev || current.ino !== lock.stat.ino || current.mtimeMs !== lock.stat.mtimeMs) return null;
      fs.unlinkSync(lockFile);
    }
    return result;
  }

  async run({ task, dsf, control, update }) {
    if (control.abort.signal.aborted) return { status: 'cancelled' };
    // Recheck the exact directory immediately before running the external tool.
    try {
      if (this.workspacePolicy) {
        const expected = task.workspace_root ?? this.config.central.legacyClient?.workspace_root;
        const grant = this.workspacePolicy.recheck(expected, task.cwd);
        if (grant.cwd !== task.cwd || grant.root !== expected) throw Error();
      } else if (fs.realpathSync.native(task.cwd) !== task.cwd || !contains(this.config.workspaceRoot, task.cwd)) throw Error();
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
    const pair = resolveSettings('dsh', { model: task.executor_settings?.model, reasoningEffort: task.executor_settings?.reasoning_effort });
    let taskPatch = patch;
    if (pair.reasoning_effort !== ROUTE.reasoningEffort) {
      taskPatch = path.join(directory, `model-${task.id}.patch.yml`);
      const template = fs.readFileSync(patch, 'utf8');
      const setting = '    reasoningEffort: max';
      if (template.split(setting).length !== 2) throw Error('Invalid managed DSH model template.');
      writePrivate(taskPatch, template.replace(setting, '    reasoningEffort: ' + pair.reasoning_effort));
    }
    const proxy = this.proxy.open(control);
    const env = workerEnvironment(home, proxy);
    const cli = { ...this.cli, prefix: [...this.cli.prefix, '--patch', taskPatch], env,
      route: { ...ROUTE, reasoningEffort: pair.reasoning_effort } };
    if (this.jobLauncher) {
      cli.launch = { command: this.jobLauncher, prefix: ['launch-job', cli.command, ...cli.prefix],
        env: { ...env, AI_RULE_DSH_JOB_STOP_RECEIPT: path.join(directory, `job-closed-${task.id}.txt`), AI_RULE_DSH_JOB_RUN_EPOCH: String(task.run_epoch) } };
    }
    else if (process.platform === 'win32') { proxy.close(); throw rejected('WORKER_CONTAINMENT_UNAVAILABLE'); }
    let manager;
    let stop;
    try {
      const mode = task.schedule_mode === ScheduleMode.GEMINI_AT_PEAK ? ScheduleMode.OFFPEAK_ONLY : task.schedule_mode;
      manager = new TaskManager({ cli, runtime, instance: instanceFor(dsf.id), allowWrite: this.config.pool.allow_write,
        schedule: this.config.calendar, scheduleModeForRoot: () => mode,
        onState: (state, receipt) => {
          // The child was already spawned. If persisting this projection fails,
          // the durable reservation stays pinned until the confirmed close.
          try { update(state, { harness_session_id: receipt.session_id }); } catch {}
        } });
      const { capability, writes, writeScopes, commands, workBuddyContinuationKey, ...input } = task.input;
      const note = !dsf.harness_session_id && dsf.checkpoint?.kind === 'legacy_receipt' && dsf.checkpoint.note;
      if (note) input.prompt = `[Local checkpoint from the legacy receipt. Review existing workspace evidence.]\n${note.slice(0, 3000)}\n\n${input.prompt}`.slice(0, 59000);
      const started = await manager.start({ ...input, idempotencyKey: task.id, scheduleMode: mode,
        ...(dsf.harness_session_id ? { sessionId: dsf.harness_session_id } : {}) },
      { writes, writeScopes, commands, managedRun: { task_id: task.id, run_epoch: task.run_epoch } });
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
      if (taskPatch !== patch) fs.rmSync(taskPatch, { force: true });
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
