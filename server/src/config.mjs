import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path, { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const SERVER_ROOT = resolve(__dirname, '..');

export const AVAILABLE_MODELS = [
  { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
  { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
  { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
  { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
  { id: 'gemini-4-argon-medium', label: 'Gemini 4 Argon (Medium)' },
  { id: 'gemini-4-argon-high', label: 'Gemini 4 Argon (High)' },
  { id: 'gemini-4-argon-low', label: 'Gemini 4 Argon (Low)' },
  { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
  { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (XHigh)' },
  { id: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' },
  { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' },
  { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
  { id: 'gemini-pro-orchestrator-g1-pro', label: 'Orchestrator (Argon)' },
  { id: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' },
  { id: 'gemini-3.8-flash-medium', label: 'Gemini 3.8 Flash (Medium)' },
  { id: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)' },
  { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
  { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' },
  { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
  { id: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)' },
  { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
  { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
  { id: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)' },
];

export function sanitizeAgyModel(rawModel) {
  if (typeof rawModel !== 'string') return null;
  const trimmed = rawModel.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  const match = AVAILABLE_MODELS.find(
    (m) => m.id.toLowerCase() === lower || m.label.toLowerCase() === lower,
  );
  return match ? match.id : null;
}

export function resolveDataDir(overrideDir) {
  if (overrideDir) return resolve(overrideDir);
  if (process.env.DATA_DIR) return resolve(process.env.DATA_DIR);
  return join(SERVER_ROOT, 'data');
}

export function readJsonSafe(filePath, fallback) {
  if (!filePath || !existsSync(filePath)) return fallback;
  try {
    return JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true });
  const rand = Math.random().toString(36).slice(2, 8);
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${rand}.tmp`;
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  writeFileSync(tmp, payload, 'utf-8');
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      renameSync(tmp, filePath);
      return;
    } catch {
      if (attempt === 2) {
        try {
          writeFileSync(filePath, payload, 'utf-8');
        } finally {
          try {
            rmSync(tmp, { force: true });
          } catch {
            // Ignore temp cleanup failure.
          }
        }
      }
    }
  }
}

function isExistingDir(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return false;
  try {
    return existsSync(dirPath) && statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function normalizeRootKey(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

export function dedupeExistingDirs(paths) {
  const seen = new Set();
  const result = [];
  for (const raw of paths || []) {
    if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0')) continue;
    try {
      const candidate = resolve(raw.trim());
      if (!isExistingDir(candidate)) continue;
      const real = realpathSync(candidate);
      const key = normalizeRootKey(real);
      if (!seen.has(key)) {
        seen.add(key);
        result.push(real);
      }
    } catch {
      // Skip invalid or inaccessible paths.
    }
  }
  return result;
}

export function getDefaultAllowedRoots() {
  const home = homedir();
  const candidates = [
    join(home, '.gemini', 'antigravity', 'scratch'),
    join(home, 'Desktop'),
    join(home, 'Documents'),
    join(home, 'Projects'),
  ];
  return dedupeExistingDirs(candidates);
}

function findInPath(executableNames) {
  const rawPath = process.env.PATH || process.env.Path || '';
  if (!rawPath) return null;
  const dirs = rawPath.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of executableNames) {
      const full = join(dir, name);
      try {
        if (existsSync(full) && statSync(full).isFile()) {
          return full;
        }
      } catch {
        // Ignore unreadable PATH entries.
      }
    }
  }
  return null;
}

export function resolveAgyBinary() {
  if (process.env.AGY_PATH) {
    try {
      const p = resolve(process.env.AGY_PATH);
      if (existsSync(p) && statSync(p).isFile()) return p;
    } catch {
      // Fall through to standard resolution.
    }
  }

  const names = process.platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy'];
  const fromPath = findInPath(names);
  if (fromPath) return fromPath;

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    const winDefault = join(localAppData, 'agy', 'bin', 'agy.exe');
    try {
      if (existsSync(winDefault) && statSync(winDefault).isFile()) return winDefault;
    } catch {
      // Not present.
    }
  }
  return null;
}

export function resolveCloudflaredBinary() {
  if (process.env.CLOUDFLARED_PATH) {
    try {
      const p = resolve(process.env.CLOUDFLARED_PATH);
      if (existsSync(p) && statSync(p).isFile()) return p;
    } catch {
      // Fall through.
    }
  }

  const names =
    process.platform === 'win32' ? ['cloudflared.exe', 'cloudflared'] : ['cloudflared'];
  const fromPath = findInPath(names);
  if (fromPath) return fromPath;

  if (process.platform === 'win32') {
    const fallbacks = [
      'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
      'C:\\Program Files\\cloudflared\\cloudflared.exe',
    ];
    for (const candidate of fallbacks) {
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
      } catch {
        // Ignore.
      }
    }
  }
  return null;
}

export function isMockMode() {
  return process.env.AGY_MOCK === '1' || process.env.AGY_MOCK === 'true';
}

export function createConfigStore(overrideDir) {
  const dataDir = resolveDataDir(overrideDir);
  const configPath = join(dataDir, 'config.json');

  function ensureLoaded() {
    const existing = readJsonSafe(configPath, null);
    if (existing && typeof existing === 'object' && Array.isArray(existing.allowedRoots)) {
      return existing;
    }
    const initial = {
      allowedRoots: getDefaultAllowedRoots(),
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(configPath, initial);
    return initial;
  }

  function getConfig() {
    const cfg = ensureLoaded();
    return {
      ...cfg,
      allowedRoots: dedupeExistingDirs(cfg.allowedRoots),
    };
  }

  function getAllowedRoots() {
    return getConfig().allowedRoots;
  }

  function setAllowedRoots(nextRoots) {
    const invalid = [];
    for (const r of nextRoots || []) {
      if (typeof r !== 'string' || !r.trim() || r.includes('\0') || !isExistingDir(resolve(r.trim()))) {
        invalid.push(String(r));
      }
    }
    if (invalid.length > 0) {
      const err = new Error(`Invalid or non-existent workspace root(s): ${invalid.join(', ')}`);
      err.code = 'INVALID_ROOT';
      throw err;
    }
    const cleaned = dedupeExistingDirs(nextRoots);
    const current = ensureLoaded();
    const updated = {
      ...current,
      allowedRoots: cleaned,
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(configPath, updated);
    return updated.allowedRoots;
  }

  function updateConfig(patch) {
    const current = ensureLoaded();
    const updated = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(configPath, updated);
    return updated;
  }

  ensureLoaded();

  return {
    dataDir,
    configPath,
    getConfig,
    getAllowedRoots,
    setAllowedRoots,
    updateConfig,
    resolveAgyBinary,
    resolveCloudflaredBinary,
  };
}
