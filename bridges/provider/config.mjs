import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dispatchPath, PATH_PROPERTIES } from '../dispatch/path.mjs';
import { textReplyOnly } from '../execution-permissions.mjs';
export { textReplyOnly };
import { redact } from '../dsh/core.mjs';
import { canonicalDirectoryWithin, DENY_READ, isInside, normalizeTaskAuthorization, pathKey } from '../hy4/policy.mjs';
import { DSH_TIMEOUT_MS } from '../task-lifecycle.mjs';
import { antigravityEnvironment, googleProxy, isAntigravityProxy } from './antigravity-network.mjs';

const executables = Object.freeze({ gemini: 'agy', claude: 'claude', 'antigravity-claude': 'agy' });
export const usesAntigravity = backend => executables[backend] === 'agy';
// The managed text worker passes --model to AGY. Its installation list also
// serves image registration and diagnostics, not live account availability.
export const forwardsTextModel = (backend, config) => usesAntigravity(backend) && config?.strictTextOnly === true;
const providerKeys = ['nativeTools', 'enabled', 'executable', 'model', 'version', 'capabilities'];
const antigravityKeys = ['followWindowsVpn', 'proxy', 'models', 'requireUsageConsent', 'strictTextOnly'];
const capabilityKeys = ['readOnly', 'workspaceWrite', 'commands'];
const taskKeys = ['backend', 'prompt', 'cwd', 'idempotencyKey', 'timeoutMs', 'permissionMode', 'capability',
  'writes', 'writeScopes', 'commands', 'sessionId', 'newSession', 'authorizationNote', 'model', 'parentIdempotencyKey', 'dispatchPath', 'acceptAntigravityUsage'];
const systemEnv = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
  'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']);
