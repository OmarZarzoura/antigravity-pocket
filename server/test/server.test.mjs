import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, delimiter, join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { buildAgyArgs, parseAgyStreamLine } from '../src/agy-runner.mjs';
import { createAuthStore } from '../src/auth.mjs';
import { createBridgeApp } from '../src/bridge-app.mjs';
import { createConfigStore, sanitizeAgyModel } from '../src/config.mjs';
import { startHost } from '../src/index.mjs';
import { createSentryAdapter } from '../src/sentry-adapter.mjs';
import { createSessionStore } from '../src/sessions.mjs';
import { createTunnelManager } from '../src/tunnel.mjs';
import { isPathAllowed, listWorkspaces } from '../src/workspaces.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = resolve(__dirname, '..');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function jsonFetch(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, headers: res.headers, body };
}

function connectWs(url) {
  return new Promise((resolveWs, rejectWs) => {
    const ws = new WebSocket(url);
    const messages = [];
    const waiters = [];

    ws.on('message', (data) => {
      let parsed;
      try {
        parsed = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      messages.push(parsed);
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i];
        if (w.predicate(parsed)) {
          waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(parsed);
        }
      }
    });

    const closePromise = new Promise((resolveClose) => {
      ws.on('close', (code, reason) => {
        resolveClose({ code, reason: reason?.toString('utf8') || '' });
      });
    });

    function waitForMessage(predicate, timeoutMs = 5000) {
      const existing = messages.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === res);
          if (idx >= 0) waiters.splice(idx, 1);
          rej(new Error(`Timed out waiting for WS message. Received: ${JSON.stringify(messages)}`));
        }, timeoutMs);
        waiters.push({ predicate, resolve: res, reject: rej, timer });
      });
    }

    ws.once('open', () => resolveWs({ ws, messages, waitForMessage, closePromise }));
    ws.once('error', rejectWs);
  });
}

