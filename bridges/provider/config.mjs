import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dispatchPath, PATH_PROPERTIES } from '../dispatch/path.mjs';
import { redact } from '../dsh/core.mjs';
import { canonicalDirectoryWithin, DENY_READ, isInside, normalizeTaskAuthorization, pathKey } from '../hy4/policy.mjs';
import { DSH_TIMEOUT_MS } from '../task-lifecycle.mjs';

const executables = Object.freeze({ gemini: 'agy', claude: 'claude' });
const providerKeys = ['enabled', 'executable', 'model', 'version', 'capabilities'];
const capabilityKeys = ['readOnly', 'workspaceWrite', 'commands'];
const taskKeys = ['backend', 'prompt', 'cwd', 'idempotencyKey', 'timeoutMs', 'permissionMode', 'capability',
  'writes', 'writeScopes', 'commands', 'sessionId', 'authorizationNote', 'model', 'parentIdempotencyKey', 'dispatchPath'];
const systemEnv = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
  'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']);
const versions = /^(\d{1,3})\.(\d{1,4})\.(\d{1,5})$/;
const minimum = { gemini: '1.5.14', claude: '2.1.314' };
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

export const SAFE_PROVIDER_KEY = /^[A-Za-z0-9_.:-]{1,100}$/;
export const PROVIDER_SESSION_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function providerError(code, message, admissionState = 'not_accepted') {
  return Object.assign(new Error(message), { code, admission_state: admissionState });
}

const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const validFields = (value, keys) => isObject(value) && Object.keys(value).every(key => keys.includes(key));
const safeString = (value, pattern) => typeof value === 'string' && pattern.test(value) && redact(value) === value;
const validModel = (backend, value) => safeString(value, /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/)
  && (backend !== 'gemini' || value.startsWith('gemini-'));
const basename = backend => executables[backend] + (process.platform === 'win32' ? '.exe' : '');

export function validateProviderConfig(providers = {}) {
  if (!validFields(providers, Object.keys(executables))) throw Error('providers must contain only gemini or claude entries.');
  return Object.freeze(Object.fromEntries(Object.entries(providers).map(([backend, value]) => {
    const invalid = message => { throw Error(`Invalid providers.${backend}: ${message}`); };
    if (!validFields(value, providerKeys)) invalid('use only enabled, executable, model, version and capabilities.');
    if (value.enabled !== undefined && typeof value.enabled !== 'boolean') invalid('enabled must be boolean.');
    if (value.executable !== undefined && (typeof value.executable !== 'string' || !path.isAbsolute(value.executable)
      || /[\x00-\x1f]/.test(value.executable) || path.basename(value.executable).toLowerCase() !== basename(backend))) {
      invalid(`executable must be the absolute path of the native ${basename(backend)} program.`);
    }
    if (value.model !== undefined && !validModel(backend, value.model)) invalid('model must be a non-secret provider model slug.');
    if (value.version !== undefined && !safeString(value.version, versions)) invalid('version must be an exact numeric CLI version.');
    const capabilities = value.capabilities ?? {};
    if (!validFields(capabilities, capabilityKeys) || Object.values(capabilities).some(capability => typeof capability !== 'boolean')) {
      invalid('capabilities accepts boolean readOnly, workspaceWrite and commands.');
    }
    if (capabilities.commands && (backend !== 'claude' || capabilities.workspaceWrite !== true)) invalid('commands requires the Claude workspaceWrite capability.');
    return [backend, Object.freeze({ ...value, enabled: value.enabled !== false,
      capabilities: Object.freeze({ readOnly: capabilities.readOnly !== false, workspaceWrite: capabilities.workspaceWrite === true,
        commands: capabilities.commands === true }) })];
  })));
}

