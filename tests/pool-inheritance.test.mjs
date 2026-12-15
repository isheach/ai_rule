import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { preparePoolTask } from '../bridges/pool/service.mjs';

function tempWorkspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rule-pool-inherit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.realpathSync.native(dir);
}

test('preparePoolTask inherits host workspace-write without requiring authorizationNote and avoids downgrade', t => {
  const workspace = tempWorkspace(t);
  const explicitWrite = preparePoolTask({ workspaceRoot: workspace, allowWrite: true }, {
    prompt: 'Implement approved change',
    cwd: workspace,
    idempotencyKey: 'inherit-write-1',
    permissionMode: 'workspace-write',
    capability: 'workspace-write'
  }, 'root-1');
  assert.equal(explicitWrite.task.permissionMode, 'workspace-write');
  assert.equal(explicitWrite.options.allowWorkspaceWrite, true);
  assert.equal(explicitWrite.task.authorizationNote, undefined);

  const omittedMode = preparePoolTask({ workspaceRoot: workspace, allowWrite: true }, {
    prompt: 'Implement approved change without explicit mode',
    cwd: workspace,
    idempotencyKey: 'inherit-write-2',
    capability: 'workspace-write'
  }, 'root-1');
  assert.equal(omittedMode.task.permissionMode, 'workspace-write');
  assert.equal(omittedMode.options.allowWorkspaceWrite, true);

  const explicitReadOnly = preparePoolTask({ workspaceRoot: workspace, allowWrite: true }, {
    prompt: 'Inspect workspace only',
    cwd: workspace,
    idempotencyKey: 'explicit-ro-1',
    permissionMode: 'read-only'
  }, 'root-1');
  assert.equal(explicitReadOnly.task.permissionMode, 'read-only');
  assert.equal(explicitReadOnly.options.allowWorkspaceWrite, false);

  const withLegacyNote = preparePoolTask({ workspaceRoot: workspace, allowWrite: true }, {
    prompt: 'Keep optional note',
    cwd: workspace,
    idempotencyKey: 'legacy-note-1',
    permissionMode: 'workspace-write',
    capability: 'workspace-write',
    authorizationNote: 'legacy reference'
  }, 'root-1');
  assert.equal(withLegacyNote.task.authorizationNote, 'legacy reference');

  assert.throws(() => preparePoolTask({ workspaceRoot: workspace, allowWrite: false }, {
    prompt: 'Must refuse write on read-only host',
    cwd: workspace,
    idempotencyKey: 'refuse-write-1',
    permissionMode: 'workspace-write',
    authorizationNote: 'note cannot grant write'
  }, 'root-1'), /configured read-only/);
});
