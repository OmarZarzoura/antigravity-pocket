import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path, { join, resolve } from 'node:path';

function normalizeCompare(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

export function isPathAllowed(targetPath, allowedRoots) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) {
    return false;
  }
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) {
    return false;
  }

  let realTarget;
  try {
    realTarget = realpathSync(resolve(targetPath.trim()));
  } catch {
    return false;
  }
  const normTarget = normalizeCompare(realTarget);

  for (const root of allowedRoots) {
    if (typeof root !== 'string' || !root.trim()) continue;
    let realRoot;
    try {
      realRoot = realpathSync(resolve(root.trim()));
    } catch {
      continue;
    }
    const normRoot = normalizeCompare(realRoot);
    if (normTarget === normRoot) {
      return true;
    }
    const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
    if (normTarget.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

export function resolveAllowedDirectory(targetPath, allowedRoots) {
  if (!isPathAllowed(targetPath, allowedRoots)) {
    return null;
  }
  try {
    const real = realpathSync(resolve(targetPath.trim()));
    if (!statSync(real).isDirectory()) {
      return null;
    }
    return real;
  } catch {
    return null;
  }
}

export function listWorkspaces(allowedRoots) {
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) {
    return [];
  }

  const seen = new Set();
  const workspaces = [];

  for (const root of allowedRoots) {
    if (typeof root !== 'string' || !root.trim()) continue;
    let realRoot;
    try {
      realRoot = realpathSync(resolve(root.trim()));
      if (!statSync(realRoot).isDirectory()) continue;
    } catch {
      continue;
    }

    let entries;
    try {
      entries = readdirSync(realRoot, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;

      const candidate = join(realRoot, entry.name);
      const realChild = resolveAllowedDirectory(candidate, allowedRoots);
      if (!realChild) continue;

      const key = normalizeCompare(realChild);
      if (seen.has(key)) continue;
      seen.add(key);

      try {
        const stat = statSync(realChild);
        workspaces.push({
          name: entry.name,
          path: realChild,
          lastModified: new Date(stat.mtimeMs).toISOString(),
          isGit: existsSync(join(realChild, '.git')),
        });
      } catch {
        // Ignore entries that disappear or cannot be stated.
      }
    }
  }

  workspaces.sort((a, b) => b.lastModified.localeCompare(a.lastModified));
  return workspaces;
}
