import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { hostExecutionGrant, localExecutionGrant, narrowExecutionGrant, executionScope,
  preflightExecution, ExecutionPermissionError } from '../bridges/execution-permissions.mjs';
import { preparePoolTask } from '../bridges/pool/service.mjs';
import { attemptReceipt, continuationAttempt } from '../bridges/dispatch/attempts.mjs';

test('only a completed matching executor declaration permits early supervisor takeover', () => {
  const task = { task_id: 'first', status: 'completed', idempotency_key: 'task-key',
    answer: JSON.stringify({ executor_outcome: 'unable_to_complete', task_key: 'task-key', reason: 'missing input' }) };
  assert.equal(attemptReceipt(task).next_action, 'executor_requested_help');
  assert.throws(() => continuationAttempt(task), { code: 'EXECUTOR_INTERVENTION_REQUIRED' });
  assert.equal(attemptReceipt({ ...task, idempotency_key: 'other' }).next_action, 'review_result');
  assert.equal(attemptReceipt({ ...task, status: 'unknown_after_disconnect' }).next_action, 'observe_original');
  assert.equal(attemptReceipt({ ...task, status: 'not_accepted' }).next_action, 'report_admission_failure');
});

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rule-execution-'));
  const project = path.join(root, 'project');
  const child = path.join(project, 'subfolder');
  fs.mkdirSync(child, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, project: fs.realpathSync.native(project), child: fs.realpathSync.native(child) };
}

function host(overrides = {}) {
  return {
    rootId: 'root-thread', childId: 'child-thread', chainLength: 2,
    workspaceWrite: true, rootCwd: 'C:\\project', childCwd: 'C:\\project',
    caller: { role: 'sol', evidence: 'codex_turn_metadata' },
    ...overrides
  };
}

test('a narrower host path rule still applies inside a writable project and across parent grants', t => {
  const f = workspace(t);
  const rules = [{ path: f.project, write: true }, { path: f.child, write: false }];
  const actor = host({ writeRules: [rules, [{ path: f.project, write: true }]] });
  const grant = hostExecutionGrant(actor, { projectRoot: f.project, cwd: f.project });
  assert.equal(grant.write, true);
  assert.equal(hostExecutionGrant(actor, { projectRoot: f.project, cwd: f.child }).write, false);
  assert.throws(() => executionScope(grant, { permissionMode: 'workspace-write', capability: 'workspace-write',
    writeScopes: [{ path: f.child, operations: ['edit'] }] }), { code: 'EXECUTION_PERMISSION_REFUSED' });
});

test('verified host write is inherited without an authorizationNote and the note stays audit-only', t => {
  const f = workspace(t);
  const grant = hostExecutionGrant(host(), { projectRoot: f.project, cwd: f.child });
  assert.equal(grant.source, 'verified_host_chain');
  assert.equal(grant.write, true);
  assert.equal(grant.note_authority, 'audit_only');
  const scope = executionScope(grant, {
    permissionMode: 'workspace-write', capability: 'workspace-write',
    authorizationNote: 'this text did not grant anything'
  });
  assert.equal(scope.write_authorized, true);
  assert.equal(scope.audit_note_provided, true);
  assert.equal(scope.note_authority, 'audit_only');
  assert.equal(scope.scope_handling, 'task_instructions');
  assert.equal(scope.enforcement.prompt_is_isolation, false);
  assert.equal(scope.enforcement.exact_files, false);
  assert.equal(scope.enforcement.commands, false);
});

test('read-only host evidence plus any note text refuses workspace-write', t => {
  const f = workspace(t);
  const grant = hostExecutionGrant(host({ workspaceWrite: false }), { projectRoot: f.project, cwd: f.child });
  assert.equal(grant.write, false);
  assert.throws(() => executionScope(grant, {
    permissionMode: 'workspace-write', capability: 'workspace-write',
    authorizationNote: 'user approved everything'
  }), error => error instanceof ExecutionPermissionError
    && error.code === 'EXECUTION_PERMISSION_REFUSED' && error.admission_state === 'not_accepted');
  assert.throws(() => narrowExecutionGrant(grant, { write: true }), { code: 'EXECUTION_PERMISSION_REFUSED' });
});

