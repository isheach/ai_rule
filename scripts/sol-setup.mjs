import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { redact } from '../bridges/dsh/core.mjs';
import { openCodeBroker } from '../bridges/runtime/broker.mjs';
import { discardLegacyEnvironment } from '../bridges/sol/config.mjs';
import { ResponsesClient } from '../bridges/sol/responses.mjs';
import { apply, buildPlan, verifyInstallation } from './manage.mjs';
import { solSetupInputs } from './sol-install.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bootstrapPath = 'scripts/sol-broker-elevated.ps1';
const brokerDirectory = 'bridges/sol/broker/windows';
const brokerFiles = ['install.ps1', 'build.ps1', 'Protocol.cs', 'WindowsPipe.cs', 'BrokerState.cs', 'Upstream.cs',
  'OpenCodeGo.cs', 'OpenCodeGoUpstream.cs', 'ProcessJob.cs', 'Program.cs'];
const maxRequestsPerHour = 1000;
const maxBrokerBundleBytes = 320000;
const openCodeGoInstallOperation = 'InstallOpenCodeGo';
const openCodeGoInstallModel = 'gpt-6.2-sol';
const openCodeGoInstallEffort = 'max';
export const NEW_INSTALL_REQUESTS_PER_HOUR = 100;
export const LEGACY_REQUESTS_PER_HOUR = 24;

export function installQuotaPreview() {
  return {
    field: 'requests_per_hour',
    new_protected_install: NEW_INSTALL_REQUESTS_PER_HOUR,
    legacy_missing_field: LEGACY_REQUESTS_PER_HOUR,
    existing_explicit: 'preserved unless an explicitly requested installed-broker quota upgrade succeeds',
    explicit_upgrade: '-EnableTerraApi -RequestsPerHour <1..1000> -Apply'
  };
}

function hash(data) { return createHash('sha256').update(data).digest('hex'); }

function parseRequestsPerHour(value) {
  if (value === undefined) return undefined;
  if (!/^[1-9][0-9]*$/.test(value)) throw Error('The hourly quota must be a positive integer.');
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number > maxRequestsPerHour) {
    throw Error(`The hourly quota must not exceed ${maxRequestsPerHour}.`);
  }
  return number;
}

export function brokerBundle(sources) {
  const bundle = Buffer.from(JSON.stringify(Object.fromEntries(brokerFiles.map(name => [name,
    sources.get(`${brokerDirectory}/${name}`).toString('base64')]))));
  if (bundle.length > maxBrokerBundleBytes) throw Error('The reviewed broker source bundle exceeds its transport limit.');
  return bundle;
}

