import path from 'node:path';
import { loadPoolConfig } from '../pool/service.mjs';
import { checkAntigravityCatalog } from './config.mjs';

try {
  const [flag, config, ...extra] = process.argv.slice(2);
  if (flag !== '--config' || !config || !path.isAbsolute(config) || extra.length) throw Error('Use --config with the absolute project root-pool JSON path.');
  const pool = loadPoolConfig(config);
  const routes = checkAntigravityCatalog(pool.providers, pool.workspace_root);
  console.log(JSON.stringify({ routes }));
  if (routes.some(route => route.missing_models.length)) process.exitCode = 1;
} catch (error) {
  console.error(JSON.stringify({ error: error.code?.startsWith('PROVIDER_') ? error.code : 'ANTIGRAVITY_PREFLIGHT_FAILED' }));
  process.exitCode = 1;
}
