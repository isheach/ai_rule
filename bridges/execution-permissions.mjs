// Verified execution permissions for central dispatch entries.
//
// This module deliberately separates three things that used to be conflated:
//
//   1. Host evidence. A context issued by bridges/pool/context.mjs is resolved
//      again from the real Codex rollout chain. The parent's sandbox policy is
//      the only source that can grant `workspace-write`.
//   2. Local configuration. A bridge/pool configuration can narrow a host
//      grant, never widen it. A standalone bridge can grant its configured
//      workspace-write without pretending a host chain exists.
//   3. Audit text. `authorizationNote` is recorded for the receipt, but it is
//      never read to decide read-only versus workspace-write. An arbitrary
//      string cannot create a permission.
//
// DSH exposes a native workspace permission preset, not an exact file/command
// jail. Calls that travel through this module therefore report
// `scope_handling: "task_instructions"` for DSH and never claim that structured
// file or command lists are OS-enforced. Routes that really enforce exact
// scope (the Claude Code PreToolUse hook, HY4 ACP) must say so separately.
//
// Antigravity's central text workspace is already isolated to the verified
// strict text profile. This module refuses AGY write/read/test work unless the
// caller has a separately proven exact-scope capability; `strictTextOnly:
// false`, `--mode accept-edits`, and a prompt are not such proof.

import fs from 'node:fs';
import path from 'node:path';
import { isInside, normalizeTaskAuthorization } from './hy4/policy.mjs';
import { hostAllowsWrite } from './pool/host.mjs';

export const EXECUTION_GRANT_SCHEMA = 1;
export { MAX_ATTEMPTS as MAX_EXECUTION_ATTEMPTS } from './dispatch/attempts.mjs';

export function requestedCapability(input) {
  const capability = input.capability ?? 'default';
  if (capability === 'default' && ['writes', 'writeScopes', 'commands'].some(key => Array.isArray(input[key]) && input[key].length)) {
    return 'workspace-write';
  }
  return capability;
}

export function textReplyOnly(input) {
  return input.capability === 'text-only' && ['writes', 'writeScopes', 'commands'].every(key =>
    input[key] === undefined || (Array.isArray(input[key]) && input[key].length === 0));
}

// The caller can carry a writable project preset into a text-only request.
// Never discard real operations or let an omitted mode widen a continuation.
export function requestedPermissionMode(input, allowWrite, previousMode) {
  if (input.permissionMode === 'workspace-write' && textReplyOnly(input)) return 'read-only';
  if (input.permissionMode !== undefined) return input.permissionMode;
  const capability = requestedCapability(input);
  if (capability === 'workspace-write') return 'workspace-write';
  return capability === 'default' && allowWrite && previousMode !== 'read-only' ? 'workspace-write' : 'read-only';
}

export const AGY_BACKENDS = Object.freeze(['gemini', 'antigravity-claude']);
export const DSH_BACKENDS = Object.freeze(['dsh']);
export const BACKEND_ALIASES = Object.freeze({
  dsh: 'dsh',
  'opencode-go': 'dsh',
  gemini: 'gemini',
  agy: 'gemini',
  claude: 'claude',
  'antigravity-claude': 'antigravity-claude',
  'antigravity claude': 'antigravity-claude',
  workbuddy: 'workbuddy-dsf',
  'workbuddy-dsf': 'workbuddy-dsf',
  terra: 'terra'
});
export const AGY_EXACT_SCOPE_REQUIREMENTS = Object.freeze([
  'official CLI abilities verified for the pinned build',
  'fixed program identity, version and digest',
  'host isolation and closed tool registry verified',
  'explicit exact file scope accepted by the CLI',
  'explicit exact test command scope accepted by the CLI'
]);

export class ExecutionPermissionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ExecutionPermissionError';
    this.code = code;
    this.admission_state = 'not_accepted';
    this.details = details && typeof details === 'object' ? { ...details } : {};
  }
}

const fail = (code, message, details) => { throw new ExecutionPermissionError(code, message, details); };
const real = value => (fs.realpathSync.native || fs.realpathSync)(value);
const hostPolicy = Symbol('host write rules');

function realDirectory(value, label) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) fail('EXECUTION_PATH_INVALID', `${label} must be an absolute existing directory.`);
  try {
    const resolved = real(value);
    if (!fs.statSync(resolved).isDirectory()) throw Error('not a directory');
    return resolved;
  } catch {
    fail('EXECUTION_PATH_INVALID', `${label} must be an absolute existing directory.`);
  }
}

function projectDirectory(root, cwd) {
  const project = realDirectory(root, 'project root');
  const directory = realDirectory(cwd, 'cwd');
  if (!isInside(project, directory)) {
    fail('EXECUTION_SCOPE_DENIED', 'cwd is outside the verified project root.', { project_root: project });
  }
  return { project, cwd: directory };
}