const versions = /^(\d{1,3})\.(\d{1,4})\.(\d{1,5})$/;
const versionToken = /\b\d{1,3}\.\d{1,4}\.\d{1,5}\b/;
// AGY must declare its version, rather than merely printing a number in a warning or on stderr.
const antigravityDeclaration = /^(?:(\d{1,3}\.\d{1,4}\.\d{1,5})|(?:agy|antigravity[\s-]+cli)(?:\s+version)?\s*:?\s*v?(\d{1,3}\.\d{1,4}\.\d{1,5}))$/i;
const minimum = { gemini: '1.5.14', claude: '2.1.314', 'antigravity-claude': '1.5.14' };
const geminiDefault = 'gemini-3.6-flash-medium';
const geminiTools = Object.freeze({
  'text-only': ['ask_question'],
  'workspace-read': ['read_file', 'list_dir', 'grep_search'],
  'workspace-write': ['read_file', 'list_dir', 'grep_search', 'write_file', 'edit_file']
});
const geminiAgents = Object.freeze({ 'text-only': 'ai-rule-worker-text', 'workspace-read': 'ai-rule-worker-read', 'workspace-write': 'ai-rule-worker-write' });
const readTools = ['Read', 'Glob', 'Grep'];
const claudeTools = Object.freeze({ 'text-only': [], 'workspace-read': readTools, 'workspace-write': [...readTools, 'Edit', 'Write'] });
const fileDenyRules = [...DENY_READ, ...DENY_READ.map(rule => rule.replace(/^Read/, 'Edit'))];
const claudeScopeHook = fileURLToPath(new URL('./claude-scope-hook.mjs', import.meta.url));
// These signed AGY versions report this built-in registry even with strict tool denial active.
const strictAntigravityRegistries = Object.freeze({
  '1.5.21': '87c25834bedc27f810079b457e6425c7b4c54e3fc0bacd74ccead610fd82c997',
  '1.5.25': '87c25834bedc27f810079b457e6425c7b4c54e3fc0bacd74ccead610fd82c997'
});
const strictAntigravitySettings = JSON.stringify({ toolPermission: 'strict', allowNonWorkspaceAccess: false, modelProvider: '',
  permissions: { allow: [], ask: [], deny: ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'] } });

export const SAFE_PROVIDER_KEY = /^[A-Za-z0-9_.:-]{1,100}$/;
export const PROVIDER_SESSION_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function providerError(code, message, admissionState = 'not_accepted') {
  return Object.assign(new Error(message), { code, admission_state: admissionState });
}

const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const validFields = (value, keys) => isObject(value) && Object.keys(value).every(key => keys.includes(key));
const safeString = (value, pattern) => typeof value === 'string' && pattern.test(value) && redact(value) === value;
const validModel = (backend, value) => safeString(value, /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/)
  && (backend !== 'gemini' || /^gemini-[A-Za-z0-9]/.test(value))
  && (backend !== 'antigravity-claude' || /^claude-[A-Za-z0-9]/.test(value));
const basename = backend => executables[backend] + (process.platform === 'win32' ? '.exe' : '');

export function validateProviderConfig(providers = {}) {
  if (!validFields(providers, Object.keys(executables))) throw Error('providers must contain only gemini, claude or antigravity-claude entries.');
  return Object.freeze(Object.fromEntries(Object.entries(providers).map(([backend, value]) => {
    const invalid = message => { throw Error(`Invalid providers.${backend}: ${message}`); };
    if (!validFields(value, usesAntigravity(backend) ? [...providerKeys, ...antigravityKeys] : providerKeys)) invalid('use only enabled, executable, model, version and capabilities, with AGY-specific settings on Antigravity routes.');
    if (value.nativeTools !== undefined && typeof value.nativeTools!=='boolean') invalid('nativeTools must be boolean.');
    if (value.enabled !== undefined && typeof value.enabled !== 'boolean') invalid('enabled must be boolean.');
    if (value.executable !== undefined && (typeof value.executable !== 'string' || !path.isAbsolute(value.executable)
      || /[\x00-\x1f]/.test(value.executable) || path.basename(value.executable).toLowerCase() !== basename(backend))) {
      invalid(`executable must be the absolute path of the native ${basename(backend)} program.`);
    }
    if (value.model !== undefined && !validModel(backend, value.model)) invalid('model must be a non-secret provider model slug.');
    if (value.followWindowsVpn !== undefined && (typeof value.followWindowsVpn!=='boolean' || (value.followWindowsVpn && value.proxy!==undefined)))
      invalid('Select either Windows VPN routing or a fixed proxy.');
    if (value.proxy !== undefined && !isAntigravityProxy(value.proxy)) invalid('proxy must be an approved loopback HTTP proxy.');
    if (value.requireUsageConsent !== undefined && typeof value.requireUsageConsent !== 'boolean') invalid('requireUsageConsent must be boolean.');
    if (value.strictTextOnly !== undefined && typeof value.strictTextOnly !== 'boolean') invalid('strictTextOnly must be boolean.');
    if (value.models !== undefined && (!Array.isArray(value.models) || value.models.length < 1 || value.models.length > 32
      || new Set(value.models).size !== value.models.length || value.models.some(model => !validModel(backend, model))
      || (value.model !== undefined && !value.models.includes(value.model)))) invalid('models must list distinct allowed CLI model slugs containing the configured default.');
    if (backend === 'antigravity-claude' && value.enabled !== false && value.models === undefined) invalid('configure the allowed models from the official Antigravity CLI catalog.');
    if (value.version !== undefined && !safeString(value.version, versions)) invalid('version must be an exact numeric CLI version.');
    const capabilities = value.capabilities ?? {};
    if (!validFields(capabilities, capabilityKeys) || Object.values(capabilities).some(capability => typeof capability !== 'boolean')) {
      invalid('capabilities accepts boolean readOnly, workspaceWrite and commands.');
    }
    if (capabilities.commands && (backend !== 'claude' || capabilities.workspaceWrite !== true)) invalid('commands requires the Claude workspaceWrite capability.');
    if (value.strictTextOnly && (capabilities.readOnly !== false || capabilities.workspaceWrite === true || !strictAntigravityRegistries[value.version])) {
      invalid('strictTextOnly requires a verified AGY version and both workspace capabilities disabled.');
    }
    return [backend, Object.freeze({ ...value, ...(value.models ? { models: Object.freeze([...value.models]) } : {}), enabled: value.enabled !== false,
      capabilities: Object.freeze({ readOnly: capabilities.readOnly !== false, workspaceWrite: capabilities.workspaceWrite === true,
        commands: capabilities.commands === true }) })];
  })));
}

// Resolve defaults from the selected worker and the verified caller. Explicit
// writes must reach capability checking even if this worker is text-only.
export function providerPermissions(input, config, allowWrite, previousMode) {
  if (input.permissionMode === 'workspace-write' && textReplyOnly(input)) {
    return { permissionMode: 'read-only', capability: 'text-only' };
  }
  const explicit = input.capability !== undefined && input.capability !== 'default';
  const writeIntent = input.capability === 'workspace-write' ||
    ['writes', 'writeScopes', 'commands'].some(key => Array.isArray(input[key]) && input[key].length > 0);
  const textOnly = !config?.nativeTools && (config?.strictTextOnly || input.backend === 'antigravity-claude');
  const inherited = !explicit && !textOnly && allowWrite && (config?.capabilities?.workspaceWrite || (usesAntigravity(input.backend) && config?.nativeTools));
  const permissionMode = input.permissionMode ?? (writeIntent ? 'workspace-write' : previousMode ?? (inherited ? 'workspace-write' : 'read-only'));
  const capability = explicit ? input.capability : permissionMode === 'workspace-write' ? 'workspace-write'
    : textOnly ? 'text-only' : 'workspace-read';
  return { permissionMode, capability };
}

export function normalizeProviderTask(input, workspaceRoot) {
  const invalid = message => { throw providerError('PROVIDER_INVALID_PARAMS', message); };
  if (!validFields(input, taskKeys)) invalid('Provider task arguments have an unknown field or are not an object.');
  if (!Object.hasOwn(executables, input.backend)) invalid('The provider must be gemini, claude or antigravity-claude.');
  if (typeof input.prompt !== 'string' || !input.prompt.trim() || Buffer.byteLength(input.prompt) > 60000 || input.prompt.includes('\0')) {
    invalid('prompt must contain 1..60000 UTF-8 bytes without NUL.');
  }
  if (!safeString(input.idempotencyKey, SAFE_PROVIDER_KEY)) invalid('Use a non-secret idempotencyKey of 1..100 safe ASCII characters.');
  const timeoutMs = input.timeoutMs ?? DSH_TIMEOUT_MS.default;
  if (!Number.isInteger(timeoutMs) || timeoutMs < DSH_TIMEOUT_MS.minimum || timeoutMs > DSH_TIMEOUT_MS.maximum) {
    invalid(`timeoutMs must be ${DSH_TIMEOUT_MS.minimum}..${DSH_TIMEOUT_MS.maximum}.`);
  }
  const permissionMode = input.permissionMode ?? 'read-only';
  const suppliedCapability = input.capability ?? 'default';
  if (!['read-only', 'workspace-write'].includes(permissionMode)
    || !['default', 'text-only', 'workspace-read', 'workspace-write'].includes(suppliedCapability)) invalid('Invalid provider permissionMode or capability.');
  const capability = suppliedCapability === 'default' ? (permissionMode === 'workspace-write' ? 'workspace-write' : 'workspace-read') : suppliedCapability;
  if ((capability === 'workspace-write') !== (permissionMode === 'workspace-write')) invalid('The provider task capability and permissionMode do not match.');
  if (input.sessionId !== undefined && !safeString(input.sessionId, PROVIDER_SESSION_ID)) invalid('Use an exact provider session UUID from a prior receipt.');
  if (input.newSession !== undefined && typeof input.newSession !== 'boolean') invalid('newSession must be a boolean.');
  if (input.newSession === true && input.sessionId !== undefined) invalid('A new provider session cannot specify a prior session ID.');
  if (input.model !== undefined && !validModel(input.backend, input.model)) invalid('Invalid provider model slug.');
  if (input.acceptAntigravityUsage !== undefined && (!usesAntigravity(input.backend) || typeof input.acceptAntigravityUsage !== 'boolean')) invalid('acceptAntigravityUsage must be a boolean on an Antigravity route.');
  if (input.authorizationNote !== undefined && (typeof input.authorizationNote !== 'string' || input.authorizationNote.length > 2000)) {
    invalid('authorizationNote must be a string of at most 2000 characters.');
  }
  if (input.parentIdempotencyKey !== undefined && !safeString(input.parentIdempotencyKey, SAFE_PROVIDER_KEY)) invalid('Invalid parentIdempotencyKey.');
  let choice;
  if (input.dispatchPath !== undefined) {
    if (!validFields(input.dispatchPath, Object.keys(PATH_PROPERTIES))) invalid('Invalid dispatchPath.');
    choice = dispatchPath(input.dispatchPath);
  }
  let cwd;
  try { cwd = canonicalDirectoryWithin(workspaceRoot, input.cwd, 'cwd'); }
  catch (error) { invalid(error.message); }
  let scope;
  try { scope = normalizeTaskAuthorization({ ...input, cwd, permissionMode, capability }); }
  catch (error) { invalid(error.message); }
  for (const key of ['writes', 'writeScopes', 'commands']) {
    if (scope[key].length && usesAntigravity(input.backend)) {
      throw providerError('PROVIDER_SCOPE_UNSUPPORTED', `The Antigravity worker cannot enforce per-task ${key} with headless settings.`);
    }
  }
  if (scope.commands.some(command => redact(command) !== command || /[\x24%~^*?\[\]]/.test(command))) {
    invalid('Commands must be literal and contain no environment expansion, globs or credentials.');
  }
  return { ...input, ...scope, dispatchPath: choice, cwd, timeoutMs, permissionMode, capability };
}

function childEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => systemEnv.has(name.toUpperCase())));
}