export function normalizeProviderTask(input, workspaceRoot) {
  const invalid = message => { throw providerError('PROVIDER_INVALID_PARAMS', message); };
  if (!validFields(input, taskKeys)) invalid('Provider task arguments have an unknown field or are not an object.');
  if (!Object.hasOwn(executables, input.backend)) invalid('The provider must be gemini or claude.');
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
  if (input.model !== undefined && !validModel(input.backend, input.model)) invalid('Invalid provider model slug.');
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
    if (scope[key].length && input.backend === 'gemini') {
      throw providerError('PROVIDER_SCOPE_UNSUPPORTED', `The Gemini worker cannot enforce per-task ${key} with Antigravity headless settings.`);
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

function probeVersion(backend, executable, env, configuration, cache) {
  const stat = fs.statSync(executable);
  const key = `${backend}:${executable}:${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  let version = cache.get(key);
  if (!version) {
    const probe = spawnSync(executable, ['--version'], { cwd: path.dirname(executable), env, shell: false,
      windowsHide: true, encoding: 'utf8', timeout: 3000, maxBuffer: 8192, stdio: ['ignore', 'pipe', 'pipe'] });
    version = `${probe.stdout ?? ''}\n${probe.stderr ?? ''}`.match(/\b\d{1,3}\.\d{1,4}\.\d{1,5}\b/)?.[0];
    if (probe.status !== 0 || !version) throw providerError('PROVIDER_CLI_UNAVAILABLE', 'The installed provider CLI did not confirm its native version.');
    cache.set(key, version);
  }
  if (!meetsVersion(version, minimum[backend]) || (configuration.version && configuration.version !== version)) {
    throw providerError('PROVIDER_CLI_VERSION_MISMATCH', `Installed ${basename(backend)} version ${version} does not match the required CLI version ${configuration.version ?? `>=${minimum[backend]}`}.`);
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

function optionalSettings(filename) {
  const source = optionalFile(filename, 262144);
  if (source === undefined) return {};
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

function verifyGeminiProfile(agent, cwd) {
  const home = os.homedir();
  const expected = fs.readFileSync(new URL(`./antigravity/${agent}.md`, import.meta.url), 'utf8').replace(/\r\n/g, '\n').trim();
  let found = false;
  for (const directory of discoveryDirectories(cwd, home)) {
    const hooks = optionalSettings(path.join(directory, 'hooks.json'));
    const servers = optionalSettings(path.join(directory, 'mcp_config.json')).mcpServers;
    if (Object.values(hooks).some(hook => hook?.enabled !== false)
      || (servers && (!isObject(servers) || Object.values(servers).some(server => server?.disabled !== true)))) {
      throw providerError('PROVIDER_PROFILE_UNVERIFIED', 'The Antigravity worker requires a local profile without active hooks or MCP servers.');
    }
    for (const profile of [path.join(directory, 'agents', `${agent}.md`), path.join(directory, 'agents', agent, 'agent.md')]) {
      const installed = optionalFile(profile, 16384);
      if (installed === undefined) continue;
      if (installed !== expected) throw providerError('PROVIDER_PROFILE_UNVERIFIED', `The installed Antigravity agent ${agent} differs from the shipped worker profile.`);
      found = true;
    }
  }
  if (!found) throw providerError('PROVIDER_PROFILE_UNVERIFIED', `Install the shipped Antigravity worker profile ${agent}.md in an official agent discovery directory.`);
  const settings = optionalSettings(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'));
  if (settings.allowNonWorkspaceAccess === true || settings.toolPermission === 'always-proceed'
    || settings.permissions?.allow?.some?.(rule => typeof rule !== 'string' || /^(?:read_file|write_file)\s*\(/i.test(rule.trim()))) {
    throw providerError('PROVIDER_PROFILE_UNVERIFIED', 'The Antigravity worker cannot use a local setting that independently grants file access or bypasses review.');
  }
}

export function prepareLaunch(task, config, workspaceRoot, allowWrite, versionsCache) {
  const { backend, capability } = task;
  if (config?.enabled !== true) throw providerError('PROVIDER_NOT_CONFIGURED', `The ${backend} worker is not enabled in the local provider configuration.`);
  if ((capability === 'workspace-write' && (!allowWrite || !config.capabilities.workspaceWrite))
    || (capability === 'workspace-read' && !config.capabilities.readOnly)) {
    throw providerError('PROVIDER_SCOPE_UNSUPPORTED', `The local ${backend} worker does not allow ${capability}.`);
  }
  if (task.commands.length && !config.capabilities.commands) throw providerError('PROVIDER_SCOPE_UNSUPPORTED', 'The local Claude worker has no command capability enabled.');
  const model = task.model ?? config.model ?? (backend === 'gemini' ? geminiDefault : null);
  const executable = resolveExecutable(backend, config, workspaceRoot);
  const env = childEnvironment();
  const agent = backend === 'gemini' ? geminiAgents[capability] : null;
  if (agent) verifyGeminiProfile(agent, task.cwd);
  const version = probeVersion(backend, executable, env, config, versionsCache);
  const write = capability === 'workspace-write';
  if (backend === 'gemini') {
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--mode', write ? 'accept-edits' : 'default',
      '--disable-slash-commands', '--model', model, '--agent', agent];
    if (task.sessionId) args.push('--conversation', task.sessionId);
    return { executable, env, args, version, model, agent, tools: geminiTools[capability],
      input: JSON.stringify({ event: 'user', message: { content: task.prompt } }) + '\n' };
  }
  const tools = task.commands.length ? [...claudeTools[capability], 'Bash'] : claudeTools[capability];
  const scoped = task.commands.length || task.writes.length || task.writeScopes.length;
  const settings = { disableAllHooks: !scoped, autoMemoryEnabled: false, permissions: {
    blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true, disableBypassPermissionsMode: 'disable',
    disableAutoMode: 'disable', deny: fileDenyRules
  } };
  const scope = { cwd: task.cwd, writes: task.writes, writeScopes: task.writeScopes, commands: task.commands };
  if (scoped) {
    env.AI_RULE_CLAUDE_SCOPE = JSON.stringify(scope);
    settings.hooks = { PreToolUse: [{ matcher: 'Bash|Edit|Write', hooks: [{ type: 'command', command: process.execPath,
      args: [claudeScopeHook], onFailure: 'block', timeout: 5 }] }] };
  }
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--restricted', '--no-chrome', '--disable-slash-commands',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--settings', JSON.stringify(settings),
    '--permission-mode', write ? 'acceptEdits' : 'dontAsk', '--permission-prompts', 'none', '--tools', tools.join(','),
    '--disallowedTools', 'Agent', 'Task', 'mcp__*'];
  if (model) args.push('--model', model);
  if (task.sessionId) args.push('--resume', task.sessionId);
  if (capability === 'text-only') env.CLAUDE_CODE_DISABLE_FILE_MENTIONS = '1';
  const input = scoped ? `${task.prompt}\n\nUse only this host-approved workspace authorization. Command entries are exact Bash input lines.\n${JSON.stringify(scope)}` : task.prompt;
  return { executable, env, args, version, model, agent, tools: tools.length ? [...tools, 'EndConversation'] : tools, input };
}

export const sameProviderPath = (a, b) => typeof a === 'string' && path.isAbsolute(a) && pathKey(a) === pathKey(b);
