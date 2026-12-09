import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { readImageAttachments } from './image-attachments.mjs';
import { runAntigravityImage } from './antigravity-image-acp.mjs';
import { providerError, SAFE_PROVIDER_KEY } from './config.mjs';
import { createIsolatedImageStore } from './isolated-image-store.mjs';
import { parseReview, reviewInstruction } from './vision-review.mjs';

const running = new Set(['preparing', 'running']);
const safeCodes = new Set(['PROVIDER_CANCELLED', 'PROVIDER_TIMEOUT', 'PROVIDER_IMAGE_PROFILE_UNVERIFIED', 'PROVIDER_IMAGE_UNSUPPORTED',
  'PROVIDER_IMAGE_INPUT_INVALID', 'PROVIDER_IMAGE_INPUT_LIMIT', 'PROVIDER_IMAGE_READ_REFUSED', 'PROVIDER_IMAGE_READER_UNAVAILABLE',
  'PROVIDER_MODEL_UNAVAILABLE', 'PROVIDER_LOGIN_REQUIRED', 'PROVIDER_ACP_SCOPE_DENIED', 'PROVIDER_ACP_STOP_UNCONFIRMED',
  'PROVIDER_IMAGE_OUTCOME_UNCONFIRMED', 'PROVIDER_RECEIPT_UNREADABLE','PROVIDER_ACP_REQUEST_FAILED','PROVIDER_ACP_DISCONNECTED',
  'PROVIDER_IMAGE_WORKER_BUSY','PROVIDER_IMAGE_CLEANUP_REQUIRED','PROVIDER_IMAGE_NETWORK_UNAVAILABLE']);

function extractVerdict(answer) {
  try {
    const { verdict } = JSON.parse(answer);
    if (verdict === 'pass' || verdict === 'needs_review') return verdict;
  } catch { /* Producer text is never part of an error or receipt. */ }
  throw providerError('PROVIDER_IMAGE_OUTCOME_UNCONFIRMED', 'The isolated provider did not return a verifiable result.', 'accepted');
}