export function normalizeBackendName(value) {
  if (value === undefined || value === null || value === '') return 'dsh';
  if (typeof value !== 'string') fail('EXECUTION_BACKEND_INVALID', 'backend must be a supported backend name.');
  const backend = BACKEND_ALIASES[value.trim().toLowerCase()];
  if (!backend) fail('EXECUTION_BACKEND_INVALID', `Unsupported backend "${value.trim().slice(0, 80)}".`);
  return backend;
}

function freezeGrant(value) {
  return Object.freeze({
    [hostPolicy]: value[hostPolicy],
    schema: EXECUTION_GRANT_SCHEMA,
    source: value.source,
    root_id: value.root_id ?? null,
    child_id: value.child_id ?? null,
    chain_length: value.chain_length ?? null,
    project_root: value.project_root,
    cwd: value.cwd,
    read: true,
    write: value.write === true,
    command_authority: 'not_granted',
    note_authority: 'audit_only',
    evidence: Object.freeze({ ...value.evidence })
  });
}

// Build a grant from an already resolved host context. The caller supplies the
// trusted project root returned by the workspace policy; `cwd` is re-checked
// below, so a caller cannot move the grant to another project by changing text.
export function hostExecutionGrant(host, { projectRoot, cwd } = {}) {
  if (!host || typeof host !== 'object' || Array.isArray(host)) {
    fail('EXECUTION_GRANT_MISSING', 'A verified host context is required before granting execution permission.');
  }
  if (typeof host.rootId !== 'string' || typeof host.childId !== 'string'
    || !Number.isSafeInteger(host.chainLength) || host.chainLength < 1) {
    fail('EXECUTION_GRANT_UNVERIFIED', 'The host parent chain is incomplete; execution permission cannot be inherited.');
  }
  if (typeof host.workspaceWrite !== 'boolean') {
    fail('EXECUTION_GRANT_UNVERIFIED', 'The host did not provide a verified workspace-write flag.');
  }
  if (!projectRoot) fail('EXECUTION_GRANT_UNVERIFIED', 'The verified project root is missing.');
  const bound = projectDirectory(projectRoot, cwd);
  return freezeGrant({
    source: 'verified_host_chain',
    [hostPolicy]: host,
    root_id: host.rootId,
    child_id: host.childId,
    chain_length: host.chainLength,
    project_root: bound.project,
    cwd: bound.cwd,
    write: hostAllowsWrite(host, bound.cwd),
    evidence: {
      workspace_write: host.workspaceWrite === true,
      caller_evidence: host.caller?.evidence ?? 'host_chain_only',
      caller_role: host.caller?.role ?? 'unverified',
      root_cwd: typeof host.rootCwd === 'string' ? host.rootCwd : null,
      child_cwd: typeof host.childCwd === 'string' ? host.childCwd : null
    }
  });
}

// A standalone/local bridge has no verified Codex parent chain. Its explicit
// local configuration may grant workspace-write inside its own configured root,
// but the grant records that distinct source and stays non-transitive.
export function localExecutionGrant({ workspaceRoot, cwd, write = false, source = 'bridge_config' } = {}) {
  if (source !== 'bridge_config' && source !== 'local_pool_config') {
    fail('EXECUTION_GRANT_UNVERIFIED', 'A local grant must identify a local configuration source.');
  }
  const bound = projectDirectory(workspaceRoot, cwd);
  return freezeGrant({
    source,
    project_root: bound.project,
    cwd: bound.cwd,
    write: write === true,
    evidence: { workspace_write: write === true, host_chain: false }
  });
}

// Narrow a verified grant without ever widening it. A bridge flag or a task
// note may revoke write, but cannot set write on a read-only host.
export function narrowExecutionGrant(grant, { write = grant?.write, source = grant?.source } = {}) {
  assertGrant(grant);
  if (write === true && grant.write !== true) {
    fail('EXECUTION_PERMISSION_REFUSED', 'Local configuration cannot widen a read-only host grant.');
  }
  if (source !== grant.source) {
    fail('EXECUTION_GRANT_INVALID', 'A grant source cannot be rewritten while narrowing.');
  }
  return freezeGrant({ ...grant, write: write === true, evidence: { ...grant.evidence, narrowed: write !== grant.write } });
}

export function assertGrant(grant) {
  if (!grant || typeof grant !== 'object' || Array.isArray(grant) || grant.schema !== EXECUTION_GRANT_SCHEMA
    || typeof grant.project_root !== 'string' || typeof grant.cwd !== 'string'
    || typeof grant.write !== 'boolean' || grant.read !== true) {
    fail('EXECUTION_GRANT_INVALID', 'A normalized execution grant is required.');
  }
  return grant;
}

