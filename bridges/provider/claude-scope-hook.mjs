// Invoked by Claude Code as its native PreToolUse hook, in exec form.
import fs from 'node:fs';
import { hostAllowsWrite } from '../pool/host.mjs';
import { canonicalFileWithin, exactWriteFor, pathKey, scopeAllows, sha256 } from '../hy4/policy.mjs';

function verifyEvent(scope, event) {
  if (event?.hook_event_name !== 'PreToolUse' || typeof event.cwd !== 'string' || !event.tool_input
    || pathKey(fs.realpathSync.native(event.cwd)) !== pathKey(scope.cwd)) return false;
  const { tool_name: tool, tool_input: input } = event;
  if (tool === 'Bash') {
    return typeof input.command === 'string' && scope.commands.includes(input.command)
      && input.run_in_background !== true && input.dangerouslyDisableSandbox !== true;
  }
  if (!['Edit', 'Write'].includes(tool)) return false;
  const target = canonicalFileWithin(scope.cwd, input.file_path, 'provider write');
  if (scope.hostWriteRules && !hostAllowsWrite({ workspaceWrite: true, writeRules: scope.hostWriteRules }, target)) return false;
  const exists = fs.existsSync(target);
  if (tool === 'Edit' && (!exists || typeof input.old_string !== 'string' || typeof input.new_string !== 'string')) return false;
  if (tool === 'Write' && typeof input.content !== 'string') return false;
  if (!scope.writes.length && !scope.writeScopes.length) return true;
  const operation = tool === 'Edit' ? 'edit' : exists ? 'replace' : 'create';
  const exact = exactWriteFor(scope.writes, target);
  if (!exact) return scopeAllows(scope.writeScopes, target, operation);
  const modeMatches = exact.mode === 'write' ? operation === 'create' || operation === 'replace' : exact.mode === operation;
  return modeMatches && (!exact.content_sha256 || sha256(input.content) === exact.content_sha256);
}

let decision = 'deny';
const event = (() => {
  try { return JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return null; }
})();
try {
  const scope = JSON.parse(process.env.AI_RULE_CLAUDE_SCOPE);
  if (verifyEvent(scope, event)) decision = event.tool_name === 'Bash' ? 'allow' : null;
} catch { /* inability to verify any path, command or authorization is denied */ }

const response = decision ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision,
  permissionDecisionReason: decision === 'deny' ? 'The request falls outside the original host-approved task scope.' : 'The request matches the original host-approved task scope.' } } : {};
process.stdout.write(JSON.stringify(response) + '\n');