function resolveExecutable(backend, config, workspaceRoot) {
  const directories = (process.env.PATH ?? process.env.Path ?? '').split(path.delimiter).filter(dir => path.isAbsolute(dir));
  for (const candidate of config.executable ? [config.executable] : directories.map(dir => path.join(dir, basename(backend)))) {
    try {
      const executable = fs.realpathSync.native(candidate);
      if (!fs.statSync(executable).isFile() || (process.platform === 'win32' && path.extname(executable).toLowerCase() !== '.exe')) continue;
      // Neither a PATH entry nor a task-controlled working tree may replace the trusted launcher.
      if (!config.executable && isInside(workspaceRoot, executable)) continue;
      fs.accessSync(executable, fs.constants.X_OK);
      return executable;
    } catch { /* try the remaining absolute PATH entries */ }
  }
  throw providerError('PROVIDER_CLI_UNAVAILABLE', `The native ${basename(backend)} executable is unavailable.`);
}

function meetsVersion(version, atLeast) {
  const [major, minor, patch] = version.split('.').map(Number);
  const [minMajor, minMinor, minPatch] = atLeast.split('.').map(Number);
  return major > minMajor || (major === minMajor && (minor > minMinor || (minor === minMinor && patch >= minPatch)));
}

function declaredAntigravityVersion(stdout) {
  const declarations = String(stdout ?? '').replace(/\r\n?/g, '\n').split('\n')
    .map(line => line.trim()).filter(Boolean)
    .map(line => line.match(antigravityDeclaration)).filter(Boolean)
    .map(match => match[1] ?? match[2]);
  return declarations.length === 1 ? declarations[0] : undefined;
}

