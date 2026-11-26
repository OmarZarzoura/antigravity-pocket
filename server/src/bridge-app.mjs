import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import helmet from 'helmet';
import { WebSocket, WebSocketServer } from 'ws';
import { startAgyRun } from './agy-runner.mjs';
import { createApprovalQueue } from './approvals.mjs';
import { createBrainChats, isValidConversationId } from './brain-chats.mjs';
import { AVAILABLE_MODELS, isMockMode, resolveAgyBinary, sanitizeAgyModel } from './config.mjs';
import { createDevTools } from './devtools.mjs';
import { createHostControl } from './host-control.mjs';
import { createHubAdapter } from './hub-adapter.mjs';
import { createMacroStore } from './macros.mjs';
import { createNotificationManager } from './notifications.mjs';
import { createPreviewProxy } from './preview-proxy.mjs';
import { createScheduler } from './scheduler.mjs';
import { createScreenControl } from './screen-control.mjs';
import { createSystemControl } from './system-control.mjs';
import { createTerminalManager } from './terminal.mjs';
import { listWorkspaces, resolveAllowedDirectory } from './workspaces.mjs';

const WS_AUTH_TIMEOUT_MS = 5000;
const TERMINAL_RECONNECT_GRACE_MS = 30_000;

function getOriginSafe(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).origin;
  } catch {
    return null;
  }
}

function isOriginAllowed(origin, tunnelManager = null) {
  if (!origin || typeof origin !== 'string') return false;
  if (origin === 'https://localhost' || origin === 'capacitor://localhost') {
    return true;
  }
  if (/^http:\/\/localhost(:\d+)?$/i.test(origin)) return true;
  if (/^http:\/\/127\.0\.0\.1(:\d+)?$/i.test(origin)) return true;
  if (/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/i.test(origin)) return true;
  const configuredOrigin = getOriginSafe(tunnelManager?.getTunnelConfig?.()?.publicUrl);
  if (configuredOrigin && origin === configuredOrigin) return true;
  const envOrigin = getOriginSafe(process.env.CLOUDFLARED_PUBLIC_URL);
  if (envOrigin && origin === envOrigin) return true;
  return false;
}

function getClientIp(req) {
  const remote = req.socket?.remoteAddress || '';
  const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  const cfIp = req.headers['cf-connecting-ip'];
  if (isLoopback && typeof cfIp === 'string' && cfIp.trim()) {
    return cfIp.trim();
  }
  return req.ip || remote || 'unknown';
}

function resolveAgyVersion(agyBinary) {
  if (!agyBinary) return null;
  try {
    const out = execFileSync(agyBinary, ['--version'], {
      timeout: 3000,
      encoding: 'utf8',
      windowsHide: true,
    });
    return String(out || '').trim() || null;
  } catch {
    return null;
  }
}

function normalizeMobileSentry(raw) {
  const base = raw && typeof raw === 'object' ? raw : {};
  const list = Array.isArray(base.activeAgents) ? base.activeAgents : [];
  return {
    available: Boolean(base.available),
    enabled: Boolean(base.enabled),
    activeAgents: Array.isArray(base.activeAgents) ? list.length : Number(base.activeAgents || 0),
    activeAgentList: list,
    costUsd: Number(base.costUsd || 0),
    ctxPercent: typeof base.ctxPercent === 'number' ? base.ctxPercent : null,
    recentConversations: Array.isArray(base.recentConversations) ? base.recentConversations : [],
  };
}

function formatTunnelState(tunnelManager) {
  const tState = tunnelManager
    ? tunnelManager.getState()
    : { status: 'disabled', url: null, mode: 'none' };
  const mode = tState.mode === 'token' ? 'named' : tState.mode;
  const permanent = tState.mode === 'named' || tState.mode === 'token';
  return {
    ...tState,
    mode,
    permanent,
    active: tState.status === 'connected',
  };
}

