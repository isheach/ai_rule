import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { AGY_OFFICIAL_UPDATE, AGY_STRICT_TEXT_PROTOCOL, createAgyProgramPromotion } from '../bridges/runtime/agy-program-promotion.mjs';
import { createAgyProgramRecovery } from '../bridges/runtime/agy-program-recovery.mjs';
import { providerAccountProof } from '../bridges/provider/session-reuse.mjs';

function fixture(t, { portable = false, exactFirst = false } = {}) {
  const temporaryRoot = fs.realpathSync.native(os.tmpdir());
  const home = fs.mkdtempSync(path.join(temporaryRoot, 'dsh-agy-program-'));
  t.after(() => {
    if (path.dirname(home) === temporaryRoot && /^dsh-agy-program-/.test(path.basename(home))) fs.rmSync(home, { recursive: true, force: true });
  });
  const recovery = path.join(home, '.ai-rule-framework-recovery');
  const recoveryDir = portable ? path.join(home, '.ai-rule-dsh', '48101', 'recovery') : path.join(recovery, '47831', 'test');
  const baseExecutable = path.join(recoveryDir, 'agy-verified-1.5.25', 'agy.exe');
  const executable = path.join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe');
  const restore = path.join(recovery, 'vision-login-47831', 'client', 'agy.exe');
  const backupBytes = Buffer.from('signed-old-fixture');
  const updateBytes = exactFirst ? backupBytes : Buffer.from('signed-new-fixture');
  for (const [file, bytes] of [[baseExecutable, backupBytes], [restore, backupBytes], [executable, updateBytes]]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  }
  const trustedBase = { version: '1.5.25', sha256: createHash('sha256').update(backupBytes).digest('hex'), size: backupBytes.length };
  const pin = { baseExecutable };
  const providers = { gemini: { enabled: true, strictTextOnly: true, executable, proxy: 'http://127.0.0.1:10800', model: 'gemini-test' },
    'antigravity-claude': { enabled: true, strictTextOnly: true, executable, proxy: 'http://127.0.0.1:10800', model: 'claude-test' } };
  const config = { central: true, recoveryDir, ...(portable ? { port: 48101 } : {}) };
  let account = 'fixture-account-original', now = 60000, calls = 0, digests = 0, compatible = true;
  const options = { config, providers, pin, home, trustedBase, minSize: 1, clock: () => now,
    verifyPublisher: async file => { ++digests; return fs.readFileSync(file).equals(backupBytes); },
    createAccountProof: verify => (launch, backend) => verify(launch.executable, launch.version) && backend ? account : null,
    async qualify({ executable: file, providers: original, accountProof, sha256 }) {
      ++calls;
      assert.equal(original.gemini.model, providers.gemini.model);
      assert.equal(original['antigravity-claude'].proxy, providers.gemini.proxy);
      assert.equal(sha256, createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
      assert.notEqual(file, executable);
      if (!compatible) throw Object.assign(Error('incompatible fixture'), { code: 'AGY_CANDIDATE_INCOMPATIBLE' });
      assert.equal(accountProof({ executable: file, version: '1.5.26' }, 'gemini'), account);
      assert.equal(accountProof({ executable: file, version: '1.5.26' }, 'antigravity-claude'), account);
      return { version: exactFirst ? '1.5.25' : '1.5.26', compatibilityRegistryHash: AGY_STRICT_TEXT_PROTOCOL };
    } };
  return { options, restore, pin, providers, trustedBase, backupBytes, executable, updateBytes,
    enable: () => createAgyProgramPromotion(options), advance: () => { now += 60000; },
    differentAccount: () => { account = 'fixture-account-replaced'; },
    rejectVersion: () => { compatible = false; }, count: () => ({ calls, digests }) };
}

test('a new Windows installation begins with its own official update and no private legacy program', async t => {
  const f = fixture(t, { portable: true });
  fs.unlinkSync(f.pin.baseExecutable);
  const program = f.enable();
  assert.throws(() => program.select(), { code: 'ANTIGRAVITY_PROGRAM_PIN_UNVERIFIED' });
  assert.equal(await program.stageRepair({}), null);
  const plan = await program.stageUpgrade({ reason: 'local_integrity' });
  assert.equal(program.accept(plan), true);
  assert.equal(program.select().version, '1.5.26');
  assert.equal(fs.existsSync(f.pin.baseExecutable), false);
  assert.deepEqual(f.count(), { calls: 1, digests: 0 });
});

test('even an exact baseline copy requires current-run qualification on a new Windows installation', async t => {
  const f = fixture(t, { portable: true, exactFirst: true });
  fs.unlinkSync(f.pin.baseExecutable);
  const program = f.enable();
  const plan = await program.stageUpgrade({ reason: 'local_integrity' });
  assert.equal(plan.type, 'bootstrap');
  assert.equal(program.accept(plan), true);
  assert.equal(program.select().version, '1.5.25');
  assert.deepEqual(f.count(), { calls: 1, digests: 0 });
});

test('the already installed official change is observed without model work, then adopted atomically and restored after restart', async t => {
  const f = fixture(t);
  const program = f.enable();
  assert.equal(program.select().version, '1.5.25');
  assert.equal(program.observe(), null);
  assert.equal(program.observe(), null);
  assert.deepEqual(f.count(), { calls: 0, digests: 0 });
  f.advance();
  assert.equal(program.observe(), AGY_OFFICIAL_UPDATE);
  const plan = await program.stageUpgrade({ reason: 'installed_update' });
  assert.equal(program.select().version, '1.5.25');
  assert.equal(program.accept(plan), true);
  assert.equal(program.select().version, '1.5.26');
  assert.equal(program.select().compatibilityVersion, '1.5.25');
  assert.deepEqual(fs.readFileSync(f.pin.baseExecutable), f.backupBytes);
  assert.deepEqual(fs.readFileSync(f.executable), f.updateBytes);
  f.advance();
  assert.equal(program.observe(), null);
  assert.equal(f.enable().select().version, '1.5.26');
  assert.deepEqual(f.count(), { calls: 1, digests: 0 });
});

test('missing or modified fixed bytes are restored only from the exact existing signed file', async t => {
  const f = fixture(t);
  const program = f.enable();
  fs.unlinkSync(f.pin.baseExecutable);
  assert.throws(() => program.select());
  const plan = await program.stageRepair({});
  assert.equal(program.accept(plan), true);
  assert.equal(program.select().version, '1.5.25');
  fs.writeFileSync(f.pin.baseExecutable, Buffer.from('modified--fixture'));
  assert.throws(() => program.select());
  fs.writeFileSync(f.restore, Buffer.from('other-unsigned-fixture'));
  assert.equal(await program.stageRepair({}), null);
  assert.throws(() => program.select());
  assert.deepEqual(f.count(), { calls: 0, digests: 1 });
});

test('a compatibility rejection or account change leaves the current verified program active', async t => {
  const f = fixture(t);
  const program = f.enable();
  const plan = await program.stageUpgrade({ reason: 'installed_update' });
  f.differentAccount();
  assert.equal(program.accept(plan), false);
  program.discard(plan);
  f.rejectVersion();
  await assert.rejects(program.stageUpgrade({ reason: 'installed_update' }), { code: 'AGY_CANDIDATE_INCOMPATIBLE' });
  assert.equal(program.select().version, '1.5.25');
});

test('an external replacement after a successful qualification invalidates the pending activation', async t => {
  const f = fixture(t);
  const program = f.enable();
  const plan = await program.stageUpgrade({ reason: 'installed_update' });
  const replacement = path.join(path.dirname(f.executable), 'replacement');
  fs.writeFileSync(replacement, 'another installed file');
  fs.renameSync(replacement, f.executable);
  assert.equal(program.accept(plan), false);
  program.discard(plan);
  assert.equal(program.select().version, '1.5.25');
});

test('the normal recovery scheduler accepts an already installed update only after the foreground becomes idle', async t => {
  const f = fixture(t);
  const program = f.enable();
  let idle = false;
  const recovery = createAgyProgramRecovery({ isIdle: () => idle, stageRepair: program.stageRepair,
    stageUpgrade: program.stageUpgrade, accept: program.accept, discard: program.discard, clock: f.options.clock });
  t.after(() => recovery.close());
  assert.equal(program.observe(), null);
  f.advance();
  recovery.request(program.observe());
  assert.equal(recovery.poll(), null);
  assert.equal(program.select().version, '1.5.25');
  assert.equal(f.count().calls, 0);
  idle = true;
  const operation = recovery.poll();
  assert.equal(recovery.poll(), operation);
  assert.equal((await operation).state, 'idle');
  assert.equal(program.select().version, '1.5.26');
  assert.equal(recovery.poll(), null);
  assert.equal(f.count().calls, 1);
});

test('the compatible text identity retains existing auto-reuse proofs while account changes still break them', () => {
  const task = { capability: 'text-only', permissionMode: 'read-only', cwd: 'project', backend: 'gemini', acceptAntigravityUsage: true };
  const reuse = { source: 'subscription', controllerSessionId: 'controller', isArchived: () => false,
    workspaceRoot: 'root', accountKey: 'safe-test-account-1' };
  const args = { scope: 'local', workspaceRoot: 'root', workerCwd: 'worker', authorizationHash: 'authorized', pair: { reasoning_effort: 'low' } };
  const first = { model: 'gemini-test', version: '1.5.25', executable: 'base', env: {}, registeredToolsHash: AGY_STRICT_TEXT_PROTOCOL };
  const upgraded = { ...first, version: '1.5.26', executable: 'upgraded', compatibilityVersion: first.version,
    compatibilityExecutable: first.executable };
  assert.equal(providerAccountProof(task, reuse, first, args), providerAccountProof(task, reuse, upgraded, args));
  assert.notEqual(providerAccountProof(task, reuse, first, args), providerAccountProof(task, { ...reuse, accountKey: 'safe-test-account-2' }, upgraded, args));
});
