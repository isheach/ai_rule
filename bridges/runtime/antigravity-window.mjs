import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RuntimeError } from './store.mjs';
import { antigravityEnvironment, googleProxy } from '../provider/antigravity-network.mjs';
import { verifyAntigravityCustomizations } from '../provider/config.mjs';
import { parseAntigravityUsageJson } from './antigravity-quota.mjs';

export const ANTIGRAVITY_USAGE_JSON_MIN_VERSION = '1.5.22';
const versionPattern = /^(\d{1,3})\.(\d{1,4})\.(\d{1,5})$/;
const usageJsonTimeoutMs = 20000;
const legacyTimeoutMs = 47000;
const loginEvidence = /(?:not\s+(?:logged|signed)\s+in|not\s+authenticated|(?:log|sign)[ -]?in\s+(?:is\s+)?required|authentication\s+required|please\s+(?:run\s+)?(?:log|sign)[ -]?in|(?:run|use)\s+[`'"]?agy\s+login|未登录|请先登录)/i;
const obsoleteVersion = /\b(?:this|your|installed)\s+(?:Google\s+)?(?:Antigravity|agy)\s+(?:CLI\s+)?version\b[^\r\n]{0,80}\b(?:is no longer supported|is below the minimum supported version|is unsupported by the server)\b/i;
const versionErrorCodes = new Set(['CLIENT_VERSION_UNSUPPORTED', 'MINIMUM_CLIENT_VERSION', 'ANTIGRAVITY_VERSION_REQUIRED']);
const transportEvidence = /(?:proxyconnect|proxy connection|network is unreachable|connection reset|connection refused|no such host|certificate verify failed|TLS handshake)/i;
const transportCodes = new Set(['ECONNRESET','ECONNREFUSED','ENETUNREACH','ENOTFOUND','EAI_AGAIN','EHOSTUNREACH']);
const officialCli = configured => {
  if (process.platform !== 'win32') return null;
  if (configured && path.isAbsolute(configured) && path.basename(configured).toLowerCase() === 'agy.exe') return configured;
  return process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe') : null;
};
const quotaHelper = fileURLToPath(new URL('../../dist/AntigravityQuotaPty.exe', import.meta.url));
const regularFile = filename => {
  try { return filename && fs.lstatSync(filename).isFile(); } catch { return false; }
};
const cliEnvironment = proxy => antigravityEnvironment(Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => /^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|USERNAME|USERDOMAIN|LOCALAPPDATA|APPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMW6432|TEMP|TMP|LANG|LC_ALL|LC_CTYPE)$/i.test(key))), proxy);

const quotaErrors = {
  ANTIGRAVITY_QUOTA_LOGIN_REQUIRED: ['请先登录官方 Antigravity CLI。已保留上次记录。', 409],
  ANTIGRAVITY_QUOTA_TIMEOUT: ['读取官方额度超时，已保留上次记录。', 504],
  ANTIGRAVITY_QUOTA_NETWORK: ['暂时无法连接官方额度服务，已保留上次记录。', 503],
  ANTIGRAVITY_QUOTA_CLI_MISSING: ['找不到本机的官方 Antigravity CLI，已保留上次记录。', 409],
  ANTIGRAVITY_QUOTA_HELPER_MISSING: ['本机官方额度读取组件缺失，已保留上次记录。', 409],
  ANTIGRAVITY_QUOTA_UNAVAILABLE: ['当前无法启动官方额度读取器，已保留上次记录。', 409],
  ANTIGRAVITY_QUOTA_LAUNCH_FAILED: ['当前无法启动官方额度读取器，已保留上次记录。', 409],
  ANTIGRAVITY_QUOTA_PROGRAM_PIN_UNVERIFIED: ['DSH 固定的官方额度读取程序未通过校验，已保留上次记录。', 503],
  ANTIGRAVITY_QUOTA_VERSION_REQUIRED: ['官方服务要求新的 Antigravity 版本。DSH 将验证本机已安装的版本。', 409],
  ANTIGRAVITY_QUOTA_PROFILE_UNVERIFIED: ['无法确认官方 CLI 的 hooks 和 MCP 设置适合独立读取，已保留上次记录。', 409],
  ANTIGRAVITY_QUOTA_UNREADABLE: ['未能识别官方额度面板，已保留上次记录。', 502]
};

const validVersion = value => typeof value === 'string' && versionPattern.test(value);
const versionAtLeast = (value, minimum) => {
  const current = versionPattern.exec(value);
  const floor = versionPattern.exec(minimum);
  if (!current || !floor) return false;
  for (let index = 1; index <= 3; index++) {
    const left = Number(current[index]);
    const right = Number(floor[index]);
    if (left !== right) return left > right;
  }
  return true;
};
const abortReason = signal => {
  if (!signal?.aborted) return null;
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error('The Antigravity quota read was aborted.');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
};
const timedOut = error => error?.killed === true || error?.code === 'ETIMEDOUT' || error?.name === 'TimeoutError';
const removeEmpty = directory => { try { fs.rmdirSync(directory); } catch { /* Never delete contents added after the check. */ } };
const asksForNewVersion = (payload, diagnostic = '') => versionErrorCodes.has(payload?.error?.code) || versionErrorCodes.has(payload?.status)
  || obsoleteVersion.test(diagnostic);

export function createAntigravityQuotaReader({ proxy, followWindowsVpn, executable: configured, version, expectedGroups,
  programPin, readUsageJson, readLegacy, clock = Date.now } = {}) {
  if (!programPin && !officialCli(configured)) return undefined;
  const quotaError = code => {
    const key = Object.hasOwn(quotaErrors, code) ? code : 'ANTIGRAVITY_QUOTA_UNREADABLE';
    return new RuntimeError(key, ...quotaErrors[key]);
  };
  const declaredVersion = programPin?.version ?? version;
  let detectedVersion = validVersion(declaredVersion) ? declaredVersion : null;
  let versionProbe = null;
  const discoverVersion = (executable, options) => {
    if (detectedVersion) return Promise.resolve(detectedVersion);
    if (!versionProbe) {
      versionProbe = new Promise((resolve, reject) => {
        execFile(executable, ['--version'], { ...options, windowsHide: true, shell: false, encoding: 'utf8',
          timeout: 3000, maxBuffer: 8192 }, (error, stdout, stderr) => {
          if (error) return reject(error);
          const found = `${stdout ?? ''}\n${stderr ?? ''}`.match(/\b\d{1,3}\.\d{1,4}\.\d{1,5}\b/)?.[0];
          if (!found) return reject(new Error('The Antigravity CLI did not identify its version.'));
          resolve(found);
        });
      }).then(found => { detectedVersion = found; return found; },
        error => { versionProbe = null; throw error; });
    }
    return versionProbe;
  };
  const jsonRunner = readUsageJson ?? ((executable, { cwd, env, signal }) => new Promise(resolve => {
    let child;
    try {
      child = execFile(executable, ['usage', '--json'], { cwd, env, windowsHide: true, shell: false, encoding: 'utf8',
        timeout: usageJsonTimeoutMs, maxBuffer: 65536, signal }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
    } catch (error) { resolve({ error }); return; }
    child.stdin?.on('error', () => {});
    child.stdin?.end();
  }));
  const legacyRunner = readLegacy ?? ((executable, { cwd, env, signal }) => new Promise((resolve, reject) => {
    const child = execFile(quotaHelper, [executable], { cwd, env, windowsHide: true, shell: false, encoding: 'utf8',
      timeout: legacyTimeoutMs, maxBuffer: 65536, signal }, (error, stdout) => {
      let result;
      try { result = JSON.parse(stdout); } catch { /* Error and raw output stay inside the process boundary. */ }
      if (!error && Array.isArray(result?.samples)) return resolve(result.samples);
      reject(quotaError(result?.code ?? (error?.killed ? 'ANTIGRAVITY_QUOTA_TIMEOUT' : 'ANTIGRAVITY_QUOTA_UNREADABLE')));
    });
    child.stdin.on('error', () => {});
    child.stdin.end();
  }));

  return async signal => {
    let executable, activeVersion;
    try {
      const active = programPin?.select?.();
      executable = active?.physical ?? (programPin ? programPin.resolve() : officialCli(configured));
      activeVersion = active?.version;
    }
    catch { throw quotaError('ANTIGRAVITY_QUOTA_PROGRAM_PIN_UNVERIFIED'); }
    if (!regularFile(executable)) throw quotaError('ANTIGRAVITY_QUOTA_CLI_MISSING');
    let cwd;
    try { cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-official-antigravity-quota-')); }
    catch { throw quotaError('ANTIGRAVITY_QUOTA_UNAVAILABLE'); }
    let env;
    try { env = { ...cliEnvironment(googleProxy({proxy,followWindowsVpn})), AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }; }
    catch {
      removeEmpty(cwd);
      throw quotaError('ANTIGRAVITY_QUOTA_UNAVAILABLE');
    }
    try {
      if (!readUsageJson || !readLegacy) {
        try { verifyAntigravityCustomizations(cwd); }
        catch { throw quotaError('ANTIGRAVITY_QUOTA_PROFILE_UNVERIFIED'); }
      }
      let selected = activeVersion ?? detectedVersion;
      if (!selected) {
        let versionCwd;
        try {
          versionCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-official-antigravity-version-'));
          selected = await discoverVersion(executable, { cwd: versionCwd, env, signal });
        } catch (error) {
          const aborted = abortReason(signal);
          if (aborted) throw aborted;
          selected = null;
        } finally {
          if (versionCwd) removeEmpty(versionCwd);
        }
      }
      if (selected && !versionAtLeast(selected, ANTIGRAVITY_USAGE_JSON_MIN_VERSION)) {
        if (!readLegacy && !regularFile(quotaHelper)) throw quotaError('ANTIGRAVITY_QUOTA_HELPER_MISSING');
        try { return await legacyRunner(executable, { cwd, env, signal }); }
        catch (error) {
          const aborted = abortReason(signal);
          if (aborted) throw aborted;
          if (error instanceof RuntimeError) throw error;
          throw quotaError('ANTIGRAVITY_QUOTA_UNREADABLE');
        }
      }
      let result;
      try { result = await jsonRunner(executable, { cwd, env, signal }); }
      catch (error) {
        const aborted = abortReason(signal);
        if (aborted) throw aborted;
        if (error instanceof RuntimeError) throw error;
        throw quotaError('ANTIGRAVITY_QUOTA_UNAVAILABLE');
      }
      const aborted = abortReason(signal);
      if (aborted) throw aborted;
      if (result?.error) {
        if (timedOut(result.error)) throw quotaError('ANTIGRAVITY_QUOTA_TIMEOUT');
        const evidence = `${typeof result.stdout === 'string' ? result.stdout : ''}\n${typeof result.stderr === 'string' ? result.stderr : ''}`;
        if (loginEvidence.test(evidence)) throw quotaError('ANTIGRAVITY_QUOTA_LOGIN_REQUIRED');
        let payload;
        try { payload = JSON.parse(result.stdout); } catch { /* The native diagnostic stays local. */ }
        if (asksForNewVersion(payload, evidence)) throw quotaError('ANTIGRAVITY_QUOTA_VERSION_REQUIRED');
        if (['ENOENT', 'EACCES', 'EPERM'].includes(result.error.code)) throw quotaError('ANTIGRAVITY_QUOTA_LAUNCH_FAILED');
        if (transportCodes.has(result.error.code) || transportEvidence.test(evidence)) throw quotaError('ANTIGRAVITY_QUOTA_NETWORK');
        throw quotaError('ANTIGRAVITY_QUOTA_UNAVAILABLE');
      }
      if (typeof result?.stdout !== 'string' || !result.stdout.trim()) throw quotaError('ANTIGRAVITY_QUOTA_UNREADABLE');
      let payload;
      try { payload = JSON.parse(result.stdout.replace(/^\uFEFF/, '')); }
      catch { throw quotaError('ANTIGRAVITY_QUOTA_UNREADABLE'); }
      if (payload?.status !== 'SUCCESS' && asksForNewVersion(payload)) throw quotaError('ANTIGRAVITY_QUOTA_VERSION_REQUIRED');
      return parseAntigravityUsageJson(payload, clock(), expectedGroups === undefined ? undefined : { expectedGroups });
    } finally {
      removeEmpty(cwd);
    }
  };
}

export function openAntigravityWindow({ proxy, followWindowsVpn, executable: configured } = {}) {
  const unavailable = () => new RuntimeError('ANTIGRAVITY_CLI_UNAVAILABLE', '未找到可打开的 Windows Antigravity CLI。请在已打开的 Antigravity 中输入 /usage。', 409);
  const executable = officialCli(configured);
  if (!regularFile(executable)) throw unavailable();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-antigravity-quota-'));
  const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // The operator gets a normal interactive terminal, with no prompt, project,
  // account override or model flags. Keep its working directory isolated.
  const script = "$ErrorActionPreference='Stop'; try { "
    + "$app=Start-Process -FilePath $env:AI_RULE_QUOTA_CLI -WorkingDirectory $env:AI_RULE_QUOTA_DIRECTORY -WindowStyle Normal -PassThru; "
    + "[Console]::WriteLine('opened'); $app.WaitForExit() "
    + "} finally { try { [System.IO.Directory]::Delete($env:AI_RULE_QUOTA_DIRECTORY,$false) } catch {} }";
  const env = cliEnvironment(googleProxy({proxy,followWindowsVpn}));
  Object.assign(env, { AI_RULE_QUOTA_CLI: executable, AI_RULE_QUOTA_DIRECTORY: scratch });
  const child = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    cwd: path.dirname(powershell), env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
  });
  return new Promise((resolve, reject) => {
    const started = () => {
      clearTimeout(timeout);
      child.stdout.destroy();
      child.unref();
      resolve({ opened: true });
    };
    const failed = () => { clearTimeout(timeout); reject(unavailable()); };
    const timeout = setTimeout(() => { child.stdout.destroy(); child.unref(); failed(); }, 6000);
    child.once('error', () => { try { fs.rmdirSync(scratch); } catch {} failed(); });
    child.once('close', failed);
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => {
      output = (output + chunk).slice(-128);
      if (/^opened\r?\n/m.test(output)) started();
    });
  });
}