function executableIdentity(executable) {
  try {
    const pathname = fs.realpathSync.native(executable);
    const info = fs.statSync(pathname, { bigint: true });
    return { path: pathname, signature: [info.dev, info.ino, info.mode, info.nlink, info.size, info.mtimeNs,
      info.ctimeNs, info.birthtimeNs].join(':') };
  } catch {
    throw providerError('PROVIDER_CLI_UNAVAILABLE', 'The installed provider CLI identity could not be read.');
  }
}

function acceptedVersion(backend, version, configuration) {
  return typeof version === 'string' && versions.test(version) && meetsVersion(version, minimum[backend])
    && (!configuration.version || configuration.version === version);
}

export function probeVersion(backend, executable, env, configuration, cache, spawn = spawnSync) {
  const before = executableIdentity(executable);
  const key = `${backend}:${before.path}:${before.signature}`;
  let version = cache.get(key);
  if (version !== undefined && !acceptedVersion(backend, version, configuration)) {
    // A cached non-matching number must not suppress a fresh, legitimate probe.
    cache.delete(key);
    version = undefined;
  }
  if (version === undefined) {
    const probe = spawn(executable, ['--version'], { cwd: path.dirname(executable), env, shell: false,
      windowsHide: true, encoding: 'utf8', timeout: 3000, maxBuffer: 8192, stdio: ['ignore', 'pipe', 'pipe'] });
    version = usesAntigravity(backend)
      ? declaredAntigravityVersion(probe.stdout)
      : `${probe.stdout ?? ''}\n${probe.stderr ?? ''}`.match(versionToken)?.[0];
    if (probe.status !== 0 || !version) throw providerError('PROVIDER_CLI_UNAVAILABLE', 'The installed provider CLI did not confirm its native version.');
    const after = executableIdentity(executable);
    if (after.path !== before.path || after.signature !== before.signature) {
      throw providerError('PROVIDER_CLI_UNAVAILABLE', 'The installed provider CLI changed while it was confirming its native version.');
    }
    if (!acceptedVersion(backend, version, configuration)) {
      throw providerError('PROVIDER_CLI_VERSION_MISMATCH', `Installed ${basename(backend)} version ${version} does not match the required CLI version ${configuration.version ?? `>=${minimum[backend]}`}.`);
    }
    cache.set(key, version);
  }
  return version;
}

