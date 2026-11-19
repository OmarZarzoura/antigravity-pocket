import crypto from 'node:crypto';
import { join } from 'node:path';
import { isMockMode, readJsonSafe, resolveDataDir, writeJsonAtomic } from './config.mjs';

const MAX_NOTIFICATIONS = 100;
const VALID_SEVERITIES = new Set(['info', 'warn', 'error', 'success']);

const DEFAULT_PUSH_CONFIG = Object.freeze({
  enabled: false,
  ntfyUrl: '',
  webhookUrl: '',
});

function validateHttpUrl(rawUrl, fieldName) {
  if (rawUrl === '' || rawUrl === null || rawUrl === undefined) return '';
  if (typeof rawUrl !== 'string') {
    const err = new Error(`${fieldName} must be a string URL`);
    err.status = 400;
    throw err;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    const err = new Error(`Invalid URL for ${fieldName}`);
    err.status = 400;
    throw err;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const err = new Error(`${fieldName} must use http or https protocol`);
    err.status = 400;
    throw err;
  }
  return parsed.toString();
}

function ntfyPriorityForSeverity(severity) {
  switch (severity) {
    case 'error':
      return 'high';
    case 'warn':
      return 'default';
    case 'success':
      return 'default';
    default:
      return 'low';
  }
}

export function createNotificationManager({ dataDir, onBroadcast, mockMode } = {}) {
  const effectiveDataDir = resolveDataDir(dataDir);
  const effectiveMockMode = typeof mockMode === 'boolean' ? mockMode : isMockMode();
  const configPath = join(effectiveDataDir, 'push-config.json');
  const notificationsPath = join(effectiveDataDir, 'notifications.json');

  function loadConfig() {
    const raw = readJsonSafe(configPath, null);
    if (!raw || typeof raw !== 'object') {
      const initial = { ...DEFAULT_PUSH_CONFIG };
      writeJsonAtomic(configPath, initial);
      return initial;
    }
    return {
      enabled: Boolean(raw.enabled),
      ntfyUrl: typeof raw.ntfyUrl === 'string' ? raw.ntfyUrl : '',
      webhookUrl: typeof raw.webhookUrl === 'string' ? raw.webhookUrl : '',
    };
  }

  function loadNotifications() {
    const raw = readJsonSafe(notificationsPath, null);
    if (!Array.isArray(raw)) {
      writeJsonAtomic(notificationsPath, []);
      return [];
    }
    return raw.slice(0, MAX_NOTIFICATIONS);
  }

  let config = loadConfig();
  let notifications = loadNotifications();

  function getConfig() {
    return { ...config };
  }

  function updateConfig(patch = {}) {
    if (!patch || typeof patch !== 'object') {
      const err = new Error('Config patch must be an object');
      err.status = 400;
      throw err;
    }
    const next = { ...config };
    if ('enabled' in patch) {
      next.enabled = Boolean(patch.enabled);
    }
    if ('ntfyUrl' in patch) {
      next.ntfyUrl = validateHttpUrl(patch.ntfyUrl, 'ntfyUrl');
    }
    if ('webhookUrl' in patch) {
      next.webhookUrl = validateHttpUrl(patch.webhookUrl, 'webhookUrl');
    }
    config = next;
    writeJsonAtomic(configPath, config);
    return getConfig();
  }

  function list({ limit = 50 } = {}) {
    const max = Math.max(1, Math.min(MAX_NOTIFICATIONS, Number(limit) || 50));
    return notifications.slice(0, max);
  }

  function markRead({ id, all } = {}) {
    let changed = false;
    if (all) {
      for (const item of notifications) {
        if (!item.read) {
          item.read = true;
          changed = true;
        }
      }
    } else if (id) {
      const target = notifications.find((item) => item.id === id);
      if (target && !target.read) {
        target.read = true;
        changed = true;
      }
    }
    if (changed) {
      writeJsonAtomic(notificationsPath, notifications);
    }
    const unreadCount = notifications.reduce((acc, item) => acc + (item.read ? 0 : 1), 0);
    return { ok: true, unreadCount };
  }

  function dispatchRemotePush(notification) {
    if (!config.enabled || effectiveMockMode) return;

    if (config.ntfyUrl) {
      const safeTitle = String(notification.title || 'Antigravity Pocket').replace(/[\r\n]+/g, ' ');
      fetch(config.ntfyUrl, {
        method: 'POST',
        headers: {
          Title: safeTitle,
          Priority: ntfyPriorityForSeverity(notification.severity),
          Tags: String(notification.kind || 'bell'),
        },
        body: notification.body || safeTitle,
        signal: AbortSignal.timeout(5000),
      }).catch(() => {});
    }

    if (config.webhookUrl) {
      fetch(config.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(notification),
        signal: AbortSignal.timeout(5000),
      }).catch(() => {});
    }
  }

  function notify({
    kind = 'system',
    title = 'Notification',
    body = '',
    sessionId = null,
    severity = 'info',
    meta = null,
  } = {}) {
    const notification = {
      id: `notif-${crypto.randomUUID().slice(0, 12)}`,
      kind: String(kind || 'system'),
      title: String(title || 'Notification'),
      body: String(body ?? ''),
      sessionId: sessionId ? String(sessionId) : null,
      severity: VALID_SEVERITIES.has(severity) ? severity : 'info',
      meta: meta ?? null,
      read: false,
      createdAt: new Date().toISOString(),
    };

    notifications.unshift(notification);
    if (notifications.length > MAX_NOTIFICATIONS) {
      notifications.length = MAX_NOTIFICATIONS;
    }
    writeJsonAtomic(notificationsPath, notifications);

    try {
      onBroadcast?.({ type: 'notification', notification });
    } catch {
      // Ignore broadcast failures.
    }

    dispatchRemotePush(notification);
    return notification;
  }

  return {
    getConfig,
    updateConfig,
    list,
    markRead,
    notify,
  };
}