describe('Antigravity Pocket Server', () => {
  let tempRoot;
  let dataDir;
  let allowedRoot;
  let projectDir;
  let outsideDir;
  let host;
  let bridgeBaseUrl;
  let bridgeWsUrl;
  let adminBaseUrl;
  let prevMock;
  let prevTunnel;

  before(async () => {
    prevMock = process.env.AGY_MOCK;
    prevTunnel = process.env.DISABLE_TUNNEL;
    process.env.AGY_MOCK = '1';
    process.env.DISABLE_TUNNEL = '1';

    tempRoot = mkdtempSync(join(tmpdir(), 'agp-server-test-'));
    dataDir = join(tempRoot, 'data');
    allowedRoot = join(tempRoot, 'workspaces');
    projectDir = join(allowedRoot, 'demo-app');
    outsideDir = join(tempRoot, 'outside-secret');

    mkdirSync(dataDir, { recursive: true });
    mkdirSync(join(projectDir, '.git'), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(projectDir, 'README.md'), '# Demo\n', 'utf8');
    writeFileSync(join(allowedRoot, 'not-a-dir.txt'), 'file', 'utf8');

    host = await startHost({
      dataDir,
      bridgePort: 0,
      adminPort: 0,
      silent: true,
    });
    host.configStore.setAllowedRoots([allowedRoot]);

    bridgeBaseUrl = `http://127.0.0.1:${host.bridgePort}`;
    bridgeWsUrl = `ws://127.0.0.1:${host.bridgePort}/ws`;
    adminBaseUrl = `http://127.0.0.1:${host.adminPort}`;
  });

  after(async () => {
    if (host) await host.shutdown();
    if (prevMock === undefined) delete process.env.AGY_MOCK;
    else process.env.AGY_MOCK = prevMock;
    if (prevTunnel === undefined) delete process.env.DISABLE_TUNNEL;
    else process.env.DISABLE_TUNNEL = prevTunnel;

    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Ignore cleanup race on Windows.
    }
  });

  it('exposes public GET /api/health', async () => {
    const res = await jsonFetch(`${bridgeBaseUrl}/api/health`);
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.name, 'antigravity-pocket');
    assert.equal(res.body.mockMode, true);
    assert.equal(typeof res.body.agyInstalled, 'boolean');
  });

  it('parses real AGY_STREAM_SAMPLE.ndjson lines and builds safe CLI argv', () => {
    const sample = readFileSync(join(SERVER_ROOT, 'AGY_STREAM_SAMPLE.ndjson'), 'utf8');
    const state = {
      agyConversationId: null,
      accumulatedText: '',
      receivedResult: false,
      resultError: null,
    };
    const emitted = [];
    for (const line of sample.split(/\r?\n/)) {
      emitted.push(...parseAgyStreamLine(line, state));
    }

    assert.equal(state.agyConversationId, 'aa060e28-81b2-423b-b33d-bd10d12370b1');
    assert.equal(emitted[0].kind, 'init');
    assert.ok(emitted.some((e) => e.kind === 'tool_call' && e.toolName === 'run_command'));
    assert.ok(emitted.some((e) => e.kind === 'tool_result' && e.toolCallId === '3' && !e.isError));
    assert.ok(emitted.some((e) => e.kind === 'text_delta' && e.text.includes('Size:')));
    assert.ok(emitted.some((e) => e.kind === 'assistant_message' && e.text.includes('PLAN.md')));
    assert.equal(emitted[emitted.length - 1].kind, 'done');

    const argsAuto = buildAgyArgs({
      prompt: 'hi',
      agyConversationId: 'conv-1',
      model: 'gemini-3.8-flash-medium',
      autoApprove: true,
    });
    assert.deepEqual(argsAuto, [
      '-p',
      'hi',
      '--output-format',
      'stream-json',
      '--conversation',
      'conv-1',
      '--model',
      'gemini-3.8-flash-medium',
      '--dangerously-skip-permissions',
    ]);

    const argsSafe = buildAgyArgs({ prompt: 'hi', autoApprove: false });
    assert.deepEqual(argsSafe, [
      '-p',
      'hi',
      '--output-format',
      'stream-json',
      '--mode',
      'accept-edits',
    ]);

    assert.equal(sanitizeAgyModel('gemini-flash-worker-agy'), null);
    assert.equal(sanitizeAgyModel('Gemini 3.8 Flash (Medium)'), 'gemini-3.8-flash-medium');

    const argsInvalidModel = buildAgyArgs({
      prompt: 'hi',
      model: 'gemini-flash-worker-agy',
      autoApprove: true,
    });
    assert.deepEqual(argsInvalidModel, [
      '-p',
      'hi',
      '--output-format',
      'stream-json',
      '--dangerously-skip-permissions',
    ]);

    const argsLabelModel = buildAgyArgs({
      prompt: 'hi',
      model: 'Gemini 3.8 Flash (Medium)',
      autoApprove: true,
    });
    assert.deepEqual(argsLabelModel, [
      '-p',
      'hi',
      '--output-format',
      'stream-json',
      '--model',
      'gemini-3.8-flash-medium',
      '--dangerously-skip-permissions',
    ]);
  });

  it('enforces auth, per-IP 429 rate limit after 5 failures, and secret rotation revocation', async () => {
    // Unauthenticated call rejected
    const unauth = await jsonFetch(`${bridgeBaseUrl}/api/status`);
    assert.equal(unauth.status, 401);

    const adminState = (await jsonFetch(`${adminBaseUrl}/admin/api/state`)).body;
    const rateLimitIp = '198.51.100.77';

    // 5 failed attempts -> 401
    for (let i = 0; i < 5; i++) {
      const fail = await jsonFetch(`${bridgeBaseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'CF-Connecting-IP': rateLimitIp },
        body: JSON.stringify({
          pairingSecret: adminState.pairingSecret,
          pin: '000000',
        }),
      });
      assert.equal(fail.status, 401);
    }

    // 6th attempt -> 429 even with valid credentials
    const locked = await jsonFetch(`${bridgeBaseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'CF-Connecting-IP': rateLimitIp },
      body: JSON.stringify({
        pairingSecret: adminState.pairingSecret,
        pin: adminState.pin,
      }),
    });
    assert.equal(locked.status, 429);
    assert.ok(locked.body.retryAfterSec >= 1);

    // Valid login from normal client IP
    const login = await jsonFetch(`${bridgeBaseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '198.51.100.88' },
      body: JSON.stringify({
        pairingSecret: adminState.pairingSecret,
        pin: adminState.pin,
        deviceName: 'Pixel-Test',
      }),
    });
    assert.equal(login.status, 200);
    assert.ok(login.body.token);
    const oldToken = login.body.token;

    // Connect a WS client with oldToken to verify rotation kicks it with 4001
    const wsClient = await connectWs(bridgeWsUrl);
    wsClient.ws.send(JSON.stringify({ type: 'auth', token: oldToken }));
    const authOk = await wsClient.waitForMessage((m) => m.type === 'auth_ok');
    assert.ok(authOk.deviceId);

    // Verify token works & status contract matches mobile UI
    const statusOk = await jsonFetch(`${bridgeBaseUrl}/api/status`, {
      headers: { Authorization: `Bearer ${oldToken}` },
    });
    assert.equal(statusOk.status, 200);
    assert.equal(typeof statusOk.body.hostname, 'string');
    assert.equal(typeof statusOk.body.agy?.installed, 'boolean');
    assert.equal(typeof statusOk.body.sentry?.activeAgents, 'number');

    const sentryHttp = await jsonFetch(`${bridgeBaseUrl}/api/sentry/status`, {
      headers: { Authorization: `Bearer ${oldToken}` },
    });
    assert.equal(sentryHttp.status, 200);
    assert.equal(typeof sentryHttp.body.activeAgents, 'number');

    // Rotate secret via Admin API
    const rotated = await jsonFetch(`${adminBaseUrl}/admin/api/rotate-secret`, {
      method: 'POST',
      body: '{}',
    });
    assert.equal(rotated.status, 200);
    assert.notEqual(rotated.body.pairingSecret, adminState.pairingSecret);

    // Old WS kicked with 4001
    const closed = await wsClient.closePromise;
    assert.equal(closed.code, 4001);

    // Old JWT immediately rejected
    const revokedStatus = await jsonFetch(`${bridgeBaseUrl}/api/status`, {
      headers: { Authorization: `Bearer ${oldToken}` },
    });
    assert.equal(revokedStatus.status, 401);

    // Old pairingSecret rejected, new pairingSecret works
    const oldSecretLogin = await jsonFetch(`${bridgeBaseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '198.51.100.89' },
      body: JSON.stringify({
        pairingSecret: adminState.pairingSecret,
        pin: adminState.pin,
      }),
    });
    assert.equal(oldSecretLogin.status, 401);

    const newLogin = await jsonFetch(`${bridgeBaseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '198.51.100.89' },
      body: JSON.stringify({
        pairingSecret: rotated.body.pairingSecret,
        pin: adminState.pin,
      }),
    });
    assert.equal(newLogin.status, 200);
  });

  it('blocks workspace traversal, prefix tricks, non-dirs, and junction escapes', async () => {
    const adminState = (await jsonFetch(`${adminBaseUrl}/admin/api/state`)).body;
    const { token } = (
      await jsonFetch(`${bridgeBaseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'CF-Connecting-IP': '198.51.100.90' },
        body: JSON.stringify({
          pairingSecret: adminState.pairingSecret,
          pin: adminState.pin,
        }),
      })
    ).body;
    const authHeaders = { Authorization: `Bearer ${token}` };

    // Prefix attack check
    const prefixSibling = `${allowedRoot}-evil`;
    mkdirSync(prefixSibling, { recursive: true });
    assert.equal(isPathAllowed(prefixSibling, [allowedRoot]), false);

    // Windows directory junction escape inside allowedRoot pointing outside
    const junctionPath = join(allowedRoot, 'escape-junction');
    if (process.platform === 'win32') {
      execFileSync('cmd.exe', ['/c', 'mklink', '/J', junctionPath, outsideDir], {
        windowsHide: true,
      });
      assert.equal(isPathAllowed(junctionPath, [allowedRoot]), false);
    }

    // List workspaces should see demo-app (git) and NOT not-a-dir.txt or escape-junction
    const wsRes = await jsonFetch(`${bridgeBaseUrl}/api/workspaces`, { headers: authHeaders });
    assert.equal(wsRes.status, 200);
    assert.ok(Array.isArray(wsRes.body.roots));
    assert.equal(wsRes.body.workspaces.length, 1);
    assert.equal(wsRes.body.workspaces[0].name, 'demo-app');
    assert.equal(wsRes.body.workspaces[0].isGit, true);
    assert.equal(listWorkspaces([allowedRoot]).length, 1);

    // Traversal via ..
    const travRes = await jsonFetch(`${bridgeBaseUrl}/api/sessions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ workspacePath: join(allowedRoot, '..', 'outside-secret') }),
    });
    assert.equal(travRes.status, 403);

    // File instead of directory
    const fileRes = await jsonFetch(`${bridgeBaseUrl}/api/sessions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ workspacePath: join(allowedRoot, 'not-a-dir.txt') }),
    });
    assert.equal(fileRes.status, 403);

    // Missing directory
    const missingRes = await jsonFetch(`${bridgeBaseUrl}/api/sessions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ workspacePath: join(allowedRoot, 'does-not-exist') }),
    });
    assert.equal(missingRes.status, 403);

    // Junction escape
    if (process.platform === 'win32') {
      const juncRes = await jsonFetch(`${bridgeBaseUrl}/api/sessions`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ workspacePath: junctionPath }),
      });
      assert.equal(juncRes.status, 403);
    }
  });

  it('rejects unauthenticated WS with 4001 on bad frame and on 5s timeout', async () => {
    // Immediate rejection on bad token
    const badWs = await connectWs(bridgeWsUrl);
    badWs.ws.send(JSON.stringify({ type: 'auth', token: 'bogus.jwt.token' }));
    const errMsg = await badWs.waitForMessage((m) => m.type === 'auth_error');
    assert.equal(errMsg.type, 'auth_error');
    const badClosed = await badWs.closePromise;
    assert.equal(badClosed.code, 4001);

    // 5s auth timeout rejection
    const idleWs = await connectWs(bridgeWsUrl);
    const timeoutErr = await idleWs.waitForMessage((m) => m.type === 'auth_error', 6500);
    assert.match(timeoutErr.error, /timeout/i);
    const timeoutClosed = await idleWs.closePromise;
    assert.equal(timeoutClosed.code, 4001);
  });

  it('supports session CRUD, WS streaming, conversation resume, and /stop abort of [SLOW] run', async () => {
    const adminState = (await jsonFetch(`${adminBaseUrl}/admin/api/state`)).body;
    const { token } = (
      await jsonFetch(`${bridgeBaseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'CF-Connecting-IP': '198.51.100.91' },
        body: JSON.stringify({
          pairingSecret: adminState.pairingSecret,
          pin: adminState.pin,
        }),
      })
    ).body;
    const authHeaders = { Authorization: `Bearer ${token}` };

    // Create session
    const created = await jsonFetch(`${bridgeBaseUrl}/api/sessions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        workspacePath: projectDir,
        title: 'Pocket Demo',
        model: 'gemini-3.8-flash-medium',
      }),
    });
    assert.equal(created.status, 201);
    const sessionId = created.body.session.id;
    assert.equal(created.body.session.status, 'idle');

    // Connect & auth WS + ping + subscribe
    const client = await connectWs(bridgeWsUrl);
    client.ws.send(JSON.stringify({ type: 'auth', token }));
    await client.waitForMessage((m) => m.type === 'auth_ok');

    client.ws.send(JSON.stringify({ type: 'ping' }));
    const pong = await client.waitForMessage((m) => m.type === 'pong');
    assert.equal(typeof pong.ts, 'number');

    client.ws.send(JSON.stringify({ type: 'subscribe', sessionId }));

    // Trigger first prompt
    const prompt1 = await jsonFetch(`${bridgeBaseUrl}/api/sessions/${sessionId}/prompt`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ prompt: 'Summarize the project' }),
    });
    assert.equal(prompt1.status, 202);
    assert.equal(prompt1.body.status, 'running');

    // Concurrent prompt blocked with 409
    const conflict = await jsonFetch(`${bridgeBaseUrl}/api/sessions/${sessionId}/prompt`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ prompt: 'Concurrent run' }),
    });
    assert.equal(conflict.status, 409);

    // Wait for completion
    const done1 = await client.waitForMessage(
      (m) => m.type === 'event' && m.sessionId === sessionId && m.event?.kind === 'done',
      5000,
    );
    const firstConvId = done1.event.agyConversationId;
    assert.ok(firstConvId && firstConvId.startsWith('mock-'));

    // Verify expected streamed event types
    const sessionEvents1 = client.messages
      .filter((m) => m.type === 'event' && m.sessionId === sessionId)
      .map((m) => m.event.kind);
    for (const kind of [
      'user_message',
      'init',
      'thought',
      'tool_call',
      'tool_result',
      'text_delta',
      'assistant_message',
      'done',
    ]) {
      assert.ok(sessionEvents1.includes(kind), `Expected WS stream event kind: ${kind}`);
    }

    // Wait briefly for final session_updated idle
    await client.waitForMessage(
      (m) =>
        m.type === 'session_updated' &&
        m.session?.id === sessionId &&
        m.session?.status === 'idle',
    );

    const detail1 = await jsonFetch(`${bridgeBaseUrl}/api/sessions/${sessionId}`, {
      headers: authHeaders,
    });
    assert.equal(detail1.status, 200);
    assert.equal(detail1.body.session.agyConversationId, firstConvId);
    assert.equal(detail1.body.session.messageCount, 2);

    // Second prompt reuses agyConversationId
    const prevCount = client.messages.length;
    const prompt2 = await jsonFetch(`${bridgeBaseUrl}/api/sessions/${sessionId}/prompt`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ prompt: 'Follow up question' }),
    });
    assert.equal(prompt2.status, 202);

    await client.waitForMessage((m) => {
      const idx = client.messages.indexOf(m);
      return (
        idx >= prevCount &&
        m.type === 'event' &&
        m.sessionId === sessionId &&
        m.event?.kind === 'assistant_message'
      );
    });

    const resumedMsg = client.messages
      .slice(prevCount)
      .find((m) => m.type === 'event' && m.event?.kind === 'assistant_message');
    assert.ok(resumedMsg.event.text.includes(`resumed \`${firstConvId}\``));

    await client.waitForMessage(
      (m) =>
        client.messages.indexOf(m) >= prevCount &&
        m.type === 'session_updated' &&
        m.session?.id === sessionId &&
        m.session?.status === 'idle',
    );

    // Trigger [SLOW] prompt and abort with /stop
    const slowStartIdx = client.messages.length;
    const promptSlow = await jsonFetch(`${bridgeBaseUrl}/api/sessions/${sessionId}/prompt`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ prompt: '[SLOW] Deep scan' }),
    });
    assert.equal(promptSlow.status, 202);

    await client.waitForMessage(
      (m) =>
        client.messages.indexOf(m) >= slowStartIdx &&
        m.type === 'event' &&
        m.sessionId === sessionId &&
        m.event?.kind === 'thought',
    );

    const stopRes = await jsonFetch(`${bridgeBaseUrl}/api/sessions/${sessionId}/stop`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    });
    assert.equal(stopRes.status, 200);
    assert.equal(stopRes.body.status, 'aborted');

    await client.waitForMessage(
      (m) =>
        client.messages.indexOf(m) >= slowStartIdx &&
        m.type === 'event' &&
        m.sessionId === sessionId &&
        m.event?.kind === 'aborted',
    );

    await sleep(450);
    // Ensure no 'done' event arrived after abort
    const postAbortDone = client.messages
      .slice(slowStartIdx)
      .find((m) => m.type === 'event' && m.event?.kind === 'done');
    assert.equal(postAbortDone, undefined);

    client.ws.close();

    // Delete session
    const delRes = await jsonFetch(`${bridgeBaseUrl}/api/sessions/${sessionId}`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(delRes.status, 200);
    const getDeleted = await jsonFetch(`${bridgeBaseUrl}/api/sessions/${sessionId}`, {
      headers: authHeaders,
    });
    assert.equal(getDeleted.status, 404);
  });

  it('serves local Admin UI and manages PIN, roots, and QR pairing payload safely', async () => {
    const htmlRes = await fetch(`${adminBaseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /Antigravity Pocket Host/);

    const stateRes = await jsonFetch(`${adminBaseUrl}/admin/api/state`);
    assert.equal(stateRes.status, 200);
    assert.match(stateRes.body.pin, /^\d{6}$/);
    assert.ok(stateRes.body.qrSvg.includes('<svg'));
    assert.ok(stateRes.body.pairingLink.startsWith('agp://'));

    // Verify QR payload never includes PIN
    const encoded = stateRes.body.pairingLink.slice('agp://'.length);
    const decoded = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    assert.equal(decoded.secret, stateRes.body.pairingSecret);
    assert.equal(decoded.pin, undefined);

    // Invalid PIN rejected, valid PIN update works
    const badPin = await jsonFetch(`${adminBaseUrl}/admin/api/pin`, {
      method: 'POST',
      body: JSON.stringify({ pin: '12' }),
    });
    assert.equal(badPin.status, 400);

    const rotPin = await jsonFetch(`${adminBaseUrl}/admin/api/pin`, {
      method: 'POST',
      body: JSON.stringify({ pin: '654321' }),
    });
    assert.equal(rotPin.status, 200);
    assert.equal(rotPin.body.pin, '654321');

    // Old PIN rejected, new PIN accepted
    const oldLogin = await jsonFetch(`${bridgeBaseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '198.51.100.92' },
      body: JSON.stringify({
        pairingSecret: stateRes.body.pairingSecret,
        pin: stateRes.body.pin === '654321' ? '111111' : stateRes.body.pin,
      }),
    });
    assert.equal(oldLogin.status, 401);

    const newLogin = await jsonFetch(`${bridgeBaseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '198.51.100.92' },
      body: JSON.stringify({
        pairingSecret: stateRes.body.pairingSecret,
        pin: '654321',
      }),
    });
    assert.equal(newLogin.status, 200);

    // Roots validation & tunnel restart endpoint
    const badRoot = await jsonFetch(`${adminBaseUrl}/admin/api/roots`, {
      method: 'POST',
      body: JSON.stringify({ add: join(tempRoot, 'nonexistent-dir') }),
    });
    assert.equal(badRoot.status, 400);

    const tunnelRestart = await jsonFetch(`${adminBaseUrl}/admin/api/tunnel/restart`, {
      method: 'POST',
      body: '{}',
    });
    assert.equal(tunnelRestart.status, 200);
    assert.equal(tunnelRestart.body.tunnel.status, 'disabled');
  });

  it('mirrors chats live over Admin SSE and syncs laptop prompts with mobile WS', async () => {
    const adminState = (await jsonFetch(`${adminBaseUrl}/admin/api/state`)).body;
    assert.ok(Array.isArray(adminState.models) && adminState.models.length > 0);

    const wsListRes = await jsonFetch(`${adminBaseUrl}/admin/api/workspaces`);
    assert.equal(wsListRes.status, 200);
    assert.ok(wsListRes.body.workspaces.some((w) => w.name === 'demo-app'));

    // Connect a mobile WS client to verify cross-sync
    const login = await jsonFetch(`${bridgeBaseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '198.51.100.99' },
      body: JSON.stringify({
        pairingSecret: adminState.pairingSecret,
        pin: adminState.pin,
        deviceName: 'Sync-Test-Phone',
      }),
    });
    assert.equal(login.status, 200);
    const mobileWs = await connectWs(bridgeWsUrl);
    mobileWs.ws.send(JSON.stringify({ type: 'auth', token: login.body.token }));
    await mobileWs.waitForMessage((m) => m.type === 'auth_ok');

    // Open Admin SSE stream
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${adminBaseUrl}/admin/api/stream`, {
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);

    const sseMessages = [];
    const sseWaiters = [];
    const waitForSse = (predicate, timeoutMs = 5000) => {
      const existing = sseMessages.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const idx = sseWaiters.findIndex((w) => w.resolve === res);
          if (idx >= 0) sseWaiters.splice(idx, 1);
          rej(new Error(`Timed out waiting for SSE event. Received: ${JSON.stringify(sseMessages)}`));
        }, timeoutMs);
        sseWaiters.push({ predicate, resolve: res, reject: rej, timer });
      });
    };

    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';
    const pumpSse = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sseBuffer += decoder.decode(value, { stream: true });
          const chunks = sseBuffer.split('\n\n');
          sseBuffer = chunks.pop() || '';
          for (const chunk of chunks) {
            const line = chunk.split('\n').find((l) => l.startsWith('data: '));
            if (!line) continue;
            const parsed = JSON.parse(line.slice(6));
            sseMessages.push(parsed);
            for (let i = sseWaiters.length - 1; i >= 0; i--) {
              const w = sseWaiters[i];
              if (w.predicate(parsed)) {
                sseWaiters.splice(i, 1);
                clearTimeout(w.timer);
                w.resolve(parsed);
              }
            }
          }
        }
      } catch {
        // Aborted on cleanup.
      }
    })();

    try {
      await waitForSse((m) => m.type === 'connected');

      // Create session from Admin UI
      const created = await jsonFetch(`${adminBaseUrl}/admin/api/sessions`, {
        method: 'POST',
        body: JSON.stringify({
          workspacePath: projectDir,
          title: 'Laptop Mirror Session',
        }),
      });
      assert.equal(created.status, 201);
      const sessionId = created.body.session.id;

      mobileWs.ws.send(JSON.stringify({ type: 'subscribe', sessionId }));
      await waitForSse((m) => m.type === 'session_updated' && m.session?.id === sessionId);

      // Send prompt from Laptop Admin UI
      const promptRes = await jsonFetch(`${adminBaseUrl}/admin/api/sessions/${sessionId}/prompt`, {
        method: 'POST',
        body: JSON.stringify({ prompt: 'Hello from laptop!' }),
      });
      assert.equal(promptRes.status, 202);

      // Both Laptop SSE and Mobile WS receive the streamed completion
      await waitForSse(
        (m) => m.type === 'event' && m.sessionId === sessionId && m.event?.kind === 'assistant_message',
      );
      await waitForSse(
        (m) => m.type === 'session_updated' && m.session?.id === sessionId && m.session?.status === 'idle',
      );
      await mobileWs.waitForMessage(
        (m) => m.type === 'event' && m.sessionId === sessionId && m.event?.kind === 'assistant_message',
      );

      // Verify full session history fetch on Admin API
      const detail = await jsonFetch(`${adminBaseUrl}/admin/api/sessions/${sessionId}`);
      assert.equal(detail.status, 200);
      assert.ok(detail.body.events.some((e) => e.kind === 'user_message' && e.text === 'Hello from laptop!'));
      assert.ok(detail.body.events.some((e) => e.kind === 'assistant_message'));

      // Verify Stop from Admin API on a slow run
      const slowPrompt = await jsonFetch(`${adminBaseUrl}/admin/api/sessions/${sessionId}/prompt`, {
        method: 'POST',
        body: JSON.stringify({ prompt: '[SLOW] stop me from laptop' }),
      });
      assert.equal(slowPrompt.status, 202);
      const stopRes = await jsonFetch(`${adminBaseUrl}/admin/api/sessions/${sessionId}/stop`, {
        method: 'POST',
        body: '{}',
      });
      assert.equal(stopRes.status, 200);
      assert.equal(stopRes.body.status, 'aborted');

      // Delete session from Admin API
      const delRes = await jsonFetch(`${adminBaseUrl}/admin/api/sessions/${sessionId}`, {
        method: 'DELETE',
      });
      assert.equal(delRes.status, 200);
      await waitForSse((m) => m.type === 'session_deleted' && m.sessionId === sessionId);
    } finally {
      sseAbort.abort();
      await pumpSse;
      mobileWs.ws.close();
    }
  });

  it('reads SENTRY telemetry safely via sentry-adapter', () => {
    const missingAdapter = createSentryAdapter(join(tempRoot, 'no-such-muka'));
    assert.deepEqual(missingAdapter.getStatus(), {
      available: false,
      enabled: false,
      activeAgents: [],
      costUsd: 0,
      ctxPercent: null,
      recentConversations: [],
    });

    const mukaDir = join(tempRoot, 'muka-data');
    mkdirSync(join(mukaDir, 'state'), { recursive: true });
    writeFileSync(join(mukaDir, 'config.json'), JSON.stringify({ enabled: true }), 'utf8');
    writeFileSync(
      join(mukaDir, 'state', 'conv-1.json'),
      JSON.stringify({
        conversationId: 'conv-1',
        updatedAt: Date.now(),
        main: {
          model: 'gemini-3.8-flash-high',
          isWorking: true,
          costUsd: 0.1234,
          ctxPercent: 18,
          prompt: 'Verify telemetry',
        },
        agents: [
          {
            id: 'agent-1',
            type: 'builder',
            model: 'pro',
            description: 'Server builder',
            status: 'running',
            startedAt: Date.now(),
          },
        ],
      }),
      'utf8',
    );

    const adapter = createSentryAdapter(mukaDir);
    const status = adapter.getStatus();
    assert.equal(status.available, true);
    assert.equal(status.enabled, true);
    assert.equal(status.costUsd, 0.1234);
    assert.equal(status.ctxPercent, 18);
    assert.equal(status.activeAgents.length, 1);
    assert.equal(status.recentConversations.length, 1);
  });

  it('boots src/index.mjs CLI entrypoint with DATA_DIR override and shuts down cleanly', async () => {
    const cliDataDir = join(tempRoot, 'cli-data');
    mkdirSync(cliDataDir, { recursive: true });

    const child = spawn(process.execPath, [join(SERVER_ROOT, 'src', 'index.mjs')], {
      cwd: SERVER_ROOT,
      env: {
        ...process.env,
        DATA_DIR: cliDataDir,
        BRIDGE_PORT: '0',
        ADMIN_PORT: '0',
        AGY_MOCK: '1',
        DISABLE_TUNNEL: '1',
      },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
    });

    try {
      const deadline = Date.now() + 6000;
      let bridgeUrl = null;
      let adminUrl = null;
      while (Date.now() < deadline) {
        const bMatch = stdout.match(/Bridge API\/WS\s*:\s*(http:\/\/127\.0\.0\.1:\d+)/);
        const aMatch = stdout.match(/Local Admin UI\s*:\s*(http:\/\/127\.0\.0\.1:\d+)/);
        if (bMatch && aMatch) {
          bridgeUrl = bMatch[1];
          adminUrl = aMatch[1];
          break;
        }
        await sleep(50);
      }

      assert.ok(bridgeUrl && adminUrl, `CLI host banner missing URLs. Output: ${stdout}`);
      assert.match(stdout, /Antigravity Pocket Host Server/);
      assert.match(stdout, /Pairing PIN/);

      const healthRes = await fetch(`${bridgeUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const adminRes = await fetch(`${adminUrl}/admin/api/state`);
      assert.equal(adminRes.status, 200);
    } finally {
      child.kill('SIGTERM');
      await new Promise((resolveExit) => {
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore.
          }
          resolveExit();
        }, 3000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolveExit();
        });
      });
    }
  });

  it('discovers all desktop/cli/pocket chats, parses transcripts, and attaches sessions for resume', async () => {
    const desktopBrain = join(tempRoot, 'antigravity', 'brain');
    const cliBrain = join(tempRoot, 'antigravity-cli', 'brain');
    const mukaIsoDir = join(tempRoot, 'muka-chats-iso');

    const convDesktop = '11111111-aaaa-bbbb-cccc-111111111111';
    const convCli = '22222222-aaaa-bbbb-cccc-222222222222';
    const convSub = '33333333-aaaa-bbbb-cccc-333333333333';

    mkdirSync(join(desktopBrain, convDesktop, '.system_generated', 'logs'), { recursive: true });
    mkdirSync(join(cliBrain, convCli, '.system_generated', 'logs'), { recursive: true });
    mkdirSync(join(desktopBrain, convSub, '.system_generated', 'logs'), { recursive: true });
    mkdirSync(join(mukaIsoDir, 'state'), { recursive: true });

    const desktopTranscript = [
      JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-11-19T08:00:00Z',
        content: 'Internal system prompt should be skipped',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-11-19T08:00:01Z',
        content:
          '<USER_REQUEST>\nRefactor bridge router cleanly\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nOS: win32\n</ADDITIONAL_METADATA>',
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-19T08:00:02Z',
        thinking: 'Checking existing routes first.',
        tool_calls: [{ name: 'read_file', args: { Path: 'src/bridge-app.mjs' } }],
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-19T08:00:03Z',
        content: 'File read ok',
      }),
      JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-19T08:00:04Z',
        content: 'Bridge router refactored and verified.',
      }),
    ].join('\n');

    writeFileSync(
      join(desktopBrain, convDesktop, '.system_generated', 'logs', 'transcript.jsonl'),
      `${desktopTranscript}\n`,
      'utf8',
    );
    writeFileSync(
      join(cliBrain, convCli, '.system_generated', 'logs', 'transcript.jsonl'),
      `${JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-11-19T08:01:00Z',
        content: '<USER_REQUEST>CLI deployment check</USER_REQUEST>',
      })}\n`,
      'utf8',
    );
    writeFileSync(
      join(desktopBrain, convSub, '.system_generated', 'logs', 'transcript.jsonl'),
      `${JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-11-19T08:02:00Z',
        content: '<USER_REQUEST>Explore helper task</USER_REQUEST>',
      })}\n`,
      'utf8',
    );

    writeFileSync(
      join(mukaIsoDir, 'parents.json'),
      JSON.stringify({
        [convSub]: { parentId: convDesktop, type: 'Explore', model: 'flash_lite' },
      }),
      'utf8',
    );
    writeFileSync(
      join(mukaIsoDir, 'state', `${convDesktop}.json`),
      JSON.stringify({
        conversationId: convDesktop,
        updatedAt: Date.now(),
        main: {
          model: 'gemini-4-neon-high',
          isWorking: true,
          costUsd: 0.42,
          ctxPercent: 27,
          prompt: 'Refactor bridge router cleanly',
        },
        agents: [],
      }),
      'utf8',
    );

    const prevBrainDirs = process.env.BRAIN_DIRS;
    const prevMukaDir = process.env.MUKA_DATA_DIR;
    process.env.BRAIN_DIRS = [desktopBrain, cliBrain].join(delimiter);
    process.env.MUKA_DATA_DIR = mukaIsoDir;

    try {
      const adminState = (await jsonFetch(`${adminBaseUrl}/admin/api/state`)).body;
      const { token } = (
        await jsonFetch(`${bridgeBaseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'CF-Connecting-IP': '198.51.100.105' },
          body: JSON.stringify({
            pairingSecret: adminState.pairingSecret,
            pin: adminState.pin,
          }),
        })
      ).body;
      const authHeaders = { Authorization: `Bearer ${token}` };

      // Create an unlinked Pocket session too
      const pocketCreated = await jsonFetch(`${bridgeBaseUrl}/api/sessions`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          workspacePath: projectDir,
          title: 'Pocket Fresh Chat',
        }),
      });
      assert.equal(pocketCreated.status, 201);
      const pocketSessionId = pocketCreated.body.session.id;

      // Default GET /api/chats excludes subagents
      const chatsRes = await jsonFetch(`${bridgeBaseUrl}/api/chats`, { headers: authHeaders });
      assert.equal(chatsRes.status, 200);
      assert.equal(chatsRes.body.counts.subagents, 1);
      assert.equal(chatsRes.body.counts.root, 3);
      assert.equal(chatsRes.body.counts.total, 4);
      assert.equal(chatsRes.body.counts.running, 1);
      assert.equal(chatsRes.body.counts.pocket, 1);
      assert.ok(!chatsRes.body.chats.some((c) => c.conversationId === convSub));

      const desktopEntry = chatsRes.body.chats.find((c) => c.conversationId === convDesktop);
      assert.ok(desktopEntry);
      assert.equal(desktopEntry.source, 'desktop');
      assert.equal(desktopEntry.title, 'Refactor bridge router cleanly');
      assert.equal(desktopEntry.preview, 'Bridge router refactored and verified.');
      assert.equal(desktopEntry.isWorking, true);
      assert.equal(desktopEntry.status, 'running');
      assert.equal(desktopEntry.costUsd, 0.42);
      assert.equal(desktopEntry.ctxPercent, 27);
      assert.equal(desktopEntry.model, 'gemini-4-neon-high');

      const cliEntry = chatsRes.body.chats.find((c) => c.conversationId === convCli);
      assert.ok(cliEntry);
      assert.equal(cliEntry.source, 'cli');
      assert.equal(cliEntry.title, 'CLI deployment check');

      const pocketEntry = chatsRes.body.chats.find((c) => c.sessionId === pocketSessionId);
      assert.ok(pocketEntry);
      assert.equal(pocketEntry.source, 'pocket');

      // includeSubagents=1 returns subagents too
      const withSubRes = await jsonFetch(`${bridgeBaseUrl}/api/chats?includeSubagents=1`, {
        headers: authHeaders,
      });
      assert.equal(withSubRes.status, 200);
      const subEntry = withSubRes.body.chats.find((c) => c.conversationId === convSub);
      assert.ok(subEntry);
      assert.equal(subEntry.isSubagent, true);
      assert.equal(subEntry.parentId, convDesktop);

      // Transcript parsing & tag stripping + invalid ID 400 + missing ID 404
      const badChatRes = await jsonFetch(`${bridgeBaseUrl}/api/chats/${encodeURIComponent('../bad')}`, {
        headers: authHeaders,
      });
      assert.equal(badChatRes.status, 400);

      const missingChatRes = await jsonFetch(`${bridgeBaseUrl}/api/chats/missing-conv-9999`, {
        headers: authHeaders,
      });
      assert.equal(missingChatRes.status, 404);

      const transcriptRes = await jsonFetch(`${bridgeBaseUrl}/api/chats/${convDesktop}`, {
        headers: authHeaders,
      });
      assert.equal(transcriptRes.status, 200);
      assert.equal(transcriptRes.body.chat.conversationId, convDesktop);
      assert.equal(transcriptRes.body.session, null);
      const kinds = transcriptRes.body.events.map((e) => e.kind);
      assert.deepEqual(kinds, [
        'user_message',
        'thought',
        'tool_call',
        'tool_result',
        'assistant_message',
      ]);
      assert.equal(transcriptRes.body.events[0].text, 'Refactor bridge router cleanly');
      assert.equal(transcriptRes.body.events[2].toolName, 'read_file');
      assert.equal(transcriptRes.body.events[3].toolCallId, transcriptRes.body.events[2].toolCallId);
      assert.equal(transcriptRes.body.events[3].isError, false);

      // Attach desktop chat (reject out-of-roots first, then attach with default allowedRoot)
      const badAttach = await jsonFetch(`${bridgeBaseUrl}/api/chats/${convDesktop}/attach`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ workspacePath: outsideDir }),
      });
      assert.equal(badAttach.status, 403);

      const attachRes = await jsonFetch(`${bridgeBaseUrl}/api/chats/${convDesktop}/attach`, {
        method: 'POST',
        headers: authHeaders,
        body: '{}',
      });
      assert.equal(attachRes.status, 201);
      assert.equal(attachRes.body.attached, true);
      assert.equal(attachRes.body.session.sourceConversationId, convDesktop);
      assert.equal(attachRes.body.session.agyConversationId, null);
      const attachedSessionId = attachRes.body.session.id;

      // Second attach is idempotent (200 attached: false)
      const attachAgain = await jsonFetch(`${bridgeBaseUrl}/api/chats/${convDesktop}/attach`, {
        method: 'POST',
        headers: authHeaders,
        body: '{}',
      });
      assert.equal(attachAgain.status, 200);
      assert.equal(attachAgain.body.attached, false);
      assert.equal(attachAgain.body.session.id, attachedSessionId);

      // Attached chat preserves original desktop source in /api/chats
      const chatsAfterAttach = await jsonFetch(`${bridgeBaseUrl}/api/chats`, {
        headers: authHeaders,
      });
      const attachedListed = chatsAfterAttach.body.chats.find(
        (c) => c.conversationId === convDesktop,
      );
      assert.equal(attachedListed.source, 'desktop');
      assert.equal(attachedListed.sessionId, attachedSessionId);

      // GET /api/sessions/:id falls back cleanly to brain transcript when local events are empty
      const sessFallback = await jsonFetch(`${bridgeBaseUrl}/api/sessions/${attachedSessionId}`, {
        headers: authHeaders,
      });
      assert.equal(sessFallback.status, 200);
      assert.equal(sessFallback.body.events.length, 5);
      assert.equal(sessFallback.body.events[0].text, 'Refactor bridge router cleanly');

      // Run a mock prompt on attached desktop session: uses transcript handoff & creates fresh CLI trajectory
      const client = await connectWs(bridgeWsUrl);
      try {
        client.ws.send(JSON.stringify({ type: 'auth', token }));
        await client.waitForMessage((m) => m.type === 'auth_ok');
        client.ws.send(JSON.stringify({ type: 'subscribe', sessionId: attachedSessionId }));

        const promptRes = await jsonFetch(
          `${bridgeBaseUrl}/api/sessions/${attachedSessionId}/prompt`,
          {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ prompt: 'Continue desktop work' }),
          },
        );
        assert.equal(promptRes.status, 202);

        const assistantMsg = await client.waitForMessage(
          (m) =>
            m.type === 'event' &&
            m.sessionId === attachedSessionId &&
            m.event?.kind === 'assistant_message',
        );
        assert.ok(assistantMsg.event.text.includes('Continuing Antigravity Desktop/IDE conversation'));

        const idleMsg = await client.waitForMessage(
          (m) =>
            m.type === 'session_updated' &&
            m.session?.id === attachedSessionId &&
            m.session?.status === 'idle',
        );
        assert.ok(idleMsg.session.agyConversationId);
        assert.notEqual(idleMsg.session.agyConversationId, convDesktop);

        // Merged desktop + Pocket continuation shows clean user prompt + assistant reply
        const mergedDetail = await jsonFetch(`${bridgeBaseUrl}/api/sessions/${attachedSessionId}`, {
          headers: authHeaders,
        });
        assert.equal(mergedDetail.status, 200);
        assert.ok(mergedDetail.body.events.some((e) => e.kind === 'user_message' && e.text === 'Continue desktop work'));
        assert.ok(mergedDetail.body.events.some((e) => e.kind === 'user_message' && e.text === 'Refactor bridge router cleanly'));

        // CLI chats still attach natively to their own agyConversationId
        const attachCli = await jsonFetch(`${bridgeBaseUrl}/api/chats/${convCli}/attach`, {
          method: 'POST',
          headers: authHeaders,
          body: '{}',
        });
        assert.equal(attachCli.status, 201);
        assert.equal(attachCli.body.session.agyConversationId, convCli);
        assert.equal(attachCli.body.session.sourceConversationId, convCli);

        client.ws.send(JSON.stringify({ type: 'subscribe', sessionId: attachCli.body.session.id }));

        const cliPrompt = await jsonFetch(
          `${bridgeBaseUrl}/api/sessions/${attachCli.body.session.id}/prompt`,
          {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ prompt: 'Resume CLI natively' }),
          },
        );
        assert.equal(cliPrompt.status, 202);
        const cliAsst = await client.waitForMessage(
          (m) =>
            m.type === 'event' &&
            m.sessionId === attachCli.body.session.id &&
            m.event?.kind === 'assistant_message',
        );
        assert.ok(cliAsst.event.text.includes(`resumed \`${convCli}\``));
        await client.waitForMessage(
          (m) =>
            m.type === 'session_updated' &&
            m.session?.id === attachCli.body.session.id &&
            m.session?.status === 'idle',
        );

        await jsonFetch(`${bridgeBaseUrl}/api/sessions/${attachCli.body.session.id}`, {
          method: 'DELETE',
          headers: authHeaders,
        });
      } finally {
        client.ws.close();
      }

      // Cleanup sessions created in this test
      await jsonFetch(`${bridgeBaseUrl}/api/sessions/${pocketSessionId}`, {
        method: 'DELETE',
        headers: authHeaders,
      });
      await jsonFetch(`${bridgeBaseUrl}/api/sessions/${attachedSessionId}`, {
        method: 'DELETE',
        headers: authHeaders,
      });
    } finally {
      if (prevBrainDirs === undefined) delete process.env.BRAIN_DIRS;
      else process.env.BRAIN_DIRS = prevBrainDirs;
      if (prevMukaDir === undefined) delete process.env.MUKA_DATA_DIR;
      else process.env.MUKA_DATA_DIR = prevMukaDir;
    }
  });

  it('exposes full SENTRY Overwatch control endpoints safely in isolation', async () => {
    const mukaIsoDir = join(tempRoot, 'muka-control-iso');
    const fakeCliPath = join(tempRoot, 'fake-muka-cli.mjs');
    mkdirSync(join(mukaIsoDir, 'state'), { recursive: true });

    writeFileSync(
      join(mukaIsoDir, 'config.json'),
      JSON.stringify({ enabled: true, smart: true, budget: 5 }),
      'utf8',
    );
    writeFileSync(
      join(mukaIsoDir, 'semantic-cache.json'),
      JSON.stringify({
        version: 1,
        stats: { totalHits: 4, totalSavedTokens: 12500 },
        entries: [
          {
            id: 'sc-1',
            prompt: 'Inspect bridge router',
            answerSummary: 'Router exposes REST + WS endpoints',
            files: ['src/bridge-app.mjs'],
            hits: 4,
            savedTokens: 12500,
            updatedAt: Date.now(),
            conversationId: 'conv-ctrl-1',
          },
        ],
      }),
      'utf8',
    );
    writeFileSync(
      join(mukaIsoDir, 'state', 'conv-ctrl-1.json'),
      JSON.stringify({
        conversationId: 'conv-ctrl-1',
        updatedAt: Date.now(),
        main: {
          model: 'gemini-4-neon-high',
          isWorking: true,
          costUsd: 0.75,
          ctxPercent: 35,
          prompt: 'Build Overwatch',
        },
        agents: [
          {
            id: 'ag-1',
            type: 'builder',
            model: 'pro',
            description: 'API builder',
            status: 'running',
            startedAt: Date.now(),
          },
        ],
        notices: [
          {
            id: 'n-1',
            kind: 'nudge',
            agent: 'Main',
            text: 'Context at 35%',
            at: Date.now(),
          },
        ],
        steer: [],
      }),
      'utf8',
    );

    // Deterministic isolated CLI stub verifying MUKA_DATA_DIR isolation
    writeFileSync(
      fakeCliPath,
      [
        "import { readFileSync, writeFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        'const dataDir = process.env.MUKA_DATA_DIR;',
        'const args = process.argv.slice(2);',
        "if (args[0] === 'cache') {",
        "  const cachePath = join(dataDir, 'semantic-cache.json');",
        "  const sc = JSON.parse(readFileSync(cachePath, 'utf8'));",
        "  if (args[1] === 'clear') {",
        '    sc.entries = []; sc.stats = { totalHits: 0, totalSavedTokens: 0 };',
        '    writeFileSync(cachePath, JSON.stringify(sc));',
        "    console.log('Cleared isolated cache');",
        "  } else if (args[1] === 'seed') {",
        "    sc.entries.push({ id: 'sc-seeded', prompt: 'Seeded task', answerSummary: 'Seeded summary', hits: 0, savedTokens: 0 });",
        '    writeFileSync(cachePath, JSON.stringify(sc));',
        "    console.log('Seeded 1 task');",
        "  } else if (args[1] === 'search') {",
        "    console.log('Search match for: ' + (args[2] || ''));",
        '  }',
        "} else if (args[0] === 'report') {",
        "  console.log('# Report (' + args[1] + 'd)');",
        "} else if (args[0] === 'recap') {",
        "  console.log('# Recap (' + (args[1] || 'today') + ')');",
        '}',
      ].join('\n'),
      'utf8',
    );

    const prevMukaDir = process.env.MUKA_DATA_DIR;
    const prevCliPath = process.env.MUKA_CLI_PATH;
    process.env.MUKA_DATA_DIR = mukaIsoDir;
    process.env.MUKA_CLI_PATH = fakeCliPath;

    try {
      const adminState = (await jsonFetch(`${adminBaseUrl}/admin/api/state`)).body;
      const { token } = (
        await jsonFetch(`${bridgeBaseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'CF-Connecting-IP': '198.51.100.106' },
          body: JSON.stringify({
            pairingSecret: adminState.pairingSecret,
            pin: adminState.pin,
          }),
        })
      ).body;
      const authHeaders = { Authorization: `Bearer ${token}` };

      // GET /api/sentry/control
      const ctrlRes = await jsonFetch(`${bridgeBaseUrl}/api/sentry/control`, {
        headers: authHeaders,
      });
      assert.equal(ctrlRes.status, 200);
      assert.equal(ctrlRes.body.available, true);
      assert.equal(ctrlRes.body.config.guard, false);
      assert.equal(ctrlRes.body.config.budget, 5);
      assert.equal(ctrlRes.body.activeConversationId, 'conv-ctrl-1');
      assert.equal(ctrlRes.body.activeAgents, 1);
      assert.equal(ctrlRes.body.activeAgentList.length, 1);
      assert.equal(ctrlRes.body.notices.length, 1);
      assert.equal(ctrlRes.body.semanticCache.entriesCount, 1);
      assert.equal(ctrlRes.body.semanticCache.totalHits, 4);

      // POST /api/sentry/config valid + invalid checks
      const cfgOk = await jsonFetch(`${bridgeBaseUrl}/api/sentry/config`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ guard: true, budget: 12.5 }),
      });
      assert.equal(cfgOk.status, 200);
      assert.equal(cfgOk.body.config.guard, true);
      assert.equal(cfgOk.body.config.budget, 12.5);

      const cfgNullBudget = await jsonFetch(`${bridgeBaseUrl}/api/sentry/config`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ budget: null }),
      });
      assert.equal(cfgNullBudget.status, 200);
      assert.equal(cfgNullBudget.body.config.budget, null);

      for (const badBody of [
        { guard: 'yes' },
        { budget: 0 },
        { budget: -5 },
        { budget: 999 },
        { unknownFlag: true },
        {},
      ]) {
        const badCfg = await jsonFetch(`${bridgeBaseUrl}/api/sentry/config`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify(badBody),
        });
        assert.equal(badCfg.status, 400);
      }

      // POST /api/sentry/steer valid + invalid
      const badSteerText = await jsonFetch(`${bridgeBaseUrl}/api/sentry/steer`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ text: '   ' }),
      });
      assert.equal(badSteerText.status, 400);

      const badSteerId = await jsonFetch(`${bridgeBaseUrl}/api/sentry/steer`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ conversationId: '../evil', text: 'Stop now' }),
      });
      assert.equal(badSteerId.status, 400);

      const steerOk = await jsonFetch(`${bridgeBaseUrl}/api/sentry/steer`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ text: 'Focus on tests first' }),
      });
      assert.equal(steerOk.status, 200);
      assert.equal(steerOk.body.conversationId, 'conv-ctrl-1');
      assert.equal(steerOk.body.note.to, 'main');
      assert.equal(steerOk.body.note.toLabel, 'Main');
      assert.equal(steerOk.body.steer.length, 1);

      // POST /api/sentry/notices/clear
      const clearRes = await jsonFetch(`${bridgeBaseUrl}/api/sentry/notices/clear`, {
        method: 'POST',
        headers: authHeaders,
        body: '{}',
      });
      assert.equal(clearRes.status, 200);
      assert.deepEqual(clearRes.body.notices, []);

      const ctrlAfter = await jsonFetch(`${bridgeBaseUrl}/api/sentry/control`, {
        headers: authHeaders,
      });
      assert.equal(ctrlAfter.body.notices.length, 0);
      assert.equal(ctrlAfter.body.steer.length, 1);

      // POST /api/sentry/cache validation + seed/search/clear
      const badCacheAction = await jsonFetch(`${bridgeBaseUrl}/api/sentry/cache`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ action: 'delete_everything' }),
      });
      assert.equal(badCacheAction.status, 400);

      const badCacheSearch = await jsonFetch(`${bridgeBaseUrl}/api/sentry/cache`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ action: 'search', query: '   ' }),
      });
      assert.equal(badCacheSearch.status, 400);

      const cacheSearch = await jsonFetch(`${bridgeBaseUrl}/api/sentry/cache`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ action: 'search', query: 'bridge router' }),
      });
      assert.equal(cacheSearch.status, 200);
      assert.match(cacheSearch.body.output, /bridge router/);

      const cacheSeed = await jsonFetch(`${bridgeBaseUrl}/api/sentry/cache`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ action: 'seed' }),
      });
      assert.equal(cacheSeed.status, 200);
      assert.equal(cacheSeed.body.semanticCache.entriesCount, 2);

      const cacheClear = await jsonFetch(`${bridgeBaseUrl}/api/sentry/cache`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ action: 'clear' }),
      });
      assert.equal(cacheClear.status, 200);
      assert.equal(cacheClear.body.semanticCache.entriesCount, 0);

      // GET /api/sentry/report & /api/sentry/recap
      const reportRes = await jsonFetch(`${bridgeBaseUrl}/api/sentry/report?days=99`, {
        headers: authHeaders,
      });
      assert.equal(reportRes.status, 200);
      assert.equal(reportRes.body.markdown, '# Report (14d)');

      const recapRes = await jsonFetch(`${bridgeBaseUrl}/api/sentry/recap?day=yesterday`, {
        headers: authHeaders,
      });
      assert.equal(recapRes.status, 200);
      assert.equal(recapRes.body.markdown, '# Recap (yesterday)');

      const badRecap = await jsonFetch(`${bridgeBaseUrl}/api/sentry/recap?day=tomorrow`, {
        headers: authHeaders,
      });
      assert.equal(badRecap.status, 400);
    } finally {
      if (prevMukaDir === undefined) delete process.env.MUKA_DATA_DIR;
      else process.env.MUKA_DATA_DIR = prevMukaDir;
      if (prevCliPath === undefined) delete process.env.MUKA_CLI_PATH;
      else process.env.MUKA_CLI_PATH = prevCliPath;
    }
  });

  it('manages Permanent Named Cloudflare Tunnel config and exposes permanent/mode flags safely', async () => {
    const prevToken = process.env.CLOUDFLARED_TUNNEL_TOKEN;
    const prevUrl = process.env.CLOUDFLARED_PUBLIC_URL;
    delete process.env.CLOUDFLARED_TUNNEL_TOKEN;
    delete process.env.CLOUDFLARED_PUBLIC_URL;

    const isoDir = join(tempRoot, 'tunnel-iso-data');
    mkdirSync(isoDir, { recursive: true });
    let isoBridge = null;

    try {
      // 1. Admin API config validation + persistence on isolated temp dataDir
      const initState = await jsonFetch(`${adminBaseUrl}/admin/api/state`);
      assert.equal(initState.status, 200);
      assert.deepEqual(initState.body.tunnelConfig, {
        mode: 'quick',
        publicUrl: null,
        hasToken: false,
      });

      const badUrl = await jsonFetch(`${adminBaseUrl}/admin/api/tunnel/config`, {
        method: 'POST',
        body: JSON.stringify({
          mode: 'named',
          token: 'cf-test-token-1',
          publicUrl: 'http://not-https.example.com',
        }),
      });
      assert.equal(badUrl.status, 400);

      const badToken = await jsonFetch(`${adminBaseUrl}/admin/api/tunnel/config`, {
        method: 'POST',
        body: JSON.stringify({
          mode: 'named',
          token: 'bad\nline-token',
          publicUrl: 'https://pocket.example.com',
        }),
      });
      assert.equal(badToken.status, 400);

      const emptyToken = await jsonFetch(`${adminBaseUrl}/admin/api/tunnel/config`, {
        method: 'POST',
        body: JSON.stringify({
          mode: 'named',
          token: '   ',
          publicUrl: 'https://pocket.example.com',
        }),
      });
      assert.equal(emptyToken.status, 400);

      const validNamed = await jsonFetch(`${adminBaseUrl}/admin/api/tunnel/config`, {
        method: 'POST',
        body: JSON.stringify({
          mode: 'named',
          token: 'cf-named-secret-token',
          publicUrl: 'https://pocket.example.com/',
        }),
      });
      assert.equal(validNamed.status, 200);
      assert.equal(validNamed.body.ok, true);
      assert.deepEqual(validNamed.body.tunnelConfig, {
        mode: 'named',
        publicUrl: 'https://pocket.example.com',
        hasToken: true,
      });

      const envFile = join(dataDir, 'tunnel.env');
      assert.equal(existsSync(envFile), true);
      const envText = readFileSync(envFile, 'utf8');
      assert.match(envText, /CLOUDFLARED_TUNNEL_TOKEN=cf-named-secret-token/);
      assert.match(envText, /CLOUDFLARED_PUBLIC_URL=https:\/\/pocket\.example\.com/);

      const afterState = await jsonFetch(`${adminBaseUrl}/admin/api/state`);
      assert.equal(afterState.body.tunnelConfig.mode, 'named');
      assert.equal(afterState.body.tunnelConfig.publicUrl, 'https://pocket.example.com');
      assert.equal(afterState.body.tunnelConfig.hasToken, true);

      const resetQuick = await jsonFetch(`${adminBaseUrl}/admin/api/tunnel/config`, {
        method: 'POST',
        body: JSON.stringify({ mode: 'quick' }),
      });
      assert.equal(resetQuick.status, 200);
      assert.equal(existsSync(envFile), false);
      assert.deepEqual(resetQuick.body.tunnelConfig, {
        mode: 'quick',
        publicUrl: null,
        hasToken: false,
      });

      // 2. Direct createTunnelManager reading <dataDir>/tunnel.env + /api/status & /api/host/health flags
      writeFileSync(
        join(isoDir, 'tunnel.env'),
        'CLOUDFLARED_TUNNEL_TOKEN=iso-token-abc\nCLOUDFLARED_PUBLIC_URL=https://custom.example.com\n',
        'utf8',
      );
      const tm = createTunnelManager({ bridgePort: 4789, dataDir: isoDir });
      assert.deepEqual(tm.getTunnelConfig(), {
        mode: 'named',
        publicUrl: 'https://custom.example.com',
        hasToken: true,
      });

      // Verify /api/status and /api/host/health normalize mode:'token' -> mode:'named' and permanent:true
      const cfg = createConfigStore(isoDir);
      const auth = createAuthStore(isoDir);
      const sess = createSessionStore(isoDir);
      isoBridge = createBridgeApp({
        configStore: cfg,
        authStore: auth,
        sessionStore: sess,
        tunnelManager: {
          getState: () => ({
            status: 'connected',
            url: 'https://custom.example.com',
            mode: 'token',
            disabled: false,
            logs: [],
          }),
          getTunnelConfig: () => tm.getTunnelConfig(),
        },
        mockMode: true,
      });
      const isoPort = await isoBridge.start(0, '127.0.0.1');
      const isoBase = `http://127.0.0.1:${isoPort}`;
      const pub = auth.getPublicAdminState();
      const login = await jsonFetch(`${isoBase}/api/auth/login`, {
        method: 'POST',
        headers: { 'CF-Connecting-IP': '198.51.100.120' },
        body: JSON.stringify({ pairingSecret: pub.pairingSecret, pin: pub.pin }),
      });
      assert.equal(login.status, 200);
      const isoHeaders = { Authorization: `Bearer ${login.body.token}` };

      const statusRes = await jsonFetch(`${isoBase}/api/status`, { headers: isoHeaders });
      assert.equal(statusRes.status, 200);
      assert.equal(statusRes.body.tunnel.active, true);
      assert.equal(statusRes.body.tunnel.permanent, true);
      assert.equal(statusRes.body.tunnel.mode, 'named');

      const healthRes = await jsonFetch(`${isoBase}/api/host/health`, { headers: isoHeaders });
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.body.tunnel.active, true);
      assert.equal(healthRes.body.tunnel.permanent, true);
      assert.equal(healthRes.body.tunnel.mode, 'named');
    } finally {
      await isoBridge?.stop();
      if (prevToken === undefined) delete process.env.CLOUDFLARED_TUNNEL_TOKEN;
      else process.env.CLOUDFLARED_TUNNEL_TOKEN = prevToken;
      if (prevUrl === undefined) delete process.env.CLOUDFLARED_PUBLIC_URL;
      else process.env.CLOUDFLARED_PUBLIC_URL = prevUrl;
    }
  });

  it('supports Master Control v3 clipboard, processes, windows, apps, screen pro, scripts, download, and zip export', async () => {
    const adminState = (await jsonFetch(`${adminBaseUrl}/admin/api/state`)).body;
    const login = await jsonFetch(`${bridgeBaseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '198.51.100.130' },
      body: JSON.stringify({ pairingSecret: adminState.pairingSecret, pin: adminState.pin }),
    });
    assert.equal(login.status, 200);
    const token = login.body.token;
    const authHeaders = { Authorization: `Bearer ${token}` };

    const elevRes = await jsonFetch(`${bridgeBaseUrl}/api/auth/elevate`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ pin: adminState.pin }),
    });
    assert.equal(elevRes.status, 200);
    const elevHeaders = {
      ...authHeaders,
      'X-Elevated-Token': elevRes.body.elevatedToken,
    };

    // --- Clipboard Sync (401, 403 elevation, 400 validation, mock get/set) ---
    const unauthClip = await jsonFetch(`${bridgeBaseUrl}/api/system/clipboard`);
    assert.equal(unauthClip.status, 401);

    const noElevClip = await jsonFetch(`${bridgeBaseUrl}/api/system/clipboard`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: 'blocked' }),
    });
    assert.equal(noElevClip.status, 403);

    const clipGet1 = await jsonFetch(`${bridgeBaseUrl}/api/system/clipboard`, {
      headers: authHeaders,
    });
    assert.equal(clipGet1.status, 200);
    assert.equal(clipGet1.body.ok, true);
    assert.equal(typeof clipGet1.body.text, 'string');

    const badClip = await jsonFetch(`${bridgeBaseUrl}/api/system/clipboard`, {
      method: 'POST',
      headers: elevHeaders,
      body: JSON.stringify({ text: 'x'.repeat(65537) }),
    });
    assert.equal(badClip.status, 400);

    const clipSet = await jsonFetch(`${bridgeBaseUrl}/api/system/clipboard`, {
      method: 'POST',
      headers: elevHeaders,
      body: JSON.stringify({ text: 'Synced from Pocket v3!' }),
    });
    assert.equal(clipSet.status, 200);
    assert.equal(clipSet.body.ok, true);
    assert.equal(clipSet.body.length, 22);

    const clipGet2 = await jsonFetch(`${bridgeBaseUrl}/api/system/clipboard`, {
      headers: authHeaders,
    });
    assert.equal(clipGet2.status, 200);
    assert.equal(clipGet2.body.text, 'Synced from Pocket v3!');
    assert.equal(clipGet2.body.truncated, false);
    assert.equal(clipGet2.body.length, 22);

    // --- Processes, Windows, Kill safety, App Launcher ---
    const procsRes = await jsonFetch(`${bridgeBaseUrl}/api/system/processes`, {
      headers: authHeaders,
    });
    assert.equal(procsRes.status, 200);
    assert.ok(Array.isArray(procsRes.body.windows) && procsRes.body.windows.length > 0);
    assert.ok(Array.isArray(procsRes.body.processes) && procsRes.body.processes.length > 0);

    const badFocus = await jsonFetch(`${bridgeBaseUrl}/api/system/windows/focus`, {
      method: 'POST',
      headers: elevHeaders,
      body: JSON.stringify({ pid: -5 }),
    });
    assert.equal(badFocus.status, 400);

    const focusOk = await jsonFetch(`${bridgeBaseUrl}/api/system/windows/focus`, {
      method: 'POST',
      headers: elevHeaders,
      body: JSON.stringify({ hwnd: procsRes.body.windows[0].hwnd }),
    });
    assert.equal(focusOk.status, 200);
    assert.equal(focusOk.body.ok, true);
    assert.equal(focusOk.body.focused, true);

    // Kill blocks pid <= 4, self process.pid, critical OS names
    for (const protectedPayload of [
      { pid: 4 },
      { pid: 0 },
      { pid: process.pid },
      { pid: 99999, name: 'lsass' },
      { pid: procsRes.body.processes.find((p) => p.name === 'svchost').pid },
    ]) {
      const res = await jsonFetch(`${bridgeBaseUrl}/api/system/processes/kill`, {
        method: 'POST',
        headers: elevHeaders,
        body: JSON.stringify(protectedPayload),
      });
      const expected = protectedPayload.pid === 0 ? 400 : 403;
      assert.equal(res.status, expected);
    }

    const killMockOk = await jsonFetch(`${bridgeBaseUrl}/api/system/processes/kill`, {
      method: 'POST',
      headers: elevHeaders,
      body: JSON.stringify({ pid: 9012 }),
    });
    assert.equal(killMockOk.status, 200);
    assert.equal(killMockOk.body.ok, true);
    assert.equal(killMockOk.body.pid, 9012);

    // App Launcher allowlist
    const badApp = await jsonFetch(`${bridgeBaseUrl}/api/system/apps/launch`, {
      method: 'POST',
      headers: elevHeaders,
      body: JSON.stringify({ appId: 'powershell_evil' }),
    });
    assert.equal(badApp.status, 400);

    const okApp = await jsonFetch(`${bridgeBaseUrl}/api/system/apps/launch`, {
      method: 'POST',
      headers: elevHeaders,
      body: JSON.stringify({ appId: 'vscode' }),
    });
    assert.equal(okApp.status, 200);
    assert.deepEqual(okApp.body, { ok: true, appId: 'vscode', launched: true });

    // --- Screen Peek Pro ---
    const frameRes = await fetch(`${bridgeBaseUrl}/api/screen/frame?quality=60&scale=0.5&monitor=0`, {
      headers: authHeaders,
    });
    assert.equal(frameRes.status, 200);
    assert.equal(frameRes.headers.get('content-type'), 'image/jpeg');

    for (const inputPayload of [
      { action: 'move', nx: 0.4, ny: 0.6, monitor: 0 },
      { action: 'drag', fromNx: 0.1, fromNy: 0.2, toNx: 0.8, toNy: 0.7, monitor: 0 },
      { action: 'key', key: 'Win+D' },
      { action: 'key', key: 'Ctrl+Shift+Esc' },
      { action: 'key', key: 'F5' },
    ]) {
      const inp = await jsonFetch(`${bridgeBaseUrl}/api/screen/input`, {
        method: 'POST',
        headers: elevHeaders,
        body: JSON.stringify(inputPayload),
      });
      assert.equal(inp.status, 200);
      assert.equal(inp.body.ok, true);
    }

    // --- Scripts, File Download & ZIP Export ---
    const zipWs = join(allowedRoot, 'v3-zip-demo');
    mkdirSync(join(zipWs, 'src'), { recursive: true });
    mkdirSync(join(zipWs, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(join(zipWs, 'android', 'build', 'outputs'), { recursive: true });
    writeFileSync(
      join(zipWs, 'package.json'),
      JSON.stringify({
        name: 'v3-zip-demo',
        scripts: { dev: 'vite', test: 'node --test' },
      }),
      'utf8',
    );
    writeFileSync(join(zipWs, 'src', 'index.js'), 'console.log("v3");\n', 'utf8');
    writeFileSync(join(zipWs, 'node_modules', 'pkg', 'skip.js'), 'skip\n', 'utf8');
    writeFileSync(join(zipWs, 'android', 'build', 'outputs', 'skip.apk'), 'skip\n', 'utf8');

    execFileSync('git', ['init'], { cwd: zipWs, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: zipWs, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: zipWs, stdio: 'ignore' });
    execFileSync('git', ['add', 'package.json'], { cwd: zipWs, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: zipWs, stdio: 'ignore' });
    // Modify tracked file and leave src/index.js untracked for changed export
    writeFileSync(join(zipWs, 'src', 'extra.txt'), 'changed export file\n', 'utf8');

    const scriptsRes = await jsonFetch(
      `${bridgeBaseUrl}/api/fs/scripts?workspacePath=${encodeURIComponent(zipWs)}`,
      { headers: authHeaders },
    );
    assert.equal(scriptsRes.status, 200);
    assert.equal(scriptsRes.body.ok, true);
    assert.equal(scriptsRes.body.hasPackageJson, true);
    assert.deepEqual(scriptsRes.body.scripts, [
      { name: 'dev', command: 'vite' },
      { name: 'test', command: 'node --test' },
    ]);

    const dlTraversal = await fetch(
      `${bridgeBaseUrl}/api/fs/download?workspacePath=${encodeURIComponent(zipWs)}&relPath=${encodeURIComponent('../../outside-secret/secret.txt')}`,
      { headers: authHeaders },
    );
    assert.equal(dlTraversal.status, 403);

    const dlOk = await fetch(
      `${bridgeBaseUrl}/api/fs/download?workspacePath=${encodeURIComponent(zipWs)}&relPath=${encodeURIComponent('src/index.js')}`,
      { headers: authHeaders },
    );
    assert.equal(dlOk.status, 200);
    assert.match(dlOk.headers.get('content-disposition') || '', /^attachment;\s*filename="index\.js"/);
    assert.equal(await dlOk.text(), 'console.log("v3");\n');

    const zipChanged = await fetch(
      `${bridgeBaseUrl}/api/fs/export-zip?workspacePath=${encodeURIComponent(zipWs)}&mode=changed`,
      { headers: authHeaders },
    );
    assert.equal(zipChanged.status, 200);
    assert.equal(zipChanged.headers.get('content-type'), 'application/zip');
    assert.match(zipChanged.headers.get('content-disposition') || '', /^attachment;\s*filename=".*\.zip"/);
    const zipBytes = Buffer.from(await zipChanged.arrayBuffer());
    assert.equal(zipBytes[0], 0x50); // 'P'
    assert.equal(zipBytes[1], 0x4b); // 'K'
    assert.ok(
      zipBytes.includes(Buffer.from('src/extra.txt')) ||
        zipBytes.includes(Buffer.from('src\\extra.txt')),
    );

    const zipFolder = await fetch(
      `${bridgeBaseUrl}/api/fs/export-zip?workspacePath=${encodeURIComponent(zipWs)}&mode=folder`,
      { headers: authHeaders },
    );
    assert.equal(zipFolder.status, 200);
    const folderZipBytes = Buffer.from(await zipFolder.arrayBuffer());
    assert.equal(folderZipBytes[0], 0x50);
    assert.equal(folderZipBytes[1], 0x4b);
    assert.ok(
      folderZipBytes.includes(Buffer.from('src/index.js')) ||
        folderZipBytes.includes(Buffer.from('src\\index.js')),
    );
    assert.equal(folderZipBytes.includes(Buffer.from('node_modules')), false);
    assert.equal(folderZipBytes.includes(Buffer.from('android/build')), false);
    assert.equal(folderZipBytes.includes(Buffer.from('android\\build')), false);
  });

  it('streams session events over WS without prior subscribe, assigns stable IDs, and compacts completed deltas', async () => {
    const adminState = (await jsonFetch(`${adminBaseUrl}/admin/api/state`)).body;
    const login = await jsonFetch(`${bridgeBaseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '198.51.100.145' },
      body: JSON.stringify({ pairingSecret: adminState.pairingSecret, pin: adminState.pin }),
    });
    assert.equal(login.status, 200);
    const token = login.body.token;
    const authHeaders = { Authorization: `Bearer ${token}` };

    const created = await jsonFetch(`${bridgeBaseUrl}/api/sessions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ workspacePath: allowedRoot, title: 'Live WS Race Test' }),
    });
    assert.equal(created.status, 201);
    const sessionId = created.body.session.id;

    const client = await connectWs(bridgeWsUrl);
    try {
      client.ws.send(JSON.stringify({ type: 'auth', token }));
      await client.waitForMessage((m) => m.type === 'auth_ok');

      // Intentionally do NOT send { type: 'subscribe', sessionId } — proves broadcast eliminates subscribe race.
      const promptRes = await jsonFetch(`${bridgeBaseUrl}/api/sessions/${sessionId}/prompt`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ prompt: 'Live delivery check' }),
      });
      assert.equal(promptRes.status, 202);
      const runId = promptRes.body.runId;

      await client.waitForMessage(
        (m) => m.type === 'session_updated' && m.session?.id === sessionId && m.session?.status === 'idle',
      );

      const wsEvents = client.messages
        .filter((m) => m.type === 'event' && m.sessionId === sessionId)
        .map((m) => m.event);
      const wsKinds = wsEvents.map((e) => e.kind);
      for (const expectedKind of ['user_message', 'text_delta', 'assistant_message', 'done']) {
        assert.ok(wsKinds.includes(expectedKind), `Expected WS event ${expectedKind} without subscribe`);
      }
      assert.ok(wsEvents.every((e) => typeof e.id === 'string' && e.id.length > 0));

      const detailRes = await jsonFetch(`${bridgeBaseUrl}/api/sessions/${sessionId}`, {
        headers: authHeaders,
      });
      assert.equal(detailRes.status, 200);
      const storedEvents = detailRes.body.events;
      assert.ok(storedEvents.every((e) => typeof e.id === 'string' && e.id.length > 0));
      assert.equal(
        storedEvents.some((e) => e.kind === 'text_delta' && e.runId === runId),
        false,
        'Completed run text_delta chunks should be compacted out of stored session events',
      );

      const wsAsst = wsEvents.find((e) => e.kind === 'assistant_message' && e.runId === runId);
      const httpAsst = storedEvents.find((e) => e.kind === 'assistant_message' && e.runId === runId);
      assert.ok(wsAsst && httpAsst);
      assert.equal(wsAsst.id, httpAsst.id);
    } finally {
      client.ws.close();
      await jsonFetch(`${bridgeBaseUrl}/api/sessions/${sessionId}`, {
        method: 'DELETE',
        headers: authHeaders,
      });
    }
  });

  it('closes authenticated WS clients with 1001 and no auth_error on graceful stop()', async () => {
    const isoDir = join(tempRoot, 'ws-graceful-stop-iso');
    mkdirSync(isoDir, { recursive: true });
    const cfg = createConfigStore(isoDir);
    const auth = createAuthStore(isoDir);
    const sess = createSessionStore(isoDir);
    const isoBridge = createBridgeApp({
      configStore: cfg,
      authStore: auth,
      sessionStore: sess,
      mockMode: true,
    });
    const port = await isoBridge.start(0, '127.0.0.1');
    const base = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/ws`;

    let client = null;
    try {
      const pub = auth.getPublicAdminState();
      const login = await jsonFetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'CF-Connecting-IP': '198.51.100.150' },
        body: JSON.stringify({ pairingSecret: pub.pairingSecret, pin: pub.pin }),
      });
      assert.equal(login.status, 200);

      client = await connectWs(wsUrl);
      client.ws.send(JSON.stringify({ type: 'auth', token: login.body.token }));
      await client.waitForMessage((m) => m.type === 'auth_ok');

      await isoBridge.stop();
      const closed = await client.closePromise;
      assert.equal(closed.code, 1001);
      assert.equal(
        client.messages.some((m) => m.type === 'auth_error'),
        false,
        'Graceful stop must not emit auth_error frame',
      );
    } finally {
      try {
        client?.ws?.terminate();
      } catch {
        // Ignore.
      }
      await isoBridge.stop().catch(() => {});
    }
  });

  it('sets SameSite=None; Secure on preview cookie when X-Forwarded-Proto is https and SameSite=Lax over HTTP', async () => {
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('preview ok');
    });
    await new Promise((resolveListen) => upstream.listen(0, '127.0.0.1', resolveListen));
    const upstreamPort = upstream.address().port;

    try {
      const adminState = (await jsonFetch(`${adminBaseUrl}/admin/api/state`)).body;
      const login = await jsonFetch(`${bridgeBaseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'CF-Connecting-IP': '198.51.100.151' },
        body: JSON.stringify({ pairingSecret: adminState.pairingSecret, pin: adminState.pin }),
      });
      assert.equal(login.status, 200);
      const authHeaders = { Authorization: `Bearer ${login.body.token}` };

      const sessRes = await jsonFetch(`${bridgeBaseUrl}/api/preview/session`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ port: upstreamPort }),
      });
      assert.equal(sessRes.status, 200);
      const previewPath = sessRes.body.path;

      const httpRes = await fetch(`${bridgeBaseUrl}${previewPath}`);
      assert.equal(httpRes.status, 200);
      const httpCookie = httpRes.headers.get('set-cookie') || '';
      assert.match(httpCookie, /SameSite=Lax/i);
      assert.equal(/;\s*Secure\b/i.test(httpCookie), false);

      const httpsRes = await fetch(`${bridgeBaseUrl}${previewPath}`, {
        headers: { 'X-Forwarded-Proto': 'https' },
      });
      assert.equal(httpsRes.status, 200);
      const httpsCookie = httpsRes.headers.get('set-cookie') || '';
      assert.match(httpsCookie, /SameSite=None;\s*Secure/i);
    } finally {
      await new Promise((resolveClose) => upstream.close(() => resolveClose()));
    }
  });

  it('emits term_exit 410 when term_input targets a missing termId and supports term_attach across reconnect', async () => {
    const adminState = (await jsonFetch(`${adminBaseUrl}/admin/api/state`)).body;
    const login = await jsonFetch(`${bridgeBaseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '198.51.100.152' },
      body: JSON.stringify({ pairingSecret: adminState.pairingSecret, pin: adminState.pin }),
    });
    assert.equal(login.status, 200);
    const token = login.body.token;

    const elev = await jsonFetch(`${bridgeBaseUrl}/api/auth/elevate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ pin: adminState.pin }),
    });
    assert.equal(elev.status, 200);

    const ws1 = await connectWs(bridgeWsUrl);
    let ws2 = null;
    const missingTermId = 'nonexistent-term-410';
    const liveTermId = `live-grace-term-${Date.now()}`;

    try {
      ws1.ws.send(JSON.stringify({ type: 'auth', token }));
      await ws1.waitForMessage((m) => m.type === 'auth_ok');

      ws1.ws.send(JSON.stringify({ type: 'term_input', termId: missingTermId, data: 'echo hi\n' }));
      const exitMsg = await ws1.waitForMessage(
        (m) => m.type === 'term_exit' && m.termId === missingTermId,
      );
      assert.equal(exitMsg.code, 410);

      // Start a live terminal, disconnect ws1, reconnect ws2 with same deviceId and re-attach
      ws1.ws.send(
        JSON.stringify({
          type: 'term_start',
          termId: liveTermId,
          workspacePath: projectDir,
          elevatedToken: elev.body.elevatedToken,
        }),
      );
      await ws1.waitForMessage(
        (m) => m.type === 'term_output' && m.termId === liveTermId,
      );

      ws1.ws.close();
      await ws1.closePromise;

      ws2 = await connectWs(bridgeWsUrl);
      ws2.ws.send(JSON.stringify({ type: 'auth', token }));
      await ws2.waitForMessage((m) => m.type === 'auth_ok');

      ws2.ws.send(JSON.stringify({ type: 'term_attach', termId: liveTermId }));
      ws2.ws.send(JSON.stringify({ type: 'term_input', termId: liveTermId, data: 'pwd\n' }));
      const echoMsg = await ws2.waitForMessage(
        (m) =>
          m.type === 'term_output' &&
          m.termId === liveTermId &&
          String(m.text || '').includes('pwd'),
      );
      assert.ok(echoMsg);

      ws2.ws.send(JSON.stringify({ type: 'term_kill', termId: liveTermId }));
      const killedMsg = await ws2.waitForMessage(
        (m) => m.type === 'term_exit' && m.termId === liveTermId,
      );
      assert.equal(killedMsg.termId, liveTermId);
    } finally {
      ws1.ws.close();
      ws2?.ws?.close();
    }
  });

  it('preserves pre-attach CLI transcript history on GET /api/sessions/:id after Pocket prompts add local events', async () => {
    const cliBrain = join(tempRoot, 'cli-attach-preserve-brain');
    const convCli = '44444444-aaaa-bbbb-cccc-444444444444';
    mkdirSync(join(cliBrain, convCli, '.system_generated', 'logs'), { recursive: true });

    const preAttachTranscript = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-11-20T08:00:00Z',
        content: '<USER_REQUEST>Initial CLI turn before attach</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-20T08:00:05Z',
        content: 'Initial CLI assistant reply before attach.',
      }),
    ].join('\n');

    writeFileSync(
      join(cliBrain, convCli, '.system_generated', 'logs', 'transcript.jsonl'),
      `${preAttachTranscript}\n`,
      'utf8',
    );

    const prevBrainDirs = process.env.BRAIN_DIRS;
    process.env.BRAIN_DIRS = cliBrain;
    let attachedSessionId = null;
    let authHeaders = null;

    try {
      const adminState = (await jsonFetch(`${adminBaseUrl}/admin/api/state`)).body;
      const login = await jsonFetch(`${bridgeBaseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'CF-Connecting-IP': '198.51.100.153' },
        body: JSON.stringify({ pairingSecret: adminState.pairingSecret, pin: adminState.pin }),
      });
      assert.equal(login.status, 200);
      const token = login.body.token;
      authHeaders = { Authorization: `Bearer ${token}` };

      const attachRes = await jsonFetch(`${bridgeBaseUrl}/api/chats/${convCli}/attach`, {
        method: 'POST',
        headers: authHeaders,
        body: '{}',
      });
      assert.equal(attachRes.status, 201);
      attachedSessionId = attachRes.body.session.id;
      assert.equal(attachRes.body.session.sourceConversationId, convCli);
      assert.equal(attachRes.body.session.agyConversationId, convCli);

      const client = await connectWs(bridgeWsUrl);
      try {
        client.ws.send(JSON.stringify({ type: 'auth', token }));
        await client.waitForMessage((m) => m.type === 'auth_ok');

        const promptRes = await jsonFetch(
          `${bridgeBaseUrl}/api/sessions/${attachedSessionId}/prompt`,
          {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ prompt: 'Follow-up Pocket prompt on CLI chat' }),
          },
        );
        assert.equal(promptRes.status, 202);

        await client.waitForMessage(
          (m) =>
            m.type === 'session_updated' &&
            m.session?.id === attachedSessionId &&
            m.session?.status === 'idle',
        );
      } finally {
        client.ws.close();
      }

      const detailRes = await jsonFetch(`${bridgeBaseUrl}/api/sessions/${attachedSessionId}`, {
        headers: authHeaders,
      });
      assert.equal(detailRes.status, 200);
      const events = detailRes.body.events;
      assert.ok(
        events.some((e) => e.kind === 'user_message' && e.text === 'Initial CLI turn before attach'),
        'Pre-attach CLI user message must be preserved',
      );
      assert.ok(
        events.some(
          (e) =>
            e.kind === 'assistant_message' &&
            e.text === 'Initial CLI assistant reply before attach.',
        ),
        'Pre-attach CLI assistant message must be preserved',
      );
      assert.ok(
        events.some(
          (e) => e.kind === 'user_message' && e.text === 'Follow-up Pocket prompt on CLI chat',
        ),
        'Post-attach Pocket user prompt must also be included',
      );
      assert.ok(
        events.some(
          (e) => e.kind === 'assistant_message' && String(e.text || '').includes(convCli),
        ),
        'Post-attach Pocket assistant response must also be included',
      );
    } finally {
      if (attachedSessionId && authHeaders) {
        await jsonFetch(`${bridgeBaseUrl}/api/sessions/${attachedSessionId}`, {
          method: 'DELETE',
          headers: authHeaders,
        });
      }
      if (prevBrainDirs === undefined) delete process.env.BRAIN_DIRS;
      else process.env.BRAIN_DIRS = prevBrainDirs;
    }
  });
});
