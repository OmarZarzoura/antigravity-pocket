import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAdminApp } from './admin-app.mjs';
import { createAuthStore } from './auth.mjs';
import { createBrainChats } from './brain-chats.mjs';
import { createBridgeApp } from './bridge-app.mjs';
import { createConfigStore, isMockMode, resolveAgyBinary } from './config.mjs';
import { createSentryAdapter } from './sentry-adapter.mjs';
import { createSessionStore } from './sessions.mjs';
import { createTunnelManager } from './tunnel.mjs';

export async function startHost({
  dataDir,
  bridgePort = Number(process.env.BRIDGE_PORT ?? 4789),
  adminPort = Number(process.env.ADMIN_PORT ?? 4790),
  silent = false,
} = {}) {
  const configStore = createConfigStore(dataDir);
  const authStore = createAuthStore(configStore.dataDir);
  const sessionStore = createSessionStore(configStore.dataDir);
  const sentryAdapter = createSentryAdapter();
  const brainChats = createBrainChats();
  const agyBinary = resolveAgyBinary();
  const mockMode = isMockMode();

  let actualBridgePort = bridgePort;
  let tunnelPrinted = false;
  const tunnelManager = createTunnelManager({
    bridgePort: () => actualBridgePort,
    dataDir: configStore.dataDir,
    onStateChange: (state) => {
      if (!silent && state.url && !tunnelPrinted) {
        tunnelPrinted = true;
        console.log(`[tunnel] Live public URL: ${state.url}`);
      }
    },
  });

  const bridge = createBridgeApp({
    configStore,
    authStore,
    sessionStore,
    tunnelManager,
    sentryAdapter,
    brainChats,
    agyBinary,
    mockMode,
  });

  actualBridgePort = await bridge.start(bridgePort, '127.0.0.1');

  const admin = createAdminApp({
    configStore,
    authStore,
    sessionStore,
    tunnelManager,
    sentryAdapter,
    bridge,
    getBridgePort: () => actualBridgePort,
    onSecretRotated: () => bridge.disconnectAllWs('Secret rotated by host admin'),
    agyBinary,
    mockMode,
  });

  const actualAdminPort = await admin.start(adminPort);

  bridge.scheduler.start();
  tunnelManager.start();
  if (process.env.DISABLE_TUNNEL !== '1' && process.env.DISABLE_TUNNEL !== 'true') {
    await tunnelManager.waitForUrl(5000);
  }

  const adminAuth = authStore.getPublicAdminState();
  const tunnelState = tunnelManager.getState();
  if (tunnelState.url) tunnelPrinted = true;

  if (!silent) {
    console.log('');
    console.log('==========================================================');
    console.log('  Antigravity Pocket Host Server');
    console.log('==========================================================');
    console.log(`  Local Admin UI : http://127.0.0.1:${actualAdminPort}`);
    console.log(`  Bridge API/WS  : http://127.0.0.1:${actualBridgePort}`);
    console.log(
      `  Tunnel URL     : ${tunnelState.url || (tunnelState.disabled ? 'disabled (DISABLE_TUNNEL=1)' : 'connecting...')}`,
    );
    console.log(`  Pairing PIN    : ${adminAuth.pin}`);
    console.log(`  agy CLI        : ${mockMode ? 'MOCK MODE (AGY_MOCK=1)' : agyBinary || 'NOT FOUND'}`);
    console.log(`  Allowed Roots  : ${configStore.getAllowedRoots().length} directory(ies)`);
    console.log('==========================================================');
    console.log('');
  }

  let closing = false;
  async function shutdown() {
    if (closing) return;
    closing = true;
    await sessionStore.abortAllRuns();
    await tunnelManager.stop();
    await admin.stop();
    await bridge.stop();
  }

  return {
    configStore,
    authStore,
    sessionStore,
    tunnelManager,
    sentryAdapter,
    brainChats,
    bridge,
    admin,
    bridgePort: actualBridgePort,
    adminPort: actualAdminPort,
    shutdown,
  };
}

const isMain =
  Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  const host = await startHost();
  const handleSignal = async (signal) => {
    console.log(`\nReceived ${signal}, shutting down cleanly...`);
    await host.shutdown();
    process.exit(0);
  };
  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGTERM', () => handleSignal('SIGTERM'));
}
