import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareLaunch, PROVIDER_SESSION_ID, sameProviderPath } from './config.mjs';
import { ProviderStream } from './protocol.mjs';
import { parseAntigravityUsageJson } from '../runtime/antigravity-quota.mjs';

// This is the audited strict registry, independent of any candidate version.
const registryHash = '87c25834bedc27f810079b457e6425c7b4c54e3fc0bacd74ccead610fd82c997';
const backends = ['gemini', 'antigravity-claude'];
const groups = ['gemini', 'claude-gpt'];
const windows = ['five_hour', 'weekly'];
const hashPattern = /^[a-f0-9]{64}$/;
const versionPattern = /^\d{1,3}\.\d{1,4}\.\d{1,5}$/;
const profileName = 'ai-rule-worker-text';
const publicDifferences = new Set(['initialization', 'working-directory', 'model', 'agent', 'permission-mode',
  'tool-registry', 'session', 'unexpected-activity']);
const denyRules = ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'];
const loginText = /(?:not (?:logged|signed) in|authentication required|log[ -]?in required|please (?:sign|log)[ -]?in)/i;
const networkText = /(?:proxyconnect|network is unreachable|connection (?:reset|refused)|no such host|TLS handshake)/i;
const networkCodes = new Set(['ECONNRESET', 'ECONNREFUSED', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH']);
const signerScript = String.raw`
$ErrorActionPreference = 'Stop'
try {
  $signature = Get-AuthenticodeSignature -LiteralPath $env:DSH_AGY_QUALIFICATION_TARGET
  $publisher = $signature.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false)
  if ($signature.Status -eq 'Valid' -and $publisher -match '^Google (?:LLC|Inc\.?)$') {
    [Console]::Write('verified')
    exit 0
  }
} catch {}
exit 1
`;

function denied(reason, difference) {
  return Object.assign(new Error('The Antigravity candidate did not pass qualification.'),
    { code: 'AGY_CANDIDATE_' + reason, ...(publicDifferences.has(difference) ? { difference } : {}) });
}

function assertActive(signal) {
  if (signal?.aborted) throw denied('ABORTED');
}

function localProgram(executable) {
  if (typeof executable !== 'string' || !/^[A-Za-z]:\\/.test(executable)
    || path.win32.normalize(executable) !== executable || path.win32.basename(executable).toLowerCase() !== 'agy.exe') {
    throw denied('UNTRUSTED');
  }
  return executable;
}

function identify(executable) {
  try {
    const physical = fs.realpathSync.native(executable);
    const stat = fs.lstatSync(executable, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || physical.toLowerCase() !== executable.toLowerCase()) throw denied('UNTRUSTED');
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].join(':');
  } catch { throw denied('UNTRUSTED'); }
}

async function fileHash(executable, signal) {
  const hash = createHash('sha256');
  for await (const bytes of fs.createReadStream(executable, { signal })) hash.update(bytes);
  return hash.digest('hex');
}

function capture(executable, args, options) {
  return new Promise(resolve => {
    const child = execFile(executable, args, { ...options, shell: false, windowsHide: true,
      maxBuffer: 65536, encoding: 'utf8', killSignal: 'SIGKILL' },
    (error, stdout, stderr) => resolve({ error, stdout, stderr }));
    child.stdin?.on('error', () => {});
    child.stdin?.end();
  });
}

export async function verifyGoogleAgyPublisher(executable, signal) {
  if (process.platform !== 'win32' || signal?.aborted) return false;
  try {
    localProgram(executable);
    const directory = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0');
    const env = { ...process.env, DSH_AGY_QUALIFICATION_TARGET: executable };
    const signature = await capture(path.win32.join(directory, 'powershell.exe'),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(signerScript, 'utf16le').toString('base64')],
      { cwd: directory, env, signal, timeout: 10000 });
    return !signature.error && signature.stdout === 'verified' && !signal?.aborted;
  } catch { return false; }
}

