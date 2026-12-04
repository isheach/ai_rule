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
    const resolved = resolveRootChain({ childId });
    const out = {
      child_id: resolved.childId, root_chat_id: resolved.rootChatId,
      chain_length: resolved.chain.length, read_only: true
    };
    process.stdout.write(JSON.stringify(out) + '\n');
  } else if (cmd === 'verify-context') {
    const reference = option('--context');
    const resolved = resolveContext({ config, reference });
    process.stdout.write(JSON.stringify({ valid: true, root_chat_id: resolved.rootId, expires_at: resolved.expiresAt, read_only: true }) + '\n');
  } else {
    throw Error('usage: context --config ABS | resolve --config ABS | verify-context --config ABS --context REF');
  }
} catch (error) {
  process.stderr.write(JSON.stringify({ error: redact(error.message) }) + '\n');
  process.exit(1);
}
