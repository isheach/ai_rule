import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { officialAgy } from './agy-login-evidence.mjs';
import { RuntimeError, writePrivateJson } from './store.mjs';

export const AGY_PROMOTION_MARKER = 'agy-program-promotion.opt-in';
export const AGY_PROMOTION_ENABLED = 'AI_RULE_DSH_AGY_PROGRAM_PROMOTION_1';
export const AGY_STRICT_TEXT_PROTOCOL = '87c25834bedc27f810079b457e6425c7b4c54e3fc0bacd74ccead610fd82c997';
export const AGY_OFFICIAL_UPDATE = 'ANTIGRAVITY_OFFICIAL_UPDATE_AVAILABLE';
const hashPattern = /^[a-f0-9]{64}$/;
const versionPattern = /^\d{1,3}\.\d{1,3}\.\d{1,4}$/;
const baseRecord = Object.freeze({ version: officialAgy.version, sha256: officialAgy.digest, size: officialAgy.size });
const maxExecutableSize = 900 * 1024 * 1024;
const minExecutableSize = 1024 * 1024;
const discoveryInterval = 60000;
const installedSettleInterval = 5000;
const pathsEqual = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const unverified = () => new RuntimeError('ANTIGRAVITY_PROGRAM_PIN_UNVERIFIED', 'DSH 固定的 Antigravity 程序正在等待自动恢复。', 503);
const unavailable = () => new RuntimeError('AGY_CANDIDATE_UNAVAILABLE', '未找到可验证的新版 Antigravity 程序。', 503);
const rejected = () => new RuntimeError('AGY_CANDIDATE_INCOMPATIBLE', '新版 Antigravity 未通过原文本兼容性检查。', 409);

function inspect(file, directory = false) {
  const info = fs.lstatSync(file, { bigint: true });
  if (!(directory ? info.isDirectory() : info.isFile()) || !pathsEqual(fs.realpathSync.native(file), file)) throw unverified();
  return { info, key: [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.nlink].join(':') };
}

function signedFile(file, protectedFile, minSize = minExecutableSize) {
  const { info, key } = inspect(file);
  if (path.basename(file).toLowerCase() !== 'agy.exe' || info.size < BigInt(minSize) || info.size > BigInt(maxExecutableSize)
    || (protectedFile && info.nlink !== 1n)) throw unverified();
  return { info, key };
}

function verifiedBytes(file, record, minSize, cache) {
  const current = signedFile(file, true, minSize);
  if (current.info.size !== BigInt(record.size)) throw unverified();
  const prior = cache.get(file);
  if (prior?.key !== current.key || prior.sha256 !== record.sha256) {
    const hash = createHash('sha256');
    const data = Buffer.allocUnsafe(1024 * 1024);
    const handle = fs.openSync(file, 'r');
    try {
      for (let count; (count = fs.readSync(handle, data, 0, data.length, null));) hash.update(data.subarray(0, count));
      const opened = fs.fstatSync(handle, { bigint: true });
      if (opened.ino !== current.info.ino || opened.dev !== current.info.dev || opened.size !== current.info.size
        || hash.digest('hex') !== record.sha256 || signedFile(file, true, minSize).key !== current.key) throw unverified();
    } finally { fs.closeSync(handle); }
    cache.set(file, { key: current.key, sha256: record.sha256 });
  }
  return { physical: fs.realpathSync.native(file), info: current.info, key: current.key };
}

async function fingerprint(file, { protectedFile, minSize, signal }) {
  const start = signedFile(file, protectedFile, minSize);
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { signal })) hash.update(chunk);
  if (signedFile(file, protectedFile, minSize).key !== start.key) throw unavailable();
  return { sha256: hash.digest('hex'), size: Number(start.info.size), key: start.key };
}

function newer(a, b) {
  if (!versionPattern.test(a) || !versionPattern.test(b)) return false;
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i] > right[i];
  return false;
}