// The local Claude hook only needs rules that can affect a target in this cwd.
export function workspaceHookRules(grant) {
  const policy = grant[hostPolicy];
  if (!policy || !grant.write) return undefined;
  return (policy.writeRules ?? []).map(rules => [
    { path: grant.cwd, write: hostAllowsWrite({ workspaceWrite: true, writeRules: [rules] }, grant.cwd) },
    ...rules.filter(rule => rule.path && path.relative(grant.cwd, rule.path) && isInside(grant.cwd, rule.path))
  ]);
}

function assertBackendPermission(backend, capability) {
  if (backend === 'dsh' || backend === 'workbuddy-dsf') return;
  if (AGY_BACKENDS.includes(backend)) {
    if (capability !== 'text-only') {
      fail('PROVIDER_SCOPE_UNSUPPORTED',
        'Antigravity is fixed to the verified strict text profile. Write, read and test routes are refused until exact-scope enforcement is verified.',
        {
          backend,
          requested_capability: capability,
          escalation_required: true,
          required_evidence: [...AGY_EXACT_SCOPE_REQUIREMENTS],
          next_step: 'Report the unsupported workspace capability to the original caller. A change of executor requires its authorization.'
        });
    }
    return;
  }
  if (backend === 'claude') return;
  if (backend === 'terra') {
    fail('EXECUTION_BACKEND_INVALID', 'Terra is a specialist purpose route, not a general execution backend.');
  }
  fail('EXECUTION_BACKEND_INVALID', `Unsupported execution backend "${backend}".`);
}

function providerTextPreflight(backend, providerConfig) {
  if (!providerConfig || providerConfig.enabled !== true) {
    fail('PROVIDER_NOT_CONFIGURED', `The ${backend} provider is not enabled in this local configuration.`);
  }
  if (AGY_BACKENDS.includes(backend)) {
    if (providerConfig.strictTextOnly !== true) {
      fail('PROVIDER_STRICT_TEXT_REQUIRED',
        `The ${backend} route requires the verified strict text profile; strictTextOnly is not enabled.`,
        { backend, escalation_required: true, next_step: 'Enable the fixed strict text profile with a verified AGY version, or use the central DSH route. A prompt or accept-edits mode does not satisfy this gate.' });
    }
    if (typeof providerConfig.version !== 'string' || !/^\d{1,3}\.\d{1,4}\.\d{1,5}$/.test(providerConfig.version)) {
      fail('PROVIDER_CLI_PIN_UNVERIFIED', 'The Antigravity CLI version is not pinned to an exact verified build.');
    }
    const capabilities = providerConfig.capabilities ?? {};
    if (capabilities.readOnly === true || capabilities.workspaceWrite === true || capabilities.commands === true) {
      fail('PROVIDER_STRICT_TEXT_REQUIRED', 'Strict text requires both workspace capabilities disabled.', { backend });
    }
    if (providerConfig.executable !== undefined
      && (typeof providerConfig.executable !== 'string' || !path.isAbsolute(providerConfig.executable))) {
      fail('PROVIDER_CLI_PIN_UNVERIFIED', 'The Antigravity executable is not pinned by an absolute local path.');
    }
  }
}

// Validate one exact request against one grant. `permissionMode` is the native
// DSH permission; `capability` is the dispatch-level capability. The return
// value is safe to persist as receipt metadata.
export function executionScope(grant, request = {}, providerConfig) {
  return checkedScope(grant, request, false, providerConfig);
}

// The host publishes a single new file. This is not a write grant to AGY.
export function imageOutputScope(grant, request) {
  const file = request.writes?.[0];
  if (request.writes?.length !== 1 || !['create','write'].includes(file?.mode) || file.content_sha256 != null ||
      !/\.(?:png|jpe?g)$/i.test(file.path) || request.commands?.length || request.writeScopes?.length ||
      ![undefined,'workspace-write'].includes(request.permissionMode) ||
      ![undefined,'default','workspace-write'].includes(request.capability)) {
    fail('EXECUTION_SCOPE_INVALID', 'Specify one new PNG/JPEG in the workspace, with no commands or directory grants.');
  }
  return checkedScope(grant, {backend:request.backend??'gemini', permissionMode:'workspace-write', capability:'workspace-write',
    writes:[file], authorizationNote:request.authorizationNote}, true);
}