function trustedScratch() {
  const root = fs.realpathSync.native(os.tmpdir());
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(root, 'dsh-agy-qualification-')));
  if (path.dirname(cwd) !== root) throw denied('ISOLATION_UNVERIFIED');
  const config = path.join(cwd, '.agents');
  const agents = path.join(config, 'agents');
  const fixture = path.join(agents, profileName + '.md');
  const dispose = () => {
    try { fs.unlinkSync(fixture); } catch { /* The individual fixture was not created or was removed. */ }
    for (const directory of [agents, config, cwd]) {
      try { fs.rmdirSync(directory); } catch { /* Preserve unexpected material. */ }
    }
  };
  try {
    fs.mkdirSync(agents, { recursive: true, mode: 0o700 });
    fs.copyFileSync(fileURLToPath(new URL('./antigravity/' + profileName + '.md', import.meta.url)), fixture, fs.constants.COPYFILE_EXCL);
  } catch { dispose(); throw denied('ISOLATION_UNVERIFIED'); }
  return { cwd, dispose };
}

function detect(text, otherwise) {
  if (loginText.test(text)) return 'LOGIN_REQUIRED';
  if (networkText.test(text)) return 'NETWORK';
  return otherwise;
}

function noGeneratedOutput(result) {
  return result?.status === 'SUCCESS' && (result.response === '' || result.response === undefined)
    && (result.num_turns === 0 || result.num_turns === undefined)
    && (result.usage === undefined || (result.usage && typeof result.usage === 'object'
      && Object.values(result.usage).every(value => value === 0)));
}

function initDifference(event, task, launch) {
  const init = event?.init;
  if (!init) return 'initialization';
  if (!sameProviderPath(init.cwd, task.cwd)) return 'working-directory';
  if (init.model !== launch.model) return 'model';
  if (init.agent !== launch.agent) return 'agent';
  if (init.permission_mode !== launch.permissionMode) return 'permission-mode';
  if (typeof event.conversation_id !== 'string' || !PROVIDER_SESSION_ID.test(event.conversation_id)) return 'session';
  return 'tool-registry';
}

function waitForStrictInit(start, task, launch, signal) {
  return new Promise((resolve, reject) => {
    const child = start(launch.executable, launch.args, { cwd: task.cwd, env: launch.env, shell: false,
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let text = '', diagnostic = '', total = 0, ready = false, ended = false, closing = false, closed = false;
    let failure, difference, kill, reap;
    const stop = (code, cause) => {
      failure ??= code;
      difference ??= cause;
      if (closed) return;
      if (!closing) {
        closing = true;
        // EOF alone requests a zero-input exit. Keep the original overall deadline.
        child.stdin.end();
      }
      if (!failure || kill) return;
      kill = setTimeout(() => { if (!closed) child.kill(); }, 1200);
      kill.unref?.();
      reap = setTimeout(() => settle(failure ?? 'TIMEOUT'), 3200);
    };
    const parser = new ProviderStream(task, { ...launch, registeredToolsHash: registryHash }, {
      verifyCatalog: true,
      onSession() {},
      onReady() { ready = true; stop(); },
      onScopeMismatch() { stop('INCOMPATIBLE'); }
    });
    function line(raw) {
      if (!raw.trim() || failure) return;
      let event;
      try { event = JSON.parse(raw); } catch { stop('INCOMPATIBLE', 'initialization'); return; }
      if (event?.event === 'init' && !ready && event.usage === undefined) {
        parser.line(raw);
        if (!ready || parser.malformed) stop('INCOMPATIBLE', initDifference(event, task, launch));
      } else if (!ready || ended || event?.event !== 'result' || !noGeneratedOutput(event.result)) {
        stop('INCOMPATIBLE', 'unexpected-activity');
      } else {
        ended = true;
      }
    }
    const abort = () => stop('ABORTED');
    const deadline = setTimeout(() => stop(detect(diagnostic, 'TIMEOUT')), 16000);
    function settle(code) {
      if (closed) return;
      closed = true;
      clearTimeout(deadline);
      clearTimeout(kill);
      clearTimeout(reap);
      signal?.removeEventListener('abort', abort);
      if (code) reject(denied(code, difference ?? (!ready && code === 'INCOMPATIBLE' ? 'initialization' : undefined)));
      else resolve(parser.sessionId);
    }
    child.stdin.on('error', () => {});
    child.stderr.setEncoding('utf8').on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-8192); });
    child.stdout.setEncoding('utf8').on('data', chunk => {
      total += Buffer.byteLength(chunk);
      if (total > 65536) { stop('INCOMPATIBLE'); return; }
      text += chunk;
      let end;
      while ((end = text.indexOf('\n')) >= 0) {
        line(text.slice(0, end));
        text = text.slice(end + 1);
      }
    });
    child.once('error', () => stop(signal?.aborted ? 'ABORTED' : 'UNAVAILABLE'));
    child.once('close', (code, exitSignal) => {
      if (text) line(text);
      settle(failure ?? (!ready || code !== 0 || exitSignal ? detect(diagnostic, 'INCOMPATIBLE') : undefined));
    });
    if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
  });
}

