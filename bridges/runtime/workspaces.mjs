import fs from 'node:fs';
import path from 'node:path';
import { RuntimeError } from './store.mjs';

function inside(root, target) {
  const relative = path.relative(root, target);
  return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

function localAbsolute(value) {
  if (typeof value !== 'string' || value.includes('\0') || !path.isAbsolute(value)) return null;
  if (process.platform === 'win32') {
    value = value.replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, '');
    if (!/^[A-Za-z]:[\\/]/.test(value)) return null;
  }
  if (value.split(/[\\/]/).includes('..')) return null;
  return path.resolve(value);
}

function physicalDirectory(value) {
  const filename = localAbsolute(value);
  if (!filename) return null;
  try {
    const canonical = fs.realpathSync.native(filename);
    if (path.relative(filename, canonical) || !fs.statSync(canonical).isDirectory()) return null;
    return canonical;
  } catch { return null; }
}

const denied = () => new RuntimeError('WORKSPACE_SCOPE_DENIED', 'Use an allowed directory in this Codex conversation’s trusted project.', 403);

export function createWorkspacePolicy({ readTrust, readSecondaryTrust, protectedRoots = [], homeDir }) {
  const home = physicalDirectory(homeDir) ?? localAbsolute(homeDir);
  const protectedPaths = protectedRoots.map(root => physicalDirectory(root) ?? localAbsolute(root)).filter(Boolean);

  function projects(reader=readTrust) {
    const entries = reader();
    if (!Array.isArray(entries) || entries.length > 512) throw denied();
    const result = new Map();
    for (const entry of entries) {
      if (typeof entry?.trusted !== 'boolean') throw denied();
      const root = physicalDirectory(entry.path);
      if (!root || root === path.parse(root).root || (home && inside(root, home))
        || protectedPaths.some(directory => inside(directory, root) || inside(root, directory))) continue;
      const key = process.platform === 'win32' ? root.toLowerCase() : root;
      const previous = result.get(key);
      result.set(key, { root, trusted: entry.trusted && previous?.trusted !== false });
    }
    return [...result.values()].sort((a, b) => b.root.length - a.root.length);
  }

  const match = (entries, cwd) => cwd && entries.find(project => inside(project.root, cwd));

  function permits(roots, fallback, cwd) {
    const supplied = Array.isArray(roots) && roots.length ? roots : [fallback];
    return supplied.some(value => {
      const bound = physicalDirectory(value);
      return bound && inside(bound, cwd);
    });
  }

  return {
    authorize(host, requestedCwd) {
      const entries = projects();
      const cwd = physicalDirectory(requestedCwd);
      const rootCwd = physicalDirectory(host?.rootCwd);
      const childCwd = physicalDirectory(host?.childCwd);
      const project = match(entries, rootCwd);
      if (host?.secondaryProfile) {
        if (!readSecondaryTrust) throw denied();
        const other = projects(readSecondaryTrust);
        const shared = match(other,rootCwd);
        if (!shared?.trusted || shared.root !== project?.root || match(other,cwd)!==shared || match(other,childCwd)!==shared ||
            (host.activeRootCwd && match(other,physicalDirectory(host.activeRootCwd))!==shared) ||
            (host.activeChildCwd && match(other,physicalDirectory(host.activeChildCwd))!==shared)) throw denied();
      }
      if (!project?.trusted || match(entries, childCwd) !== project || match(entries, cwd) !== project
        || (host.activeRootCwd && match(entries, physicalDirectory(host.activeRootCwd)) !== project)
        || (host.activeChildCwd && match(entries, physicalDirectory(host.activeChildCwd)) !== project)
        || !permits(host.rootWorkspaceRoots, rootCwd, cwd) || !permits(host.childWorkspaceRoots, childCwd, cwd)) throw denied();
      return { root: project.root, cwd };
    },
    recheck(root, requestedCwd) {
      const entries = projects();
      const original = physicalDirectory(root);
      const cwd = physicalDirectory(requestedCwd);
      const project = match(entries, original);
      if (!project?.trusted || project.root !== original || match(entries, cwd) !== project) throw denied();
      return { root: project.root, cwd };
    }
  };
}
