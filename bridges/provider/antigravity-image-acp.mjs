import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { providerError } from './config.mjs';

const IMAGE_BYTES = 12 * 1024 * 1024;
const FRAME_BYTES = Math.ceil(IMAGE_BYTES / 3) * 4 + 160 * 1024;
const BLOCKED_UPDATE = new Set(['tool_call', 'tool_call_update', 'subagent_update', 'session_message', 'elicitation']);
const name = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,100}$/.test(value) ? value : null;
const failure = (code, message, sent = false) => providerError(code, message, sent ? 'accepted' : 'not_accepted');

function optionsFor(option) {
  if (!Array.isArray(option?.options)) return [];
  return option.options.flatMap(item => Array.isArray(item?.options) ? optionsFor(item) : [item?.value]);
}

function selectOption(options, kind) {
  const candidates = (Array.isArray(options) ? options : []).filter(item => item?.category === kind
    || item?.name === (kind === 'model' ? 'Model' : 'Thinking Level'));
  return candidates.length === 1 && name(candidates[0].id) ? candidates[0] : null;
}

export function imagePromptBlocks(prompt, images) {
  if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > 50000 || !Array.isArray(images)
    || images.length < 1 || images.length > 4) throw failure('PROVIDER_IMAGE_INPUT_INVALID', 'Provide bounded text and one to four validated images.');
  let bytes = 0;
  const parts = images.map(image => {
    if (!Buffer.isBuffer(image?.bytes) || image.bytes.length === 0 || !['image/png', 'image/jpeg'].includes(image.mimeType)) {
      throw failure('PROVIDER_IMAGE_INPUT_INVALID', 'An image was not validated as PNG or JPEG.');
    }
    bytes += image.bytes.length;
    return { type: 'image', mimeType: image.mimeType, data: image.bytes.toString('base64') };
  });
  if (bytes > IMAGE_BYTES) throw failure('PROVIDER_IMAGE_INPUT_LIMIT', 'The combined image data exceeds its limit.');
  return [{ type: 'text', text: prompt }, ...parts];
}

