import path from 'node:path';
import { loadPoolConfig } from '../pool/service.mjs';
import { checkAntigravityCatalog } from './config.mjs';
import { RuntimeClient } from '../runtime/client.mjs';
import { agyPromotionEnabled } from '../runtime/agy-program-promotion.mjs';

function officialWindows(snapshot) {
  const data = snapshot.antigravity_quotas ?? [];
  return ['gemini', 'claude-gpt'].map(group => {
    const row = data.find(item => item.group === group);
    const sample = window => window?.source === 'official-antigravity-cli' && window?.recorded_at === snapshot.antigravity_quota_status?.checked_at
      && Number.isFinite(window?.remaining_percent) && window.remaining_percent >= 0 && window.remaining_percent <= 100;
    return { group, five_hour: sample(row?.windows?.five_hour), weekly: sample(row?.windows?.weekly) };
  });
}

async function managedStatus(pool) {
  if (!pool.runtime_config) return false;
  const client = new RuntimeClient(pool.runtime_config);
  if (!agyPromotionEnabled(client.config)) return false;
  const snapshot = await client.request('snapshot', null, null, 10000);
  const current = snapshot.antigravity_program;
  const quota = snapshot.antigravity_quota_status ?? {};
  const windows = officialWindows(snapshot);
  const version = /^\d{1,3}\.\d{1,3}\.\d{1,4}$/.test(current?.version ?? '') ? current.version : null;
  const ready = Boolean(version && current?.state !== 'unavailable' && quota.status === 'ready'
    && windows.every(window => window.five_hour && window.weekly));
  console.log(JSON.stringify({ mode: 'managed', ready, version, stage: current?.state ?? 'waiting',
    failure_code: current?.failure_code ?? current?.code ?? quota.code ?? null,
    next_attempt_at: current?.next_attempt_at ?? quota.next_attempt_at ?? null, windows }));
  if (!ready) process.exitCode = 1;
  return true;
}

try {
  const [flag, config, ...extra] = process.argv.slice(2);
  if (flag !== '--config' || !config || !path.isAbsolute(config) || extra.length) throw Error('Use --config with the absolute project root-pool JSON path.');
  const pool = loadPoolConfig(config);
  if (!await managedStatus(pool)) {
    const routes = checkAntigravityCatalog(pool.providers, pool.workspace_root);
    console.log(JSON.stringify({ routes }));
    if (routes.some(route => route.missing_models.length)) process.exitCode = 1;
  }
} catch (error) {
  console.error(JSON.stringify({ error: /^(?:PROVIDER|RUNTIME)_[A-Z_]+$/.test(error.code ?? '') ? error.code : 'ANTIGRAVITY_PREFLIGHT_FAILED' }));
  process.exitCode = 1;
}
