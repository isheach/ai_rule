import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { resolveRootChain } from '../bridges/pool/host.mjs';
import { authorizeDispatchCaller, dispatchPath, assertAgentAllowed } from '../bridges/dispatch/path.mjs';

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-current-rollout-'));
  const root = path.join(base, 'sessions'); fs.mkdirSync(root);
  const db = new DatabaseSync(path.join(base, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)');
  t.after(() => {
    if (db.isOpen) db.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  const id = randomUUID();
  const index = (file, selectedId = id) => db.prepare('INSERT OR REPLACE INTO threads VALUES (?, ?)').run(selectedId, file);
  function write(threadId, continuation, payload = {}) {
    const name = 'rollout-2026-11-29T07-10-48-' + threadId + (continuation ? '_' + randomUUID() : '') + '.jsonl';
    const file = path.join(root, name);
    fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id: threadId, cwd: root, source: 'vscode',
      ...(continuation ? { history_base: { thread_id: threadId, end_ordinal_exclusive: 80 } } : {}), ...payload } }) + '\n');
    return file;
  }
  const turn = (file, model, effort = 'max') => fs.appendFileSync(file, JSON.stringify({ timestamp: '2026-12-02T14:51:30Z', ordinal: 81, type: 'turn_context',
    payload: { cwd: root, model, effort, sandbox_policy: { type: 'workspace-write' } } }) + '\n');
  const inspect = (childId = id) => resolveRootChain({ childId, sessionsRoot: root, allowRoot: true, inspectCaller: true });
  return { base, root, db, id, index, write, turn, inspect };
}

test('current indexed continuation follows live Sol/Astra/Sol turns and preserves authorization', t => {
  const f = fixture(t), old = f.write(f.id, false), next = f.write(f.id, true);
  f.turn(old, 'gpt-6.2-sol'); f.turn(next, 'gpt-6.2-astra'); f.index(next);
  fs.utimesSync(old, new Date('2030-01-01'), new Date('2030-01-01'));
  fs.appendFileSync(next, JSON.stringify({ type: 'response_item', payload: { type: 'turn_context',
    model: 'gpt-6.2-sol', output: 'x'.repeat(2 * 1024 * 1024) } }) + '\n');
  const verify = (entryStructure, dispatchVia) => {
    const { rootChatId, childId, chain, caller } = f.inspect();
    return authorizeDispatchCaller({ entryStructure, dispatchVia }, { rootId: rootChatId, childId, chainLength: chain.length, caller });
  };
  assert.equal(verify('astra', 'entry').role, 'astra');
  const pathChoice = dispatchPath({ entryStructure: 'astra', dispatchVia: 'entry', allowedAgents: ['dsh', 'gemini'] });
  assert.doesNotThrow(() => { assertAgentAllowed(pathChoice, 'dsh'); assertAgentAllowed(pathChoice, 'gemini'); });
  assert.throws(() => verify('sol', 'sol'), /requires|dispatch|call path|assigned/i);
  f.turn(next, 'gpt-6.2-sol', 'high');
  assert.equal(f.inspect().caller.role, 'other');
  f.turn(next, 'gpt-6.2-sol');
  assert.equal(verify('sol', 'sol').route, 'verified_sol_root');
  const childId = randomUUID(), ancestry = { source: { subagent: { thread_spawn: { parent_thread_id: f.id } } } };
  f.write(childId, false, ancestry);
  const child = f.write(childId, true, ancestry);
  f.turn(child, 'gpt-6.2-sol'); f.index(child, childId);
  const childContext = f.inspect(childId);
  assert.deepEqual(childContext.chain.map(row => row.id), [childId, f.id]);
  assert.equal(childContext.chain[1].file, fs.realpathSync.native(old));
  f.db.close();
});

