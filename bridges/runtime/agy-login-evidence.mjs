import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

export const AGY_LOGIN_EVIDENCE_FILE = 'agy-windows-login-evidence.opt-in';
export const AGY_LOGIN_EVIDENCE_OPT_IN = 'AI_RULE_DSH_AGY_WINDOWS_LOGIN_EVIDENCE_1';
const lowercaseHash = /^[a-f0-9]{64}$/;
export const officialAgy = Object.freeze({ version: '1.5.25', size: 281153824,
  digest: 'c6b97f2ed1745ebca73357ef7299e16f65f03dc36e60a7e1a6c26121e0d6e954' });
const authorizedBackends = new Set(['gemini', 'antigravity-claude']);

// The exact target is an application identifier. Read only the native FILETIME
// fields in the returned allocation, then free it without reading the blob.
// The helper can return only an opaque generation, never a credential or name.
const readWindowsGeneration = String.raw`
$ErrorActionPreference = 'Stop'
try {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Security.Cryptography;

public static class DshAgyLoginGeneration {
    [StructLayout(LayoutKind.Sequential)]
    private struct CredentialPrefix {
        public uint Flags, Type;
        public IntPtr TargetName, Comment;
        public uint LastWrittenLow, LastWrittenHigh;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern bool CredReadW(string target, uint type, uint flags, out IntPtr data);

    [DllImport("advapi32.dll", ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern void CredFree(IntPtr data);

    public static string Read() {
        IntPtr data;
        if (!CredReadW("gemini:antigravity", 1, 0, out data) || data == IntPtr.Zero) return null;
        ulong generation;
        try {
            int offset = Marshal.OffsetOf(typeof(CredentialPrefix), "LastWrittenLow").ToInt32();
            uint low = unchecked((uint)Marshal.ReadInt32(data, offset));
            uint high = unchecked((uint)Marshal.ReadInt32(data, offset + sizeof(uint)));
            generation = ((ulong)high << 32) | low;
        } finally { CredFree(data); }
        if (generation == 0) return null;
        using (var hash = SHA256.Create()) {
            return BitConverter.ToString(hash.ComputeHash(BitConverter.GetBytes(generation))).Replace("-", "").ToLowerInvariant();
        }
    }
}
'@
    $generation = [DshAgyLoginGeneration]::Read()
    if ($generation -match '^[a-f0-9]{64}$') { [Console]::Write($generation); exit 0 }
} catch {}
exit 1
`;

function readGeneration() {
  const windows = process.env.SystemRoot ?? 'C:\\Windows';
  const directory = path.win32.join(windows, 'System32', 'WindowsPowerShell', 'v1.0');
  const result = spawnSync(path.win32.join(directory, 'powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive',
    '-EncodedCommand', Buffer.from(readWindowsGeneration, 'utf16le').toString('base64')],
  { cwd: directory, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, maxBuffer: 256 });
  return result.status === 0 && lowercaseHash.test(result.stdout) ? result.stdout : null;
}

function enablementFileMatches(file) {
  const info = fs.lstatSync(file);
  const physical = fs.realpathSync.native(file);
  if (!info.isFile() || physical.toLowerCase() !== file.toLowerCase() || info.size !== AGY_LOGIN_EVIDENCE_OPT_IN.length) return false;
  return fs.readFileSync(physical, 'ascii') === AGY_LOGIN_EVIDENCE_OPT_IN;
}

export function verifyOfficialAgy(file) {
  const physical = fs.realpathSync.native(file);
  const info = fs.lstatSync(physical, { bigint: true });
  if (!info.isFile() || info.size !== BigInt(officialAgy.size) || path.win32.basename(physical).toLowerCase() !== 'agy.exe') return null;
  const data = Buffer.alloc(1024 * 1024);
  const fd = fs.openSync(physical, 'r');
  try {
    const hash = createHash('sha256');
    for (let length; (length = fs.readSync(fd, data, 0, data.length, null));) hash.update(data.subarray(0, length));
    const stable = fs.fstatSync(fd, { bigint: true });
    if (info.ino !== stable.ino || info.mtimeNs !== stable.mtimeNs || info.size !== stable.size || hash.digest('hex') !== officialAgy.digest) return null;
    return { physical, info };
  } finally { fs.closeSync(fd); }
}

function defaultEnvironment(env, home) {
  const values = Object.fromEntries(Object.entries(env ?? {}).map(([key, value]) => [key.toUpperCase(), value]));
  const same = (a, b) => typeof a === 'string' && path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase();
  const expected = { USERPROFILE: home, HOME: home, APPDATA: path.win32.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.win32.join(home, 'AppData', 'Local') };
  const overrides = ['AGY_ADC_AUTH', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_GEMINI_BASE_URL',
    'GOOGLE_CLOUD_QUOTA_PROJECT', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME'];
  return same(values.USERPROFILE, home) && !overrides.some(key => values[key]) &&
    Object.entries(expected).every(([key, directory]) => !values[key] || same(values[key], directory));
}

export function createAgyLoginEvidence(config, { platform = process.platform, home = os.homedir(),
  verifyProgram = verifyOfficialAgy, acceptVersion = version => version === officialAgy.version, read = readGeneration } = {}) {
  if (platform !== 'win32' || !config.central || !config.recoveryDir) return undefined;
  const enableFile = path.join(config.recoveryDir, AGY_LOGIN_EVIDENCE_FILE);
  const cache = new Map();
  return (launch, backend) => {
    try {
      if (!authorizedBackends.has(backend) || !acceptVersion(launch.version) || launch.permissionMode !== 'strict' ||
          launch.agent !== 'ai-rule-worker-text' || launch.defaultWindowsLogin !== true || !defaultEnvironment(launch.env, home) ||
          !enablementFileMatches(enableFile) || launch.confirmDefaultWindowsLogin?.() !== true) return null;
      const physical = fs.realpathSync.native(launch.executable);
      const info = fs.lstatSync(physical, { bigint: true });
      let prior = cache.get(physical);
      if (!prior || prior.version !== launch.version || prior.ino !== info.ino || prior.dev !== info.dev || prior.size !== info.size ||
          prior.ctimeNs !== info.ctimeNs || prior.mtimeNs !== info.mtimeNs) {
        const trusted = verifyProgram(physical, launch.version);
        if (!trusted || trusted.physical !== physical || trusted.info.ino !== info.ino ||
            trusted.info.size !== info.size || trusted.info.mtimeNs !== info.mtimeNs) return null;
        cache.set(physical, { version: launch.version, ino: info.ino, dev: info.dev, size: info.size, ctimeNs: info.ctimeNs, mtimeNs: info.mtimeNs });
      }
      const generation = read();
      return typeof generation === 'string' && lowercaseHash.test(generation) ? generation : null;
    } catch { return null; }
  };
}
