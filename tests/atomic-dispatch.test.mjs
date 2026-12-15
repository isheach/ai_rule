import test from 'node:test';
import assert from 'node:assert/strict';
import { SolService } from '../bridges/sol/service.mjs';

function makeService(receipts) {
  const svc = Object.create(SolService.prototype);
  svc.config = { limits: { max_responses: 10, max_total_tokens: 100000, max_output_tokens: 1024, max_delegations: 6 } };
  svc.responses = { sanitize: v => String(v ?? '') };
  svc.journal = { save() {} };
  let rounds = 0;
  svc._delegate = async (active, call) => {
    const next = receipts[active.record.steps.length];
    const step = { call_id: call.id, started_at: new Date().toISOString(), receipt: next, finished_at: new Date().toISOString() };
    active.record.steps.push(step);
    active.record.executor_backend = next.backend ?? 'dsh';
    return next;
  };
  const client = {
    sanitize: v => String(v ?? ''),
    async request() {
      rounds += 1;
      return {
        output: [{ type: 'function_call', call_id: `call-${rounds}`, name: 'delegate_work', arguments: JSON.stringify({ plan: `Attempt ${rounds}`, instructions: `Run ${rounds}` }) }],
        evidence: {
          response_id: `resp-${rounds}`,
          usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20, cached_input_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0 }
        }
      };
    }
  };
  const record = {
    task_id: 'task-root', status: 'running', phase: 'planning', executor_backend: null,
    responses: [], steps: [], peer_results: [], usage: { total_tokens: 0 }, usage_unknown: false
  };
  const active = {
    rootId: 'root-1', client, record, signal: new AbortController(), deadline: Date.now() + 60000,
    handoff: { backend: 'DSH', goal: 'Fix bug', cwd: '/tmp', permissionMode: 'workspace-write', capability: 'workspace-write', constraints: '', contextSummary: '', acceptance: 'Tests pass', writes: [], writeScopes: [], commands: [] }
  };
  return { svc, active, record, getRounds: () => rounds };
}

test('SolService._coordinate escalates immediately on 3rd terminal failure with no 4th dispatch', async () => {
  const receipts = [1, 2, 3].map(n => ({ status: 'failed', backend: 'dsh', task_id: `dsh-${n}`, session_id: 'sess-1', exit_code: 1, final_reason: 'failed', answer: `fail ${n}` }));
  const { svc, active, record, getRounds } = makeService(receipts);
  await svc._coordinate(active);
  assert.equal(getRounds(), 3);
  assert.equal(record.steps.length, 3);
  assert.equal(record.status, 'failed');
  assert.equal(record.error_code, 'SOL_ATTEMPT_LIMIT');
  assert.equal(record.steps[2].receipt.task_id, 'dsh-3');
});

test('SolService._coordinate escalates on 3rd attempt failure after earlier completed attempt', async () => {
  const receipts = [
    { status: 'completed', backend: 'dsh', task_id: 'dsh-1', session_id: 'sess-1', exit_code: 0, final_reason: 'completed', answer: 'initial pass' },
    { status: 'failed', backend: 'dsh', task_id: 'dsh-2', session_id: 'sess-1', exit_code: 1, final_reason: 'failed', answer: 'fix 1 failed' },
    { status: 'failed', backend: 'dsh', task_id: 'dsh-3', session_id: 'sess-1', exit_code: 1, final_reason: 'failed', answer: 'fix 2 failed' }
  ];
  const { svc, active, record, getRounds } = makeService(receipts);
  await svc._coordinate(active);
  assert.equal(getRounds(), 3);
  assert.equal(record.steps.length, 3);
  assert.equal(record.status, 'failed');
  assert.equal(record.error_code, 'SOL_ATTEMPT_LIMIT');
  assert.equal(record.steps[2].receipt.task_id, 'dsh-3');
});

test('the coordinator reports infrastructure stops without buying another round or substituting an executor', async () => {
  const f=makeService([{status:'failed', backend:'dsh', task_id:'local-1', error_code:'BROKER_POLICY_DENIED',
    next_action:'report_infrastructure_failure',counts_toward_attempt_limit:false}]);
  await f.svc._coordinate(f.active);
  assert.equal(f.getRounds(),1);
  assert.equal(f.record.error_code,'BROKER_POLICY_DENIED');
  assert.equal(f.record.steps.length,1);
});

test('a resumed coordination respects the original executor attempt limit immediately', async () => {
  const f = makeService([{ status: 'refused', task_id: 'original-third', attempt_number: 3,
    next_action: 'supervisor_intervention_required' }]);
  await f.svc._coordinate(f.active);
  assert.equal(f.getRounds(), 1);
  assert.equal(f.record.error_code, 'SOL_ATTEMPT_LIMIT');
  assert.equal(f.record.steps[0].receipt.task_id, 'original-third');
});

test('SolService._coordinate classifies EXECUTOR_UNABLE only with a real task_id', async () => {
  const withId = makeService([{ status: 'unable', backend: 'dsh', task_id: 'dsh-unable-1', message: 'Cannot complete in scope' }]);
  await withId.svc._coordinate(withId.active);
  assert.equal(withId.record.status, 'blocked');
  assert.equal(withId.record.error_code, 'EXECUTOR_UNABLE');

  const withoutId = makeService([{ status: 'unable', backend: 'dsh', task_id: null, message: 'No task id' }]);
  await withoutId.svc._coordinate(withoutId.active);
  assert.equal(withoutId.record.status, 'blocked');
  assert.equal(withoutId.record.error_code, 'EXECUTOR_STOPPED');
});

test('SolService._delegateProviderChild preserves pre-admission refusal without ReferenceError', async () => {
  const { svc, active, record } = makeService([]);
  const refusal = Object.assign(new Error('Gemini does not support commands'), { code: 'PROVIDER_SCOPE_UNSUPPORTED', admission_state: 'not_accepted' });
  svc._localProvider = async () => { throw refusal; };
  await assert.rejects(
    () => svc._delegateProviderChild(active, 'call-peer-1', 'gemini', 'child-1', 'Run check', 'Return output', ''),
    err => err === refusal && err.code === 'PROVIDER_SCOPE_UNSUPPORTED' && err.admission_state === 'not_accepted'
  );
  assert.equal(record.peer_results.length, 1);
  const child = record.peer_results[0];
  assert.equal(child.status, 'not_accepted');
  assert.equal(child.steps[0].receipt.status, 'not_accepted');
  assert.equal(child.steps[0].receipt.task_id, null);
  assert.equal(child.steps[0].receipt.reason_code, 'PROVIDER_SCOPE_UNSUPPORTED');
  assert.match(child.steps[0].receipt.message, /Gemini does not support commands/);
});
