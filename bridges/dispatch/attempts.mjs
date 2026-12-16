// A retry belongs to the failed execution and its verified native session.
// New work after a successful turn starts a separate attempt sequence.
export const MAX_ATTEMPTS = 3;
const failed = new Set(['failed', 'timed_out', 'refused']);

// These are verified local stops. A timeout or an indeterminate remote outcome
// is deliberately not classified from free-form model text or a missing bill.
export function infrastructureFailure(task) {
  if (task?.backend !== 'dsh' || !['failed','not_accepted'].includes(task.status)) return null;
  if (task.status === 'not_accepted' && task.error_code === 'DSH_PREFLIGHT_FAILED') return 'worker_preflight';
  if (task.status !== 'failed') return null;
  if (task.quota_check && task.error_code?.startsWith('OPENCODE_GO_')) return 'quota_gate';
  if (/^(?:DSH_IMAGE_|PROVIDER_IMAGE_)/.test(task.error_code) && task.inference_error_code === task.error_code) return 'image_route';
  // A finished worker with an explicit transport failure never received this
  // inference. The remote outcome/bill is still unknown. No automatic replay.
  if (task.error_code === task.inference_error_code &&
      ['OPENCODE_GO_LOCAL_TIMEOUT','OPENCODE_GO_UPSTREAM_UNKNOWN','OPENCODE_GO_RESPONSE_INVALID'].includes(task.error_code)) return 'inference_unconfirmed';
  if (task.error_code === task.inference_error_code && (task.error_code==='OPENCODE_GO_UPSTREAM_UNAVAILABLE' ||
      (task.error_code==='OPENCODE_GO_UPSTREAM_HTTP' && [408,429,500,502,503,504].includes(task.upstream_http_status)))) return 'inference_transport';
  if (task.error_code === task.inference_error_code && ['BROKER_POLICY_DENIED','BROKER_PROTOCOL','BROKER_INPUT_LIMIT'].includes(task.error_code)) {
    return 'local_broker';
  }
  return null;
}

// Read pre-upgrade chains without editing historical receipts or resetting
// real failures. Only discount a complete, unambiguous chain on this DSF.
export function managedAttempt(task, tasks) {
  if (!task || task.backend !== 'dsh' || !(task.attempt_number > 1) ||
      !task.original_task_id || !task.dsf_id) return task;
  const ordinal = row => row.dispatch_number ?? row.attempt_number ?? 1;
  const end = ordinal(task);
  const rows = Object.values(tasks).filter(row => row.backend === 'dsh' && row.dsf_id === task.dsf_id &&
    (row.original_task_id ?? row.id) === task.original_task_id &&
    ordinal(row) <= end).sort((a,b) => ordinal(a) - ordinal(b));
  if (rows.length !== end || rows[0].id !== task.original_task_id || rows.at(-1).id !== task.id ||
      rows.some((row,i) => ordinal(row) !== i + 1) ||
      rows.slice(0,-1).some(row=>!failed.has(row.status) && row.status!=='not_accepted')) return task;
  const discount = rows.slice(0,-1).filter(infrastructureFailure).length;
  return { ...task, dispatch_number: end, attempt_number: end - discount };
}

export function declaredInability(record) {
  if (record.status !== 'completed' || typeof record.idempotency_key !== 'string') return false;
  const text = record.answer ?? record.receipt?.answer;
  if (typeof text !== 'string' || text.length > 4096) return false;
  try {
    const result = JSON.parse(text);
    return result?.executor_outcome === 'unable_to_complete' && result.task_key === record.idempotency_key
      && typeof result.reason === 'string' && result.reason.trim().length > 0;
  } catch { return false; }
}

export function attemptDisposition(record) {
  const number = record.attempt_number ?? 1;
  if (declaredInability(record)) return 'executor_requested_help';
  if (infrastructureFailure(record)) return 'report_infrastructure_failure';
  if (failed.has(record.status)) return number >= MAX_ATTEMPTS ? 'supervisor_intervention_required' : 'report_failure';
  if (record.status === 'not_accepted') return number >= MAX_ATTEMPTS ? 'supervisor_intervention_required' : 'report_admission_failure';
  if (record.status === 'completed') return 'review_result';
  if (record.status === 'cancelled' || record.status === 'schedule_stopped') return 'report_stop';
  return 'observe_original';
}

export function continuationAttempt(previous) {
  if (!previous) return {};
  const action = attemptDisposition(previous);
  if (action === 'supervisor_intervention_required' || action === 'executor_requested_help') {
    throw Object.assign(new Error('The original execution requires supervisor intervention. Inspect its receipt.'), {
      code: 'EXECUTOR_INTERVENTION_REQUIRED', admission_state: 'not_accepted', status: 409
    });
  }
  if (!['report_failure', 'report_admission_failure', 'report_infrastructure_failure'].includes(action)) return {};
  return {
    attempt_number: (previous.attempt_number ?? 1) + (action === 'report_infrastructure_failure' ? 0 : 1),
    ...(previous.backend === 'dsh' ? { dispatch_number: (previous.dispatch_number ?? previous.attempt_number ?? 1) + 1 } : {}),
    original_task_id: previous.original_task_id ?? previous.task_id ?? previous.id
  };
}

export function attemptReceipt(record) {
  const issue = infrastructureFailure(record);
  return { attempt_number: record.attempt_number ?? 1, max_attempts: MAX_ATTEMPTS,
    ...(record.backend === 'dsh' ? { dispatch_number: record.dispatch_number ?? record.attempt_number ?? 1 } : {}),
    ...(issue ? { failure_origin:issue, counts_toward_attempt_limit:false, executor_failures:(record.attempt_number ?? 1)-1 } : {}),
    ...(issue==='inference_unconfirmed'?{upstream_outcome:'unknown',automatic_replay:false}:{}),
    original_task_id: record.original_task_id ?? record.task_id ?? record.id,
    next_action: attemptDisposition(record) };
}
