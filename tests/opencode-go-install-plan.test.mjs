import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const brokerFiles = ['install.ps1', 'build.ps1', 'Protocol.cs', 'WindowsPipe.cs', 'BrokerState.cs', 'Upstream.cs',
  'OpenCodeGo.cs', 'OpenCodeGoUpstream.cs', 'ProcessJob.cs', 'Program.cs'];
const callerSid = 'S-1-5-21-111111111-222222222-333333333-1001';
const nodeMajor = Number(process.versions.node.split('.')[0]);
const git = findGit();
const canRun = process.platform === 'win32' && nodeMajor >= 22 && git !== null;

function findGit() {
  if (process.platform !== 'win32') return null;
  const where = spawnSync('where.exe', ['git'], { encoding: 'utf8', windowsHide: true });
  if (where.status === 0) {
    const found = where.stdout.split(/\r?\n/).map(line => line.trim()).find(line => path.isAbsolute(line));
    if (found) return found;
  }
  for (const root of [process.env.ProgramW6432, process.env.ProgramFiles]) {
    if (!root) continue;
    const candidate = path.join(root, 'Git', 'cmd', 'git.exe');
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function run(command, args, options = {}) {
  return spawnSync(command, args, { encoding: 'utf8', windowsHide: true, timeout: 30000, ...options });
}

function gitEnvironment() {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[name];
  return env;
}

function gitRun(root, args) {
  const result = run(git, ['-C', root, ...args], { cwd: root, env: gitEnvironment() });
  assert.equal(result.status, 0, result.stderr);
  return result;
}

function makeFixture() {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'dsh-opencode-go-install-'));
  const write = (relative, content) => {
    const filename = path.join(root, relative);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, content, 'utf8');
  };
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'bridges', 'runtime'), { recursive: true });
  fs.copyFileSync(path.join(repo, 'scripts', 'sol-setup.mjs'), path.join(root, 'scripts', 'sol-setup.mjs'));
  fs.copyFileSync(path.join(repo, 'bridges', 'runtime', 'broker.mjs'),
    path.join(root, 'bridges', 'runtime', 'broker.mjs'));
  write('bridges/dsh/core.mjs', 'export function redact(value) { return value; }\n');
  write('bridges/sol/config.mjs', 'export function discardLegacyEnvironment() {}\n');
  write('bridges/sol/responses.mjs', 'export class ResponsesClient { async readiness() { throw new Error("not used"); } }\n');
  write('scripts/manage.mjs', [
    'export function apply() { throw new Error("not used"); }',
    'export function buildPlan() { throw new Error("not used"); }',
    'export function verifyInstallation() { throw new Error("not used"); }',
    ''
  ].join('\n'));
  write('scripts/sol-install.mjs', 'export function solSetupInputs() { throw new Error("not used"); }\n');
  write('scripts/sol-broker-elevated.ps1', '# fixture bootstrap\nparam()\n');
  write('AGENTS.md', '# fixture\n');
  for (const name of brokerFiles) write(`bridges/sol/broker/windows/${name}`, `fixture source for ${name}\n`);

  gitRun(root, ['init', '-q']);
  gitRun(root, ['-c', 'core.autocrlf=false', 'add', '.']);
  gitRun(root, ['-c', 'user.name=DSH Test', '-c', 'user.email=dsh-test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'fixture']);
  const revision = gitRun(root, ['rev-parse', 'HEAD']).stdout.trim();
  const programFiles = path.join(root, 'program-files');
  const transfer = path.join(root, 'transfer');
  fs.mkdirSync(programFiles);
  fs.mkdirSync(transfer);
  return { root, revision, programFiles, transfer, bundlePath: path.join(transfer, 'broker-source.json') };
}

function cleanup(fixture) {
  fs.rmSync(fixture.root, { recursive: true, force: true });
}

function runNode(fixture, args) {
  return run(process.execPath, [path.join(fixture.root, 'scripts', 'sol-setup.mjs'), ...args], {
    cwd: fixture.root,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' }
  });
}

function expectedBundle(fixture) {
  const entries = Object.fromEntries(brokerFiles.map(name => [name,
    fs.readFileSync(path.join(fixture.root, 'bridges', 'sol', 'broker', 'windows', name)).toString('base64')]));
  return Buffer.from(JSON.stringify(entries));
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function powerShellQuote(value) {
  return `'${value.replace(/'/g, "''")}'`;
}

test('opencode-go-install-plan binds the verified commit and stays read-only', { skip: !canRun }, () => {
  const fixture = makeFixture();
  try {
    const result = runNode(fixture, ['opencode-go-install-plan', '--revision', fixture.revision,
      '--git', git, '--program-files', fixture.programFiles]);
    assert.equal(result.status, 0, result.stderr);
    const { status } = JSON.parse(result.stdout);
    assert.equal(status.operation, 'InstallOpenCodeGo');
    assert.equal(status.revision, fixture.revision);
    assert.equal(status.install_root, path.join(fixture.programFiles, 'AiRuleSolBroker'));
    assert.equal(status.source_bundle_sha256, sha256(expectedBundle(fixture)));
    assert.deepEqual(status.source_files, brokerFiles);
    assert.deepEqual(status.changed_files, ['SolBroker.exe', 'policy.json']);
    assert.equal(status.service_registration_changed, true);
    assert.equal(status.credential_accessed, false);
    assert.equal(status.state_accessed, false);
    assert.equal(status.preview_side_effects, false);
    assert.equal(status.existing_broker.install_root_present, false);
    assert.equal(status.existing_broker.executable_present, false);
    assert.equal(status.existing_broker.ready, false);
    assert.equal(status.fresh_install_path, true);
    assert.equal(status.policy.model, 'gpt-6.2-sol');
    assert.equal(status.policy.reasoning_effort, 'max');
    assert.equal(status.policy.requests_per_hour, 100);
    assert.equal(status.policy.sol_terra_luna_api_roles, false);
    assert.equal(status.account_or_key_setup, false);
    assert.equal(status.network_access, false);
    assert.equal(fs.existsSync(fixture.bundlePath), false);
    assert.doesNotMatch(result.stdout, /deploymentPlan|ResponsesClient/);
  } finally {
    cleanup(fixture);
  }
});

test('opencode-go-install-elevation prepares only the exact first-install command', { skip: !canRun }, () => {
  const fixture = makeFixture();
  try {
    const result = runNode(fixture, ['opencode-go-install-elevation', '--revision', fixture.revision,
      '--git', git, '--program-files', fixture.programFiles, '--bundle-path', fixture.bundlePath,
      '--client-sid', callerSid]);
    assert.equal(result.status, 0, result.stderr);
    const bundleBytes = fs.readFileSync(fixture.bundlePath);
    const bundle = JSON.parse(bundleBytes.toString('utf8'));
    assert.deepEqual(Object.keys(bundle).sort(), [...brokerFiles].sort());
    for (const name of brokerFiles) {
      assert.equal(Buffer.from(bundle[name], 'base64').toString('utf8'),
        fs.readFileSync(path.join(fixture.root, 'bridges', 'sol', 'broker', 'windows', name), 'utf8'));
    }

    const encoded = result.stdout.trim();
    assert.match(encoded, /^[A-Za-z0-9+/]+={0,2}$/);
    const command = Buffer.from(encoded, 'base64').toString('utf16le');
    const invocation = command.match(/& \$bootstrap ([^\r\n]+)/)?.[1];
    assert.ok(invocation);
    const expected = [
      `-BundlePath '${fixture.bundlePath}'`,
      `-BundleSha256 '${sha256(bundleBytes)}'`,
      `-ClientSid '${callerSid}'`,
      "-Model 'gpt-6.2-sol'",
      "-ReasoningEffort 'max'",
      '-Install'
    ].join(' ');
    assert.equal(invocation, expected);
    assert.doesNotMatch(invocation, /-SetKey|-ValidateExisting|-ProjectId|-OrganizationId|-RequestsPerHour|-AllowBriefRestart/);
  } finally {
    cleanup(fixture);
  }
});

test('OpenCode Go first install rejects out-of-scope flags, invalid SIDs and unverified revisions', { skip: !canRun }, () => {
  const fixture = makeFixture();
  const base = ['--revision', fixture.revision, '--git', git, '--program-files', fixture.programFiles];
  try {
    const planModel = runNode(fixture, ['opencode-go-install-plan', ...base, '--model', 'gpt-6.2-sol']);
    assert.notEqual(planModel.status, 0);
    assert.match(planModel.stderr, /does not accept --model/);

    const planBundle = runNode(fixture, ['opencode-go-install-plan', ...base, '--bundle-path', fixture.bundlePath]);
    assert.notEqual(planBundle.status, 0);
    assert.match(planBundle.stderr, /does not accept --bundle-path/);

    const elevationProject = runNode(fixture, ['opencode-go-install-elevation', ...base,
      '--bundle-path', fixture.bundlePath, '--client-sid', callerSid, '--project', 'proj_forbidden']);
    assert.notEqual(elevationProject.status, 0);
    assert.match(elevationProject.stderr, /does not accept --project/);

    const elevationBadSid = runNode(fixture, ['opencode-go-install-elevation', ...base,
      '--bundle-path', fixture.bundlePath, '--client-sid', 'S-1-5-21-1-2-3']);
    assert.notEqual(elevationBadSid.status, 0);
    assert.match(elevationBadSid.stderr, /ordinary caller SID/);

    const unknownFlag = runNode(fixture, ['opencode-go-install-plan', ...base, '--api-key', 'forbidden']);
    assert.notEqual(unknownFlag.status, 0);
    assert.match(unknownFlag.stderr, /Unknown option|does not accept/);

    const unverified = runNode(fixture, ['opencode-go-install-plan', '--revision', '0'.repeat(40),
      '--git', git, '--program-files', fixture.programFiles]);
    assert.notEqual(unverified.status, 0);
    assert.match(unverified.stderr, /does not match the reviewed deployment commit|could not read/);
    assert.equal(fs.existsSync(fixture.bundlePath), false);
  } finally {
    cleanup(fixture);
  }
});

test('setup-opencode-go.ps1 exposes only the reviewed switches and uses locked System32 UAC', {
  skip: process.platform !== 'win32'
}, () => {
  const filename = path.join(repo, 'scripts', 'setup-opencode-go.ps1');
  const script = fs.readFileSync(filename, 'utf8');
  const paramBlock = /param\s*\(([\s\S]*?)\)\s*\r?\n/.exec(script)?.[1];
  assert.ok(paramBlock);
  const parameterNames = [...paramBlock.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)/g)]
    .map(match => match[1]).sort();
  assert.deepEqual(parameterNames, ['Apply', 'ExpectedRevision']);
  assert.match(script, /opencode-go-install-plan/);
  assert.match(script, /opencode-go-install-elevation/);
  assert.match(script, /\$clientSid = \$identity\.User\.Value/);
  assert.match(script, /existing_broker\.ready/);
  assert.match(script, /setup-sol\.ps1/);
  assert.match(script, /-EnableOpenCodeGo/);
  assert.match(script, /\[Environment\]::SystemDirectory/);
  assert.match(script, /WindowsPowerShell\\v1\.0\\powershell\.exe/);
  assert.match(script, /-Verb RunAs/);
  assert.match(script, /\[IO\.File\]::Open\(\$bundle, 'Open', 'Read', 'Read'\)/);
  assert.match(script, /\[IO\.File\]::Delete\(\$bundle\)/);
  assert.match(script, /\[IO\.Directory\]::Delete\(\$transfer, \$false\)/);
  assert.doesNotMatch(script, /SetKey|set-key|Read-Host|ValidateExisting|deploymentPlan|ResponsesClient|ProjectId|OrganizationId/);

  const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0',
    'powershell.exe');
  if (!fs.existsSync(powershell)) return;
  const parse = [
    '$tokens = $null',
    '$errors = $null',
    `[void][System.Management.Automation.Language.Parser]::ParseFile(${powerShellQuote(filename)}, [ref]$tokens, [ref]$errors)`,
    'if ($errors.Count -gt 0) { $errors | ForEach-Object { [Console]::Error.WriteLine($_.Message) }; exit 1 }',
    'exit 0'
  ].join('; ');
  const parsed = run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', parse]);
  assert.equal(parsed.status, 0, parsed.stderr);
});
