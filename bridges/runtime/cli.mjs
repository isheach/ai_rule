#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolveContext } from '../pool/context.mjs';
import { instanceFromServerName, redact } from '../dsh/core.mjs';
import { RuntimeClient, identityFor } from './client.mjs';
import { migrationView, retireLegacyMcp, scanLegacy } from './migration.mjs';
import { writePrivateJson } from './store.mjs';
import { initializeProtectedRuntime } from './storage.mjs';

const args = process.argv.slice(2);
const command = args[0];
const option = flag => {
  const at = args.indexOf(flag);
  if (at < 0) return undefined;
  if (!args[at + 1] || args[at + 1].startsWith('--')) throw Error(`Missing option ${flag}.`);
  return args[at + 1];
};
const write = result => process.stdout.write(JSON.stringify(result, null, 2) + '\n');

try {
  if (!['initialize', 'start', 'probe', 'status', 'console', 'migrate', 'transfer', 'takeover'].includes(command)) {
    throw Error('Use initialize, start, probe, status, console, migrate, transfer, or takeover with --config and the absolute runtime config path.');
  }
  const configPath = option('--config');
  if (!configPath || !path.isAbsolute(configPath)) throw Error('Supply the absolute --config path.');
  const client = new RuntimeClient(configPath);
  if (command === 'initialize') write(await initializeProtectedRuntime(client.config));
  else if (command === 'start') write(await client.ensure());
  else if (command === 'probe') {
    const { protocol, pid } = await client.probeForCall();
    const status = await client.request('snapshot');
    write({ protocol, pid, default_execution:status.default_execution, studio_active_count:status.studio_active_count??0, active_count: status.active_count, queued_count: status.queued_count, unknown_count: status.unknown_count,
      session_retention: status.session_retention, configured_accounts: status.accounts.length,
      provider_receipt_errors: status.provider_receipt_errors, sol_ready: status.sol_coordinator?.ready === true });
  }
  else if (command === 'status') {
    if (client.config.central) {
      const view = await client.call('snapshot');
      write({ ...view, schedule: view.schedules.find(item => item.scope === 'runtime') });
    } else write(await client.call('status'));
  }
  else if (command === 'console') {
    const ticket = await client.call('console');
    process.stdout.write(ticket.url + '\n');
  } else if (command === 'migrate') {
    if (args.includes('--apply')) {
      const local = scanLegacy(client.config);
      const claimed = option('--expect');
      if (local.fingerprint !== claimed || local.blockers.length) throw Error('The inventory changed or has blocked tasks. Review the current plan.');
      write(await client.call('import-legacy', null, { action: 'apply', expected: claimed }));
    } else if (args.includes('--verify') || args.includes('--cutover')) {
      const retire = args.flatMap((arg, i) => arg === '--retire' ? [args[i + 1]] : []);
      if (retire.some(name => !name || !/^dsh-opencode-go(?:-[a-z0-9-]+)?$/.test(name))) throw Error('Supply exact ai_rule standalone DSH service names to --retire.');
      if (client.config.legacyInstances && retire.some(name => !client.config.legacyInstances.includes(instanceFromServerName(name)))) {
        throw Error('Only a standalone instance selected by legacy_instances can be retired.');
      }
      const expected = scanLegacy(client.config).fingerprint;
      const result = await client.call('import-legacy', null, { action: 'verify' });
      if (result.fingerprint !== expected) throw Error('The running runtime and local migration inventory differ. Confirm the selected instances and rerun the plan.');
      if (args.includes('--cutover')) {
        if (!result.verified || !result.broker_ready) throw Error('Cutover requires a verified legacy import and the installed Windows credential broker.');
        const file = client.config.poolFile;
        const pool = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
        if (pool.runtime_config && fs.realpathSync.native(pool.runtime_config) !== client.config.file) throw Error('The pool already targets another runtime.');
        if (!pool.runtime_config) {
          const backup = `${file}.pre-runtime.bak`;
          if (!fs.existsSync(backup)) fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
          writePrivateJson(file, { ...pool, runtime_config: client.config.file });
        }
        const legacy = retire.length ? retireLegacyMcp({ configFile: option('--codex-config') ?? '', names: retire,
          defaultRepo: fileURLToPath(new URL('../..', import.meta.url)) }) : null;
        write({ ...result, cutover: true, config: file, legacy });
      } else write(result);
    } else write(migrationView(scanLegacy(client.config)));
  } else {
    const currentSource = option('--source') ?? 'subscription';
    const targetSource = option('--target-source') ?? currentSource;
    const resolve = (source, ref) => {
      if (!['api', 'subscription'].includes(source)) throw Error('Use API or subscription as the coordination source.');
      const config = source === 'api' ? client.config.sol?.contextConfig : client.config.pool;
      if (!config) throw Error('The chosen coordinator has no configured local context.');
      return identityFor(resolveContext({ config, reference: ref, sessionsRoot: client.config.central?.sessionsRoot,
        purpose: source === 'api' ? 'sol-coordinator' : 'dsh-root-pool' }), source);
    };
    const current = resolve(currentSource, option('--context'));
    const target = command === 'takeover' ? current : resolve(targetSource, option('--target-context') ?? option('--context'));
    const controllerEpoch = Number(option('--epoch'));
    if (!Number.isInteger(controllerEpoch) || controllerEpoch < 0) throw Error('Supply the current --epoch (0 for an unclaimed import).');
    write(await client.call(command, current, { target, dsfId: option('--dsf'), controllerEpoch,
      commandId: option('--command-id') ?? randomUUID() }));
  }
} catch (error) {
  process.stderr.write(JSON.stringify({ error: { code: typeof error.code === 'string' ? error.code : 'LOCAL_COMMAND_FAILED', message: redact(error.message) } }) + '\n');
  process.exitCode = 1;
}
