import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bindAgyProgramPin, probeVersion } from '../bridges/provider/config.mjs';

const pin = '1.5.25';
const defaultName = process.platform === 'win32' ? 'agy.exe' : 'agy';

test('strict Gemini and Antigravity Claude bind to the managed file while keeping the original continuation identity', () => {
  const root = fs.realpathSync.native(os.tmpdir());
  const original = path.join(root, 'system', defaultName);
  const fixed = path.join(root, 'verified', defaultName);
  const config = { version: pin, executable: original, strictTextOnly: true };
  let checks = 0;
  const managed = { version: pin, resolve: () => { checks++; return fixed; } };
  for (const backend of ['gemini', 'antigravity-claude']) {
    assert.deepEqual(bindAgyProgramPin(backend, config, managed),
      { ...config, executable: fixed, originalExecutable: original, pinnedTextProgram: true });
  }
  assert.equal(bindAgyProgramPin('claude', config, managed), config);
  assert.equal(bindAgyProgramPin('gemini', config, undefined), config);
  assert.throws(() => bindAgyProgramPin('gemini', { ...config, version: '1.5.26' }, managed), { code: 'PROVIDER_CLI_PIN_UNVERIFIED' });
  assert.throws(() => bindAgyProgramPin('gemini', config, { version: pin, resolve() { throw Error('private detail'); } }),
    error => error.code === 'PROVIDER_CLI_PIN_UNVERIFIED' && !error.message.includes('private detail'));
  assert.equal(checks, 2);
});