function validRecord(value, minSize) {
  return value && Object.keys(value).length === 3 && versionPattern.test(value.version ?? '') && hashPattern.test(value.sha256 ?? '')
    && Number.isSafeInteger(value.size) && value.size >= minSize && value.size <= maxExecutableSize;
}

function sameRecord(a, b) {
  return Boolean(a && b && a.sha256 === b.sha256 && a.version === b.version && a.size === b.size);
}

function removeProgram(directory) {
  try {
    inspect(directory, true);
    const executable = path.join(directory, 'agy.exe');
    if (fs.lstatSync(executable, { throwIfNoEntry: false })?.isFile()) fs.unlinkSync(executable);
    fs.rmdirSync(directory);
  } catch { /* An unexpected occupant is preserved and will block that staging slot. */ }
}

export function agyPromotionEnabled(config, { platform = process.platform } = {}) {
  if (platform !== 'win32' || !config.central || !config.recoveryDir) return false;
  try {
    const marker = path.join(config.recoveryDir, AGY_PROMOTION_MARKER);
    return inspect(marker).info.size === BigInt(AGY_PROMOTION_ENABLED.length)
      && fs.readFileSync(marker, 'ascii') === AGY_PROMOTION_ENABLED;
  } catch { return false; }
}

export function createAgyProgramPromotion({ config, providers, pin, qualify, verifyPublisher, createAccountProof,
  confirmCurrentProfile, clock = Date.now, home = os.homedir(), minSize = minExecutableSize, trustedBase = baseRecord }) {
  const gemini = providers?.gemini;
  const claude = providers?.['antigravity-claude'];
  const official = path.join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe');
  const trustedHome = path.join(home, '.ai-rule-framework-recovery');
  const port = config.port ?? 47831;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw unverified();
  const authority = path.join(trustedHome, String(port));
  const publicRecovery = path.join(home, '.ai-rule-dsh', String(port), 'recovery');
  const overlayRoot = fs.realpathSync.native(config.recoveryDir);
  const portable = pathsEqual(overlayRoot, publicRecovery);
  if (!pin?.baseExecutable || !gemini?.enabled || !claude?.enabled || !gemini.strictTextOnly || !claude.strictTextOnly
    || !pathsEqual(gemini.executable, official) || !pathsEqual(claude.executable, official) || gemini.proxy !== claude.proxy
    || (!portable && !pathsEqual(overlayRoot, authority) && !overlayRoot.toLowerCase().startsWith(authority.toLowerCase() + path.sep))) throw unverified();
  const restore = portable ? null : path.join(trustedHome, `vision-login-${port}`, 'client', 'agy.exe');
  const root = path.join(overlayRoot, 'agy-programs');
  if (!fs.existsSync(root)) fs.mkdirSync(root, { mode: 0o700 });
  inspect(root, true);
  const staging = path.join(root, 'staging');
  const catalog = path.join(root, 'selection.json');
  const scope = createHash('sha256').update(JSON.stringify(['agy-strict-v1', AGY_STRICT_TEXT_PROTOCOL,
    [gemini.model, gemini.models, gemini.proxy], [claude.model, claude.models, claude.proxy]])).digest('hex');
  const cache = new Map();
  let compatibilityExecutable = pin.baseExecutable;
  try {
    const physical = fs.realpathSync.native(compatibilityExecutable);
    if (pathsEqual(physical, compatibilityExecutable)) compatibilityExecutable = physical;
  } catch { /* Keep the original registered base name while its bytes are being recovered. */ }
  const slot = record => path.join(root, record.sha256);
  const locate = record => sameRecord(record, trustedBase) ? pin.baseExecutable : path.join(slot(record), 'agy.exe');
  let selected = trustedBase, previous = null, installedKey = null, attemptAfter = 0;
  let observedKey = null, signalKey = null;
  try {
    if (inspect(catalog).info.size > 8192n) throw unverified();
    const entry = JSON.parse(fs.readFileSync(catalog, 'utf8'));
    if (entry.schema !== 1 || entry.scope !== scope || !validRecord(entry.current, minSize)
      || (entry.previous !== null && !validRecord(entry.previous, minSize))
      || typeof entry.installedKey !== 'string' || !/^[0-9:-]{0,180}$/.test(entry.installedKey)) throw unverified();
    selected = entry.current;
    previous = entry.previous;
    installedKey = entry.installedKey;
  } catch { /* The original signed installation remains the safe default. */ }

  function verifySelection() {
    try {
      pin.assertEnabled?.();
      const proof = verifiedBytes(locate(selected), selected, minSize, cache);
      return { ...proof, version: selected.version, compatibilityRegistryHash: AGY_STRICT_TEXT_PROTOCOL,
        compatibilityExecutable, compatibilityVersion: trustedBase.version };
    } catch { throw unverified(); }
  }

  function verifyProgram(file, version) {
    try {
      const active = verifySelection();
      return version === active.version && pathsEqual(file, active.physical) ? active : null;
    } catch { return null; }
  }

  function observe() {
    const now = clock();
    if (now < attemptAfter) return null;
    attemptAfter = now + discoveryInterval;
    try {
      pin.assertEnabled?.();
      const current = signedFile(official, false, minSize).key;
      if (current !== observedKey) {
        observedKey = current;
        signalKey = null;
        attemptAfter = now + installedSettleInterval;
        return null;
      }
      if (current === installedKey || current === signalKey) return null;
      signalKey = current;
      return AGY_OFFICIAL_UPDATE;
    } catch { observedKey = null; return null; }
  }

  async function copyStage(source, signal, verifiedSource) {
    if (fs.existsSync(staging)) removeProgram(staging);
    fs.mkdirSync(staging, { mode: 0o700 });
    const copied = path.join(staging, 'agy.exe');
    try {
      const origin = verifiedSource ?? await fingerprint(source, { protectedFile: false, minSize, signal });
      signal?.throwIfAborted();
      await fs.promises.copyFile(source, copied, fs.constants.COPYFILE_EXCL);
      signal?.throwIfAborted();
      const packed = await fingerprint(copied, { protectedFile: true, minSize, signal });
      if (origin.sha256 !== packed.sha256 || origin.size !== packed.size || signedFile(source, false, minSize).key !== origin.key) throw unavailable();
      return { ...packed, sourceKey: origin.key, file: copied };
    } catch (error) { removeProgram(staging); throw error; }
  }

  async function stageRepair({ signal }) {
    pin.assertEnabled?.();
    if (!sameRecord(selected, trustedBase)) {
      for (const record of [previous, trustedBase].filter(Boolean)) {
        if (sameRecord(record, selected)) continue;
        try {
          verifiedBytes(locate(record), record, minSize, cache);
          if (await verifyPublisher(locate(record), signal)) return { type: 'fallback', record, from: selected };
        }
        catch { /* Recover the exact original component if its last verified file is also missing. */ }
      }
    }
    if (!restore) return null;
    try { signedFile(restore, false, minSize); }
    catch { return null; }
    const packed = await copyStage(restore, signal);
    try {
      if (packed.sha256 !== trustedBase.sha256 || packed.size !== trustedBase.size || !(await verifyPublisher(packed.file, signal))) {
        removeProgram(staging);
        return null;
      }
      return { type: 'repair', record: trustedBase, from: selected, packed };
    } catch (error) { removeProgram(staging); throw error; }
  }

  async function stageUpgrade({ signal, reason }) {
    pin.assertEnabled?.();
    let identity;
    try { identity = signedFile(official, false, minSize); }
    catch { throw unavailable(); }
    const bytes = await fingerprint(official, { protectedFile: false, minSize, signal });
    if (bytes.key !== identity.key) throw unavailable();
    const exact = bytes.sha256 === selected.sha256 && bytes.size === selected.size;
    const firstQualification = portable && !installedKey && !previous && !verifyProgram(locate(selected), selected.version);
    if (exact && !firstQualification) {
      if (reason === 'vendor_minimum') throw unavailable();
      if (verifyProgram(locate(selected), selected.version)) return { type: 'unchanged', record: selected, from: selected, sourceKey: bytes.key };
      const packed = await copyStage(official, signal, bytes);
      try {
        if (!(await verifyPublisher(packed.file, signal))) throw unavailable();
        return { type: 'repair', record: selected, from: selected, packed, sourceKey: bytes.key };
      } catch (error) { removeProgram(staging); throw error; }
    }
    const packed = await copyStage(official, signal, bytes);
    try {
      const proof = createAccountProof((file, version) => {
        if (!pathsEqual(file, packed.file) || !versionPattern.test(version ?? '')) return null;
        try { return verifiedBytes(packed.file, packed, minSize, cache); } catch { return null; }
      });
      let lastProof;
      const accountProof = (launch, backend) => {
        const key = proof?.(launch, backend);
        if (key) lastProof = { launch, backend, key };
        return key;
      };
      const result = await qualify({ executable: packed.file, sha256: packed.sha256, providers, accountProof, signal });
      const knownFirstProgram = firstQualification && exact && result.version === selected.version;
      if ((!knownFirstProgram && !newer(result.version, selected.version)) || result.compatibilityRegistryHash !== AGY_STRICT_TEXT_PROTOCOL) throw rejected();
      if (!lastProof) throw rejected();
      return { type: knownFirstProgram ? 'bootstrap' : 'upgrade', record: { version: result.version, sha256: packed.sha256, size: packed.size },
        from: selected, packed, sourceKey: packed.sourceKey,
        checkAccount: () => {
          const launch = lastProof.launch;
          const check = confirmCurrentProfile ? { ...launch, confirmDefaultWindowsLogin: () => confirmCurrentProfile(launch.env) } : launch;
          return proof(check, lastProof.backend) === lastProof.key;
        } };
    } catch (error) { removeProgram(staging); throw error; }
  }

  function accept(plan) {
    pin.assertEnabled?.();
    if (!sameRecord(plan.from, selected)) return false;
    const current = selected;
    if (plan.sourceKey && signedFile(official, false, minSize).key !== plan.sourceKey) return false;
    if (plan.type === 'unchanged') { installedKey = plan.sourceKey; return true; }
    if ((plan.type === 'upgrade' || plan.type === 'bootstrap') && plan.checkAccount?.() !== true) return false;
    if (plan.packed) {
      const file = locate(plan.record);
      if (signedFile(plan.packed.file, true, minSize).key !== plan.packed.key) return false;
      if (fs.existsSync(file) && plan.type === 'upgrade') verifiedBytes(file, plan.record, minSize, cache);
      else {
        if (!fs.existsSync(path.dirname(file))) fs.mkdirSync(path.dirname(file), { mode: 0o700 });
        inspect(path.dirname(file), true);
        fs.renameSync(plan.packed.file, file);
        cache.delete(file);
      }
    }
    verifiedBytes(locate(plan.record), plan.record, minSize, cache);
    const nextPrevious = sameRecord(current, plan.record) ? previous : current;
    const nextInstalledKey = plan.sourceKey ?? installedKey ?? '';
    writePrivateJson(catalog, { schema: 1, scope, current: plan.record, previous: nextPrevious, installedKey: nextInstalledKey });
    const unused = previous;
    selected = plan.record;
    previous = nextPrevious;
    installedKey = nextInstalledKey;
    if (plan.packed) removeProgram(staging);
    if (unused && !sameRecord(unused, selected) && !sameRecord(unused, previous) && !sameRecord(unused, trustedBase)) removeProgram(slot(unused));
    return true;
  }

  return { baseVersion: trustedBase.version, select: verifySelection, verifyProgram, observe, stageRepair, stageUpgrade, accept,
    currentVersion: () => selected.version, discard: plan => { if (plan?.packed) removeProgram(staging); } };
}