// Admission, presentation and transport are provided only by the trusted host.
export function createIsolatedImageHost({ entry, stateDirectory, authorize, launch, attest, readerPath, onSend, timeoutMs = 8000,
    reviewOnly = false, allowLockedSelection = false, reserve, afterExit }) {
  const tasks = new Map();
  const store = createIsolatedImageStore(stateDirectory);
  if (!['pool', 'sol'].includes(entry)) throw Error('The isolated host must identify its verified entry.');
  const receipt = (task, replayed = false) => ({ task_id: task.id, backend: task.backend, status: task.status, admission_state: task.admission,
    dispatched: task.sent, attachments: task.count, replayed, ...(task.safe ?? {}) });
  const asDetached = task => !task.finished && running.has(task.status) ? { ...task, status: 'unknown_after_disconnect', admission: 'unknown',
    safe: { error_code: 'PROVIDER_IMAGE_OUTCOME_UNCONFIRMED' } } : task;

  async function execute(task, grant, prompt, paths) {
    let release;
    const deadline = AbortSignal.timeout(grant.timeoutMs ?? timeoutMs);
    const signal = AbortSignal.any([task.controller.signal, deadline]);
    try {
      if (reserve) release = await reserve(signal);
      if (signal.aborted) throw signal.reason;
      let proof;
      try { proof = await runAntigravityImage({ ...launch(grant), workspace: grant.emptyWorkspace,
        timeoutMs:grant.timeoutMs ?? timeoutMs, requestedModel: grant.model, signal, prompt:reviewOnly ? reviewInstruction(prompt,paths.length) : prompt,
        verifyIsolation: context => attest(grant, context),
        readImages: ({ signal }) => readImageAttachments({ root: grant.allowedRoot, paths, readerPath, signal }),
        onSend() { store.write(task, { sent: true, admission: 'accepted', status: 'running' }); onSend?.(task.id); } });
      } finally { if (afterExit) await afterExit(); }
      if (signal.aborted) throw signal.reason;
      const review = reviewOnly ? parseReview(proof.answer,paths.length) : {verdict:extractVerdict(proof.answer)};
      if (!allowLockedSelection && proof.reportedModels.length !== 1) throw providerError('PROVIDER_IMAGE_OUTCOME_UNCONFIRMED', 'The isolated provider did not attest the returned model.', 'accepted');
      store.write(task, { status: 'completed', safe: { ...review, model: proof.confirmedModel,
        selected_model:grant.model, model_evidence:proof.reportedModels.length ? 'response' : 'locked_session_only',
        effort: proof.confirmedEffort, actual_model: proof.reportedModels[0] ?? null } });
    } catch (error) {
      if (signal.aborted && error.code !== 'PROVIDER_IMAGE_CLEANUP_REQUIRED') error = providerError(deadline.aborted?'PROVIDER_TIMEOUT':'PROVIDER_CANCELLED','Image processing stopped.');
      const unknown = error.admission_state === 'unknown';
      const outcome = { admission: unknown ? 'unknown' : task.sent ? 'accepted' : 'not_accepted',
        status: unknown ? 'unknown_after_disconnect' : error.code === 'PROVIDER_CANCELLED' ? 'cancelled' : 'failed',
        safe: { error_code: safeCodes.has(error.code) ? error.code : 'PROVIDER_IMAGE_OUTCOME_UNCONFIRMED' } };
      try { store.write(task, outcome); } catch {
        Object.assign(task, { status: 'unknown_after_disconnect', admission: 'unknown', safe: { error_code: 'PROVIDER_RECEIPT_UNREADABLE' } });
      }
    } finally { release?.(); if (tasks.get(task.file)===task) tasks.delete(task.file); }
  }

  async function replay(task, owner, fingerprint, wait) {
    if (!task || task.entry !== entry || task.owner !== owner || task.fingerprint !== fingerprint) {
      throw providerError('PROVIDER_IMAGE_TASK_CONFLICT', 'This key belongs to a different verified task.');
    }
    if (wait) await task.finished;
    return receipt(asDetached(task), true);
  }

  async function submit(context, args, paths, wait) {
    if (typeof args.idempotencyKey!=='string'||!SAFE_PROVIDER_KEY.test(args.idempotencyKey)) throw providerError('PROVIDER_IMAGE_INPUT_INVALID', 'Supply a safe idempotency key.');
    const prompt = args.prompt ?? (reviewOnly && typeof args.goal==='string' && typeof args.acceptance==='string'
      ? args.goal+'\nReview criteria: '+args.acceptance : args.goal);
    if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > 50000) {
      throw providerError('PROVIDER_IMAGE_INPUT_INVALID', 'Supply a bounded nonempty image task description.');
    }
    const grant = authorize(context, args);
    const file = store.filename(context.rootId, args.idempotencyKey, true);
    const owner = store.owner(context.rootId, context.childId);
    const fingerprint = store.fingerprint(grant.allowedRoot, grant.backend, grant.model, prompt, args.acceptance ?? null, paths, grant.scopeEvidence ?? null);
    const existing = tasks.get(file) ?? store.read(file);
    if (existing) return replay(existing, owner, fingerprint, wait);
    const task = { file, id: randomUUID(), entry, owner, fingerprint, backend: grant.backend,
      count: paths.length, sent: false, status: 'preparing', admission: 'not_accepted', controller: new AbortController() };
    if (!store.write(task, null, true)) return replay(store.read(file), owner, fingerprint, wait);
    tasks.set(file, task);
    task.finished = execute(task, grant, prompt, paths);
    if (wait) await task.finished;
    return receipt(task);
  }

  function observe(context, args, action) {
    const file = args.idempotencyKey && store.filename(context.rootId, args.idempotencyKey, false);
    const byKey = file && (tasks.get(file) ?? store.read(file));
    const byId = !byKey && args.taskId && store.byId(context.rootId, args.taskId);
    const task = byKey || (byId && (tasks.get(byId.file) ?? byId));
    if (!task) return null;
    if (task.owner !== store.owner(context.rootId, context.childId) || task.entry !== entry ||
        (args.taskId && args.taskId !== task.id) || (args.idempotencyKey && !byKey)) {
      throw providerError('PROVIDER_IMAGE_TASK_CONFLICT', 'This task belongs to a different verified owner.');
    }
    if (action === 'get' || !task.finished || !running.has(task.status)) return receipt(asDetached(task));
    if (action === 'cancel') {
      task.controller.abort();
      return task.finished.then(() => receipt(task));
    }
    const requestedWait = Number.isSafeInteger(args.waitMs) ? args.waitMs : timeoutMs;
    const timer = new AbortController();
    return Promise.race([task.finished, delay(Math.max(1, Math.min(requestedWait, timeoutMs)), null, { signal: timer.signal, ref: false })])
      .then(() => receipt(task)).finally(() => timer.abort());
  }

  return Object.freeze({ submit, observe,
    owns(rootId,key) { const file=key && store.filename(rootId,key,false);return !!(file && (tasks.get(file)||store.read(file))); },
    active:()=>tasks.size,
    async close(){const live=[...tasks.values()];for(const task of live)task.controller.abort();await Promise.allSettled(live.map(t=>t.finished));}
  });
}
