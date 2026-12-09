import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { RuntimeError } from './store.mjs';

const readProjects = String.raw`
import json
import sys
import tomllib

with open(sys.argv[1], "rb") as config:
    raw = config.read(1048577)
if len(raw) > 1048576:
    raise ValueError("Codex configuration is too large")
config = tomllib.loads(raw.decode("utf-8-sig"))
projects = config.get("projects", {})
if not isinstance(projects, dict) or len(projects) > 512:
    raise ValueError("Invalid Codex project registry")
result = []
for project, settings in projects.items():
    if not isinstance(settings, dict):
        raise ValueError("Invalid Codex project trust")
    level = settings.get("trust_level")
    if level in ("trusted", "untrusted"):
        result.append({"path": project, "trusted": level == "trusted"})
sys.stdout.write(json.dumps(result))
`;

function regularFile(filename, label) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename)) throw Error(`${label} must be an absolute local file.`);
  const full = path.resolve(filename);
  const real = fs.realpathSync.native(full);
  if (path.relative(full, real) || !fs.lstatSync(full).isFile()) throw Error(`${label} must be a physical local file.`);
  return real;
}

export function loadCodexProjects(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !['user_config', 'python', 'legacy_client'].includes(key))) {
    throw Error('Invalid central Codex settings.');
  }
  const userConfig = regularFile(value.user_config, 'central_codex.user_config');
  const profile = path.dirname(userConfig);
  if (path.basename(userConfig) !== 'config.toml' || path.basename(profile) !== '.codex') {
    throw Error('Use the current user’s Codex profile configuration.');
  }
  const python = regularFile(value.python, 'central_codex.python');
  const homeDir = path.dirname(profile);
  let legacyClient = null;
  if (value.legacy_client !== undefined) {
    const legacy = value.legacy_client;
    if (!legacy || !['workspace_root', 'pool_config'].every(key => typeof legacy[key] === 'string' && path.isAbsolute(legacy[key]))
      || Object.keys(legacy).length !== 2) throw Error('Invalid original runtime connection identity.');
    legacyClient = { workspace_root: path.normalize(legacy.workspace_root), pool_config: path.normalize(legacy.pool_config) };
  }
  function readerFor(filename) {
  let canonicalSnapshot, fileSignature;
  const readTrust = () => {
    try {
      const userConfig = filename;
      const stat = fs.lstatSync(userConfig, { bigint: true });
      if (!stat.isFile() || stat.size > 1048576n || fs.realpathSync.native(userConfig) !== userConfig) throw Error();
      const identity = [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
      if (identity === fileSignature && canonicalSnapshot) return canonicalSnapshot;
      const outcome = spawnSync(python, ['-I', '-S', '-c', readProjects, userConfig], {
        cwd: profile, encoding: 'utf8', timeout: 5000, maxBuffer: 256000, windowsHide: true
      });
      if (outcome.status !== 0 || outcome.error) throw Error();
      canonicalSnapshot = JSON.parse(outcome.stdout);
      fileSignature = identity;
      return canonicalSnapshot;
    } catch {
      throw new RuntimeError('CODEX_PROJECT_TRUST_UNAVAILABLE', 'The current user’s Codex project trust could not be read.', 503);
    }
  };
  return readTrust;
  }
  return { homeDir, profile, sessionsRoot: path.join(profile, 'sessions'), python, legacyClient, readTrust:readerFor(userConfig),
    readSecondaryTrust:readerFor(path.join(homeDir,'.codex-api','config.toml')) };
}