function printableJson(value, indent) {
  // Windows PowerShell 5.1 may decode native stdout using an OEM code page.
  return JSON.stringify(value, null, indent).replace(/[\u0080-\uffff]/g, letter => `\\u${letter.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function lexicalPath(value) {
  const absolute = path.resolve(value);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

function blobId(data) {
  return createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
}

export function verifyCheckout(expectedRevision, gitExecutable, repository = repo) {
  if (!/^[a-f\d]{40}$/i.test(expectedRevision ?? '') || !path.isAbsolute(gitExecutable ?? '')) {
    throw Error('Supply the reviewed full Git commit SHA and an absolute Git executable path.');
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  function git(...args) {
    const result = spawnSync(gitExecutable, ['--no-replace-objects', '-C', repository, ...args], {
      env, windowsHide: true, timeout: 30000, maxBuffer: 2 * 1024 * 1024
    });
    if (result.error || result.status !== 0) throw Error('Git could not read the reviewed deployment checkout.');
    return result.stdout;
  }
  const revision = expectedRevision.toLowerCase();
  if (git('rev-parse', '--verify', 'HEAD').toString().trim() !== revision
    || lexicalPath(git('rev-parse', '--show-toplevel').toString().trim()) !== lexicalPath(repository)) {
    throw Error('The local checkout does not match the reviewed deployment commit. Use its verified worktree and try again.');
  }
  const records = git('ls-tree', '-rz', '--full-tree', revision, '--', 'AGENTS.md', 'scripts', 'bridges', 'config', 'skills')
    .toString().split('\0').filter(Boolean);
  const required = new Set([bootstrapPath, ...brokerFiles.map(name => `${brokerDirectory}/${name}`)]);
  const sources = new Map();
  for (const record of records) {
    const entry = /^(?:100644|100755) blob ([a-f\d]{40})\t(.+)$/.exec(record);
    if (!entry) throw Error('The reviewed deployment commit must contain regular source files.');
    const [, id, name] = entry;
    const filename = path.join(repository, name);
    const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
    if (!stat?.isFile() || lexicalPath(fs.realpathSync.native(filename)) !== lexicalPath(filename)) {
      throw Error(`The reviewed source file is missing or redirected: ${name}`);
    }
    const source = fs.readFileSync(filename);
    if (blobId(source) !== id && blobId(Buffer.from(source.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')) !== id) {
      throw Error(`The local source differs from the reviewed commit: ${name}`);
    }
    if (required.has(name)) {
      const pinned = git('cat-file', 'blob', id);
      if (blobId(pinned) !== id) throw Error(`The reviewed Git source could not be verified: ${name}`);
      sources.set(name, pinned);
      required.delete(name);
    }
  }
  if (required.size) throw Error('The reviewed commit does not contain the Windows Sol setup and broker sources.');
  return { revision, sources };
}

export async function openCodeGoInstallStatus(programFiles) {
  if (!path.isAbsolute(programFiles ?? '')) {
    throw Error('The target Windows Program Files directory is unavailable.');
  }
  const installRoot = path.join(programFiles, 'AiRuleSolBroker');
  const executable = path.join(installRoot, 'SolBroker.exe');
  const installRootPresent = fs.existsSync(installRoot);
  const executablePresent = fs.existsSync(executable);
  let ready = false;
  if (executablePresent) {
    // This is the same read-only Go-specific local status pipe used by runtime
    // callers. It is independent of the protected Responses readiness path.
    try { ready = (await openCodeBroker(executable).ready()) === true; } catch { ready = false; }
  }
  return {
    install_root: installRoot,
    executable,
    install_root_present: installRootPresent,
    executable_present: executablePresent,
    ready
  };
}

export async function openCodeGoInstallPlan(sources, programFiles, revision) {
  const existing = await openCodeGoInstallStatus(programFiles);
  const bundle = brokerBundle(sources);
  return {
    operation: openCodeGoInstallOperation,
    revision,
    install_root: existing.install_root,
    source_bundle_sha256: hash(bundle),
    source_files: brokerFiles,
    changed_files: ['SolBroker.exe', 'policy.json'],
    service_registration_changed: true,
    credential_accessed: false,
    state_accessed: false,
    preview_side_effects: false,
    existing_broker: {
      install_root_present: existing.install_root_present,
      executable_present: existing.executable_present,
      ready: existing.ready
    },
    fresh_install_path: !existing.install_root_present && !existing.executable_present,
    policy: {
      caller_sid_source: 'ordinary caller SID supplied only to the protected elevation',
      model: openCodeGoInstallModel,
      reasoning_effort: openCodeGoInstallEffort,
      requests_per_hour: NEW_INSTALL_REQUESTS_PER_HOUR,
      sol_terra_luna_api_roles: false,
      account_or_key_setup: false
    },
    account_or_key_setup: false,
    network_access: false
  };
}

function validateOpenCodeGoClientSid(value) {
  if (typeof value !== 'string' || !/^S-1-(?:5-21|12-1)(?:-[0-9]+){4}$/.test(value)) {
    throw Error('The OpenCode Go first-install elevation requires the current ordinary caller SID.');
  }
}

function validateOpenCodeGoBundlePath(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.endsWith(path.sep) || value.endsWith('/') ||
      !/^[A-Za-z]:[\\/]/.test(value) || path.resolve(value).substring(2).includes(':')) {
    throw Error('The OpenCode Go first-install elevation requires an absolute protected local bundle file path.');
  }
  let parent;
  try { parent = fs.statSync(path.dirname(value)); }
  catch { throw Error('The OpenCode Go first-install bundle directory does not exist.'); }
  if (!parent.isDirectory()) throw Error('The OpenCode Go first-install bundle directory is not a directory.');
  if (fs.existsSync(value)) throw Error('The OpenCode Go first-install bundle path already exists.');
}

function deploymentPlan(opts) {
  const home = os.homedir();
  const codexHome = opts['codex-home'] || process.env.CODEX_HOME || path.join(home, '.codex');
  if (!path.isAbsolute(codexHome)) throw Error('The Codex home must be an absolute path. Set -CodexHome to the local profile in use.');
  const tomlPath = path.join(codexHome, 'config.toml');
  const toml = fs.existsSync(tomlPath) ? fs.readFileSync(tomlPath, 'utf8').replace(/^\uFEFF/, '') : '';
  const input = solSetupInputs({ toml, codexHome, explicit: opts.config, workspace: opts.workspace, model: opts.model, effort: opts.effort });
  const plan = buildPlan({ home, codexHome, ...input, dshEntry: opts['dsh-entry'], solReadOnlyByDefault: true });
  const fingerprint = hash(JSON.stringify({
    config: plan.solConfig,
    files: plan.plan.map(({ file, data }) => [file, fs.existsSync(file) ? hash(fs.readFileSync(file)) : null, hash(data)])
  }));
  return { ...plan, fingerprint };
}

export function workbuddySdkStatus(configured, directory = path.join(repo, 'bridges', 'workbuddy')) {
  if (!configured?.projectContract) return null;
  const name = '@tencent-ai/agent-sdk';
  const pinned = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8')).dependencies[name];
  const manifest = path.join(directory, 'node_modules', name, 'package.json');
  try {
    if (JSON.parse(fs.readFileSync(manifest, 'utf8')).version === pinned) return { installed: true };
  } catch { /* Report the missing or invalid package without loading it. */ }
  return { installed: false, directory };
}

function quotePowerShell(value) { return `'${value.replaceAll("'", "''")}'`; }

export function prepareElevation(sources, options) {
  if (options.requestsPerHour !== undefined
    && (!Number.isInteger(options.requestsPerHour) || options.requestsPerHour < 1 || options.requestsPerHour > maxRequestsPerHour)) {
    throw Error(`The hourly quota must be an integer from 1 to ${maxRequestsPerHour}.`);
  }
  const bundle = brokerBundle(sources);
  let args;
  let switches;
  const upgrades = [options.enableTerraApi, options.enableLunaApi, options.enableOpenCodeGo].filter(Boolean).length;
  if (upgrades > 1) throw Error('Enable one broker role per upgrade.');
  if (options.openCodeRoute !== undefined && (!options.enableOpenCodeGo || !['physical','system'].includes(options.openCodeRoute))) {
    throw Error('Invalid OpenCode route or action.');
  }
  if (options.enableOpenCodeGo) {
    if (options.action || options.setKey || options.requestsPerHour !== undefined) throw Error('OpenCode Go broker support is a separate elevation action and does not change quotas.');
    args = { BundlePath: options.bundlePath, BundleSha256: hash(bundle) };
    const route = options.openCodeRoute ? ' -OpenCodeRoute ' + options.openCodeRoute : '';
    switches = `-EnableOpenCodeGo${route}${options.allowBriefRestart === true ? ' -AllowBriefRestart' : ''}`;
  } else if (options.enableTerraApi || options.enableLunaApi) {
    if (options.action || options.setKey) throw Error('An API role upgrade is a separate elevation action.');
    args = { BundlePath: options.bundlePath, BundleSha256: hash(bundle) };
    const enable = options.enableLunaApi ? '-EnableLunaApi' : '-EnableTerraApi';
    const quota = options.requestsPerHour === undefined ? '' : ` -RequestsPerHour ${options.requestsPerHour}`;
    switches = `${enable}${quota}${options.allowBriefRestart === true ? ' -AllowBriefRestart' : ''}`;
  } else {
    if (options.allowBriefRestart) throw Error('-AllowBriefRestart is accepted only for the reviewed API role elevation or OpenCode Go broker upgrade.');
    if (options.requestsPerHour !== undefined) throw Error('-RequestsPerHour is accepted only for the reviewed installed-broker quota elevation.');
    args = { BundlePath: options.bundlePath, BundleSha256: hash(bundle), ClientSid: options.clientSid,
      Model: options.model, ReasoningEffort: options.effort };
    if (options.project) args.ProjectId = options.project;
    if (options.organization) args.OrganizationId = options.organization;
    const setKey = options.action === 'Enroll' || options.setKey === true;
    switches = [options.action === 'Install' ? '-Install' : '', setKey ? '-SetKey' : '',
      options.action === 'Enroll' ? '-ValidateExisting' : ''].filter(Boolean).join(' ');
  }
  const values = Object.entries(args).map(([name, value]) => `-${name} ${quotePowerShell(value)}`).join(' ');
  // Keep the reviewed bootstrap inside the elevation command with room for Windows paths and CRLF checkouts.
  const script = gzipSync(sources.get(bootstrapPath)).toString('base64');
  const invocation = `${values} ${switches}`.trim();
  const command = `try {
    $bytes = [Convert]::FromBase64String('${script}')
    $stream = [IO.MemoryStream]::new($bytes, $false)
    $gzip = [IO.Compression.GZipStream]::new($stream, [IO.Compression.CompressionMode]::Decompress)
    $reader = [IO.StreamReader]::new($gzip)
    try { $bootstrap = [ScriptBlock]::Create($reader.ReadToEnd()) }
    finally { $reader.Dispose() }
    & $bootstrap ${invocation}
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    if ([Environment]::UserInteractive -and -not [Console]::IsInputRedirected -and -not [Console]::IsOutputRedirected -and
        [Environment]::GetCommandLineArgs() -notcontains '-NonInteractive') {
        [Console]::WriteLine('Press a key to close this window.')
        try { $null = [Console]::ReadKey($true) } catch {}
    }
    exit 1
}`;
  const encodedCommand = Buffer.from(command, 'utf16le').toString('base64');
  if (encodedCommand.length > 30000) throw Error('The reviewed Windows elevation command exceeds its size limit.');
  return { bundle, encodedCommand, invocation };
}

const options = {
  ...Object.fromEntries(['revision', 'git', 'codex-home', 'config', 'workspace', 'model', 'effort', 'dsh-entry',
    'fingerprint', 'bundle-path', 'client-sid', 'project', 'organization', 'action', 'program-files', 'requests-per-hour']
    .map(name => [name, { type: 'string' }])),
  'allow-brief-restart': { type: 'boolean' },
  'opencode-route': { type: 'string' }
};

async function main(args) {
  if (process.platform !== 'win32') {
    throw Error(`This command is running on ${process.platform} (${process.arch}). Run the setup in PowerShell on the target Windows computer.`);
  }
  if (Number(process.versions.node.split('.')[0]) < 22) throw Error('Windows Sol setup requires Node.js 22 or later.');
  const { values: opts, positionals: [mode, ...extra] } = parseArgs({ args, options, allowPositionals: true });
  const install = /^opencode-go-install-(plan|elevation)$/.exec(mode ?? '');
  const upgrade = /^(terra|luna|opencode-go)-(plan|elevation)$/.exec(mode ?? '');
  const openCodeRoute = opts['opencode-route'];
  if (openCodeRoute !== undefined && (upgrade?.[1] !== 'opencode-go' || !['physical', 'system'].includes(openCodeRoute))) {
    throw Error('Invalid OpenCode route or action.');
  }
  if (extra.length) {
    throw Error(install ? 'The OpenCode Go first-install mode does not accept positional arguments.'
      : 'Use the reviewed scripts/setup-sol.ps1 entry point.');
  }
  if (!install && !upgrade && !['plan', 'elevation', 'apply'].includes(mode)) {
    throw Error('Use the reviewed scripts/setup-sol.ps1 entry point.');
  }
  if (install) {
    // Public first-install path. It deliberately never builds the normal deployment
    // plan, checks Responses readiness, accepts a key/project/organization, or touches
    // Codex and WorkBuddy configuration.
    const action = install[1];
    const allowed = new Set(action === 'plan'
      ? ['revision', 'git', 'program-files']
      : ['revision', 'git', 'program-files', 'bundle-path', 'client-sid']);
    for (const name of Object.keys(opts)) {
      if (!allowed.has(name)) throw Error(`The OpenCode Go first-install ${action} does not accept --${name}.`);
    }
    for (const name of ['revision', 'git', 'program-files']) {
      if (!opts[name]) throw Error(`The OpenCode Go first-install ${action} requires --${name}.`);
    }
    if (!/^[a-f\d]{40}$/i.test(opts.revision)) {
      throw Error('The OpenCode Go first install requires the reviewed full Git commit SHA.');
    }
    if (!path.isAbsolute(opts['program-files'])) throw Error('The target Windows Program Files directory is unavailable.');
    if (action === 'plan') {
      const { revision, sources } = verifyCheckout(opts.revision, opts.git);
      console.log(printableJson({ status: await openCodeGoInstallPlan(sources, opts['program-files'], revision) }, 2));
      return;
    }
    if (!opts['bundle-path'] || !opts['client-sid']) {
      throw Error('The OpenCode Go first-install elevation requires --bundle-path and --client-sid.');
    }
    validateOpenCodeGoClientSid(opts['client-sid']);
    validateOpenCodeGoBundlePath(opts['bundle-path']);
    const { sources } = verifyCheckout(opts.revision, opts.git);
    const { bundle, encodedCommand } = prepareElevation(sources, {
      action: 'Install',
      setKey: false,
      model: 'gpt-6.2-sol',
      effort: 'max',
      clientSid: opts['client-sid'],
      bundlePath: opts['bundle-path']
    });
    fs.writeFileSync(opts['bundle-path'], bundle, { flag: 'wx' });
    console.log(encodedCommand);
    return;
  }
  if (opts['allow-brief-restart'] === true && upgrade?.[2] !== 'elevation') {
    throw Error('-AllowBriefRestart is accepted only for the reviewed API role elevation or OpenCode Go broker upgrade elevation.');
  }
  const requestsPerHour = parseRequestsPerHour(opts['requests-per-hour']);
  if (requestsPerHour !== undefined && (!upgrade || upgrade[1] === 'opencode-go')) {
    throw Error('-RequestsPerHour is accepted only with a reviewed Terra or Luna API role upgrade.');
  }
  if (upgrade) {
    const [, role, action] = upgrade;
    const opencodeGo = role === 'opencode-go';
    const operation = opencodeGo ? 'EnableOpenCodeGo' : role === 'luna' ? 'EnableLunaApi' : 'EnableTerraApi';
    for (const name of ['codex-home', 'config', 'workspace', 'model', 'effort', 'dsh-entry', 'fingerprint',
      'client-sid', 'project', 'organization', 'action']) {
      if (opts[name] !== undefined) throw Error(`The broker upgrade does not accept --${name}.`);
    }
    if (!path.isAbsolute(opts['program-files'] ?? '')) throw Error('The target Windows Program Files directory is unavailable.');
    if (action === 'plan' && opts['bundle-path'] !== undefined) throw Error('The broker upgrade preview does not write a source bundle.');
    if (action === 'elevation' && !path.isAbsolute(opts['bundle-path'] ?? '')) {
      throw Error('The broker upgrade elevation requires an absolute protected transfer path.');
    }
    const { revision, sources } = verifyCheckout(opts.revision, opts.git);
    if (action === 'plan') {
      const bundle = brokerBundle(sources);
      console.log(printableJson({ status: {
        operation, revision, install_root: path.join(opts['program-files'], 'AiRuleSolBroker'),
        ...(opencodeGo ? { opencode_route:openCodeRoute ?? 'preserve' } : {}),
        source_bundle_sha256: hash(bundle), source_files: brokerFiles,
        changed_files: opencodeGo ? ['SolBroker.exe'] : ['SolBroker.exe', 'policy.json'], service_registration_changed: false,
        credential_accessed: false, state_accessed: false, preview_side_effects: false,
        brief_restart: { supported: true, consent_switch: '-AllowBriefRestart', accepted_only_with: `-${operation} -Apply`,
          default: 'refuse-running-service', no_atomic_drain: true, maintenance_window_required: true },
        quota: opencodeGo ? { changed: false, preserves: 'all existing broker policy and quotas' } : {
          requested: requestsPerHour ?? null,
          ...installQuotaPreview(), maximum: maxRequestsPerHour, increases_only: true
        },
        preserves: opencodeGo ? ['policy.json bytes', 'caller_sid', 'model', 'reasoning_effort', 'project', 'organization',
          'allow_terra_api', 'allow_luna_api', 'requests_per_hour', 'state', 'credential.dpapi', 'rolling quota records', 'audit files']
          : ['caller_sid', 'model', 'reasoning_effort', 'project', 'organization',
            role === 'luna' ? 'allow_terra_api' : 'allow_luna_api'],
        adds: opencodeGo ? { provisioning_pipe: 'configured caller SID only', runtime_pipe: 'configured caller SID only',
          credential_storage: 'service SID DPAPI immutable versions', model: 'deepseek-v4.1-flash', protocol: 'openai-chat-completions' }
          : { [`allow_${role}_api`]: true, ...(requestsPerHour === undefined ? {} : { requests_per_hour: requestsPerHour }) }
      } }, 2));
      return;
    }
    const { bundle, encodedCommand } = prepareElevation(sources, {
      bundlePath: opts['bundle-path'], enableTerraApi: role === 'terra', enableLunaApi: role === 'luna',
      enableOpenCodeGo: opencodeGo, requestsPerHour, openCodeRoute,
      allowBriefRestart: opts['allow-brief-restart'] === true
    });
    fs.writeFileSync(opts['bundle-path'], bundle, { flag: 'wx' });
    console.log(encodedCommand);
    return;
  }
  const { revision, sources } = verifyCheckout(opts.revision, opts.git);
  const plan = deploymentPlan(opts);
  const { openai, workspaceRoot, pool, workbuddy } = plan.solConfig;
  const workbuddySdk = workbuddySdkStatus(workbuddy);
  if (mode !== 'plan' && opts.fingerprint !== plan.fingerprint) {
    throw Error('The local installation plan changed. Run setup again to review the current files and policy.');
  }
  if (mode !== 'plan' && workbuddySdk?.installed === false) throw Error('Install the pinned WorkBuddy SDK in the reviewed worktree and run setup again.');
  if (mode === 'elevation') {
    if (!['Install', 'Enroll'].includes(opts.action) || !path.isAbsolute(opts['bundle-path'] ?? '')) throw Error('Invalid elevation request.');
    const { bundle, encodedCommand } = prepareElevation(sources, {
      bundlePath: opts['bundle-path'], clientSid: opts['client-sid'], model: openai.model, effort: openai.reasoning_effort,
      project: opts.project, organization: opts.organization, action: opts.action, setKey: true
    });
    fs.writeFileSync(opts['bundle-path'], bundle, { flag: 'wx' });
    console.log(encodedCommand);
    return;
  }

  if (!path.isAbsolute(opts['program-files'] ?? '')) throw Error('The target Windows Program Files directory is unavailable.');
  process.env.ProgramFiles = opts['program-files'];
  delete process.env.ProgramW6432;
  discardLegacyEnvironment(plan.solConfig);
  const broker = await new ResponsesClient({ config: plan.solConfig }).readiness();
  const result = {
    revision, node: process.versions.node, codex_home: plan.codexHome, coordinator_config: plan.solCoordinatorConfig,
    workspace_root: workspaceRoot, pool_allow_write: pool.allow_write, model: openai.model, reasoning_effort: openai.reasoning_effort,
    workbuddy_configured: Boolean(workbuddy), workbuddy_sdk: workbuddySdk, broker, broker_quota: installQuotaPreview(),
    live_model_call_performed: false
  };
  if (mode === 'plan') {
    console.log(printableJson({ status: result, fingerprint: plan.fingerprint }));
    return;
  }
  if (!broker.ready) throw Error(`Local Sol broker status is ${broker.code}. Registration was not changed.`);
  apply(plan.plan, plan.codexHome, plan.skillDirectory);
  const checked = verifyInstallation({ codexHome: plan.codexHome });
  if (!checked.rules_current || checked.sol_coordinator.structure_valid !== true) {
    throw Error('The applied rules or Sol MCP registration did not pass structural verification.');
  }
  console.log(printableJson({ ...result, rules_current: checked.rules_current, sol_coordinator: checked.sol_coordinator }, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(process.argv.slice(2)); }
  catch (error) { console.error(redact(error.message)); process.exitCode = 1; }
}
