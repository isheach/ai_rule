#!/usr/bin/env node
// Trusted local host helper. It issues a short-lived opaque context AFTER an
// exact Codex parent-chain lookup. It never prints a lease and has no
// --root/--child production override.
import path from 'node:path';
import { loadPoolConfig } from './service.mjs';
import { issueContext, resolveContext } from './context.mjs';
import { resolveRootChain } from './host.mjs';
import { redact } from '../dsh/core.mjs';
import { identityFor, RuntimeClient } from '../runtime/client.mjs';
import { grantSummary, hostExecutionGrant, narrowExecutionGrant, preflightExecution } from '../execution-permissions.mjs';

const argv = process.argv.slice(2);
const cmd = argv[0];
function option(name) {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw Error(`Missing value for ${name}`);
  return argv[i + 1];
}
try {
  const configPath = option('--config');
  if (!configPath || !path.isAbsolute(configPath)) throw Error('--config ABS is required');
  const config = loadPoolConfig(configPath);
  if (cmd === 'context') {
    const issued = issueContext({ config });
    process.stdout.write(JSON.stringify(issued) + '\n');
  } else if (cmd === 'worker-settings') {
    if (!config.runtime_config) throw Error('Worker settings require the managed runtime.');
    const fields = { '--backend': 'backend', '--model': 'model', '--effort': 'reasoningEffort', '--ref': 'settingsRef', '--save-as': 'saveAs' };
    const selection = {};
    const seen = new Set();
    for (let i = 1; i < argv.length; i += 2) {
      const flag = argv[i];
      if ((flag !== '--config' && !Object.hasOwn(fields, flag)) || seen.has(flag)) throw Error('Invalid worker-settings option.');
      seen.add(flag);
      const value = option(flag);
      if (flag !== '--config') selection[fields[flag]] = value;
    }
    const runtime = new RuntimeClient(config.runtime_config);
    const sessionsRoot = runtime.config.central?.sessionsRoot;
    const { context_ref: reference } = issueContext({ config, sessionsRoot });
    const context = resolveContext({ config, reference, sessionsRoot, inspectCaller: true });
    const result = await runtime.call(Object.keys(selection).length ? 'setExecutorSettings' : 'getExecutorSettings',
      identityFor(context, 'subscription', config.allow_write), selection);
    process.stdout.write(JSON.stringify(result) + '\n');
  } else if (cmd === 'resolve') {
    const childId = process.env.CODEX_THREAD_ID;
    if (!childId) throw Error('CODEX_THREAD_ID is unavailable; refusing to guess a root');
    const resolved = resolveRootChain({ childId, inspectCaller: true, allowRoot: Boolean(config.runtime_config) });
    const cwd = resolved.childCwd ?? resolved.rootCwd;
    const inherited = cwd && !config.runtime_config ? hostExecutionGrant({
      rootId: resolved.rootChatId, childId: resolved.childId, chainLength: resolved.chain.length,
      writeRules: resolved.writeRules,
      workspaceWrite: resolved.workspaceWrite, caller: resolved.caller,
      rootCwd: resolved.rootCwd, childCwd: resolved.childCwd
    }, { projectRoot: config.workspace_root, cwd }) : null;
    const grant = inherited ? narrowExecutionGrant(inherited, { write: config.allow_write && inherited.write === true }) : null;
    const out = {
      child_id: resolved.childId, root_chat_id: resolved.rootChatId,
      chain_length: resolved.chain.length, read_only: true,
      model_call: false, task_created: false,
      ...(grant ? { execution_permission: grantSummary(grant) } : { execution_permission: null })
    };
    process.stdout.write(JSON.stringify(out) + '\n');
  } else if (cmd === 'preflight') {
    const reference = option('--context');
    const cwd = option('--cwd');
    if (!reference || !cwd) throw Error('preflight requires --context REF --cwd ABS');
    const backend = option('--backend');
    if (!backend && !config.runtime_config) {
      process.stdout.write(JSON.stringify({ok:true,backend:'current-chat',model_call:false,task_created:false})+'\n');
      process.exit(0);
    }
    const permissionMode = option('--permission-mode');
    const capability = option('--capability');
    const context = resolveContext({ config, reference, inspectCaller: true });
    let result;
    if (config.runtime_config) {
      const client = new RuntimeClient(config.runtime_config);
      result = await client.call('preflight', identityFor(context, 'subscription', config.allow_write), {
        cwd, backend, permissionMode, capability, model: option('--model'),
        ...(argv.includes('--accept-antigravity-usage') ? { acceptAntigravityUsage: true } : {})
      });
    } else {
      const inherited = hostExecutionGrant(context, { projectRoot: config.workspace_root, cwd });
      const grant = narrowExecutionGrant(inherited, { write: config.allow_write && inherited.write });
      if (backend && backend.toLowerCase() !== 'dsh') throw Error('This standalone preflight supports the DSH entry only.');
      const write = capability === 'workspace-write' || (grant.write && (!capability || capability === 'default'));
      result = preflightExecution({ grant, backend, capability, permissionMode: permissionMode ?? (write ? 'workspace-write' : 'read-only') });
    }
    process.stdout.write(JSON.stringify({ ...result, context_root: context.rootId, context_child: context.childId }) + '\n');
  } else if (cmd === 'verify-context') {
    const reference = option('--context');
    const resolved = resolveContext({ config, reference });
    process.stdout.write(JSON.stringify({ valid: true, root_chat_id: resolved.rootId, expires_at: resolved.expiresAt, read_only: true }) + '\n');
  } else {
    throw Error('usage: context --config ABS | resolve --config ABS | preflight --config ABS --context REF --cwd ABS [--backend dsh|Gemini|Antigravity Claude] | verify-context --config ABS --context REF');
  }
} catch (error) {
  process.stderr.write(JSON.stringify({ error: redact(error.message) }) + '\n');
  process.exit(1);
}
