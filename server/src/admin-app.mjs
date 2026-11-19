import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import QRCode from 'qrcode';
import { AVAILABLE_MODELS, isMockMode, resolveAgyBinary } from './config.mjs';
import { listWorkspaces } from './workspaces.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_ADMIN_DIR = resolve(__dirname, '..', 'public', 'admin');

export function createAdminApp({
  configStore,
  authStore,
  sessionStore,
  tunnelManager = null,
  sentryAdapter,
  bridge = null,
  getBridgePort = () => Number(process.env.BRIDGE_PORT ?? 4789),
  onSecretRotated,
  agyBinary = resolveAgyBinary(),
  mockMode,
} = {}) {
  const effectiveMockMode = typeof mockMode === 'boolean' ? mockMode : isMockMode();
  const sseClients = new Set();
  const app = express();
  app.disable('x-powered-by');
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:'],
          connectSrc: ["'self'"],
        },
      },
    }),
  );
  app.use(express.json({ limit: '512kb' }));

  app.use(express.static(PUBLIC_ADMIN_DIR));

  app.get('/', (_req, res) => {
    res.sendFile(join(PUBLIC_ADMIN_DIR, 'index.html'));
  });

  app.get('/admin/api/state', async (_req, res) => {
    try {
      const authState = authStore.getPublicAdminState();
      const tunnelState = tunnelManager
        ? tunnelManager.getState()
        : { status: 'disabled', url: null, pid: null, error: null, disabled: true, logs: [] };
      const tunnelConfig = tunnelManager?.getTunnelConfig
        ? tunnelManager.getTunnelConfig()
        : { mode: 'quick', publicUrl: null, hasToken: false };
      const bridgePort = getBridgePort();
      const bridgeUrl = tunnelState.url || `http://127.0.0.1:${bridgePort}`;

      // PIN is intentionally NEVER included in QR or pairing payload.
      const pairingPayload = JSON.stringify({
        url: bridgeUrl,
        secret: authState.pairingSecret,
      });
      const pairingLink = `agp://${Buffer.from(pairingPayload, 'utf8').toString('base64url')}`;
      const qrSvg = await QRCode.toString(pairingLink, {
        type: 'svg',
        margin: 2,
        width: 240,
        color: {
          dark: '#0b1020',
          light: '#ffffff',
        },
      });

      res.json({
        pin: authState.pin,
        pairingSecret: authState.pairingSecret,
        tokenVersion: authState.tokenVersion,
        bridgeUrl,
        bridgePort,
        adminPort: getPort(),
        pairingLink,
        qrSvg,
        tunnel: tunnelState,
        tunnelConfig,
        allowedRoots: configStore.getAllowedRoots(),
        agy: {
          installed: Boolean(agyBinary),
          path: agyBinary,
          mockMode: effectiveMockMode,
        },
        sentry: sentryAdapter
          ? sentryAdapter.getStatus()
          : { available: false, enabled: false, activeAgents: [], costUsd: 0, ctxPercent: null, recentConversations: [] },
        sessions: sessionStore ? sessionStore.list() : [],
        models: AVAILABLE_MODELS,
      });
    } catch (err) {
      res.status(500).json({ error: err?.message || 'Failed to compute admin state' });
    }
  });

  app.post('/admin/api/pin', (req, res) => {
    try {
      const { pin } = req.body || {};
      const result = authStore.rotatePin(pin);
      res.json({ ok: true, pin: result.pin });
    } catch (err) {
      const status = err?.code === 'INVALID_PIN' ? 400 : 500;
      res.status(status).json({ error: err?.message || 'Failed to update PIN' });
    }
  });

  app.post('/admin/api/rotate-secret', (_req, res) => {
    try {
      const rotated = authStore.rotateSecret();
      try {
        onSecretRotated?.(rotated);
      } catch {
        // Ignore callback failure.
      }
      res.json({
        ok: true,
        pairingSecret: rotated.pairingSecret,
        tokenVersion: rotated.tokenVersion,
      });
    } catch (err) {
      res.status(500).json({ error: err?.message || 'Failed to rotate secret' });
    }
  });

  app.post('/admin/api/roots', (req, res) => {
    try {
      const body = req.body || {};
      let nextRoots;
      if (Array.isArray(body.allowedRoots)) {
        nextRoots = body.allowedRoots;
      } else if (typeof body.add === 'string') {
        nextRoots = [...configStore.getAllowedRoots(), body.add];
      } else if (typeof body.remove === 'string') {
        const target = body.remove.trim();
        nextRoots = configStore.getAllowedRoots().filter((r) =>
          process.platform === 'win32' ? r.toLowerCase() !== target.toLowerCase() : r !== target,
        );
      } else {
        res.status(400).json({ error: 'Provide allowedRoots array, add string, or remove string' });
        return;
      }

      const saved = configStore.setAllowedRoots(nextRoots);
      res.json({ ok: true, allowedRoots: saved });
    } catch (err) {
      const status = err?.code === 'INVALID_ROOT' ? 400 : 500;
      res.status(status).json({ error: err?.message || 'Failed to update allowed roots' });
    }
  });

  app.post('/admin/api/tunnel/restart', async (_req, res) => {
    try {
      if (!tunnelManager) {
        res.json({ ok: true, tunnel: { status: 'disabled', url: null } });
        return;
      }
      const tunnel = await tunnelManager.restart(6000);
      res.json({ ok: true, tunnel });
    } catch (err) {
      res.status(500).json({ error: err?.message || 'Failed to restart tunnel' });
    }
  });

  app.post('/admin/api/tunnel/config', async (req, res) => {
    try {
      if (!tunnelManager || typeof tunnelManager.setTunnelConfig !== 'function') {
        res.status(503).json({ error: 'Tunnel manager unavailable' });
        return;
      }
      const { mode, token, publicUrl } = req.body || {};
      const tunnel = await tunnelManager.setTunnelConfig({ mode, token, publicUrl });
      const tunnelConfig = tunnelManager.getTunnelConfig();
      res.json({ ok: true, tunnel, tunnelConfig });
    } catch (err) {
      const status = err?.status || (err?.code === 'INVALID_TUNNEL_CONFIG' ? 400 : 500);
      res.status(status).json({ error: err?.message || 'Failed to update tunnel config' });
    }
  });

  // Local-only Live Chat Mirror & session control endpoints (127.0.0.1 only)
  app.get('/admin/api/workspaces', (_req, res) => {
    const allowedRoots = configStore.getAllowedRoots();
    const workspaces = listWorkspaces(allowedRoots);
    res.json({ allowedRoots, workspaces });
  });

  app.get('/admin/api/sessions', (_req, res) => {
    res.json({ sessions: sessionStore ? sessionStore.list() : [] });
  });

  app.post('/admin/api/sessions', (req, res) => {
    if (!bridge || typeof bridge.createSession !== 'function') {
      res.status(503).json({ error: 'Bridge session controller unavailable' });
      return;
    }
    const result = bridge.createSession(req.body || {});
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.status(201).json({ session: result.session });
  });

  app.get('/admin/api/sessions/:id', (req, res) => {
    const data = sessionStore ? sessionStore.get(req.params.id) : null;
    if (!data) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    res.json(data);
  });

  app.delete('/admin/api/sessions/:id', async (req, res) => {
    if (!bridge || typeof bridge.deleteSession !== 'function') {
      res.status(503).json({ error: 'Bridge session controller unavailable' });
      return;
    }
    const result = await bridge.deleteSession(req.params.id);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ ok: true });
  });

  app.post('/admin/api/sessions/:id/prompt', (req, res) => {
    if (!bridge || typeof bridge.runPrompt !== 'function') {
      res.status(503).json({ error: 'Bridge prompt runner unavailable' });
      return;
    }
    const result = bridge.runPrompt(req.params.id, req.body || {});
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

  app.post('/admin/api/sessions/:id/stop', async (req, res) => {
    if (!bridge || typeof bridge.stopRun !== 'function') {
      res.status(503).json({ error: 'Bridge stop controller unavailable' });
      return;
    }
    const result = await bridge.stopRun(req.params.id);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ ok: true, status: result.runStatus });
  });

  app.get('/admin/api/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const writeEvent = (payload) => {
      if (res.writableEnded || res.destroyed) return;
      try {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      } catch {
        // Ignore broken pipe; close handler cleans up.
      }
    };

    writeEvent({ type: 'connected', ts: new Date().toISOString() });

    const unsubscribe =
      bridge && typeof bridge.subscribeEvents === 'function'
        ? bridge.subscribeEvents(writeEvent)
        : () => {};

    const keepalive = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.write(': keepalive\n\n');
        } catch {
          // Ignore.
        }
      }
    }, 20000);
    keepalive.unref?.();

    const clientEntry = {
      res,
      cleanup: () => {
        clearInterval(keepalive);
        unsubscribe();
        sseClients.delete(clientEntry);
      },
    };
    sseClients.add(clientEntry);

    req.on('close', () => {
      clientEntry.cleanup();
    });
    res.on('error', () => {
      clientEntry.cleanup();
    });
  });

  app.use((err, _req, res, _next) => {
    res.status(err?.status || 500).json({ error: err?.message || 'Internal error' });
  });

  const server = http.createServer(app);

  function getPort() {
    const addr = server.address();
    return addr && typeof addr === 'object' ? addr.port : null;
  }

  // Strictly bind to loopback 127.0.0.1 ONLY (never tunneled or exposed on LAN).
  function start(port = Number(process.env.ADMIN_PORT ?? 4790)) {
    return new Promise((resolveStart, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolveStart(getPort());
      });
    });
  }

  async function stop() {
    for (const client of Array.from(sseClients)) {
      client.cleanup();
      try {
        client.res.end();
      } catch {
        // Ignore.
      }
    }
    if (server.listening) {
      await new Promise((resolveClose) => server.close(() => resolveClose()));
    }
  }

  return {
    app,
    server,
    start,
    stop,
    getPort,
  };
}