function strictLaunch(launch) {
  const fixed = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--mode', 'default',
    '--disable-slash-commands', '--model', launch.model, '--agent', profileName, '--settings'];
  if (launch?.agent !== profileName || launch.permissionMode !== 'strict'
    || launch.env?.AGY_CLI_DISABLE_AUTO_UPDATE !== 'true'
    || launch.args?.length !== fixed.length + 1 || !fixed.every((value, index) => launch.args[index] === value)) {
    throw denied('INCOMPATIBLE');
  }
  const settings = JSON.parse(launch.args.at(-1));
  if (settings?.toolPermission !== 'strict' || settings.allowNonWorkspaceAccess !== false || settings.modelProvider !== ''
    || !Array.isArray(settings.permissions?.allow) || settings.permissions.allow.length
    || !Array.isArray(settings.permissions?.ask) || settings.permissions.ask.length
    || !Array.isArray(settings.permissions?.deny) || !denyRules.every(rule => settings.permissions.deny.includes(rule))
    || launch.tools?.length !== 1 || launch.tools[0] !== 'ask_question') throw denied('INCOMPATIBLE');
}

function epoch(accountProof, launch, backend) {
  if (launch.defaultWindowsLogin !== true || launch.confirmDefaultWindowsLogin?.() !== true) throw denied('LOGIN_REQUIRED');
  let proof;
  try { proof = accountProof(launch, backend); } catch { throw denied('LOGIN_REQUIRED'); }
  if (typeof proof !== 'string' || !hashPattern.test(proof)) throw denied('LOGIN_REQUIRED');
  return proof;
}

function checkQuota(result, clock) {
  if (result.error) {
    const raw = String(result.stdout ?? '') + '\n' + String(result.stderr ?? '');
    if (result.error.killed || result.error.code === 'ETIMEDOUT') throw denied(detect(raw, 'TIMEOUT'));
    throw denied(detect(raw, networkCodes.has(result.error.code) ? 'NETWORK' : 'QUOTA_UNVERIFIED'));
  }
  try {
    const payload = JSON.parse(String(result.stdout ?? '').replace(/^\uFEFF/, ''));
    const rows = parseAntigravityUsageJson(payload, clock(), { expectedGroups: groups });
    if (payload.num_turns !== 0 || payload.usage?.total_tokens !== 0 ||
      !Object.values(payload.usage).every(value => value === 0)) throw denied('QUOTA_UNVERIFIED');
    if (rows.length !== groups.length || rows.some(row => !windows.every(window => Object.hasOwn(row.windows, window)))) {
      throw denied('QUOTA_UNVERIFIED');
    }
  } catch (error) {
    throw denied(error.code === 'ANTIGRAVITY_QUOTA_LOGIN_REQUIRED' ? 'LOGIN_REQUIRED' : 'QUOTA_UNVERIFIED');
  }
}

