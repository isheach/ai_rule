import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGY_LOGIN_EVIDENCE_FILE, AGY_LOGIN_EVIDENCE_OPT_IN, createAgyLoginEvidence } from '../bridges/runtime/agy-login-evidence.mjs';
import { AGY_PROGRAM_PIN_MARKER, AGY_PROGRAM_PIN_VALUE, createAgyProgramPin } from '../bridges/runtime/agy-program-pin.mjs';

test('AGY login evidence stays off without host approval and only accepts the verified Windows text launch', t => {
  const folder = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'dsh-agy-login-evidence-fixture-'));
  const executable = path.join(folder, 'agy.exe');
  const optIn = path.join(folder, AGY_LOGIN_EVIDENCE_FILE);
  fs.writeFileSync(executable, 'synthetic signed program fixture');
  t.after(() => {
    for (const file of [optIn, executable]) if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(folder);
  });

  const home = 'C:\\Users\\SyntheticAccountFixture';
  const config = { central: true, recoveryDir: folder };
  const launch = { executable, version: '1.5.25', agent: 'ai-rule-worker-text', permissionMode: 'strict', defaultWindowsLogin: true,
    confirmDefaultWindowsLogin: () => true, env: { USERPROFILE: home } };
  let verificationCount = 0, reads = 0, generation = 'b'.repeat(64);
  const evidence = createAgyLoginEvidence(config, { platform: 'win32', home,
    verifyProgram: physical => { verificationCount++; return { physical, info: fs.lstatSync(physical, { bigint: true }) }; },
    read: () => { reads++; return generation; } });

  assert.equal(createAgyLoginEvidence({ ...config, central: false }, { platform: 'win32' }), undefined);
  assert.equal(createAgyLoginEvidence(config, { platform: 'linux' }), undefined);
  assert.equal(evidence(launch, 'gemini'), null);
  fs.writeFileSync(optIn, 'wrong opt-in');
  assert.equal(evidence(launch, 'gemini'), null);
  fs.writeFileSync(optIn, AGY_LOGIN_EVIDENCE_OPT_IN);
  assert.equal(evidence(launch, 'claude'), null);
  assert.equal(evidence({ ...launch, version: '1.5.26' }, 'gemini'), null);
  assert.equal(evidence({ ...launch, defaultWindowsLogin: false }, 'gemini'), null);
  assert.equal(evidence({ ...launch, confirmDefaultWindowsLogin: () => false }, 'gemini'), null);
  assert.equal(evidence({ ...launch, env: { ...launch.env, AGY_ADC_AUTH: 'true' } }, 'gemini'), null);
  assert.equal(evidence({ ...launch, env: { ...launch.env, HOME: 'C:\\OtherFixture' } }, 'antigravity-claude'), null);
  assert.deepEqual([verificationCount, reads], [0, 0]);

  assert.equal(evidence(launch, 'gemini'), generation);
  generation = 'c'.repeat(64);
  assert.equal(evidence(launch, 'antigravity-claude'), generation);
  assert.deepEqual([verificationCount, reads], [1, 2]);
  generation = 'unverified response';
  assert.equal(evidence(launch, 'gemini'), null);
  fs.unlinkSync(optIn);
  assert.equal(evidence(launch, 'gemini'), null);
  assert.equal(reads, 3);
});

test('the installed Antigravity program is independent from both in-place updates and replacements of the system program', t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'dsh-agy-program-pin-'));
  const protectedDir = path.join(root, 'agy-verified-1.5.25');
  const current = path.join(root, 'system-agy.exe');
  const next = path.join(root, 'next.exe');
  const installed = path.join(protectedDir, 'agy.exe');
  const marker = path.join(protectedDir, AGY_PROGRAM_PIN_MARKER);
  t.after(() => {
    for (const file of [marker, installed, current, next]) if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(protectedDir);
    fs.rmdirSync(root);
  });
  fs.mkdirSync(protectedDir);
  const validBytes = 'synthetic signed release 1.5.25';
  fs.writeFileSync(current, validBytes);
  fs.copyFileSync(current, installed);
  const trusted = { platform: 'win32', verify: file => fs.readFileSync(file, 'utf8') === validBytes ? { physical: file } : null };
  const config = { central: true, recoveryDir: root };
  assert.equal(createAgyProgramPin(config, trusted), undefined);
  fs.writeFileSync(marker, AGY_PROGRAM_PIN_VALUE);
  const pin = createAgyProgramPin(config, trusted);
  assert.equal(pin.version, '1.5.25');
  assert.equal(pin.resolve(), installed);

  fs.writeFileSync(current, 'simulated in-place upstream update');
  assert.equal(pin.resolve(), installed);
  fs.writeFileSync(next, 'simulated new bytes from the updater');
  fs.renameSync(next, current);
  assert.equal(pin.resolve(), installed);
  assert.equal(fs.readFileSync(installed, 'utf8'), validBytes);

  fs.writeFileSync(installed, 'unverified bytes on the managed path');
  assert.throws(() => pin.resolve(), { code: 'ANTIGRAVITY_PROGRAM_PIN_UNVERIFIED' });
  fs.unlinkSync(marker);
  assert.throws(() => pin.resolve(), { code: 'ANTIGRAVITY_PROGRAM_PIN_UNVERIFIED' });
});
