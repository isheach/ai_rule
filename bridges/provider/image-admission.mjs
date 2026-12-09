import { providerError } from './config.mjs';
import { validateImageAttachmentPaths } from './image-attachments.mjs';

export const imageToolFields = {
  imageAttachments: {
    type: 'array', minItems: 1, maxItems: 4,
    description: 'Explicit local PNG or JPEG files relative to the authorized project. Preserve list order. File contents are never accepted in this field.',
    items: { type: 'object', additionalProperties: false, required: ['relativePath'], properties: {
      relativePath: { type: 'string', minLength: 1, maxLength: 240 }
    } }
  },
  acceptImageAttachments: {
    type: 'boolean', description: 'Explicit, per-task consent to send exactly these local attachments to Google Antigravity.'
  }
};

export function validateImageRequest(input) {
  if (!Object.hasOwn(input ?? {}, 'imageAttachments') && !Object.hasOwn(input ?? {}, 'acceptImageAttachments')) return null;
  const paths = input.imageAttachments;
  if (!Array.isArray(paths) || paths.some(item => !item || !Object.hasOwn(item, 'relativePath') || Object.keys(item).length !== 1)) {
    throw providerError('PROVIDER_IMAGE_INPUT_INVALID', 'Supply explicit project-relative PNG or JPEG attachment paths.');
  }
  const normalized = validateImageAttachmentPaths(paths.map(item => item.relativePath));
  if (input.acceptImageAttachments !== true || input.acceptAntigravityUsage !== true) {
    throw providerError('PROVIDER_IMAGE_CONSENT_REQUIRED', 'This task requires two separate approvals: the user must explicitly select these exact images with acceptImageAttachments:true, and the responsible authorized coordinator must approve Antigravity usage with acceptAntigravityUsage:true.');
  }
  if (!['gemini', 'Gemini', 'antigravity-claude', 'Antigravity Claude'].includes(input.backend) ||
      input.permissionMode !== 'read-only' || input.capability !== 'text-only' || input.sessionId !== undefined ||
      ['writes', 'writeScopes', 'commands'].some(field => input[field]?.length)) {
    throw providerError('PROVIDER_IMAGE_SCOPE_UNSUPPORTED', 'Use a fresh, read-only Antigravity session with no file or command grants.');
  }
  return normalized;
}

// A successful capability handshake never overrides the host containment gate.
export function rejectUntilImageProviderVerified(input) {
  if (validateImageRequest(input)) {
    throw providerError('PROVIDER_IMAGE_PROFILE_UNVERIFIED', 'This installation has not verified the contained Antigravity image worker. No attachment was opened.');
  }
}

// Only the authenticated, central runtime can open images. Neither MCP accepts
// caller-provided provider settings, worker binaries or profile attestations.
export async function startImageReview(runtime, identity, args, wait, onRun) {
  const {context, ...input} = args;
  if (!runtime?.config?.central) rejectUntilImageProviderVerified(args);
  const call = (action, input) => runtime.call('image',identity,{action,input});
  let result = await call('start',input);
  if (!wait || result.replayed) return result;
  const handle = {idempotencyKey:input.idempotencyKey,taskId:result.task_id};
  onRun?.({cancel:()=>call('cancel',handle)});
  const end = Date.now()+Math.min(input.timeoutMs??150000,150000)+12000;
  while (['preparing','running'].includes(result.status) && Date.now()<end) {
    result=await call('wait',{...handle,waitMs:10000});
  }
  return result;
}
