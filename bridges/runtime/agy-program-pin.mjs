import fs from 'node:fs';
import path from 'node:path';
import { officialAgy, verifyOfficialAgy } from './agy-login-evidence.mjs';
import { RuntimeError } from './store.mjs';

export const AGY_PROGRAM_PIN_MARKER = 'verified-program.opt-in';
export const AGY_PROGRAM_PIN_VALUE = 'AI_RULE_DSH_VERIFIED_AGY_1_5_25';

const unverified = () => new RuntimeError('ANTIGRAVITY_PROGRAM_PIN_UNVERIFIED',
  'DSH 固定的官方 Antigravity 程序未通过校验。请使用原安装回执恢复。', 503);

export function createAgyProgramPin(config, { platform = process.platform, verify = verifyOfficialAgy } = {}) {
  if (platform !== 'win32' || !config.central || !config.recoveryDir) return undefined;
  const directory = path.join(config.recoveryDir, `agy-verified-${officialAgy.version}`);
  const marker = path.join(directory, AGY_PROGRAM_PIN_MARKER);
  try { fs.lstatSync(marker); }
  catch (error) { if (error.code === 'ENOENT') return undefined; }

  const baseExecutable = path.join(directory, 'agy.exe');
  const samePath = (a, b) => a.toLowerCase() === b.toLowerCase();
  const assertEnabled = () => {
    const declared = fs.lstatSync(marker);
    if (!declared.isFile() || declared.size !== AGY_PROGRAM_PIN_VALUE.length ||
        !samePath(fs.realpathSync.native(marker), marker) || fs.readFileSync(marker, 'ascii') !== AGY_PROGRAM_PIN_VALUE) throw unverified();
  };
  return Object.freeze({ version: officialAgy.version, baseExecutable, assertEnabled, resolve() {
    try {
      assertEnabled();
      const executable = baseExecutable;
      const physical = fs.realpathSync.native(executable);
      const before = fs.lstatSync(executable, { bigint: true });
      if (!before.isFile() || before.nlink !== 1n || !samePath(physical, executable)) throw unverified();
      // Match the full bytes of the specific Authenticode-verified release on every use.
      // The only program path is the independent DSH dependency, outside the system updater's tree.
      const proof = verify(physical);
      const after = fs.lstatSync(executable, { bigint: true });
      if (!proof || !samePath(proof.physical, physical) || before.dev !== after.dev || before.ino !== after.ino ||
          before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || before.size !== after.size || after.nlink !== 1n) throw unverified();
      return physical;
    } catch { throw unverified(); }
  } });
}