function openConnection(child, signal, state, onBlocked) {
  const decoder = new StringDecoder('utf8');
  const pending = new Map();
  const receivedModels = new Set();
  const answer = [];
  const updates = new Set();
  let nextId = 0;
  let buffer = '', size = 0, error = null;
  const closed = once(child, 'close').then(([exit, stopped]) => ({ exit, stopped }), () => ({ exit: null, stopped: null }));
  const fail = value => {
    if (error) return;
    error = value;
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
  };
  const send = value => {
    if (child.stdin.destroyed || child.stdin.writableEnded) return false;
    const line = JSON.stringify({ jsonrpc: '2.0', ...value });
    if (Buffer.byteLength(line) > FRAME_BYTES) throw failure('PROVIDER_IMAGE_INPUT_LIMIT', 'The ACP request exceeds its limit.', state.sent);
    child.stdin.write(`${line}\n`);
    return true;
  };
  const methodError = () => failure('PROVIDER_ACP_SCOPE_DENIED', 'A tool or client-side operation was blocked.', state.sent);
  const reported = value => {
    if (value === undefined || value === null) return;
    const model = name(value);
    if (!model || (model !== state.model && model !== state.requested)) {
      fail(failure('PROVIDER_IMAGE_OUTCOME_UNCONFIRMED', 'The reported model differs from the locked selection.', state.sent));
    } else receivedModels.add(model);
  };
  const checkMeta = obj => {
    for (const key of ['model','modelId','model_id','modelVersion','model_version','responseModel','response_model','actualModel','actual_model']) reported(obj?.[key]);
  };
  const handle = line => {
    let value;
    try { value = JSON.parse(line); }
    catch { fail(failure('PROVIDER_ACP_INVALID_REPLY', 'The provider returned an invalid ACP frame.', state.sent)); return; }
    if (value?.jsonrpc !== '2.0') { fail(failure('PROVIDER_ACP_INVALID_REPLY', 'The provider used an unexpected ACP protocol.', state.sent)); return; }
    if (typeof value.method === 'string' && Object.hasOwn(value, 'id')) {
      const reply = value.method === 'session/request_permission'
        ? { result: { outcome: { outcome: 'cancelled' } } }
        : { error: { code: -32601, message: 'Client-side operations are disabled.' } };
      send({ id: value.id, ...reply });
      onBlocked?.(value.method === 'session/request_permission' ? 'permission-request' : 'client-operation');
      fail(methodError());
      return;
    }
    if (value.method === 'session/update') {
      const params = value.params;
      if (state.session && params?.sessionId !== state.session) {
        fail(failure('PROVIDER_ACP_SESSION_MISMATCH', 'ACP responded for an unexpected session.', state.sent)); return;
      }
      const update = params?.update;
      const type = name(update?.sessionUpdate);
      if (!type) return;
      updates.add(type);
      if (BLOCKED_UPDATE.has(type)) { onBlocked?.('tool-update'); fail(methodError()); return; }
      if (state.sent && type === 'config_option_update') {
        if (!Array.isArray(update.configOptions)) { fail(failure('PROVIDER_IMAGE_OUTCOME_UNCONFIRMED','Invalid configuration update.',true)); return; }
        for (const opt of update.configOptions) {
          if (!opt || typeof opt!=='object') { fail(failure('PROVIDER_IMAGE_OUTCOME_UNCONFIRMED','Invalid configuration update.',true)); return; }
          if ((opt.id === state.modelKey && opt.currentValue !== state.model) ||
              (opt.id === state.effortKey && opt.currentValue !== state.effort)) {
            fail(failure('PROVIDER_IMAGE_OUTCOME_UNCONFIRMED','The session selection changed while processing the image.', true));
          }
        }
      }
      if (state.sent && ['agent_message_chunk','usage_update','session_info_update'].includes(type)) {
        for (const obj of [update, update._meta, params._meta, update.usage]) checkMeta(obj);
      }
      if (state.sent && type === 'agent_message_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
        size += Buffer.byteLength(update.content.text);
        if (size > 50000) { fail(failure('PROVIDER_ACP_OUTPUT_LIMIT', 'The provider response exceeds its output limit.', true)); return; }
        answer.push(update.content.text);
        reported(update.model);
        reported(update._meta?.responseModel);
      }
      return;
    }
    if (typeof value.method === 'string' && /^(?:fs|terminal|mcp|tool)\//.test(value.method)) {
      onBlocked?.('client-notification'); fail(methodError()); return;
    }
    if (value.method !== undefined || !pending.has(value.id)) return;
    const match = pending.get(value.id);
    pending.delete(value.id);
    if (value.error) {
      const login = value.error.code === -32000 && /authentication required|not logged in|sign in/i.test(String(value.error.message));
      match.reject(failure(login ? 'PROVIDER_LOGIN_REQUIRED' : 'PROVIDER_ACP_REQUEST_FAILED',
        login ? 'The Antigravity account needs local sign-in.' : 'The provider rejected the ACP request.', state.sent));
    } else match.resolve(value.result);
  };
  child.stdout.on('data', chunk => {
    if (error) return;
    buffer += decoder.write(chunk);
    let end;
    while (!error && (end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (Buffer.byteLength(line) > FRAME_BYTES) { fail(failure('PROVIDER_ACP_OUTPUT_LIMIT', 'An ACP frame exceeded its limit.', state.sent)); break; }
      if (line.trim()) handle(line);
    }
    if (Buffer.byteLength(buffer) > FRAME_BYTES) fail(failure('PROVIDER_ACP_OUTPUT_LIMIT', 'An ACP frame exceeded its limit.', state.sent));
  });
  if (state.checkNative) {
    let attestation = '';
    child.stderr.on('data', bytes => {
      attestation += bytes.toString('ascii');
      if (attestation.length > 80 || !'VERIFIED_APPCONTAINER_JOB_ONE_STRICT_SETTINGS'.startsWith(attestation.trim())) {
        fail(failure('PROVIDER_IMAGE_PROFILE_UNVERIFIED','The dedicated host failed its integrity check.',state.sent));
      }
      state.nativeReady = attestation.trim() === 'VERIFIED_APPCONTAINER_JOB_ONE_STRICT_SETTINGS';
    });
  } else child.stderr.resume();
  child.stdin.on('error', () => fail(failure('PROVIDER_ACP_DISCONNECTED', 'The provider connection ended.', state.sent)));
  void closed.then(() => fail(failure('PROVIDER_ACP_DISCONNECTED', 'The provider connection ended.', state.sent)));
  const abort = () => fail(failure(signal.reason?.name === 'TimeoutError' ? 'PROVIDER_TIMEOUT' : 'PROVIDER_CANCELLED',
    'The image task was stopped.', state.sent));
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  return {
    request(method, params, beforeWrite) {
      if (error) return Promise.reject(error);
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        try {
          beforeWrite?.();
          if (!send({ id, method, params })) fail(failure('PROVIDER_ACP_DISCONNECTED', 'The provider connection ended.', state.sent));
        } catch (cause) { fail(cause); }
      });
    },
    report(result) {
      for (const obj of [result,result?._meta,result?.usage]) checkMeta(obj);
      if (error) throw error;
      return { answer: answer.join(''), reportedModels: [...receivedModels], updateTypes: [...updates] };
    },
    stop() {
      signal.removeEventListener('abort', abort);
      if (state.sent && state.session && error) send({ method: 'session/cancel', params: { sessionId: state.session } });
      child.stdin.end();
      return (async () => {
        const graceful = await Promise.race([closed, delay(1000, null, { ref: false })]);
        if (graceful) return graceful;
        child.kill();
        return Promise.race([closed, delay(2000, null, { ref: false })]);
      })();
    }
  };
}

