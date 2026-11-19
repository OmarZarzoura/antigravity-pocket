import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readJsonSafe, writeJsonAtomic } from './config.mjs';

const MAX_ACTIVITIES_RETURNED = 30;
const MAX_DIFF_PREVIEW = 10;

function makeHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function summarizePerson(person) {
  if (!person || typeof person !== 'object') {
    return { key: '', handle: '', name: '' };
  }
  return {
    key: String(person.key || ''),
    handle: String(person.handle || ''),
    name: String(person.name || person.handle || person.key || ''),
  };
}

function summarizeDiffs(rawDiffs) {
  if (!rawDiffs || typeof rawDiffs !== 'object' || Array.isArray(rawDiffs)) {
    return {};
  }
  const summary = {};
  for (const [accountId, entry] of Object.entries(rawDiffs)) {
    if (!entry || typeof entry !== 'object') continue;
    const gained = Array.isArray(entry.gainedFollowers) ? entry.gainedFollowers : [];
    const lost = Array.isArray(entry.lostFollowers) ? entry.lostFollowers : [];
    const notFollowingBack = Array.isArray(entry.notFollowingBack) ? entry.notFollowingBack : [];
    summary[accountId] = {
      computedAt: entry.computedAt || null,
      hasBaseline: Boolean(entry.hasBaseline),
      prevCapturedAt: entry.prevCapturedAt || null,
      currCapturedAt: entry.currCapturedAt || null,
      counts: entry.counts && typeof entry.counts === 'object' ? { ...entry.counts } : {},
      gained: gained.slice(0, MAX_DIFF_PREVIEW).map(summarizePerson),
      lost: lost.slice(0, MAX_DIFF_PREVIEW).map(summarizePerson),
      notFollowingBack: notFollowingBack.slice(0, MAX_DIFF_PREVIEW).map(summarizePerson),
    };
  }
  return summary;
}

function summarizeBackups(rawBackups) {
  if (!rawBackups || typeof rawBackups !== 'object' || Array.isArray(rawBackups)) {
    return {};
  }
  const result = {};
  for (const [accountId, list] of Object.entries(rawBackups)) {
    if (!Array.isArray(list)) continue;
    result[accountId] = list.map((rev) => ({
      revId: rev?.revId || null,
      createdAt: rev?.createdAt || null,
      label: rev?.label || '',
      active: Boolean(rev?.active),
    }));
  }
  return result;
}

export function createHubAdapter({ socialDataDir } = {}) {
  const effectiveDir = socialDataDir
    ? resolve(socialDataDir)
    : join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'social-hub');

  function filePath(name) {
    return join(effectiveDir, name);
  }

  function getSocialOverview() {
    const dirExists = existsSync(effectiveDir);
    const rawAccounts = readJsonSafe(filePath('accounts.json'), []);
    const rawDiffs = readJsonSafe(filePath('diffs.json'), {});
    const rawActivities = readJsonSafe(filePath('activities.json'), []);
    const rawBackups = readJsonSafe(filePath('backups.json'), {});
    const rawQueue = readJsonSafe(filePath('queue.json'), []);
    const rawConfig = readJsonSafe(filePath('config.json'), {});

    const accounts = Array.isArray(rawAccounts) ? rawAccounts : [];
    const queue = Array.isArray(rawQueue) ? rawQueue : [];
    const activitiesList = Array.isArray(rawActivities)
      ? rawActivities
          .slice()
          .sort((a, b) => String(b?.at || '').localeCompare(String(a?.at || '')))
          .slice(0, MAX_ACTIVITIES_RETURNED)
      : [];
    const cfg = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};

    const available =
      dirExists &&
      (accounts.length > 0 ||
        existsSync(filePath('accounts.json')) ||
        existsSync(filePath('config.json')));

    return {
      available,
      accounts,
      diffsSummary: summarizeDiffs(rawDiffs),
      activities: activitiesList,
      backups: summarizeBackups(rawBackups),
      queue,
      safetyLocks: {
        noPostLock: cfg.noPostLock ?? true,
        silentEdits: cfg.silentEdits ?? true,
        autoBackup: cfg.autoBackup ?? true,
        confirmWrites: cfg.confirmWrites ?? true,
        activeAccountId: cfg.activeAccountId ?? null,
      },
    };
  }

  function queueSocialAction({ accountId, action, label } = {}) {
    const cleanAction = typeof action === 'string' ? action.trim() : '';
    if (!cleanAction) {
      throw makeHttpError(400, 'Social action is required');
    }
    const cleanAccountId =
      typeof accountId === 'string' && accountId.trim() ? accountId.trim() : 'default';
    const cleanLabel =
      typeof label === 'string' && label.trim() ? label.trim() : cleanAction;

    const accounts = readJsonSafe(filePath('accounts.json'), []);
    const matchedAccount = Array.isArray(accounts)
      ? accounts.find((acc) => acc?.id === cleanAccountId)
      : null;
    const platform =
      matchedAccount?.platform ||
      (cleanAccountId.includes(':') ? cleanAccountId.split(':')[0] : 'social');

    const now = new Date().toISOString();
    const rand = Math.random().toString(36).slice(2, 6);
    const queueItem = {
      id: `q-${Date.now()}-${rand}`,
      accountId: cleanAccountId,
      kind: cleanAction,
      title: cleanLabel,
      payload: {},
      status: 'pending',
      createdAt: now,
      resolvedAt: null,
    };

    const existingQueue = readJsonSafe(filePath('queue.json'), []);
    const nextQueue = Array.isArray(existingQueue) ? [queueItem, ...existingQueue] : [queueItem];
    writeJsonAtomic(filePath('queue.json'), nextQueue);

    const activityItem = {
      id: `act-${Date.now()}-${rand}`,
      accountId: cleanAccountId,
      platform,
      type: 'sync',
      title: `Action queued: ${cleanLabel}`,
      detail: cleanAction,
      at: now,
    };
    const existingActivities = readJsonSafe(filePath('activities.json'), []);
    const nextActivities = Array.isArray(existingActivities)
      ? [activityItem, ...existingActivities]
      : [activityItem];
    writeJsonAtomic(filePath('activities.json'), nextActivities);

    return queueItem;
  }

  function clearDoneQueue() {
    const existingQueue = readJsonSafe(filePath('queue.json'), []);
    const list = Array.isArray(existingQueue) ? existingQueue : [];
    const remaining = list.filter((item) => item?.status !== 'done');
    const cleared = list.length - remaining.length;
    if (cleared > 0 || existsSync(filePath('queue.json'))) {
      writeJsonAtomic(filePath('queue.json'), remaining);
    }
    return { cleared, remaining: remaining.length };
  }

  return {
    getSocialOverview,
    queueSocialAction,
    clearDoneQueue,
  };
}
