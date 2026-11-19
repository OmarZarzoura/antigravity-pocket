import crypto from 'node:crypto';
import { join } from 'node:path';
import { readJsonSafe, resolveDataDir, writeJsonAtomic } from './config.mjs';

const DEFAULT_MACROS = [
  {
    id: 'macro-default-ig-updates',
    label: 'Check IG Updates',
    prompt: "Check my Instagram for updates, new followers or unfollowers, and summarize what's new",
    icon: 'instagram',
    category: 'social',
    model: null,
    builtin: true,
  },
  {
    id: 'macro-default-git-status',
    label: 'Git Status & Diff',
    prompt: 'Inspect git status and summarize uncommitted changes in this workspace',
    icon: 'git-branch',
    category: 'dev',
    model: null,
    builtin: true,
  },
  {
    id: 'macro-default-run-tests',
    label: 'Run Tests',
    prompt: 'Run the test suite in this workspace and report any failures',
    icon: 'flask',
    category: 'dev',
    model: null,
    builtin: true,
  },
  {
    id: 'macro-default-sentry-report',
    label: 'SENTRY 7-Day Report',
    prompt: '/sentry report 7',
    icon: 'activity',
    category: 'sentry',
    model: null,
    builtin: true,
  },
  {
    id: 'macro-default-build-apk',
    label: 'Build Pocket APK',
    prompt: 'Run tests and rebuild the Antigravity Pocket debug APK',
    icon: 'smartphone',
    category: 'build',
    model: null,
    builtin: true,
  },
];

function makeHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

export function createMacroStore({ dataDir } = {}) {
  const effectiveDataDir = resolveDataDir(dataDir);
  const macrosPath = join(effectiveDataDir, 'macros.json');

  function loadMacros() {
    const raw = readJsonSafe(macrosPath, null);
    if (!Array.isArray(raw)) {
      const now = new Date().toISOString();
      const seeded = DEFAULT_MACROS.map((m) => ({ ...m, createdAt: now }));
      writeJsonAtomic(macrosPath, seeded);
      return seeded;
    }
    return raw;
  }

  let macros = loadMacros();

  function persist() {
    writeJsonAtomic(macrosPath, macros);
  }

  function list() {
    return macros.map((item) => ({ ...item }));
  }

  function create({ label, prompt, icon = 'bolt', category = 'custom', model = null } = {}) {
    const cleanLabel = typeof label === 'string' ? label.trim() : '';
    const cleanPrompt = typeof prompt === 'string' ? prompt.trim() : '';
    if (!cleanLabel) {
      throw makeHttpError(400, 'Macro label is required');
    }
    if (!cleanPrompt) {
      throw makeHttpError(400, 'Macro prompt is required');
    }

    const item = {
      id: `macro-${crypto.randomUUID().slice(0, 12)}`,
      label: cleanLabel,
      prompt: cleanPrompt,
      icon: typeof icon === 'string' && icon.trim() ? icon.trim() : 'bolt',
      category: typeof category === 'string' && category.trim() ? category.trim() : 'custom',
      model: typeof model === 'string' && model.trim() ? model.trim() : null,
      builtin: false,
      createdAt: new Date().toISOString(),
    };

    macros.push(item);
    persist();
    return { ...item };
  }

  function remove(id) {
    const idx = macros.findIndex((item) => item.id === id);
    if (idx === -1) {
      throw makeHttpError(404, `Macro '${String(id)}' not found`);
    }
    macros.splice(idx, 1);
    persist();
    return { removed: true, id };
  }

  return {
    list,
    create,
    remove,
  };
}