test('project and directory verification rejects outside paths and mismatched grants', t => {
  const f = workspace(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rule-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  assert.throws(() => hostExecutionGrant(host(), { projectRoot: f.project, cwd: outside }), { code: 'EXECUTION_SCOPE_DENIED' });
  assert.throws(() => hostExecutionGrant(host({ chainLength: 0 }), { projectRoot: f.project, cwd: f.project }), { code: 'EXECUTION_GRANT_UNVERIFIED' });
  assert.throws(() => hostExecutionGrant(host(), { projectRoot: f.project, cwd: 'relative' }), { code: 'EXECUTION_PATH_INVALID' });
});

test('a local configuration grant can narrow but not fake a host chain', t => {
  const f = workspace(t);
  const local = localExecutionGrant({ workspaceRoot: f.project, cwd: f.child, write: true, source: 'local_pool_config' });
  assert.equal(local.source, 'local_pool_config');
  assert.equal(local.write, true);
  assert.throws(() => localExecutionGrant({ workspaceRoot: f.project, cwd: f.child, write: true, source: 'verified_host_chain' }),
    { code: 'EXECUTION_GRANT_UNVERIFIED' });
  const narrowed = narrowExecutionGrant(local, { write: false });
  assert.equal(narrowed.write, false);
});

test('model-free preflight validates central backend, capability and AGY text isolation', t => {
  const f = workspace(t);
  const grant = hostExecutionGrant(host(), { projectRoot: f.project, cwd: f.project });
  const dsh = preflightExecution({ grant, backend: 'dsh', permissionMode: 'read-only', capability: 'text-only' });
  assert.equal(dsh.ok, true);
  assert.equal(dsh.model_call, false);
  assert.equal(dsh.task_created, false);
  assert.equal(dsh.task.note_authority, 'audit_only');
  assert.throws(() => preflightExecution({ grant, permissionMode: 'workspace-write', capability: 'workspace-read' }),
    { code: 'EXECUTION_PERMISSION_REFUSED' });
  const write = { prompt: 'test', cwd: f.project, idempotencyKey: 'check-project', commands: ['npm test'] };
  const pool = { workspaceRoot: f.project, allowWrite: true, executionGrant: grant };
  const inferred = preparePoolTask(pool, write, 'root');
  assert.equal(inferred.requestHash, preparePoolTask(pool, { ...write, capability: 'workspace-write' }, 'root').requestHash);
  assert.equal(inferred.task.permissionMode, 'workspace-write');
  const textRequest = { ...write, capability: 'text-only', permissionMode: 'workspace-write', commands: [] };
  assert.equal(preparePoolTask(pool, textRequest, 'root').task.permissionMode, 'read-only');
  assert.throws(() => preparePoolTask(pool, { ...textRequest, commands: ['npm test'] }, 'root'));
  assert.throws(() => preparePoolTask(pool, { ...write, capability: 'workspace-read' }, 'root'));

  const strict = { enabled: true, strictTextOnly: true, version: '1.5.25', executable: path.join(f.root, 'bin', 'agy.exe'),
    capabilities: { readOnly: false, workspaceWrite: false, commands: false } };
  const text = preflightExecution({ grant, backend: 'gemini', providerConfig: strict,
    permissionMode: 'read-only', capability: 'text-only' });
  assert.equal(text.ok, true);
  assert.equal(text.task.scope_handling, 'strict_text_only');
  assert.throws(() => preflightExecution({ grant, backend: 'gemini',
    providerConfig: { ...strict, executable: 'agy' }, permissionMode: 'read-only', capability: 'text-only' }),
    { code: 'PROVIDER_CLI_PIN_UNVERIFIED' });

  assert.throws(() => preflightExecution({ grant, backend: 'gemini', providerConfig: strict,
    permissionMode: 'workspace-write', capability: 'workspace-write' }), error => error.code === 'PROVIDER_SCOPE_UNSUPPORTED'
      && error.details.escalation_required === true
      && error.details.required_evidence.some(item => /exact file scope/.test(item)));
  assert.throws(() => preflightExecution({ grant, backend: 'gemini',
    providerConfig: { ...strict, strictTextOnly: false }, permissionMode: 'read-only', capability: 'text-only' }),
    { code: 'PROVIDER_STRICT_TEXT_REQUIRED' });
});

test('central pooled admission uses the verified grant, never the note, for write permission', t => {
  const f = workspace(t);
  const grant = hostExecutionGrant(host(), { projectRoot: f.project, cwd: f.child });
  const prepared = preparePoolTask({ workspaceRoot: f.project, allowWrite: true, executionGrant: grant }, {
    prompt: 'write within the verified project', cwd: f.child, idempotencyKey: 'inherited-write',
    permissionMode: 'workspace-write', capability: 'workspace-write'
  }, 'root-thread');
  assert.equal(prepared.options.allowWorkspaceWrite, true);
  assert.equal(prepared.authorizationSource, 'verified_host_chain');
  assert.equal(prepared.task.authorizationNote, undefined);

  const readOnly = hostExecutionGrant(host({ workspaceWrite: false }), { projectRoot: f.project, cwd: f.child });
  assert.throws(() => preparePoolTask({ workspaceRoot: f.project, allowWrite: true, executionGrant: readOnly }, {
    prompt: 'write', cwd: f.child, idempotencyKey: 'read-only-note',
    permissionMode: 'workspace-write', capability: 'workspace-write', authorizationNote: 'looks approved'
  }, 'root-thread'), { code: 'DSH_PERMISSION_REFUSED' });

  const other = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'ai-rule-other-'));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  assert.throws(() => preparePoolTask({ workspaceRoot: other, allowWrite: true, executionGrant: grant }, {
    prompt: 'wrong project', cwd: other, idempotencyKey: 'grant-cwd-mismatch', permissionMode: 'workspace-write'
  }, 'root-thread'), { code: 'DSH_PERMISSION_REFUSED' });
});