test('native entry follows numeric family versions across host turns without admitting lookalikes', t => {
  const f = fixture(t);
  const file = f.write(f.id, false);
  for (const [model, effort, role] of [
    ['gpt-6-astra', 'high', 'astra'], ['gpt-6.3-astra', 'xhigh', 'astra'],
    ['gpt-12.10.3-astra', 'max', 'astra'], ['gpt-8.7-sol', 'max', 'sol'],
    ['gpt-8.7-sol', 'high', 'other'], ['gpt-8.7-sol', null, 'other'],
    ['gpt-8.7-astra-preview', 'max', 'other'], ['x-gpt-8-astra', 'max', 'other'],
    ['gpt-9..1-sol', 'max', 'other'], ['gpt-9-terra', 'max', 'other'], ['gpt-8-astra ', 'max', 'other']
  ]) {
    f.turn(file, model, effort);
    const { caller } = f.inspect();
    assert.equal(caller.role, role, model);
    if (role !== 'other') assert.equal(caller.model, model);
  }
});

test('turn recognition tolerates reordered and new fields but ignores embedded records', t => {
  const f = fixture(t), file = f.write(f.id, false);
  f.turn(file, 'gpt-6.2-sol');
  fs.appendFileSync(file, JSON.stringify({ future: 'x'.repeat(300), payload: { model: 'gpt-14.4-astra' }, type: 'turn_context' }) + '\n');
  fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type: 'turn_context', payload: { model: 'gpt-9-sol', effort: 'max' } } }) + '\n');
  assert.equal(f.inspect().caller.role, 'astra');
  fs.appendFileSync(file, JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-15-sol', extra: 'x'.repeat(300000) } }) + '\n');
  assert.throws(() => f.inspect(), /metadata exceeds/);
});

test('the newest numeric thread index must prove the selected segment without falling back to stale records', t => {
  const f = fixture(t), old = f.write(f.id, false), next = f.write(f.id, true);
  f.turn(old, 'gpt-6.2-sol');
  f.turn(next, 'gpt-10.2-astra');
  f.index(old);
  const db = new DatabaseSync(path.join(f.base, 'state_12.sqlite'));
  try {
    assert.throws(() => f.inspect(), /threads table/);
    db.exec('CREATE TABLE threads (id TEXT, rollout_path TEXT, extra TEXT)');
    assert.throws(() => f.inspect(), /missing from the host thread index/);
    const add = db.prepare('INSERT INTO threads (id, rollout_path) VALUES (?, ?)');
    add.run(f.id, next);
    assert.equal(f.inspect().caller.role, 'astra');
    add.run(f.id, old);
    assert.throws(() => f.inspect(), /ambiguous rollout paths/);
  } finally { db.close(); }
});

test('the index may name the same verified physical rollout through a directory alias', t => {
  const f = fixture(t), old = f.write(f.id, false), next = f.write(f.id, true);
  f.turn(old, 'gpt-6.2-sol');
  f.turn(next, 'gpt-6.2-astra');
  const alias = path.join(f.base, 'sessions-alias');
  fs.symlinkSync(f.root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  f.index(path.join(alias, path.basename(next)));
  assert.equal(f.inspect().caller.role, 'astra');
  f.db.close();
});

test('ambiguous, missing, foreign and unproven continuations cannot grant a caller role', t => {
  const f = fixture(t), old = f.write(f.id, false), next = f.write(f.id, true);
  f.turn(old, 'gpt-6.2-sol');
  assert.throws(() => f.inspect(), /host thread index/);
  f.index(next);
  assert.throws(() => f.inspect(), /verifiable turn/);
  const wrong = f.write(randomUUID(), true);
  f.index(wrong); assert.throws(() => f.inspect(), /outside the verified files/);
  const altered = f.write(f.id, true, { id: randomUUID() }); f.index(altered);
  assert.throws(() => f.inspect(), /does not belong/);
  const other = f.write(f.id, true, { history_base: { thread_id: randomUUID() } }); f.index(other);
  assert.throws(() => f.inspect(), /does not belong/);
  const foreign = f.write(f.id, true, { creator_account_id: randomUUID() }); f.index(foreign);
  assert.throws(() => f.inspect(), /does not belong/);
  const relabeled = f.write(f.id, true, { source: { subagent: { thread_spawn: { parent_thread_id: randomUUID() } } } });
  f.index(relabeled); assert.throws(() => f.inspect(), /does not belong/);
  const outside = path.join(f.base, path.basename(next)); fs.copyFileSync(next, outside);
  f.index(outside); assert.throws(() => f.inspect(), /outside the verified files/);
  f.index(next); fs.unlinkSync(next);
  assert.throws(() => f.inspect());
  f.db.close();
});