// Options come from the trusted host, never from an MCP caller. The independent
// attestation must pass after session setup and before reading the image bytes.
async function runAcpTurn({ executable, args, env, workspace, requestedModel, makeParts,
  verifyIsolation, timeoutMs = 120000, signal, onSend, onBlocked, requireNativeWorker = false }) {
  const match = /^(gemini-[a-z0-9-]+|claude-[a-z0-9-]+)-(low|medium|high|xhigh|max)$/.exec(requestedModel ?? '');
  if (!match || typeof verifyIsolation !== 'function' || typeof makeParts !== 'function') {
    throw failure('PROVIDER_IMAGE_PROFILE_UNVERIFIED', 'No verified image admission configuration is available.');
  }
  const [, targetModel, targetEffort] = match;
  const deadline = AbortSignal.timeout(timeoutMs);
  const stopSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  if (stopSignal.aborted) throw failure('PROVIDER_CANCELLED', 'The image task was stopped.');
  const child = spawn(executable, args, { cwd: workspace, env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
  const state = { session: null, sent: false, requested: requestedModel, model: targetModel, effort: targetEffort, checkNative: requireNativeWorker };
  const conn = openConnection(child, stopSignal, state, onBlocked);
  try {
    const hello = await conn.request('initialize', { protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'ai-rule-dsh', title: 'DSH controlled image review', version: '1.0.0' } });
    if (hello?.protocolVersion !== 1 || hello.agentCapabilities?.promptCapabilities?.image !== true) {
      throw failure('PROVIDER_IMAGE_UNSUPPORTED', 'The official ACP client did not offer image input.');
    }
    const opened = await conn.request('session/new', { cwd: workspace, mcpServers: [] });
    state.session = name(opened?.sessionId);
    if (!state.session) throw failure('PROVIDER_ACP_INVALID_REPLY', 'ACP did not return a usable session ID.');
    const modelOption = selectOption(opened.configOptions, 'model');
    if (!optionsFor(modelOption).includes(targetModel)) throw failure('PROVIDER_MODEL_UNAVAILABLE', 'That model is absent from the official ACP session catalog.');
    const { configOptions: selected } = await conn.request('session/set_config_option', { sessionId: state.session, configId: modelOption.id, value: targetModel }) ?? {};
    const effortOption = selectOption(selected, 'thought_level');
    if (selectOption(selected, 'model')?.currentValue !== targetModel || !optionsFor(effortOption).includes(targetEffort)) {
      throw failure('PROVIDER_MODEL_UNAVAILABLE', 'ACP did not confirm the requested model and offer its thinking level.');
    }
    const { configOptions: confirmed } = await conn.request('session/set_config_option', { sessionId: state.session, configId: effortOption.id, value: targetEffort }) ?? {};
    if (selectOption(confirmed, 'model')?.currentValue !== targetModel || selectOption(confirmed, 'thought_level')?.currentValue !== targetEffort) {
      throw failure('PROVIDER_MODEL_UNAVAILABLE', 'ACP did not confirm the requested model and thinking level.');
    }
    state.modelKey = modelOption.id;
    state.effortKey = effortOption.id;
    if ((requireNativeWorker && !state.nativeReady) || await verifyIsolation({ sessionId: state.session, signal: stopSignal }) !== true) {
      throw failure('PROVIDER_IMAGE_PROFILE_UNVERIFIED', 'The application could not attest tool denial and isolated conversation storage.');
    }
    const imageInput = await makeParts(stopSignal);
    if (stopSignal.aborted) throw failure('PROVIDER_CANCELLED', 'The image task was stopped.');
    const result = await conn.request('session/prompt', { sessionId: state.session, prompt: imageInput }, () => {
      onSend?.();
      state.sent = true;
    });
    if (result?.stopReason !== 'end_turn') throw failure('PROVIDER_IMAGE_OUTCOME_UNCONFIRMED', 'The provider did not finish the image turn normally.', true);
    const proof = conn.report(result);
    if (!proof.answer || proof.reportedModels.some(model => model !== targetModel && model !== requestedModel)) {
      throw failure('PROVIDER_IMAGE_OUTCOME_UNCONFIRMED', 'The provider did not confirm this image turn.', true);
    }
    if (Object.hasOwn(hello.agentCapabilities.sessionCapabilities ?? {}, 'close')) {
      await conn.request('session/close', { sessionId: state.session });
    }
    return { ...proof, confirmedModel: targetModel, confirmedEffort: targetEffort, sessionId: state.session, stopReason: result.stopReason };
  } finally {
    const stopped = await conn.stop();
    if (!stopped || (requireNativeWorker && stopped.exit !== 0 && state.sent && !stopSignal.aborted)) {
      throw providerError('PROVIDER_ACP_STOP_UNCONFIRMED', 'The image worker exit could not be confirmed.', state.sent ? 'unknown' : 'not_accepted');
    }
  }
}

export function runAntigravityImage(options) {
  const { prompt, readImages, ...host } = options;
  if (typeof readImages !== 'function') throw failure('PROVIDER_IMAGE_PROFILE_UNVERIFIED', 'No verified image reader is available.');
  return runAcpTurn({ ...host, makeParts: async signal => imagePromptBlocks(prompt, await readImages({ signal })) });
}

// Internal fixture runner. The public image path always uses runAntigravityImage.
export function runAntigravityPermissionProbe(options) {
  const { prompt, ...host } = options;
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 1500) throw Error('Invalid synthetic permission probe.');
  return runAcpTurn({ ...host, makeParts: () => [{ type: 'text', text: prompt }] });
}
