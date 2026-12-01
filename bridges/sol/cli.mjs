#!/usr/bin/env node
import { redact } from '../dsh/core.mjs';
import { issueContext, resolveContext } from '../pool/context.mjs';
import { discardLegacyEnvironment, loadSolConfig, SERVICE } from './config.mjs';
import { ResponsesClient } from './responses.mjs';
import { DispatchPaths, callPathTool } from '../dispatch/path-store.mjs';
import { PATH_PROPERTIES } from '../dispatch/path.mjs';
import { readDispatchFlag } from '../dispatch/cli.mjs';

const pathCommands = {
  'dispatch-path-status': 'get_dispatch_path', 'set-dispatch-path': 'set_dispatch_path',
  'hold-dispatch-path': 'hold_dispatch_path', 'release-dispatch-path': 'release_dispatch_path',
  'entry-structure-status': 'get_dispatch_path', 'set-entry-structure': 'set_dispatch_path'
};

function pathArguments(command, extra) {
  if (command === 'set-entry-structure' && extra.length === 1) return { entryStructure: extra[0] };
  const action = pathCommands[command];
  if (action === 'get_dispatch_path' && extra.length) throw Error('Path status takes no overrides.');
  const args = {};
  for (let index = 0; index < extra.length; index += 2) {
    const flag = extra[index];
    const value = extra[index + 1];
    if (flag === '--hold-id' && !args.holdId && ['hold_dispatch_path', 'release_dispatch_path'].includes(action) && value) {
      args.holdId = value;
      continue;
    }
    const [key, selected] = readDispatchFlag(flag, value);
    if (action === 'release_dispatch_path' || !Object.hasOwn(PATH_PROPERTIES, key) || Object.hasOwn(args, key)) throw Error('Invalid call-path flag.');
    args[key] = selected;
  }
  return args;
}

let responses;
try {
  const [command, flag, filename, ...extra] = process.argv.slice(2);
  const probe = { 'verify-api': '--accept-api-charges', 'verify-luna-api': '--accept-luna-charges' };
  const consent = Object.hasOwn(probe, command) ? probe[command] : null;
  const pathAction = Object.hasOwn(pathCommands, command) ? pathCommands[command] : null;
  if (flag !== '--config' || (!pathAction && (!['context', 'broker-status', 'luna-status', ...Object.keys(probe)].includes(command)
    || (consent ? extra.length !== 1 || extra[0] !== consent : extra.length !== 0)))) {
    throw Error('Use context, broker-status, luna-status or dispatch-path-status --config ABS, or use set/hold/release-dispatch-path with call-path flags. A verify command sends a billable model request and requires explicit consent.');
  }
  const config = loadSolConfig(filename);
  discardLegacyEnvironment(config);
  let result;
  if (command === 'context') result = issueContext({ config: config.contextConfig, purpose: SERVICE });
  else if (pathAction) {
    const { context_ref: reference } = issueContext({ config: config.contextConfig, purpose: SERVICE });
    const context = resolveContext({ config: config.contextConfig, purpose: SERVICE, reference });
    result = callPathTool(new DispatchPaths(config.pool, config.stateDir), pathAction, context, pathArguments(command, extra));
    if (command.includes('entry-structure')) result = { ...result, entry_structure: result.dispatch_path.entryStructure, entry_structure_source: result.path_source };
  }
  else {
    responses = new ResponsesClient({ config });
    if (command === 'luna-status' || command === 'verify-luna-api') responses = responses.forPeer('luna');
    result = await responses.readiness();
    if (!result.ready) process.exitCode = 1;
    else if (consent) result = await responses.verify();
  }
  process.stdout.write(JSON.stringify(result) + '\n');
} catch (error) {
  const message = responses ? responses.sanitize(error.message) : redact(error.message);
  process.stderr.write(JSON.stringify({ error: message, ...(error.code ? { code: error.code } : {}),
    ...(error.evidence ? { evidence: error.evidence } : {}), ...(error.usageUnknown ? { usage_unknown: true } : {}) }) + '\n');
  process.exitCode = 1;
}