function optionalFile(filename, limit) {
  try {
    const info = fs.lstatSync(filename);
    if (!info.isFile() || info.size > limit) throw Error('Unsupported local file');
    return fs.readFileSync(filename, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw providerError('PROVIDER_PROFILE_UNVERIFIED', 'The native provider configuration cannot be checked as a bounded regular file.');
  }
}

function optionalSettings(filename, emptyIsAbsent = false) {
  const source = optionalFile(filename, 262144);
  if (source === undefined || (emptyIsAbsent && source === '')) return {};
  try {
    const value = JSON.parse(source);
    if (isObject(value)) return value;
  } catch { /* report only the configuration category */ }
  throw providerError('PROVIDER_PROFILE_UNVERIFIED', 'The Antigravity configuration is not valid JSON.');
}

function discoveryDirectories(cwd, home) {
  const directories = [path.join(home, '.gemini', 'config')];
  for (let project = cwd; ; project = path.dirname(project)) {
    for (const name of ['.agents', '.agent', '_agents', '_agent']) directories.push(path.join(project, name));
    if (path.dirname(project) === project || fs.existsSync(path.join(project, '.git'))) return directories;
  }
}

export function verifyAntigravityCustomizations(cwd) {
  const directories = discoveryDirectories(cwd, os.homedir());
  for (const directory of directories) {
    const hooks = optionalSettings(path.join(directory, 'hooks.json'));
    const servers = optionalSettings(path.join(directory, 'mcp_config.json'), true).mcpServers;
    if (Object.values(hooks).some(hook => hook?.enabled !== false)
      || (servers && (!isObject(servers) || Object.values(servers).some(server => server?.disabled !== true)))) {
      throw providerError('PROVIDER_PROFILE_UNVERIFIED', 'The Antigravity worker requires a local profile without active hooks or MCP servers.');
    }
  }
  return directories;
}

function verifyGeminiProfile(agent, cwd) {
  const expected = fs.readFileSync(new URL(`./antigravity/${agent}.md`, import.meta.url), 'utf8').replace(/\r\n/g, '\n').trim();
  let found = false;
  for (const directory of verifyAntigravityCustomizations(cwd)) {
    for (const profile of [path.join(directory, 'agents', `${agent}.md`), path.join(directory, 'agents', agent, 'agent.md')]) {
      const installed = optionalFile(profile, 16384);
      if (installed === undefined) continue;
      if (installed !== expected) throw providerError('PROVIDER_PROFILE_UNVERIFIED', `The installed Antigravity agent ${agent} differs from the shipped worker profile.`);
      found = true;
    }
  }
  if (!found) throw providerError('PROVIDER_PROFILE_UNVERIFIED', `Install the shipped Antigravity worker profile ${agent}.md in an official agent discovery directory.`);
  const settings = optionalSettings(path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json'));
  if (settings.allowNonWorkspaceAccess === true || settings.toolPermission === 'always-proceed'
    || settings.permissions?.allow?.some?.(rule => typeof rule !== 'string' || /^(?:read_file|write_file)\s*\(/i.test(rule.trim()))) {
    throw providerError('PROVIDER_PROFILE_UNVERIFIED', 'The Antigravity worker cannot use a local setting that independently grants file access or bypasses review.');
  }
  return settings;
}

function defaultWindowsAntigravityLogin(settings, env) {
  if (process.platform !== 'win32' || Object.keys(settings).some(key =>
    /^(?:modelProvider|auth|account|login|creden|gcp|adc|geminiApi|googleApi|oauth|profile)/i.test(key))) return false;
  return !Object.keys(env).some(key => /^(?:XDG_(?:CONFIG|DATA|STATE)_HOME|GEMINI_API_KEY|GOOGLE_API_KEY|AGY_ADC_AUTH)$/i.test(key)
    && Boolean(env[key]));
}

export function confirmDefaultAntigravityTextProfile(directory, env) {
  return defaultWindowsAntigravityLogin(verifyGeminiProfile(geminiAgents['text-only'], directory), env);
}

function providerProcess(backend, config, workspaceRoot) {
  const executable = resolveExecutable(backend, config, workspaceRoot);
  const env = childEnvironment();
  if (config.pinnedTextProgram) env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  return { executable, env: usesAntigravity(backend) ? antigravityEnvironment(env, googleProxy(config)) : env };
}

export function bindAgyProgramPin(backend, configured, pin) {
  if (!pin || !usesAntigravity(backend) || configured?.strictTextOnly !== true) return configured;
  const unverified = () => providerError('PROVIDER_CLI_PIN_UNVERIFIED', 'The independently verified DSH Antigravity program is unavailable. Restore the fixed release before submitting new text.');
  if (configured.version !== (pin.baseVersion ?? pin.version) || !path.isAbsolute(configured.executable ?? '')) throw unverified();
  let selection;
  try { selection = pin.select ? pin.select() : { physical: pin.resolve(), version: pin.version }; } catch { throw unverified(); }
  const { physical: executable, version, compatibilityRegistryHash, compatibilityExecutable, compatibilityVersion } = selection;
  if (typeof executable !== 'string' || !path.isAbsolute(executable) || !versions.test(version ?? '')) throw unverified();
  const stableProof = compatibilityRegistryHash && compatibilityVersion === configured.version &&
    path.isAbsolute(compatibilityExecutable ?? '') && compatibilityRegistryHash === strictAntigravityRegistries[compatibilityVersion];
  if (version !== configured.version && !stableProof) throw unverified();
  return { ...configured, executable, version, originalExecutable: path.normalize(configured.executable), pinnedTextProgram: true,
    ...(stableProof ? { compatibilityRegistryHash, compatibilityExecutable, compatibilityVersion } : {}) };
}

export function checkAntigravityCatalog(providers, workspaceRoot) {
  const checked = Object.entries(validateProviderConfig(providers)).filter(([backend, config]) => usesAntigravity(backend) && config.enabled);
  if (!checked.length) throw providerError('PROVIDER_NOT_CONFIGURED', 'This project has no enabled Antigravity worker.');
  const cwd = canonicalDirectoryWithin(workspaceRoot, workspaceRoot, 'cwd');
  verifyGeminiProfile(geminiAgents['text-only'], cwd);
  const catalogs = new Map(), versions = new Map();
  return checked.map(([backend, config]) => {
    const { executable, env } = providerProcess(backend, config, workspaceRoot);
    const version = probeVersion(backend, executable, env, config, versions);
    const transport = JSON.stringify([executable, config.proxy]);
    if (!catalogs.has(transport)) {
      const reply = spawnSync(executable, ['models'], { cwd, env, shell: false, windowsHide: true, encoding: 'utf8',
        timeout: 35000, maxBuffer: 1048576, stdio: ['ignore', 'pipe', 'pipe'] });
      if (reply.error?.code === 'ETIMEDOUT') throw providerError('PROVIDER_CATALOG_TIMEOUT', 'The official Antigravity CLI catalog timed out.');
      if (reply.status !== 0) throw providerError('PROVIDER_CATALOG_UNAVAILABLE', 'The official Antigravity CLI did not return a catalog. Check the selected account and network in its official window.');
      const output = String(reply.stdout ?? '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
      catalogs.set(transport, new Set(output.match(/\b(?:gemini|claude)-[A-Za-z0-9][A-Za-z0-9_.-]{0,109}\b/g) ?? []));
    }
    const model = config.model ?? (backend === 'gemini' ? geminiDefault : null);
    const allowed = config.models ?? (model ? [model] : []);
    const available = allowed.filter(item => catalogs.get(transport).has(item));
    return { backend, provider: 'google-antigravity', transport: 'agy-cli', cli_version: version, profile: geminiAgents['text-only'],
      local_proxy_configured: Boolean(config.proxy), configured_model: model, catalog_models: available, missing_models: allowed.filter(item => !available.includes(item)) };
  });
}

export function validateProviderAdmission(task, config, allowWrite) {
  const { backend, capability } = task;
  if (config?.enabled !== true) throw providerError('PROVIDER_NOT_CONFIGURED', `The ${backend} worker is not enabled in the local provider configuration.`);
  if ((usesAntigravity(backend) && task.acceptAntigravityUsage === false)
    || ((backend === 'antigravity-claude' || config.requireUsageConsent) && task.acceptAntigravityUsage !== true)) {
    throw providerError('PROVIDER_BILLING_CONSENT_REQUIRED', 'Antigravity requires explicit consent for this task’s content and Google usage from the responsible authorized coordinator, within the user’s existing authorization.');
  }
  const native = usesAntigravity(backend) && config.nativeTools && capability!=='text-only';
  if (!native && (backend === 'antigravity-claude' || config.strictTextOnly) && capability !== 'text-only') {
    throw providerError('PROVIDER_SCOPE_UNSUPPORTED', `The local ${backend} worker is limited to text-only tasks.`);
  }
  if ((capability === 'workspace-write' && (!allowWrite || (!native && !config.capabilities.workspaceWrite)))
    || (capability === 'workspace-read' && !native && !config.capabilities.readOnly)) {
    throw providerError('PROVIDER_SCOPE_UNSUPPORTED', `The local ${backend} worker does not allow ${capability}.`);
  }
  if (task.commands.length && !config.capabilities.commands) throw providerError('PROVIDER_SCOPE_UNSUPPORTED', 'The local Claude worker has no command capability enabled.');
  const model = task.model ?? config.model ?? (backend === 'gemini' ? geminiDefault : null);
  if (!forwardsTextModel(backend, config) && config.models && !config.models.includes(model)) {
    throw providerError('PROVIDER_MODEL_UNAVAILABLE', 'Select a model allowed by this project’s Antigravity catalog.');
  }
  return model;
}

export function prepareLaunch(task, config, workspaceRoot, allowWrite, versionsCache) {
  const { backend, capability } = task;
  const model = validateProviderAdmission(task, config, allowWrite);
  const agy = usesAntigravity(backend);
  const { executable, env } = providerProcess(backend, config, workspaceRoot);
  const native = config.nativeTools === true && capability !== 'text-only';
  const agent = agy && !native ? geminiAgents[capability] : null;
  const settingsProfile = agent ? verifyGeminiProfile(agent, task.cwd) : null;
  const version = probeVersion(backend, executable, env, config, versionsCache);
  const write = capability === 'workspace-write';
  if (agy && native) {
    // The native CLI owns tool registration, permission prompts and the
    // terminal sandbox. Do not copy the isolated text worker's tool registry.
    // Use the agent's own configured tools in native workspace jobs. A
    // read-only task never inherits executable hooks or external MCP tools.
    if (!write) verifyAntigravityCustomizations(task.cwd);
    const deny=['unsandboxed(*)'];
    if(!write)deny.push('mcp(*)','write_file(*)','command(*)','execute_url(*)','download_url(*)');
    for(const rule of task.hostWriteRules?.flat()??[]){
      if(!rule.write)deny.push('write_file('+rule.path.replaceAll('\\','/')+')');
    }
    const settings={allowNonWorkspaceAccess:false,enableTerminalSandbox:true,modelProvider:'',
      toolPermission:'request-review',permissions:{allow:[],ask:[],deny}};
    const args=['--input-format','stream-json','--output-format','stream-json','--mode',write?'auto':'plan',
      '--sandbox','--model',model,'--settings',JSON.stringify(settings)];
    if(task.sessionId)args.push('--conversation',task.sessionId);
    return {executable,env,args,version,model,agent:null,nativeTools:true,tools:[],
      input:JSON.stringify({event:'user',message:{content:task.prompt}})+'\n'};
  }
  if (agy) {
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--mode', write ? 'accept-edits' : 'default',
      '--disable-slash-commands', '--model', model, '--agent', agent];
    const strict = config.strictTextOnly === true;
    if (strict) args.push('--settings', strictAntigravitySettings);
    if (task.sessionId) args.push('--conversation', task.sessionId);
    return { executable, env, args, version, model, agent, tools: geminiTools[capability],
      defaultWindowsLogin: strict && defaultWindowsAntigravityLogin(settingsProfile, env),
      confirmDefaultWindowsLogin: () => strict && defaultWindowsAntigravityLogin(verifyGeminiProfile(agent, task.cwd), env),
      localReasoningEffort: settingsProfile.effort ?? settingsProfile.reasoningEffort ?? settingsProfile.thinkingLevel ?? null,
      ...(strict ? { permissionMode: 'strict', registeredToolsHash: config.compatibilityRegistryHash ?? strictAntigravityRegistries[version],
        ...(config.compatibilityExecutable ? { compatibilityExecutable: config.compatibilityExecutable,
          compatibilityVersion: config.compatibilityVersion } : {}) } : {}),
      input: JSON.stringify({ event: 'user', message: { content: task.prompt } }) + '\n' };
  }
  const tools = task.commands.length ? [...claudeTools[capability], 'Bash'] : claudeTools[capability];
  const scoped = task.commands.length || task.writes.length || task.writeScopes.length;
  const useHook = Boolean(scoped || task.hostWriteRules);
  const settings = { disableAllHooks: !useHook, autoMemoryEnabled: false, permissions: {
    blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true, disableBypassPermissionsMode: 'disable',
    disableAutoMode: 'disable', deny: fileDenyRules
  } };
  const scope = { cwd: task.cwd, writes: task.writes, writeScopes: task.writeScopes, commands: task.commands };
  if (useHook) {
    env.AI_RULE_CLAUDE_SCOPE = JSON.stringify({ ...scope, hostWriteRules: task.hostWriteRules });
    settings.hooks = { PreToolUse: [{ matcher: 'Bash|Edit|Write', hooks: [{ type: 'command', command: process.execPath,
      args: [claudeScopeHook], onFailure: 'block', timeout: 5 }] }] };
  }
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--restricted', '--no-chrome', '--disable-slash-commands',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--settings', JSON.stringify(settings),
    '--permission-mode', write ? 'acceptEdits' : 'dontAsk', '--permission-prompts', 'none', '--tools', tools.join(','),
    '--disallowedTools', 'Agent', 'Task', 'mcp__*'];
  if(native && write && !scoped) {
    // Let Claude Code discover its own built-ins. The working directory
    // settings, host hook and the provider's permission decisions still apply.
    args.splice(args.indexOf('--tools'),2);
    // A missing --tools list lets the provider advertise its current tools.
    // Do not turn command prompts into an unconditional grant.
  }
  if (model) args.push('--model', model);
  if (task.sessionId) args.push('--resume', task.sessionId);
  if (capability === 'text-only') env.CLAUDE_CODE_DISABLE_FILE_MENTIONS = '1';
  const input = scoped ? `${task.prompt}\n\nUse only this host-approved workspace authorization. Command entries are exact Bash input lines.\n${JSON.stringify(scope)}` : task.prompt;
  return { executable, env, args, version, model, agent, nativeTools: native && write && !scoped, tools: tools.length ? [...tools, 'EndConversation'] : tools, input };
}

export const sameProviderPath = (a, b) => typeof a === 'string' && path.isAbsolute(a) && pathKey(a) === pathKey(b);