export function createBridgeApp({
  configStore,
  authStore,
  sessionStore,
  tunnelManager = null,
  sentryAdapter,
  brainChats,
  hostControl: injectedHostControl = null,
  notifications: injectedNotifications = null,
  approvals: injectedApprovals = null,
  macros: injectedMacros = null,
  hubAdapter: injectedHubAdapter = null,
  scheduler: injectedScheduler = null,
  devTools: injectedDevTools = null,
  terminalManager: injectedTerminalManager = null,
  previewProxy: injectedPreviewProxy = null,
  screenControl: injectedScreenControl = null,
  systemControl: injectedSystemControl = null,
  onRestartBridge = null,
  agyBinary = resolveAgyBinary(),
  mockMode,
} = {}) {
  const effectiveMockMode = typeof mockMode === 'boolean' ? mockMode : isMockMode();
  const effectiveBrainChats = brainChats || createBrainChats();
  const dataDir = configStore?.dataDir;
  const agyVersion = resolveAgyVersion(agyBinary);
  const app = express();
  app.disable('x-powered-by');
  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginEmbedderPolicy: false,
      crossOriginResourcePolicy: false,
      frameguard: false,
    }),
  );
  app.use(express.json({ limit: '15mb' }));

  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (isOriginAllowed(origin, tunnelManager)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, X-Pocket-Pin, X-Elevated-Token',
      );
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // WebSocket server (attached via HTTP upgrade on /ws)
  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set();
  const eventListeners = new Set();
  const terminalOwnership = new Map(); // termId -> { deviceId, cleanupTimer }

  function clearAllTerminalGraceTimers() {
    for (const entry of terminalOwnership.values()) {
      if (entry?.cleanupTimer) {
        clearTimeout(entry.cleanupTimer);
        entry.cleanupTimer = null;
      }
    }
    terminalOwnership.clear();
  }

  function hasActiveTerminalSession(termId) {
    if (!termId) return false;
    if (typeof terminalManager.hasSession === 'function') {
      return terminalManager.hasSession(termId);
    }
    return terminalManager.listSessions().some((s) => s.termId === termId);
  }

  function sendTermEvent(termId, deviceId, payload, fallbackWs = null) {
    const msg = JSON.stringify(payload);
    let sent = false;
    for (const c of clients) {
      if (c.authenticated && c.ws.readyState === WebSocket.OPEN && c.termIds.has(termId)) {
        c.ws.send(msg);
        sent = true;
      }
    }
    if (!sent && deviceId) {
      for (const c of clients) {
        if (c.authenticated && c.ws.readyState === WebSocket.OPEN && c.deviceId === deviceId) {
          c.ws.send(msg);
          sent = true;
        }
      }
    }
    if (!sent && fallbackWs && fallbackWs.readyState === WebSocket.OPEN) {
      fallbackWs.send(msg);
    }
  }

  function subscribeEvents(listener) {
    if (typeof listener !== 'function') return () => {};
    eventListeners.add(listener);
    return () => {
      eventListeners.delete(listener);
    };
  }

  function emitLocalEvent(payload) {
    for (const listener of eventListeners) {
      try {
        listener(payload);
      } catch {
        // Ignore observer errors so broadcast never breaks.
      }
    }
  }

  function sendJson(ws, data) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(data));
    }
  }

  function broadcastAll(payload) {
    const msg = JSON.stringify(payload);
    for (const client of clients) {
      if (client.authenticated && client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(msg);
      }
    }
    emitLocalEvent(payload);
  }

  const hostControl =
    injectedHostControl ||
    createHostControl({
      dataDir,
      mockMode: effectiveMockMode,
      onRestartBridge,
    });
  const notifications =
    injectedNotifications ||
    createNotificationManager({
      dataDir,
      mockMode: effectiveMockMode,
      onBroadcast: (payload) => broadcastAll(payload),
    });
  const approvals =
    injectedApprovals ||
    createApprovalQueue({
      dataDir,
      onUpdate: () => {
        broadcastAll({ type: 'approval_updated', approvals: approvals.list() });
      },
      onNotify: (item) => {
        notifications.notify({
          kind: 'approval',
          title: `Approval needed: ${item.title}`,
          body: item.detail || item.command || 'Tap to approve or deny from Antigravity Pocket.',
          sessionId: item.sessionId || null,
          severity: 'warn',
          meta: { approvalId: item.id },
        });
      },
    });
  const macros = injectedMacros || createMacroStore({ dataDir });
  const hubAdapter = injectedHubAdapter || createHubAdapter();
  const devTools =
    injectedDevTools ||
    createDevTools({
      getAllowedRoots: () => configStore.getAllowedRoots(),
    });
  const terminalManager =
    injectedTerminalManager ||
    createTerminalManager({
      getAllowedRoots: () => configStore.getAllowedRoots(),
      mockMode: effectiveMockMode,
    });
  const previewProxy =
    injectedPreviewProxy ||
    createPreviewProxy({
      getBlockedPorts: () => {
        const p = getPort();
        return [4789, 4790, ...(p ? [p] : [])];
      },
    });
  const screenControl =
    injectedScreenControl ||
    createScreenControl({
      mockMode: effectiveMockMode,
    });
  const systemControl =
    injectedSystemControl ||
    createSystemControl({
      mockMode: effectiveMockMode,
    });
  const scheduler =
    injectedScheduler ||
    createScheduler({
      dataDir,
      mockMode: effectiveMockMode,
      onTrigger: async (schedule) => {
        const allowedRoots = configStore.getAllowedRoots();
        const targetWs = schedule.workspacePath || allowedRoots[0];
        const created = createSession({
          workspacePath: targetWs,
          title: `[Scheduled] ${schedule.name}`,
          model: schedule.model || undefined,
        });
        if (!created.ok) {
          throw new Error(created.error || 'Failed to create scheduled session');
        }
        const ran = runPrompt(created.session.id, {
          prompt: schedule.prompt,
          model: schedule.model || undefined,
          autoApprove: false,
        });
        if (!ran.ok) {
          throw new Error(ran.error || 'Failed to start scheduled run');
        }
        notifications.notify({
          kind: 'schedule',
          title: `Scheduled task started: ${schedule.name}`,
          body: schedule.prompt.slice(0, 140),
          sessionId: created.session.id,
          severity: 'info',
        });
        return { sessionId: created.session.id, runId: ran.runId, summary: `Started session ${created.session.id}` };
      },
    });

  function broadcastSessionUpdated(session) {
    if (!session) return;
    const payload = { type: 'session_updated', session };
    const msg = JSON.stringify(payload);
    for (const client of clients) {
      if (client.authenticated && client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(msg);
      }
    }
    emitLocalEvent(payload);
  }

  function broadcastSessionDeleted(sessionId) {
    if (!sessionId) return;
    const payload = { type: 'session_deleted', sessionId };
    const msg = JSON.stringify(payload);
    for (const client of clients) {
      if (client.authenticated && client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(msg);
      }
    }
    emitLocalEvent(payload);
  }

  function broadcastSessionEvent(sessionId, event) {
    const payload = { type: 'event', sessionId, event };
    const msg = JSON.stringify(payload);
    for (const client of clients) {
      if (client.authenticated && client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(msg);
      }
    }
    emitLocalEvent(payload);
  }

  function disconnectAllWs(reason = 'Secret rotated') {
    for (const client of clients) {
      try {
        sendJson(client.ws, { type: 'auth_error', error: reason });
        client.ws.close(4001, reason);
      } catch {
        // Ignore socket close errors.
      }
    }
  }

  function closeAllWsGracefully(reason = 'Server shutting down') {
    for (const client of clients) {
      try {
        if (client.ws.readyState === WebSocket.OPEN || client.ws.readyState === WebSocket.CONNECTING) {
          client.ws.close(1001, reason);
        }
      } catch {
        // Ignore socket close errors.
      }
    }
  }

  wss.on('connection', (ws) => {
    const client = {
      ws,
      authenticated: false,
      deviceId: null,
      subscriptions: new Set(),
      termIds: new Set(),
      authTimer: null,
    };
    clients.add(client);

    function scheduleClientTerminalsCleanup() {
      for (const tid of client.termIds) {
        const owned = terminalOwnership.get(tid);
        if (!owned) continue;
        const claimedElsewhere = Array.from(clients).some(
          (other) =>
            other !== client &&
            other.authenticated &&
            other.ws.readyState === WebSocket.OPEN &&
            other.termIds.has(tid),
        );
        if (claimedElsewhere) continue;
        if (owned.cleanupTimer) {
          clearTimeout(owned.cleanupTimer);
        }
        owned.cleanupTimer = setTimeout(() => {
          const currentOwned = terminalOwnership.get(tid);
          if (!currentOwned || currentOwned !== owned) return;
          const activeOwner = Array.from(clients).some(
            (other) =>
              other.authenticated &&
              other.ws.readyState === WebSocket.OPEN &&
              other.termIds.has(tid),
          );
          if (activeOwner) {
            currentOwned.cleanupTimer = null;
            return;
          }
          terminalOwnership.delete(tid);
          try {
            terminalManager.killSession(tid);
          } catch {
            // Ignore cleanup errors.
          }
        }, TERMINAL_RECONNECT_GRACE_MS);
        owned.cleanupTimer.unref?.();
      }
      client.termIds.clear();
    }

    client.authTimer = setTimeout(() => {
      if (!client.authenticated) {
        sendJson(ws, { type: 'auth_error', error: 'Authentication timeout' });
        ws.close(4001, 'Auth timeout');
      }
    }, WS_AUTH_TIMEOUT_MS);

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        if (!client.authenticated) {
          clearTimeout(client.authTimer);
          sendJson(ws, { type: 'auth_error', error: 'Invalid auth payload' });
          ws.close(4001, 'Unauthorized');
        }
        return;
      }

      if (!client.authenticated) {
        clearTimeout(client.authTimer);
        if (msg?.type !== 'auth' || typeof msg?.token !== 'string') {
          sendJson(ws, { type: 'auth_error', error: 'First frame must be { type: "auth", token }' });
          ws.close(4001, 'Unauthorized');
          return;
        }
        const check = authStore.verifyToken(msg.token);
        if (!check.valid) {
          sendJson(ws, { type: 'auth_error', error: check.error || 'Invalid token' });
          ws.close(4001, 'Unauthorized');
          return;
        }
        client.authenticated = true;
        client.deviceId = check.deviceId;
        sendJson(ws, { type: 'auth_ok', deviceId: check.deviceId });
        return;
      }

      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'ping') {
        sendJson(ws, { type: 'pong', ts: Date.now() });
      } else if (msg.type === 'subscribe' && typeof msg.sessionId === 'string') {
        client.subscriptions.add(msg.sessionId);
      } else if (msg.type === 'unsubscribe' && typeof msg.sessionId === 'string') {
        client.subscriptions.delete(msg.sessionId);
      } else if (msg.type === 'term_start') {
        const termId = typeof msg.termId === 'string' && msg.termId.trim() ? msg.termId.trim() : crypto.randomUUID();
        const elevCheck = authStore.verifyElevatedToken?.(msg.elevatedToken, client.deviceId);
        if (!elevCheck?.valid) {
          sendJson(ws, { type: 'term_output', termId, stream: 'stderr', text: 'PIN elevation required to start terminal.\n' });
          sendJson(ws, { type: 'term_exit', termId, code: 403 });
          return;
        }
        const staleOwned = terminalOwnership.get(termId);
        if (staleOwned?.cleanupTimer) {
          clearTimeout(staleOwned.cleanupTimer);
          staleOwned.cleanupTimer = null;
        }
        if (!hasActiveTerminalSession(termId)) {
          terminalOwnership.delete(termId);
        }
        const ownerDeviceId = client.deviceId;
        try {
          terminalManager.startSession({
            termId,
            workspacePath: msg.workspacePath,
            onOutput: ({ stream, text }) => {
              sendTermEvent(termId, ownerDeviceId, { type: 'term_output', termId, stream, text }, ws);
            },
            onExit: ({ exitCode, code }) => {
              const owned = terminalOwnership.get(termId);
              if (owned?.cleanupTimer) {
                clearTimeout(owned.cleanupTimer);
              }
              terminalOwnership.delete(termId);
              const exitPayload = { type: 'term_exit', termId, code: exitCode ?? code ?? 0 };
              const exitMsg = JSON.stringify(exitPayload);
              let notified = false;
              for (const c of clients) {
                const hadTerm = c.termIds.delete(termId);
                if (
                  c.authenticated &&
                  c.ws.readyState === WebSocket.OPEN &&
                  (hadTerm || (ownerDeviceId && c.deviceId === ownerDeviceId))
                ) {
                  c.ws.send(exitMsg);
                  notified = true;
                }
              }
              if (!notified && ws.readyState === WebSocket.OPEN) {
                ws.send(exitMsg);
              }
            },
          });
          terminalOwnership.set(termId, { deviceId: ownerDeviceId, cleanupTimer: null });
          client.termIds.add(termId);
        } catch (err) {
          sendJson(ws, { type: 'term_output', termId, stream: 'stderr', text: `${err?.message || 'Failed to start terminal'}\n` });
          sendJson(ws, { type: 'term_exit', termId, code: err?.status || 500 });
        }
      } else if (msg.type === 'term_attach' && typeof msg.termId === 'string') {
        const termId = msg.termId.trim();
        const owned = termId ? terminalOwnership.get(termId) : null;
        if (owned && owned.deviceId === client.deviceId && hasActiveTerminalSession(termId)) {
          if (owned.cleanupTimer) {
            clearTimeout(owned.cleanupTimer);
            owned.cleanupTimer = null;
          }
          client.termIds.add(termId);
        } else {
          sendJson(ws, { type: 'term_exit', termId: msg.termId, code: 410 });
        }
      } else if (msg.type === 'term_input' && typeof msg.termId === 'string') {
        const termId = msg.termId;
        if (!client.termIds.has(termId)) {
          const owned = terminalOwnership.get(termId);
          if (owned && owned.deviceId === client.deviceId && hasActiveTerminalSession(termId)) {
            if (owned.cleanupTimer) {
              clearTimeout(owned.cleanupTimer);
              owned.cleanupTimer = null;
            }
            client.termIds.add(termId);
          } else {
            sendJson(ws, { type: 'term_exit', termId, code: 410 });
            return;
          }
        }
        try {
          terminalManager.sendInput(termId, String(msg.data ?? ''));
        } catch (err) {
          if (err?.status === 404) {
            client.termIds.delete(termId);
            const owned = terminalOwnership.get(termId);
            if (owned?.cleanupTimer) clearTimeout(owned.cleanupTimer);
            terminalOwnership.delete(termId);
            sendJson(ws, { type: 'term_exit', termId, code: 410 });
          } else {
            sendJson(ws, { type: 'term_output', termId, stream: 'stderr', text: `${err?.message || 'Input error'}\n` });
          }
        }
      } else if (msg.type === 'term_kill' && typeof msg.termId === 'string') {
        const termId = msg.termId;
        const owned = terminalOwnership.get(termId);
        const canKill = client.termIds.has(termId) || (owned && owned.deviceId === client.deviceId);
        if (!canKill) return;
        client.termIds.delete(termId);
        if (owned?.cleanupTimer) {
          clearTimeout(owned.cleanupTimer);
        }
        terminalOwnership.delete(termId);
        terminalManager.killSession(termId);
      }
    });

    ws.on('close', () => {
      if (client.authTimer) clearTimeout(client.authTimer);
      scheduleClientTerminalsCleanup();
      clients.delete(client);
    });

    ws.on('error', () => {
      if (client.authTimer) clearTimeout(client.authTimer);
      scheduleClientTerminalsCleanup();
      clients.delete(client);
    });
  });

  function requireAuth(req, res, next) {
    const authHeader = req.headers.authorization || '';
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match) {
      res.status(401).json({ error: 'Missing Bearer token' });
      return;
    }
    const verified = authStore.verifyToken(match[1].trim());
    if (!verified.valid) {
      res.status(401).json({ error: verified.error || 'Invalid or revoked token' });
      return;
    }
    req.auth = verified;
    next();
  }

  function requireElevated({ allowElevatedToken = true } = {}) {
    return (req, res, next) => {
      const ip = getClientIp(req);
      if (allowElevatedToken) {
        const elevHeader = req.headers['x-elevated-token'];
        const elevBody = req.body?.elevatedToken;
        const token = typeof elevHeader === 'string' && elevHeader.trim()
          ? elevHeader.trim()
          : typeof elevBody === 'string' && elevBody.trim()
            ? elevBody.trim()
            : '';
        if (token && authStore.verifyElevatedToken?.(token, req.auth?.deviceId)?.valid) {
          next();
          return;
        }
      }

      const pinHeader = req.headers['x-pocket-pin'];
      const pin = typeof pinHeader === 'string' && pinHeader.trim()
        ? pinHeader.trim()
        : typeof req.body?.pin === 'string'
          ? req.body.pin.trim()
          : '';
      if (!pin) {
        res.status(403).json({ error: 'PIN confirmation required', code: 'PIN_REQUIRED' });
        return;
      }

      const limit = authStore.checkRateLimit(ip);
      if (!limit.allowed) {
        res.setHeader('Retry-After', String(limit.retryAfterSec));
        res.status(429).json({
          error: 'Too many failed PIN attempts. Try again later.',
          retryAfterSec: limit.retryAfterSec,
        });
        return;
      }

      if (!authStore.verifyPin?.(pin)) {
        authStore.recordLoginFailure(ip);
        res.status(403).json({ error: 'Invalid PIN', code: 'INVALID_PIN' });
        return;
      }

      authStore.clearLoginFailures(ip);
      next();
    };
  }

  // Public routes
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      name: 'antigravity-pocket',
      version: '2.0.0',
      agyInstalled: Boolean(agyBinary),
      mockMode: effectiveMockMode,
    });
  });

  // Localhost dev server preview proxy (uses its own HMAC-signed short-lived token/cookie)
  app.all('/preview/:port', (req, res) => previewProxy.handlePreviewRequest(req, res));
  app.all('/preview/:port/*', (req, res) => previewProxy.handlePreviewRequest(req, res));

  app.post('/api/auth/login', (req, res) => {
    const ip = getClientIp(req);
    const limit = authStore.checkRateLimit(ip);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSec));
      res.status(429).json({
        error: 'Too many failed login attempts. Try again later.',
        retryAfterSec: limit.retryAfterSec,
      });
      return;
    }

    const { pairingSecret, pin, deviceName } = req.body || {};
    const ok = authStore.verifyCredentials(pairingSecret, pin);
    if (!ok) {
      authStore.recordLoginFailure(ip);
      res.status(401).json({ error: 'Invalid pairing secret or PIN' });
      return;
    }

    authStore.clearLoginFailures(ip);
    const cleanDeviceName =
      typeof deviceName === 'string' && deviceName.trim()
        ? deviceName.trim().slice(0, 64)
        : 'mobile';
    const issued = authStore.signToken({
      deviceId: crypto.randomUUID(),
      deviceName: cleanDeviceName,
    });

    res.json({
      token: issued.token,
      expiresAt: issued.expiresAt,
      deviceId: issued.deviceId,
    });
  });

  // Protected routes
  app.get('/api/status', requireAuth, (_req, res) => {
    const rawSentry = sentryAdapter ? sentryAdapter.getStatus() : { available: false, enabled: false };
    res.json({
      ok: true,
      hostname: os.hostname(),
      agy: {
        installed: Boolean(agyBinary),
        version: agyVersion,
        path: agyBinary,
        mockMode: effectiveMockMode,
      },
      agyInstalled: Boolean(agyBinary),
      agyBinaryName: agyBinary ? path.basename(agyBinary) : null,
      mockMode: effectiveMockMode,
      tunnel: formatTunnelState(tunnelManager),
      allowedRoots: configStore.getAllowedRoots(),
      sentry: normalizeMobileSentry(rawSentry),
      activeRuns: sessionStore.getActiveRunCount(),
      models: AVAILABLE_MODELS,
    });
  });

  app.get('/api/workspaces', requireAuth, (_req, res) => {
    const allowedRoots = configStore.getAllowedRoots();
    const workspaces = listWorkspaces(allowedRoots);
    res.json({ roots: allowedRoots, allowedRoots, workspaces });
  });

  app.get('/api/sessions', requireAuth, (_req, res) => {
    res.json({ sessions: sessionStore.list() });
  });

  function createSession({ workspacePath, title, model } = {}) {
    const realWorkspace = resolveAllowedDirectory(workspacePath, configStore.getAllowedRoots());
    if (!realWorkspace) {
      return {
        ok: false,
        status: 403,
        error: 'Workspace path must be an existing directory inside allowedRoots',
      };
    }

    const session = sessionStore.create({
      workspacePath: realWorkspace,
      title,
      model,
    });
    broadcastSessionUpdated(session);
    return { ok: true, status: 201, session };
  }

  async function deleteSession(id) {
    const removed = await sessionStore.delete(id);
    if (!removed) {
      return { ok: false, status: 404, error: 'Session not found' };
    }
    broadcastSessionDeleted(id);
    return { ok: true, status: 200 };
  }

  function runPrompt(id, { prompt, model, autoApprove } = {}) {
    const session = sessionStore.getSummary(id);
    if (!session) {
      return { ok: false, status: 404, error: 'Session not found' };
    }

    const realWorkspace = resolveAllowedDirectory(
      session.workspacePath,
      configStore.getAllowedRoots(),
    );
    if (!realWorkspace) {
      return {
        ok: false,
        status: 403,
        error: 'Session workspace is no longer within allowedRoots',
      };
    }

    if (sessionStore.isRunning(id) || session.status === 'running') {
      return { ok: false, status: 409, error: 'Session already has an active run' };
    }

    if (typeof prompt !== 'string' || !prompt.trim()) {
      return { ok: false, status: 400, error: 'prompt is required' };
    }

    const chosenModel = sanitizeAgyModel(model) ?? sanitizeAgyModel(session.model);

    let targetConvId = session.agyConversationId || null;
    let sourceConvId = session.sourceConversationId || null;
    if (targetConvId && !effectiveBrainChats.isCliConversation(targetConvId)) {
      const convSource = effectiveBrainChats.getConversationSource(targetConvId);
      if (convSource === 'desktop' || convSource === 'ide') {
        sourceConvId = sourceConvId || targetConvId;
        targetConvId = null;
      }
    }

    let effectivePrompt = prompt;
    if (!targetConvId && sourceConvId) {
      const handoff = effectiveBrainChats.buildHandoffContext(sourceConvId);
      if (handoff) {
        effectivePrompt = `${handoff}\n\n${prompt}`;
      }
    }

    let runHandle = null;
    let abortedByUser = false;
    let finalized = false;

    const runTokenId = crypto.randomUUID();

    // Register active handle synchronously before spawning/returning 202 to prevent race conditions.
    sessionStore.setActiveRun(id, {
      runId: runTokenId,
      abort: async () => {
        abortedByUser = true;
        if (runHandle) {
          await runHandle.abort();
        }
      },
    });

    const userEvt = sessionStore.appendEvent(id, {
      kind: 'user_message',
      runId: runTokenId,
      text: prompt,
      ts: new Date().toISOString(),
    });
    broadcastSessionEvent(id, userEvt);

    const runningSession = sessionStore.update(id, {
      status: 'running',
      model: chosenModel,
      ...(sourceConvId ? { sourceConversationId: sourceConvId } : {}),
      agyConversationId: targetConvId,
    });
    broadcastSessionUpdated(runningSession);

    runHandle = startAgyRun({
      prompt: effectivePrompt,
      workspacePath: realWorkspace,
      agyConversationId: targetConvId,
      model: chosenModel,
      autoApprove: autoApprove === true,
      agyBinary,
      mockMode: effectiveMockMode,
      onEvent: (evt) => {
        if (!sessionStore.getSummary(id)) return;

        if (evt.agyConversationId) {
          const current = sessionStore.getSummary(id);
          if (current && current.agyConversationId !== evt.agyConversationId) {
            const updatedConv = sessionStore.update(id, {
              agyConversationId: evt.agyConversationId,
            });
            broadcastSessionUpdated(updatedConv);
          }
        }

        const storedEvt = sessionStore.appendEvent(
          id,
          { ...evt, runId: runTokenId },
          { persistNow: evt.kind !== 'text_delta' },
        );
        if (storedEvt) {
          broadcastSessionEvent(id, storedEvt);
        }
      },
    });

    if (abortedByUser) {
      runHandle.abort().catch(() => {});
    }

    runHandle.done.then((result) => {
      if (finalized) return;
      finalized = true;
      sessionStore.clearActiveRun(id, runTokenId);
      const current = sessionStore.getSummary(id);
      if (!current) return;

      const finalStatus =
        abortedByUser || result.status === 'aborted'
          ? 'aborted'
          : result.status === 'error'
            ? 'error'
            : 'idle';

      const updated = sessionStore.update(id, {
        status: finalStatus,
        ...(result.agyConversationId && !current.agyConversationId
          ? { agyConversationId: result.agyConversationId }
          : {}),
      });
      sessionStore.flush();
      broadcastSessionUpdated(updated);

      if (finalStatus === 'error') {
        hostControl.pushLog('error', `Session ${current.title || id} ended with error`);
        notifications.notify({
          kind: 'run_error',
          title: `Task failed: ${current.title || 'Antigravity'}`,
          body: String(result.error || 'Agent run failed on laptop.').slice(0, 180),
          sessionId: id,
          severity: 'error',
        });
      } else if (finalStatus === 'idle') {
        hostControl.pushLog('info', `Session ${current.title || id} completed`);
        notifications.notify({
          kind: 'run_done',
          title: `Task finished: ${current.title || 'Antigravity'}`,
          body: 'Response ready in Antigravity Pocket.',
          sessionId: id,
          severity: 'success',
        });
      }
    });

    return {
      ok: true,
      status: 202,
      runId: runTokenId,
      sessionId: id,
      runStatus: 'running',
    };
  }

  async function stopRun(id) {
    const session = sessionStore.getSummary(id);
    if (!session) {
      return { ok: false, status: 404, error: 'Session not found' };
    }

    const updated = await sessionStore.abortRun(id);
    broadcastSessionUpdated(updated);
    return { ok: true, status: 200, runStatus: updated?.status || 'aborted' };
  }

  app.post('/api/sessions', requireAuth, (req, res) => {
    const result = createSession(req.body || {});
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.status(201).json({ session: result.session });
  });

  function mergeCliTranscriptAndSessionEvents(transcriptEvents, sessionEvents) {
    const tail = transcriptEvents.slice(-30);
    const existingIds = new Set(tail.map((e) => e?.id).filter(Boolean));
    const existingToolKeys = new Set(
      tail
        .filter((e) => e?.kind === 'tool_call' || e?.kind === 'tool_result')
        .map((e) => `${e.kind}:${e.toolCallId || e.id}`),
    );
    const recentUserTexts = new Set(
      tail
        .filter((e) => e?.kind === 'user_message' && typeof e.text === 'string')
        .map((e) => e.text.trim())
        .filter(Boolean),
    );
    const recentAssistantTexts = new Set(
      tail
        .filter((e) => e?.kind === 'assistant_message' && typeof e.text === 'string')
        .map((e) => e.text.trim())
        .filter(Boolean),
    );
    const completedRunIds = new Set(
      [...transcriptEvents, ...sessionEvents]
        .filter((e) => e?.kind === 'assistant_message' && e.runId)
        .map((e) => e.runId),
    );

    const isOverlap = (e) => {
      if (!e || typeof e !== 'object') return false;
      if (e.id && existingIds.has(e.id)) return true;
      if (
        (e.kind === 'tool_call' || e.kind === 'tool_result') &&
        existingToolKeys.has(`${e.kind}:${e.toolCallId || e.id}`)
      ) {
        return true;
      }
      if (e.kind === 'user_message' && typeof e.text === 'string') {
        const trimmed = e.text.trim();
        if (trimmed && recentUserTexts.has(trimmed)) return true;
      }
      if (e.kind === 'assistant_message' && typeof e.text === 'string') {
        const trimmed = e.text.trim();
        if (trimmed && recentAssistantTexts.has(trimmed)) return true;
      }
      return false;
    };

    let lastOverlapIdx = -1;
    for (let i = 0; i < sessionEvents.length; i += 1) {
      if (isOverlap(sessionEvents[i])) {
        lastOverlapIdx = i;
      }
    }

    const tailExtras = [];
    for (let i = lastOverlapIdx + 1; i < sessionEvents.length; i += 1) {
      const e = sessionEvents[i];
      if (!e || typeof e !== 'object') continue;
      if (e.kind === 'init' || e.kind === 'done') continue;
      if (e.kind === 'text_delta' && e.runId && completedRunIds.has(e.runId)) continue;
      if (isOverlap(e)) continue;
      tailExtras.push(e);
    }
    return [...transcriptEvents, ...tailExtras];
  }

  app.get('/api/sessions/:id', requireAuth, (req, res) => {
    const data = sessionStore.get(req.params.id);
    if (!data) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    const refConvId = data.session?.sourceConversationId || data.session?.agyConversationId;
    if (refConvId && isValidConversationId(refConvId)) {
      const transcript = effectiveBrainChats.getChatTranscript(refConvId, {
        sessionStore: null,
      });
      if (transcript && Array.isArray(transcript.events) && transcript.events.length > 0) {
        let merged;
        if (data.events.length === 0) {
          merged = transcript.events;
        } else if (
          data.session?.sourceConversationId &&
          data.session.sourceConversationId !== data.session.agyConversationId
        ) {
          merged = [...transcript.events, ...data.events];
        } else {
          merged = mergeCliTranscriptAndSessionEvents(transcript.events, data.events);
        }
        res.json({
          session: data.session,
          events: merged,
          totalEvents: merged.length,
          truncated: transcript.truncated,
        });
        return;
      }
    }
    res.json(data);
  });

  app.delete('/api/sessions/:id', requireAuth, async (req, res) => {
    const result = await deleteSession(req.params.id);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ ok: true });
  });

  app.post('/api/sessions/:id/prompt', requireAuth, (req, res) => {
    const result = runPrompt(req.params.id, req.body || {});
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.status(202).json({
      runId: result.runId,
      sessionId: result.sessionId,
      status: result.runStatus,
    });
  });

  app.post('/api/sessions/:id/stop', requireAuth, async (req, res) => {
    const result = await stopRun(req.params.id);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ ok: true, status: result.runStatus });
  });

  app.get('/api/chats', requireAuth, (req, res) => {
    const includeSubagents =
      req.query.includeSubagents === '1' || req.query.includeSubagents === 'true';
    res.json(effectiveBrainChats.listAllChats({ sessionStore, includeSubagents }));
  });

  app.get('/api/chats/:conversationId', requireAuth, (req, res) => {
    const { conversationId } = req.params;
    if (!isValidConversationId(conversationId)) {
      res.status(400).json({ error: 'Invalid conversationId' });
      return;
    }
    const maxEvents = req.query.maxEvents ? Number(req.query.maxEvents) : 400;
    const data = effectiveBrainChats.getChatTranscript(conversationId, {
      sessionStore,
      maxEvents,
    });
    if (!data) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }
    res.json(data);
  });

  app.post('/api/chats/:conversationId/attach', requireAuth, (req, res) => {
    const { conversationId } = req.params;
    if (!isValidConversationId(conversationId)) {
      res.status(400).json({ error: 'Invalid conversationId' });
      return;
    }

    const isCli = effectiveBrainChats.isCliConversation(conversationId);
    const existing =
      sessionStore.findByConversationId?.(conversationId) ||
      sessionStore.list().find(
        (s) => s.agyConversationId === conversationId || s.sourceConversationId === conversationId,
      );
    if (existing) {
      const patch = {};
      if (!isCli && existing.agyConversationId === conversationId) {
        patch.sourceConversationId = conversationId;
        patch.agyConversationId = null;
      }
      if (existing.model && sanitizeAgyModel(existing.model) === null) {
        patch.model = null;
      }
      let resultSession = existing;
      if (Object.keys(patch).length > 0) {
        resultSession = sessionStore.update(existing.id, patch) || existing;
        broadcastSessionUpdated(resultSession);
      }
      res.status(200).json({ session: resultSession, attached: false });
      return;
    }

    const allowedRoots = configStore.getAllowedRoots();
    const requestedWs = req.body?.workspacePath;
    let realWorkspace = null;

    if (requestedWs !== undefined && requestedWs !== null && requestedWs !== '') {
      realWorkspace = resolveAllowedDirectory(requestedWs, allowedRoots);
      if (!realWorkspace) {
        res.status(403).json({
          error: 'Workspace path must be an existing directory inside allowedRoots',
        });
        return;
      }
    } else {
      realWorkspace = allowedRoots[0]
        ? resolveAllowedDirectory(allowedRoots[0], allowedRoots)
        : null;
      if (!realWorkspace) {
        res.status(403).json({
          error: 'No allowed workspace directory configured',
        });
        return;
      }
    }

    const transcript = effectiveBrainChats.getChatTranscript(conversationId, {
      sessionStore,
      maxEvents: 1,
    });
    const chatMeta = transcript?.chat || null;
    const title =
      (typeof req.body?.title === 'string' && req.body.title.trim()) ||
      chatMeta?.title ||
      path.basename(realWorkspace) ||
      conversationId;
    const model =
      sanitizeAgyModel(req.body?.model) ??
      sanitizeAgyModel(chatMeta?.model) ??
      null;

    const session = sessionStore.create({
      workspacePath: realWorkspace,
      title,
      model,
      sourceConversationId: conversationId,
      agyConversationId: isCli ? conversationId : null,
      attached: Boolean(chatMeta),
    });
    broadcastSessionUpdated(session);
    res.status(201).json({ session, attached: true });
  });

  app.get('/api/sentry/status', requireAuth, (_req, res) => {
    const rawStatus = sentryAdapter
      ? sentryAdapter.getStatus()
      : {
          available: false,
          enabled: false,
          activeAgents: [],
          costUsd: 0,
          ctxPercent: null,
          recentConversations: [],
        };
    res.json(normalizeMobileSentry(rawStatus));
  });

  app.get('/api/sentry/control', requireAuth, (_req, res) => {
    if (!sentryAdapter || typeof sentryAdapter.getFullControlState !== 'function') {
      res.json({
        available: false,
        enabled: false,
        config: {},
        semanticCache: { entriesCount: 0, totalHits: 0, totalSavedTokens: 0, entries: [] },
        activeConversationId: null,
        notices: [],
        steer: [],
        activeAgents: 0,
        activeAgentList: [],
        costUsd: 0,
        ctxPercent: null,
        recentConversations: [],
      });
      return;
    }
    res.json(sentryAdapter.getFullControlState());
  });

  app.post('/api/sentry/config', requireAuth, (req, res) => {
    if (!sentryAdapter || typeof sentryAdapter.updateConfig !== 'function') {
      res.status(503).json({ error: 'SENTRY controller unavailable' });
      return;
    }
    try {
      const config = sentryAdapter.updateConfig(req.body);
      res.json({ ok: true, config });
    } catch (err) {
      const status = err?.code === 'INVALID_CONFIG' ? 400 : 500;
      res.status(status).json({ error: err?.message || 'Failed to update SENTRY config' });
    }
  });

  app.post('/api/sentry/steer', requireAuth, (req, res) => {
    if (!sentryAdapter || typeof sentryAdapter.sendSteer !== 'function') {
      res.status(503).json({ error: 'SENTRY controller unavailable' });
      return;
    }
    try {
      const result = sentryAdapter.sendSteer(req.body || {});
      res.json(result);
    } catch (err) {
      const status =
        err?.code === 'INVALID_STEER' || err?.code === 'INVALID_CONVERSATION_ID' ? 400 : 500;
      res.status(status).json({ error: err?.message || 'Failed to send steer note' });
    }
  });

  app.post('/api/sentry/notices/clear', requireAuth, (req, res) => {
    if (!sentryAdapter || typeof sentryAdapter.clearNotices !== 'function') {
      res.status(503).json({ error: 'SENTRY controller unavailable' });
      return;
    }
    try {
      const result = sentryAdapter.clearNotices(req.body?.conversationId);
      res.json(result);
    } catch (err) {
      const status = err?.code === 'INVALID_CONVERSATION_ID' ? 400 : 500;
      res.status(status).json({ error: err?.message || 'Failed to clear notices' });
    }
  });

  app.post('/api/sentry/cache', requireAuth, async (req, res) => {
    if (!sentryAdapter || typeof sentryAdapter.runCacheAction !== 'function') {
      res.status(503).json({ error: 'SENTRY controller unavailable' });
      return;
    }
    try {
      const result = await sentryAdapter.runCacheAction(req.body || {});
      res.json(result);
    } catch (err) {
      const status =
        err?.code === 'INVALID_CACHE_ACTION'
          ? 400
          : err?.code === 'CLI_UNAVAILABLE'
            ? 503
            : 500;
      res.status(status).json({ error: err?.message || 'Failed to execute cache action' });
    }
  });

  app.get('/api/sentry/report', requireAuth, async (req, res) => {
    if (!sentryAdapter || typeof sentryAdapter.getReport !== 'function') {
      res.status(503).json({ error: 'SENTRY controller unavailable' });
      return;
    }
    try {
      const result = await sentryAdapter.getReport(req.query.days);
      res.json(result);
    } catch (err) {
      const status = err?.code === 'CLI_UNAVAILABLE' ? 503 : 500;
      res.status(status).json({ error: err?.message || 'Failed to generate SENTRY report' });
    }
  });

  app.get('/api/sentry/recap', requireAuth, async (req, res) => {
    if (!sentryAdapter || typeof sentryAdapter.getRecap !== 'function') {
      res.status(503).json({ error: 'SENTRY controller unavailable' });
      return;
    }
    try {
      const result = await sentryAdapter.getRecap(req.query.day);
      res.json(result);
    } catch (err) {
      const status =
        err?.code === 'INVALID_RECAP_DAY'
          ? 400
          : err?.code === 'CLI_UNAVAILABLE'
            ? 503
            : 500;
      res.status(status).json({ error: err?.message || 'Failed to generate SENTRY recap' });
    }
  });

  // --- Auth Elevation (short-lived PIN-verified grant for terminal/screen/git) ---
  app.post('/api/auth/elevate', requireAuth, (req, res) => {
    const ip = getClientIp(req);
    const limit = authStore.checkRateLimit(ip);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSec));
      res.status(429).json({
        error: 'Too many failed PIN attempts. Try again later.',
        retryAfterSec: limit.retryAfterSec,
      });
      return;
    }
    const pin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : '';
    if (!authStore.verifyPin?.(pin)) {
      authStore.recordLoginFailure(ip);
      res.status(403).json({ error: 'Invalid PIN', code: 'INVALID_PIN' });
      return;
    }
    authStore.clearLoginFailures(ip);
    const grant = authStore.signElevatedToken({ deviceId: req.auth.deviceId });
    hostControl.pushLog('info', `Elevated session granted for device ${req.auth.deviceId}`);
    res.json({ ok: true, ...grant });
  });

  // --- Host Control & Telemetry ---
  app.get('/api/host/health', requireAuth, async (_req, res, next) => {
    try {
      const health = await hostControl.getHealth();
      res.json({
        ok: true,
        ...health,
        tunnel: formatTunnelState(tunnelManager),
        activeRuns: sessionStore.getActiveRunCount(),
        activeTerminals: terminalManager.listSessions().length,
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/host/awake', requireAuth, (req, res, next) => {
    try {
      const result = hostControl.setKeepAwake(Boolean(req.body?.enabled));
      hostControl.pushLog('info', `Keep-awake set to ${result.keepAwake ? 'ON' : 'OFF'}`);
      res.json({ ok: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/host/power', requireAuth, requireElevated({ allowElevatedToken: false }), async (req, res, next) => {
    try {
      const action = String(req.body?.action || '').trim();
      const result = await hostControl.executePowerAction(action);
      hostControl.pushLog('warn', `Power action executed: ${action}`);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/host/panic', requireAuth, requireElevated({ allowElevatedToken: false }), async (req, res, next) => {
    try {
      await sessionStore.abortAllRuns();
      terminalManager.killAll();
      hostControl.setKeepAwake(false);
      let rotated = false;
      if (req.body?.rotateSecret === true) {
        authStore.rotateSecret();
        disconnectAllWs('Emergency panic stop triggered');
        rotated = true;
      }
      hostControl.pushLog('warn', `PANIC STOP executed (rotateSecret=${rotated})`);
      notifications.notify({
        kind: 'panic',
        title: 'Emergency Panic Stop Executed',
        body: rotated ? 'All agents & terminals killed; pairing secret rotated.' : 'All agents & terminals killed.',
        severity: 'error',
      });
      res.json({ ok: true, abortedRuns: true, killedTerminals: true, rotatedSecret: rotated });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/host/logs', requireAuth, (req, res) => {
    const lines = Math.min(300, Math.max(10, Number(req.query.lines) || 100));
    res.json({ logs: hostControl.getLogs(lines) });
  });

  app.get('/api/host/autostart', requireAuth, async (_req, res, next) => {
    try {
      res.json(await hostControl.getAutostartStatus());
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/host/autostart', requireAuth, requireElevated({ allowElevatedToken: false }), async (req, res, next) => {
    try {
      const result = await hostControl.setAutostart(Boolean(req.body?.enabled));
      hostControl.pushLog('info', `Windows auto-start set to ${req.body?.enabled ? 'ON' : 'OFF'}`);
      res.json({ ok: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/host/push-config', requireAuth, (_req, res) => {
    res.json({ config: notifications.getConfig() });
  });

  app.post('/api/host/push-config', requireAuth, (req, res, next) => {
    try {
      const config = notifications.updateConfig(req.body || {});
      res.json({ ok: true, config });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/host/apk', requireAuth, (_req, res) => {
    res.json({ apk: hostControl.getApkInfo() });
  });

  app.get('/api/host/apk/download', requireAuth, (_req, res) => {
    const info = hostControl.getApkInfo();
    if (!info.exists || !info.path || !fs.existsSync(info.path)) {
      res.status(404).json({ error: 'APK build not found on host' });
      return;
    }
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    res.setHeader('Content-Disposition', `attachment; filename="${info.filename}"`);
    res.setHeader('Content-Length', String(info.sizeBytes));
    fs.createReadStream(info.path).pipe(res);
  });

  // --- Notifications & Approvals ---
  app.get('/api/notifications', requireAuth, (req, res) => {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const list = notifications.list({ limit });
    res.json({ notifications: list, unreadCount: list.filter((n) => !n.read).length });
  });

  app.post('/api/notifications/read', requireAuth, (req, res) => {
    res.json({ ok: true, ...notifications.markRead(req.body || {}) });
  });

  app.post('/api/notifications/test', requireAuth, (_req, res) => {
    const notification = notifications.notify({
      kind: 'test',
      title: 'Antigravity Pocket Test Alert',
      body: 'Live notifications from your laptop bridge are working!',
      severity: 'info',
    });
    res.json({ ok: true, notification });
  });

  app.get('/api/approvals', requireAuth, (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    res.json({ approvals: approvals.list({ status }) });
  });

  app.post('/api/approvals', requireAuth, (req, res, next) => {
    try {
      const item = approvals.requestApproval(req.body || {});
      res.status(201).json({ approval: item });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/approvals/:id/decide', requireAuth, (req, res, next) => {
    try {
      const item = approvals.decide(req.params.id, {
        decision: req.body?.decision,
        decidedBy: req.auth?.deviceName || 'mobile',
      });
      res.json({ ok: true, approval: item });
    } catch (err) {
      next(err);
    }
  });

  // --- Macros & Workspace Files/Uploads ---
  app.get('/api/macros', requireAuth, (_req, res) => {
    res.json({ macros: macros.list() });
  });

  app.post('/api/macros', requireAuth, (req, res, next) => {
    try {
      const macro = macros.create(req.body || {});
      res.status(201).json({ macro });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/macros/:id', requireAuth, (req, res, next) => {
    try {
      res.json(macros.remove(req.params.id));
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/workspaces/files', requireAuth, async (req, res, next) => {
    try {
      const workspacePath = String(req.query.workspacePath || '');
      const q = String(req.query.q || '');
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 60));
      const files = await devTools.searchFiles(workspacePath, q, limit);
      res.json({ files });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/workspaces/upload', requireAuth, async (req, res, next) => {
    try {
      const { workspacePath, filename, mimeType, base64 } = req.body || {};
      const result = await devTools.saveUpload(workspacePath, { filename, mimeType, base64 });
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  // --- Git, File Explorer & Artifacts ---
  app.get('/api/git/status', requireAuth, async (req, res, next) => {
    try {
      const result = await devTools.getGitStatus(String(req.query.workspacePath || ''));
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/git/diff', requireAuth, async (req, res, next) => {
    try {
      const result = await devTools.getGitDiff(String(req.query.workspacePath || ''), {
        file: typeof req.query.file === 'string' && req.query.file ? req.query.file : undefined,
        staged: req.query.staged === '1' || req.query.staged === 'true',
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/git/stage', requireAuth, async (req, res, next) => {
    try {
      const { workspacePath, files } = req.body || {};
      res.json(await devTools.stageFiles(workspacePath, files));
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/git/unstage', requireAuth, async (req, res, next) => {
    try {
      const { workspacePath, files } = req.body || {};
      res.json(await devTools.unstageFiles(workspacePath, files));
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/git/commit', requireAuth, async (req, res, next) => {
    try {
      const { workspacePath, message, files } = req.body || {};
      res.json(await devTools.commitChanges(workspacePath, { message, files }));
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/git/push', requireAuth, requireElevated({ allowElevatedToken: true }), async (req, res, next) => {
    try {
      const { workspacePath } = req.body || {};
      const result = await devTools.pushChanges(workspacePath);
      hostControl.pushLog('info', `git push completed in ${workspacePath}`);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/git/discard', requireAuth, requireElevated({ allowElevatedToken: true }), async (req, res, next) => {
    try {
      const { workspacePath, file } = req.body || {};
      res.json(await devTools.discardChanges(workspacePath, { file }));
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/fs/list', requireAuth, async (req, res, next) => {
    try {
      res.json(
        await devTools.listDirectory(
          String(req.query.workspacePath || ''),
          String(req.query.relPath || ''),
        ),
      );
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/fs/read', requireAuth, async (req, res, next) => {
    try {
      res.json(
        await devTools.readFileContent(
          String(req.query.workspacePath || ''),
          String(req.query.relPath || ''),
        ),
      );
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/fs/write', requireAuth, async (req, res, next) => {
    try {
      const { workspacePath, relPath, content } = req.body || {};
      res.json(await devTools.writeFileContent(workspacePath, relPath, content));
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/fs/scripts', requireAuth, async (req, res, next) => {
    try {
      const workspacePath = String(req.query.workspacePath || '');
      res.json(await devTools.getPackageScripts(workspacePath));
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/fs/download', requireAuth, async (req, res, next) => {
    try {
      const workspacePath = String(req.query.workspacePath || '');
      const filePath = String(req.query.relPath ?? req.query.filePath ?? req.query.path ?? '');
      const info = await devTools.resolveDownloadFile(workspacePath, filePath);
      const safeName = info.filename.replace(/["\r\n\\/]/g, '_');
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
      res.setHeader('Content-Length', String(info.size));
      const stream = fs.createReadStream(info.fullPath);
      stream.on('error', (err) => {
        if (!res.headersSent) next(err);
        else res.destroy(err);
      });
      stream.pipe(res);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/fs/export-zip', requireAuth, async (req, res, next) => {
    let exported = null;
    try {
      const workspacePath = String(req.query.workspacePath || '');
      const mode = typeof req.query.mode === 'string' && req.query.mode ? req.query.mode : 'changed';
      const subPath = String(req.query.subPath ?? req.query.relPath ?? '');
      exported = await devTools.createExportZip({ workspacePath, mode, subPath });

      const st = fs.statSync(exported.zipPath);
      const safeName = exported.filename.replace(/["\r\n\\/]/g, '_');
      let cleaned = false;
      const cleanupOnce = () => {
        if (cleaned) return;
        cleaned = true;
        exported?.cleanup?.();
      };

      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
      res.setHeader('Content-Length', String(st.size));

      const stream = fs.createReadStream(exported.zipPath);
      stream.on('close', cleanupOnce);
      res.on('close', () => {
        if (!stream.destroyed) stream.destroy();
        if (stream.closed) cleanupOnce();
      });
      stream.on('error', (err) => {
        cleanupOnce();
        if (!res.headersSent) next(err);
        else res.destroy(err);
      });
      stream.pipe(res);
    } catch (err) {
      exported?.cleanup?.();
      next(err);
    }
  });

  app.get('/api/artifacts', requireAuth, async (req, res, next) => {
    try {
      const conversationId = String(req.query.conversationId || '');
      const artifacts = await devTools.listArtifacts(conversationId);
      res.json({ artifacts });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/artifacts/:conversationId/:filename', requireAuth, async (req, res, next) => {
    try {
      const item = await devTools.readArtifact(req.params.conversationId, req.params.filename);
      if (item.isBinary) {
        res.setHeader('Content-Type', item.mimeType);
        res.send(item.content);
      } else {
        res.json(item);
      }
    } catch (err) {
      next(err);
    }
  });

  // --- Terminal & Localhost Preview Proxy ---
  app.post('/api/terminal/exec', requireAuth, requireElevated({ allowElevatedToken: true }), async (req, res, next) => {
    try {
      const { workspacePath, command, timeoutMs } = req.body || {};
      const result = await terminalManager.execOnce({ workspacePath, command, timeoutMs });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/preview/ports', requireAuth, async (_req, res, next) => {
    try {
      const health = await hostControl.getHealth();
      res.json({ ports: health.listeningPorts || [] });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/preview/session', requireAuth, (req, res, next) => {
    try {
      const session = previewProxy.createSession(req.body?.port);
      res.json({ ok: true, ...session });
    } catch (err) {
      next(err);
    }
  });

  // --- On-Demand Remote Screen Peek & Tap ---
  app.get('/api/screen/info', requireAuth, async (_req, res, next) => {
    try {
      res.json(await screenControl.getInfo());
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/screen/frame', requireAuth, async (req, res, next) => {
    try {
      const quality = req.query.quality ? Number(req.query.quality) : 55;
      const scale = req.query.scale ? Number(req.query.scale) : 0.6;
      const monitor = req.query.monitor !== undefined ? Number(req.query.monitor) : 0;
      const frame = await screenControl.captureFrame({ quality, scale, monitor });
      res.setHeader('Content-Type', frame.mimeType || 'image/jpeg');
      res.setHeader('Cache-Control', 'no-store');
      if (frame.width) res.setHeader('X-Screen-Width', String(frame.width));
      if (frame.height) res.setHeader('X-Screen-Height', String(frame.height));
      res.send(frame.buffer);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/screen/input', requireAuth, requireElevated({ allowElevatedToken: true }), async (req, res, next) => {
    try {
      const result = await screenControl.sendInput(req.body || {});
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // --- System Control: Clipboard Sync, Windows & Processes, App Launcher ---
  app.get('/api/system/clipboard', requireAuth, async (_req, res, next) => {
    try {
      res.json(await systemControl.getClipboard());
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/system/clipboard', requireAuth, requireElevated({ allowElevatedToken: true }), async (req, res, next) => {
    try {
      const result = await systemControl.setClipboard(req.body?.text);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/system/processes', requireAuth, async (_req, res, next) => {
    try {
      res.json(await systemControl.listProcesses());
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/system/windows/focus', requireAuth, requireElevated({ allowElevatedToken: true }), async (req, res, next) => {
    try {
      const { pid, hwnd } = req.body || {};
      res.json(await systemControl.focusWindow({ pid, hwnd }));
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/system/processes/kill', requireAuth, requireElevated({ allowElevatedToken: true }), async (req, res, next) => {
    try {
      const { pid, name, processName } = req.body || {};
      res.json(await systemControl.killProcess(pid, { name: name ?? processName }));
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/system/apps/launch', requireAuth, requireElevated({ allowElevatedToken: true }), async (req, res, next) => {
    try {
      res.json(await systemControl.launchApp(req.body?.appId));
    } catch (err) {
      next(err);
    }
  });

  // --- Unified Hub: Social Hub + Automated Schedules ---
  app.get('/api/hub/social', requireAuth, (_req, res) => {
    res.json(hubAdapter.getSocialOverview());
  });

  app.post('/api/hub/social/queue', requireAuth, (req, res, next) => {
    try {
      const item = hubAdapter.queueSocialAction(req.body || {});
      res.status(201).json({ ok: true, item });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/hub/schedules', requireAuth, (_req, res) => {
    res.json({ schedules: scheduler.list() });
  });

  app.post('/api/hub/schedules', requireAuth, (req, res, next) => {
    try {
      const body = req.body || {};
      if (body.workspacePath) {
        const realWs = resolveAllowedDirectory(body.workspacePath, configStore.getAllowedRoots());
        if (!realWs) {
          res.status(403).json({ error: 'Workspace path must be inside allowedRoots' });
          return;
        }
        body.workspacePath = realWs;
      }
      const schedule = scheduler.create(body);
      res.status(201).json({ schedule });
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/hub/schedules/:id', requireAuth, (req, res, next) => {
    try {
      const patch = { ...(req.body || {}) };
      if (patch.workspacePath) {
        const realWs = resolveAllowedDirectory(patch.workspacePath, configStore.getAllowedRoots());
        if (!realWs) {
          res.status(403).json({ error: 'Workspace path must be inside allowedRoots' });
          return;
        }
        patch.workspacePath = realWs;
      }
      const schedule = scheduler.update(req.params.id, patch);
      res.json({ schedule });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/hub/schedules/:id', requireAuth, (req, res, next) => {
    try {
      res.json(scheduler.remove(req.params.id));
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/hub/schedules/:id/run', requireAuth, async (req, res, next) => {
    try {
      const result = await scheduler.runNow(req.params.id);
      res.json({ ok: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  // Fallback JSON error handler for malformed JSON bodies, etc.
  app.use((err, _req, res, _next) => {
    const status = err?.status || 500;
    res.status(status).json({ error: err?.message || 'Internal server error' });
  });

  const server = http.createServer(app);

  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      socket.destroy();
      return;
    }

    if (pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  function getPort() {
    const addr = server.address();
    return addr && typeof addr === 'object' ? addr.port : null;
  }

  function start(port = Number(process.env.BRIDGE_PORT ?? 4789), host = '127.0.0.1') {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        resolve(getPort());
      });
    });
  }

  async function stop() {
    scheduler.stop();
    clearAllTerminalGraceTimers();
    terminalManager.killAll();
    hostControl.stop();
    closeAllWsGracefully('Server shutting down');
    if (clients.size > 0) {
      await new Promise((resolve) => {
        let done = false;
        const hasOpenClients = () =>
          Array.from(clients).some((c) => c.ws.readyState !== WebSocket.CLOSED);
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(forceTimer);
          clearInterval(pollTimer);
          resolve();
        };
        if (!hasOpenClients()) {
          finish();
          return;
        }
        for (const client of clients) {
          client.ws.once('close', () => {
            if (!hasOpenClients()) finish();
          });
        }
        const pollTimer = setInterval(() => {
          if (!hasOpenClients()) finish();
        }, 20);
        pollTimer.unref?.();
        const forceTimer = setTimeout(() => {
          for (const client of clients) {
            try {
              if (client.ws.readyState !== WebSocket.CLOSED) {
                client.ws.terminate();
              }
            } catch {
              // Ignore.
            }
          }
          finish();
        }, 300);
        forceTimer.unref?.();
      });
    }
    await new Promise((resolve) => wss.close(() => resolve()));
    if (server.listening) {
      await new Promise((resolve) => server.close(() => resolve()));
    }
  }

  return {
    app,
    server,
    wss,
    start,
    stop,
    getPort,
    disconnectAllWs,
    closeAllWsGracefully,
    broadcastSessionUpdated,
    subscribeEvents,
    createSession,
    deleteSession,
    runPrompt,
    stopRun,
    hostControl,
    notifications,
    approvals,
    macros,
    hubAdapter,
    scheduler,
    devTools,
    terminalManager,
    previewProxy,
    screenControl,
    systemControl,
  };
}