function fixture(t, filename = defaultName) {
  const temp = fs.realpathSync.native(os.tmpdir());
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(temp, 'dsh-provider-version-')));
  assert.equal(path.dirname(directory), temp);
  t.after(() => {
    assert.equal(fs.realpathSync.native(directory), directory);
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const executable = path.join(directory, filename);
  fs.writeFileSync(executable, 'stub-one');
  return { directory, executable };
}

// The injected probe returns fixed output. It never starts the real CLI.
const reply = (stdout, stderr = '', status = 0) => ({ status, stdout, stderr });

test('AGY accepts one explicit stdout version declaration', t => {
  const { executable } = fixture(t);
  const cache = new Map();
  let calls = 0;
  const version = probeVersion('gemini', executable, {}, { version: pin }, cache, () => {
    calls += 1;
    return reply('1.5.25\r\n');
  });
  assert.equal(version, pin);
  assert.equal(calls, 1);
  assert.equal(cache.size, 1);
});

test('AGY recognizes explicit agy and Antigravity CLI declarations', t => {
  for (const stdout of ['agy version 1.5.25\n', 'Antigravity CLI v1.5.25\n']) {
    const { executable } = fixture(t);
    assert.equal(probeVersion('gemini', executable, {}, { version: pin }, new Map(), () => reply(stdout)), pin);
  }
});

test('an upgrade notice containing a version number does not take over', t => {
  const notice = 'A new version 1.5.26 is available.\n';
  const declared = fixture(t);
  assert.equal(probeVersion('gemini', declared.executable, {}, { version: pin }, new Map(),
    () => reply(`${notice}Antigravity CLI version 1.5.25\n`)), pin);

  const noticeOnly = fixture(t);
  assert.throws(() => probeVersion('gemini', noticeOnly.executable, {}, { version: pin }, new Map(),
    () => reply(notice)), { code: 'PROVIDER_CLI_UNAVAILABLE' });
});

test('stderr cannot supply an AGY version', t => {
  const { executable } = fixture(t);
  const cache = new Map();
  assert.throws(() => probeVersion('gemini', executable, {}, { version: pin }, cache,
    () => reply('', '1.5.25\n')), { code: 'PROVIDER_CLI_UNAVAILABLE' });
  assert.equal(cache.size, 0);
});

test('conflicting explicit stdout declarations are rejected', t => {
  const { executable } = fixture(t);
  const cache = new Map();
  assert.throws(() => probeVersion('gemini', executable, {}, { version: pin }, cache,
    () => reply('1.5.25\nAntigravity CLI version 1.5.26\n')), { code: 'PROVIDER_CLI_UNAVAILABLE' });
  assert.equal(cache.size, 0);
});

test('a real pinned-version mismatch is rejected and never cached', t => {
  const { executable } = fixture(t);
  const cache = new Map();
  let calls = 0;
  let reported = '1.5.26';
  const spawn = () => {
    calls += 1;
    return reply(`${reported}\n`);
  };
  assert.throws(() => probeVersion('gemini', executable, {}, { version: pin }, cache, spawn),
    { code: 'PROVIDER_CLI_VERSION_MISMATCH' });
  assert.equal(calls, 1);
  assert.equal(cache.size, 0);

  reported = '1.5.25';
  assert.equal(probeVersion('gemini', executable, {}, { version: pin }, cache, spawn), pin);
  assert.equal(calls, 2);
  assert.equal(cache.size, 1);
  assert.equal(probeVersion('gemini', executable, {}, { version: pin }, cache, spawn), pin);
  assert.equal(calls, 2);
});

test('a stale non-matching cache entry is discarded before probing', t => {
  class StaleCache extends Map {
    get(key) {
      const seeded = this.seed;
      this.seed = undefined;
      return seeded ?? super.get(key);
    }
  }
  const { executable } = fixture(t);
  const cache = new StaleCache();
  cache.seed = '1.5.26';
  let calls = 0;
  const version = probeVersion('gemini', executable, {}, { version: pin }, cache, () => {
    calls += 1;
    return reply('1.5.25\n');
  });
  assert.equal(version, pin);
  assert.equal(calls, 1);
  assert.equal(cache.size, 1);
});

test('an identity change during the probe is rejected and not cached', t => {
  const { executable } = fixture(t);
  const cache = new Map();
  let calls = 0;
  const spawn = () => {
    calls += 1;
    if (calls === 1) fs.appendFileSync(executable, '-changed');
    return reply('1.5.25\n');
  };
  assert.throws(() => probeVersion('gemini', executable, {}, { version: pin }, cache, spawn),
    { code: 'PROVIDER_CLI_UNAVAILABLE' });
  assert.equal(calls, 1);
  assert.equal(cache.size, 0);

  assert.equal(probeVersion('gemini', executable, {}, { version: pin }, cache, spawn), pin);
  assert.equal(calls, 2);
  assert.equal(cache.size, 1);
});

test('loss of the executable during the probe is reported as a CLI failure', t => {
  const { executable } = fixture(t);
  const cache = new Map();
  assert.throws(() => probeVersion('gemini', executable, {}, { version: pin }, cache, () => {
    fs.unlinkSync(executable);
    return reply('1.5.25\n');
  }), { code: 'PROVIDER_CLI_UNAVAILABLE', admission_state: 'not_accepted' });
  assert.equal(cache.size, 0);
});

test('replacing the executable invalidates a cached version', t => {
  const { directory, executable } = fixture(t);
  const cache = new Map();
  let calls = 0;
  const original = fs.statSync(executable);
  const spawn = () => {
    calls += 1;
    return reply(fs.readFileSync(executable, 'utf8').endsWith('two') ? '1.5.26\n' : '1.5.25\n');
  };
  assert.equal(probeVersion('gemini', executable, {}, { version: pin }, cache, spawn), pin);
  assert.equal(calls, 1);

  const replacement = path.join(directory, 'replacement');
  fs.writeFileSync(replacement, 'stub-two');
  fs.utimesSync(replacement, original.atime, original.mtime);
  fs.rmSync(executable);
  fs.renameSync(replacement, executable);

  assert.throws(() => probeVersion('gemini', executable, {}, { version: pin }, cache, spawn),
    { code: 'PROVIDER_CLI_VERSION_MISMATCH' });
  assert.equal(calls, 2);
});

test('legacy Claude output remains supported', t => {
  const { executable } = fixture(t, process.platform === 'win32' ? 'claude.exe' : 'claude');
  const cache = new Map();
  let calls = 0;
  const spawn = () => {
    calls += 1;
    return reply('2.1.314 (Claude Code)\n');
  };
  assert.equal(probeVersion('claude', executable, {}, { version: '2.1.314' }, cache, spawn), '2.1.314');
  assert.equal(calls, 1);
  assert.equal(cache.size, 1);
  assert.equal(probeVersion('claude', executable, {}, { version: '2.1.314' }, cache, spawn), '2.1.314');
  assert.equal(calls, 1);
});
