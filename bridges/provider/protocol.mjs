import { providerDiagnostic } from './provider-outcome.mjs';
import { createHash } from 'node:crypto';
import { redact } from '../dsh/core.mjs';
import { PROVIDER_SESSION_ID, sameProviderPath, usesAntigravity } from './config.mjs';

const maxLineBytes = 2 * 1024 * 1024;
const geminiUsage = ['input_tokens', 'output_tokens', 'thinking_tokens', 'cache_read_tokens', 'total_tokens'];
const claudeUsage = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];
const approval = /(?:permission (?:denied|required|refused|requested|not granted)|(?:approval|confirmation|permission) (?:is )?required|requires? (?:user |manual |interactive )?(?:approval|permission|confirmation)|requires? (?:an? )?interactive (?:session|terminal|prompt)|(?:soft[-_ ]?)?denied (?:by|in) (?:the )?(?:user|policy|headless)|cannot (?:prompt|ask) (?:for|in)|PERMISSION_DENIED|not allowed to use)/i;
const authorization = /(?:authentication required|not logged in|login required|please (?:sign|log) in|run (?:`|"|')?\/login|invalid api key|unauthorized.*(?:credential|provider|auth))/i;
const badModel = /(?:invalid model\b|unknown model\b|unsupported model\b|\bmodel\b[^\r\n]*(?:not (?:recognized|available|found|supported)|does not exist|is unavailable))/i;
const displayedModel = /^[A-Za-z0-9][A-Za-z0-9 ._:/()-]{0,119}$/;

function verifiedInitTools(tools, launch) {
  if (!Array.isArray(tools) || tools.some(name => typeof name !== 'string')) return false;
  if (tools.every(name => launch.tools.includes(name))) return true;
  if (!launch.registeredToolsHash || tools.length > 100) return false;
  const fingerprint = createHash('sha256').update(JSON.stringify([...tools].sort())).digest('hex');
  return fingerprint === launch.registeredToolsHash;
}

export function sanitizeProviderText(text) {
  return redact(text)
    .replace(/\b(?:AIza[\w-]{30,}|ya29\.[\w.-]{12,}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,})\b/g, '[REDACTED]')
    .replace(/((?:api[-_ ]?key|refresh[-_ ]?token|access[-_ ]?token|authorization|password|cookie)["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, '$1[REDACTED]');
}

const readModel = value => typeof value === 'string' && displayedModel.test(value) && sanitizeProviderText(value) === value ? value : null;
const counter = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const measure = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

function usageOf(value, fields) {
  if (counter(value?.input_tokens) === null || counter(value?.output_tokens) === null) return null;
  return Object.fromEntries(fields.filter(field => counter(value[field]) !== null).map(field => [field, value[field]]));
}

function usageDelta(current, baseline) {
  if (!current || !baseline) return null;
  const commonFields = Object.keys(current).filter(field => Object.hasOwn(baseline, field));
  if (commonFields.some(field => current[field] < baseline[field])) return null;
  return Object.fromEntries(commonFields.map(field => [field, current[field] - baseline[field]]));
}

function measureDelta(current, baseline) {
  return current !== null && baseline != null && current >= baseline ? current - baseline : null;
}

function terminalFromGemini(result) {
  const status = result?.status;
  if (!['SUCCESS', 'ERROR', 'CANCELED', 'INTERRUPTED', 'INVALID', 'WAITING', 'RUNNING'].includes(status)) return null;
  const states = { SUCCESS: 'completed', ERROR: 'failed', CANCELED: 'cancelled', INTERRUPTED: 'cancelled',
    INVALID: 'failed', WAITING: 'refused', RUNNING: 'unknown_after_disconnect' };
  if (status === 'SUCCESS' && typeof result.response !== 'string') return null;
  return { status: states[status], sessionId: result.conversation_id, answer: result.response,
    error: result.error, cumulativeUsage: usageOf(result.usage, geminiUsage), usage: null,
    cumulativeTurns: counter(result.num_turns), cumulativeDurationMs: measure(result.duration_seconds) === null ? null : result.duration_seconds * 1000,
    durationMs: null, totalCostUsd: null, model: readModel(result.model), denials: 0 };
}

function terminalFromClaude(result) {
  if (typeof result.is_error !== 'boolean' || typeof result.subtype !== 'string') return null;
  const completed = result.subtype === 'success' && !result.is_error;
  if (completed && typeof result.result !== 'string') return null;
  return { status: completed ? 'completed' : 'failed', sessionId: result.session_id,
    answer: completed ? result.result : null, error: [result.errors, completed ? null : result.result].flat().filter(item => typeof item === 'string').join('\n'),
    cumulativeUsage: null, usage: usageOf(result.usage, claudeUsage), cumulativeTurns: null, cumulativeDurationMs: null,
    durationMs: measure(result.duration_ms), totalCostUsd: measure(result.total_cost_usd), model: readModel(result.model),
    denials: Array.isArray(result.permission_denials) ? result.permission_denials.length : 0 };
}

export class ProviderStream {
  constructor(task, launch, { onSession, onScopeMismatch, onReady, verifyCatalog = false }) {
    this.task = task;
    this.launch = launch;
    this.onSession = onSession;
    this.onScopeMismatch = onScopeMismatch;
    this.onReady = onReady;
    this.nativeTextOnly = task.capability === 'text-only' && (launch.permissionMode === 'strict' || task.backend === 'claude');
    this.checkCatalog = !launch.nativeTools && (verifyCatalog || !this.nativeTextOnly);
    this.pending = '';
    this.stderr = '';
    this.initialized = false;
    this.malformed = false;
    this.scopeMismatch = false;
    this.hasApprovalDenial = false;
    this.hasApprovalDiagnostic = false;
    this.toolErrors = 0;
    this.toolRequests = new Map();
    this.sessionId = null;
    this.model = null;
    this.terminal = null;
  }

  output(chunk) {
    this.pending += chunk;
    let end;
    while ((end = this.pending.indexOf('\n')) !== -1) {
      this.line(this.pending.slice(0, end));
      this.pending = this.pending.slice(end + 1);
    }
    if (this.pending.length > maxLineBytes || Buffer.byteLength(this.pending) > maxLineBytes) {
      this.pending = '';
      this.malformed = true;
    }
  }

  diagnostic(chunk) {
    this.stderr = (this.stderr + chunk).slice(-48000);
    this.hasApprovalDiagnostic ||= approval.test(this.stderr);
  }

  forbid(field = 'tool_event') {
    if (this.scopeMismatch) return;
    this.scopeMismatch = true;
    this.onScopeMismatch(field);
  }

  setSession(value) {
    if (typeof value !== 'string' || !PROVIDER_SESSION_ID.test(value)) { this.malformed = true; return; }
    if ((this.task.sessionId && value !== this.task.sessionId) || (this.sessionId && value !== this.sessionId)) return this.forbid('session');
    if (this.sessionId) return;
    this.sessionId = value;
    this.onSession(value);
  }

  init(value, sessionId, expectedMode) {
    if (this.initialized || !value) return this.forbid('initialization');
    if (!sameProviderPath(value.cwd, this.task.cwd)) return this.forbid('working_directory');
    // A text worker can announce installed tools that its native launch policy disables.
    if (this.checkCatalog && !verifiedInitTools(value.tools, this.launch)) return this.forbid('tool_registry');
    if (usesAntigravity(this.task.backend)) {
      if (this.checkCatalog && !this.launch.tools.every(tool => value.tools.includes(tool))) return this.forbid('tool_registry');
      if (!this.launch.nativeTools && value.agent !== this.launch.agent) return this.forbid('agent');
      if (value.permission_mode !== expectedMode) return this.forbid('permission_mode');
      if (value.model !== this.launch.model) return this.forbid('model');
    } else {
      if (value.permissionMode != null && value.permissionMode !== expectedMode) return this.forbid('permission_mode');
      if (Array.isArray(value.mcp_servers) && value.mcp_servers.length > 0) return this.forbid('mcp_servers');
    }
    if (typeof sessionId !== 'string' || !PROVIDER_SESSION_ID.test(sessionId)) return this.forbid('session');
    this.initialized = true;
    this.model = readModel(value.model);
    this.setSession(sessionId);
    if (this.sessionId && !this.malformed && !this.scopeMismatch) this.onReady();
  }

  tool(name) {
    if (this.launch.nativeTools) {
      if(typeof name!=='string'||!/^[a-zA-Z0-9_.:-]{1,128}$/.test(name))return this.forbid('tool_name');
    } else if (!this.launch.tools.includes(name)) return this.forbid();
    this.toolRequests.set(name, (this.toolRequests.get(name) ?? 0) + 1);
  }

  line(line) {
    if (!line.trim()) return;
    if (Buffer.byteLength(line) > maxLineBytes) { this.malformed = true; return; }
    let event;
    try { event = JSON.parse(line); } catch { this.malformed = true; return; }
    if (!event || typeof event !== 'object' || Array.isArray(event)) { this.malformed = true; return; }
    if (usesAntigravity(this.task.backend)) this.gemini(event);
    else this.claude(event);
  }

  gemini(event) {
    if (event.event === 'init') this.init(event.init, event.conversation_id, this.launch.permissionMode ?? 'request-review');
    if (event.event === 'step_update') {
      const step = event.step_update;
      if (step?.subagent_info && !this.launch.nativeTools) return this.forbid();
      const name = step?.tool_name ?? step?.tool_info?.name;
      if (this.launch.permissionMode === 'strict' && step?.step_type === 'tool' && typeof name === 'string'
        && !this.launch.tools.includes(name)) return this.forbid();
      if (step?.step_type === 'tool' && step.state === 'DONE') {
        this.tool(name);
        const error = step.tool_info?.error;
        if (error) {
          this.toolErrors += 1;
          this.hasApprovalDenial ||= approval.test(typeof error === 'string' ? error : `${error.type ?? ''} ${error.message ?? ''}`);
        }
      }
    }
    if (event.event === 'result') this.setTerminal(terminalFromGemini(event.result));
  }

  claude(event) {
    if (event.type === 'system' && event.subtype === 'init') {
      this.init(event, event.session_id, this.task.permissionMode === 'workspace-write' ? 'acceptEdits' : 'dontAsk');
    }
    if (event.type === 'assistant') {
      this.model = readModel(event.message?.model) ?? this.model;
      for (const part of Array.isArray(event.message?.content) ? event.message.content : []) {
        if (part?.type === 'tool_use' || part?.type === 'server_tool_use') this.tool(part.name);
      }
    }
    if (event.type === 'user') {
      for (const part of Array.isArray(event.message?.content) ? event.message.content : []) {
        if (part?.type === 'tool_result' && part.is_error === true) {
          this.toolErrors += 1;
          const detail = typeof part.content === 'string' ? part.content
            : (Array.isArray(part.content) ? part.content.map(block => block?.text ?? '').join(' ') : '');
          this.hasApprovalDenial ||= approval.test(detail) || /outside the original host-approved task scope/i.test(detail);
        }
      }
    }
    if (event.type === 'result') this.setTerminal(terminalFromClaude(event));
  }

  setTerminal(terminal) {
    if (!terminal || this.terminal) { this.malformed = true; return; }
    if (terminal.sessionId) this.setSession(terminal.sessionId);
    this.terminal = terminal;
  }

  finish(exitCode, signal, previous) {
    if (this.pending) this.line(this.pending);
    const end = this.terminal;
    const diagnostic = `${this.stderr}\n${end?.error ?? ''}`;
    const upstream=usesAntigravity(this.task.backend) &&
      (providerDiagnostic(end?.answer)??providerDiagnostic(end?.error)??providerDiagnostic(end?.error?.message)??providerDiagnostic(this.stderr));
    const failure = authorization.test(diagnostic) ? ['PROVIDER_AUTH_REQUIRED', 'The native CLI requires a valid local sign-in.']
      : badModel.test(diagnostic) ? ['PROVIDER_MODEL_UNAVAILABLE', 'The native CLI did not accept the configured provider model.'] : null;
    const textDelivered = this.nativeTextOnly && this.initialized && end?.status === 'completed'
      && typeof end.answer === 'string' && end.answer.trim().length > 0 && exitCode === 0 && signal == null;
    const denied = this.hasApprovalDenial || end?.denials || approval.test(end?.error ?? '') || (!textDelivered && this.hasApprovalDiagnostic);
    let status = 'unknown_after_disconnect';
    let errorCode = 'PROVIDER_OUTCOME_UNKNOWN';
    let message = 'The provider process ended without a verified terminal outcome. Query the original receipt.';
    if (this.scopeMismatch) {
      errorCode = 'PROVIDER_SCOPE_MISMATCH';
      message = 'The provider stream did not confirm the original session, workspace or allowed tools. Inspect the original receipt.';
    } else if (upstream) {
      status='failed';
      errorCode=upstream;
      message='The provider returned a diagnostic, not a task result.';
    } else if (failure && !this.initialized) {
      status = 'not_accepted';
      [errorCode, message] = failure;
    } else if (!this.malformed && end && (!['completed', 'refused'].includes(end.status) || (this.initialized && this.sessionId))) {
      if (denied) {
        status = 'refused';
        errorCode = 'PROVIDER_PERMISSION_DENIED';
        message = 'The native CLI denied a requested tool action or could not obtain approval.';
      } else if (this.nativeTextOnly && end.status === 'completed' && exitCode === 0 && signal == null && !textDelivered) {
        status = 'failed';
        errorCode = 'PROVIDER_EMPTY_RESPONSE';
        message = 'The provider completed the text task without a written answer.';
      } else if (end.status === 'completed' && exitCode === 0 && signal == null) {
        status = 'completed';
        errorCode = null;
        message = null;
      } else if (end.status !== 'unknown_after_disconnect') {
        status = end.status === 'completed' ? 'failed' : end.status;
        [errorCode, message] = failure ?? ['PROVIDER_CLI_FAILED', 'The native CLI reported a non-success outcome.'];
      }
    }
    const verified = !this.malformed && !this.scopeMismatch && !upstream && end;
    const cumulativeUsage = verified ? end.cumulativeUsage : null;
    const usage = !verified ? null : this.task.backend === 'claude' ? end.usage
      : this.task.sessionId ? usageDelta(cumulativeUsage, previous?.cumulative_usage) : cumulativeUsage;
    const durationMs = !verified ? null : this.task.backend === 'claude' ? end.durationMs
      : this.task.sessionId ? measureDelta(end.cumulativeDurationMs, previous?.cumulative_duration_ms) : end.cumulativeDurationMs;
    return {
      status, error_code: errorCode, message, session_id: this.sessionId, returned_model: end?.model ?? this.model,
      answer: verified && typeof end.answer === 'string' ? sanitizeProviderText(end.answer).slice(0, 24000) : null,
      usage, cumulative_usage: cumulativeUsage, usage_unknown: usage === null,
      num_turns: !verified ? null : this.task.sessionId ? measureDelta(end.cumulativeTurns, previous?.cumulative_num_turns) : end.cumulativeTurns,
      cumulative_num_turns: verified ? end.cumulativeTurns : null,
      duration_ms: durationMs, cumulative_duration_ms: verified ? end.cumulativeDurationMs : null,
      cumulative_estimated_cost_usd: verified ? end.totalCostUsd : null,
      estimated_cost_usd: !verified ? null : this.task.sessionId
        ? measureDelta(end.totalCostUsd, previous?.cumulative_estimated_cost_usd) : end.totalCostUsd,
      tool_requests: Object.fromEntries(this.toolRequests), tool_error_count: this.toolErrors,
      permission_denials: Number(end?.denials ?? 0) || (denied ? 1 : 0)
    };
  }
}