function checkedScope(grant, request, imageOutput, providerConfig) {
  assertGrant(grant);
  const backend = normalizeBackendName(request.backend);
  const permissionMode = request.permissionMode ?? 'read-only';
  const capability = request.capability ?? 'default';
  if (!['read-only', 'workspace-write'].includes(permissionMode)) {
    fail('EXECUTION_PERMISSION_INVALID', 'Only read-only and workspace-write are supported.');
  }
  if (!['default', 'text-only', 'workspace-read', 'workspace-write'].includes(capability)) {
    fail('EXECUTION_PERMISSION_INVALID', 'capability must be default, text-only, workspace-read or workspace-write.');
  }
  const native=AGY_BACKENDS.includes(backend) && providerConfig?.enabled && providerConfig.nativeTools===true && capability!=='text-only';
  if (!imageOutput && !native) assertBackendPermission(backend, capability);
  const wantsWrite = permissionMode === 'workspace-write' || capability === 'workspace-write';
  if (wantsWrite && grant.write !== true) {
    fail('EXECUTION_PERMISSION_REFUSED',
      `The verified ${grant.source} grant is read-only for this project; workspace-write was not inherited.`,
      { backend, project_root: grant.project_root, grant_source: grant.source, escalation_required: true });
  }
  if (capability === 'workspace-write' && permissionMode !== 'workspace-write') {
    fail('EXECUTION_PERMISSION_REFUSED', 'workspace-write capability requires permissionMode workspace-write.');
  }
  if (permissionMode === 'workspace-write' && ['text-only', 'workspace-read'].includes(capability)) {
    fail('EXECUTION_PERMISSION_REFUSED', `${capability} capability cannot request workspace-write permission.`);
  }
  let scope;
  try {
    scope = normalizeTaskAuthorization({
      cwd: grant.cwd, permissionMode, capability,
      writes: request.writes, writeScopes: request.writeScopes, commands: request.commands
    });
  } catch (error) {
    fail('EXECUTION_SCOPE_INVALID', error.message, { backend });
  }
  if (grant[hostPolicy] && [...scope.writes, ...scope.writeScopes].some(target => !hostAllowsWrite(grant[hostPolicy], target.path))) {
    fail('EXECUTION_PERMISSION_REFUSED', 'A requested write target is read-only under the active host permission profile.', { backend });
  }
  if(native && (scope.commands.length||scope.writes.length||scope.writeScopes.length))
    fail('PROVIDER_SCOPE_UNSUPPORTED','The native Antigravity workspace does not implement exact per-command or per-file grants.');
  const agy = AGY_BACKENDS.includes(backend);
  const exact = backend === 'claude';
  return Object.freeze({
    schema: EXECUTION_GRANT_SCHEMA,
    backend,
    permission_mode: permissionMode,
    capability,
    write_authorized: wantsWrite,
    authorization_source: grant.source,
    authorization_evidence: Object.freeze({ ...grant.evidence }),
    audit_note_provided: typeof request.authorizationNote === 'string' && request.authorizationNote.trim().length > 0,
    note_authority: 'audit_only',
    scope_handling: native ? 'native_workspace' : imageOutput ? 'image_output_only' : exact ? 'exact_hook_scope' : agy ? 'strict_text_only' : 'task_instructions',
    enforcement: Object.freeze({
      files: native ? 'antigravity_workspace' : imageOutput ? 'host_create_image' : exact ? 'claude_pretooluse_hook' : wantsWrite ? 'native_dsh_workspace_preset' : 'read_only',
      exact_files: imageOutput || exact,
      commands: native && wantsWrite ? 'native_sandbox' : exact ? 'claude_pretooluse_hook' : false,
      prompt_is_isolation: false
    }),
    writes: scope.writes,
    writeScopes: scope.writeScopes,
    commands: scope.commands
  });
}

// No-model preflight for a central MCP/CLI/API call. It performs only local
// filesystem, grant, capability and provider-shape checks. It never spawns the
// model CLI, never reads credentials and never creates a task receipt.
export function preflightExecution({ grant, providerConfig = null, backend = 'dsh', permissionMode = 'read-only',
  capability = 'default', writes, writeScopes, commands, authorizationNote, purpose = 'general' } = {}) {
  const normalized = normalizeBackendName(backend);
  if (AGY_BACKENDS.includes(normalized)) providerTextPreflight(normalized, providerConfig);
  const scope = executionScope(grant, { backend: normalized, permissionMode, capability, writes, writeScopes, commands, authorizationNote }, providerConfig);
  return Object.freeze({
    ok: true,
    schema: EXECUTION_GRANT_SCHEMA,
    model_call: false,
    task_created: false,
    purpose,
    backend: normalized,
    project_root: grant.project_root,
    cwd: grant.cwd,
    task: scope
  });
}

// A compact, safe description used by `resolve` CLIs and MCP preflight output.
export function grantSummary(grant) {
  assertGrant(grant);
  return {
    schema: grant.schema,
    source: grant.source,
    project_root: grant.project_root,
    cwd: grant.cwd,
    read: grant.read,
    write: grant.write,
    note_authority: grant.note_authority,
    command_authority: grant.command_authority
  };
}