// The daemon imports only qualifyAgyCandidate. Tests construct an independent
// instance with process substitutes, which cannot feed evidence to that entry.
export function createAgyCandidateQualifier({ platform, publisher, hash, inspect, scratch, prepare, start, run, clock }) {
  return async ({ executable, sha256, providers, accountProof, signal } = {}) => {
    const workspaces = [];
    const makeWorkspace = () => {
      const workspace = scratch();
      workspaces.push(workspace);
      return workspace.cwd;
    };
    try {
      assertActive(signal);
      if (platform !== 'win32' || typeof sha256 !== 'string' || !hashPattern.test(sha256)) throw denied('UNTRUSTED');
      localProgram(executable);
      if (typeof accountProof !== 'function') throw denied('LOGIN_REQUIRED');
      if (backends.some(backend => {
        const value = providers?.[backend];
        return value?.enabled !== true || value.strictTextOnly !== true || !value.model ||
          value.capabilities?.readOnly !== false || value.capabilities?.workspaceWrite === true || value.capabilities?.commands === true;
      }) || providers.gemini.proxy !== providers['antigravity-claude'].proxy) throw denied('INCOMPATIBLE');
      const identity = inspect(executable);
      const unchanged = () => {
        assertActive(signal);
        if (inspect(executable) !== identity) throw denied('UNTRUSTED');
      };
      if (!await publisher(executable, signal)) { assertActive(signal); throw denied('UNTRUSTED'); }
      unchanged();
      if (await hash(executable, signal) !== sha256) throw denied('UNTRUSTED');
      unchanged();
      let version, login, quotaLaunch, firstSession;
      const cache = new Map();
      for (const backend of backends) {
        const { model } = providers[backend];
        const cwd = makeWorkspace();
        const task = { backend, model, cwd, prompt: '', permissionMode: 'read-only', capability: 'text-only',
          acceptAntigravityUsage: true, writes: [], writeScopes: [], commands: [] };
        unchanged();
        const launch = prepare(task, { ...providers[backend], executable, version, pinnedTextProgram: true },
          cwd, false, cache);
        if (launch.executable.toLowerCase() !== executable.toLowerCase() || !versionPattern.test(launch.version)
          || (version && launch.version !== version) || launch.model !== model) throw denied('INCOMPATIBLE');
        strictLaunch(launch);
        version = launch.version;
        const currentLogin = epoch(accountProof, launch, backend);
        if (login !== undefined && currentLogin !== login) throw denied('LOGIN_REQUIRED');
        login = currentLogin;
        unchanged();
        const session = await waitForStrictInit(start, task, launch, signal);
        unchanged();
        if (epoch(accountProof, launch, backend) !== login) throw denied('LOGIN_REQUIRED');
        if (firstSession && firstSession === session) throw denied('INCOMPATIBLE');
        firstSession = session;
        quotaLaunch = launch;
      }
      const quotaCwd = makeWorkspace();
      unchanged();
      const quota = await run(executable, ['usage', '--json'],
        { cwd: quotaCwd, env: quotaLaunch.env, signal, timeout: 20000 });
      unchanged();
      checkQuota(quota, clock);
      if (epoch(accountProof, quotaLaunch, backends.at(-1)) !== login) throw denied('LOGIN_REQUIRED');
      return { version, compatibilityRegistryHash: registryHash };
    } catch (error) {
      assertActive(signal);
      if (/^AGY_CANDIDATE_[A-Z_]+$/.test(error?.code ?? '')) {
        throw denied(error.code.slice('AGY_CANDIDATE_'.length), error.difference);
      }
      throw denied('INCOMPATIBLE');
    } finally {
      for (const workspace of workspaces.reverse()) workspace.dispose();
    }
  };
}

export const qualifyAgyCandidate = createAgyCandidateQualifier({
  platform: process.platform, publisher: verifyGoogleAgyPublisher, hash: fileHash, inspect: identify,
  scratch: trustedScratch, prepare: prepareLaunch, start: spawn, run: capture, clock: Date.now
});
