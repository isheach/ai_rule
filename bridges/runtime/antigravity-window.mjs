import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RuntimeError } from './store.mjs';
import { antigravityEnvironment } from '../provider/antigravity-network.mjs';
import { verifyAntigravityCustomizations } from '../provider/config.mjs';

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
  ANTIGRAVITY_QUOTA_CLI_MISSING: ['找不到本机的官方 Antigravity CLI，已保留上次记录。', 409],
  ANTIGRAVITY_QUOTA_HELPER_MISSING: ['本机官方额度读取组件缺失，已保留上次记录。', 409],
  ANTIGRAVITY_QUOTA_UNAVAILABLE: ['当前无法启动官方额度读取器，已保留上次记录。', 409],
  ANTIGRAVITY_QUOTA_LAUNCH_FAILED: ['当前无法启动官方额度读取器，已保留上次记录。', 409],
  ANTIGRAVITY_QUOTA_PROFILE_UNVERIFIED: ['无法确认官方 CLI 的 hooks 和 MCP 设置适合独立读取，已保留上次记录。', 409],
  ANTIGRAVITY_QUOTA_UNREADABLE: ['未能识别官方额度面板，已保留上次记录。', 502]
};

export function createAntigravityQuotaReader({ proxy, executable: configured } = {}) {
  if (!officialCli(configured)) return undefined;
  const quotaError = code => {
    const key = Object.hasOwn(quotaErrors, code) ? code : 'ANTIGRAVITY_QUOTA_UNREADABLE';
    return new RuntimeError(key, ...quotaErrors[key]);
  };
  return async signal => {
    const executable = officialCli(configured);
    if (!regularFile(executable)) throw quotaError('ANTIGRAVITY_QUOTA_CLI_MISSING');
    if (!regularFile(quotaHelper)) throw quotaError('ANTIGRAVITY_QUOTA_HELPER_MISSING');
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-official-antigravity-quota-'));
    try {
      try { verifyAntigravityCustomizations(cwd); }
      catch { throw quotaError('ANTIGRAVITY_QUOTA_PROFILE_UNVERIFIED'); }
      const samples = await new Promise((resolve, reject) => {
        const child = execFile(quotaHelper, [executable], { cwd, env: cliEnvironment(proxy), windowsHide: true, shell: false,
          encoding: 'utf8', timeout: 47000, maxBuffer: 65536, signal }, (error, stdout) => {
          let result;
          try { result = JSON.parse(stdout); } catch { /* Error and raw output stay inside the process boundary. */ }
          if (!error && Array.isArray(result?.samples)) return resolve(result.samples);
          reject(quotaError(result?.code ?? (error?.killed ? 'ANTIGRAVITY_QUOTA_TIMEOUT' : 'ANTIGRAVITY_QUOTA_UNREADABLE')));
        });
        child.stdin.on('error', () => {});
        child.stdin.end();
      });
      return samples;
    } finally { try { fs.rmdirSync(cwd); } catch { /* Only remove the original, empty directory. */ } }
  };
}

export function openAntigravityWindow({ proxy, executable: configured } = {}) {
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
  const env = cliEnvironment(proxy);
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
