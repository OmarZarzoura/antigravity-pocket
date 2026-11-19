import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { createAuthStore } from '../src/auth.mjs';
import { createBridgeApp } from '../src/bridge-app.mjs';
import { createConfigStore } from '../src/config.mjs';
import { createDevTools } from '../src/devtools.mjs';
import { createHubAdapter } from '../src/hub-adapter.mjs';
import { createSessionStore } from '../src/sessions.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function apiJson(baseUrl, reqPath, { method = 'GET', token, headers = {}, body } = {}) {
  const h = { Accept: 'application/json', ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, headers: res.headers, json };
}

describe('Antigravity Pocket Master Control v2 API', () => {
  let rootDir;
  let dataDir;
  let workspaceDir;
  let outsideDir;
  let brainDir;
  let socialDir;
  let bridge;
  let baseUrl;
  let token;
  let pin;
  let elevatedToken;
  let previewTargetServer;
  let previewTargetPort;

  before(async () => {
    rootDir = makeTempDir('agp-mc-');
    dataDir = path.join(rootDir, 'data');
    workspaceDir = path.join(rootDir, 'workspaces', 'demo-app');
    outsideDir = path.join(rootDir, 'outside');
    brainDir = path.join(rootDir, 'brain');
    socialDir = path.join(rootDir, 'social-hub');

    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(path.join(brainDir, 'conv-test-1234'), { recursive: true });
    fs.mkdirSync(socialDir, { recursive: true });

    // Initialize a real git repo in workspaceDir
    fs.writeFileSync(path.join(workspaceDir, 'README.md'), '# Demo App\n', 'utf8');
    execFileSync('git', ['init'], { cwd: workspaceDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workspaceDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: workspaceDir, stdio: 'ignore' });
    execFileSync('git', ['add', 'README.md'], { cwd: workspaceDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: workspaceDir, stdio: 'ignore' });

    // Seed an artifact
    fs.writeFileSync(path.join(brainDir, 'conv-test-1234', 'PLAN.md'), '# Test Plan\n- Step 1\n', 'utf8');
    // Seed social-hub mock data
    fs.writeFileSync(
      path.join(socialDir, 'accounts.json'),
      JSON.stringify([{ id: 'instagram:demo', platform: 'instagram', handle: '@demo', metrics: { followers: 100, following: 50 } }]),
      'utf8',
    );
    fs.writeFileSync(path.join(socialDir, 'diffs.json'), JSON.stringify({}), 'utf8');
    fs.writeFileSync(path.join(socialDir, 'activities.json'), JSON.stringify([]), 'utf8');
    fs.writeFileSync(path.join(socialDir, 'backups.json'), JSON.stringify([]), 'utf8');
    fs.writeFileSync(path.join(socialDir, 'queue.json'), JSON.stringify([]), 'utf8');
    fs.writeFileSync(path.join(socialDir, 'config.json'), JSON.stringify({ noPostLock: true, silentEdits: true }), 'utf8');

    // Start dummy local dev server to test localhost preview proxy
    previewTargetServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<h1>Preview OK ${req.url}</h1>`);
    });
    await new Promise((r) => previewTargetServer.listen(0, '127.0.0.1', r));
    previewTargetPort = previewTargetServer.address().port;

    const configStore = createConfigStore(dataDir);
    configStore.setAllowedRoots([path.join(rootDir, 'workspaces')]);
    const authStore = createAuthStore(dataDir);
    const sessionStore = createSessionStore(dataDir);
    const devTools = createDevTools({ getAllowedRoots: () => configStore.getAllowedRoots(), brainDir });
    const hubAdapter = createHubAdapter({ socialDataDir: socialDir });

    bridge = createBridgeApp({
      configStore,
      authStore,
      sessionStore,
      devTools,
      hubAdapter,
      mockMode: true,
    });
    const port = await bridge.start(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${port}`;

    const pub = authStore.getPublicAdminState();
    pin = pub.pin;
    const login = await apiJson(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { pairingSecret: pub.pairingSecret, pin, deviceName: 'pixel-test' },
    });
    assert.equal(login.status, 200);
    token = login.json.token;
  });

  after(async () => {
    await bridge?.stop();
    if (previewTargetServer?.listening) {
      await new Promise((r) => previewTargetServer.close(r));
    }
    try {
      fs.rmSync(rootDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup race on Windows.
    }
  });

  it('enforces PIN elevation for sensitive routes and issues elevatedToken', async () => {
    const blocked = await apiJson(baseUrl, '/api/terminal/exec', {
      method: 'POST',
      token,
      body: { workspacePath: workspaceDir, command: 'echo hi' },
    });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.json.code, 'PIN_REQUIRED');

    const badPin = await apiJson(baseUrl, '/api/auth/elevate', {
      method: 'POST',
      token,
      body: { pin: '000000' },
    });
    assert.equal(badPin.status, 403);

    const ok = await apiJson(baseUrl, '/api/auth/elevate', {
      method: 'POST',
      token,
      body: { pin },
    });
    assert.equal(ok.status, 200);
    assert.ok(ok.json.elevatedToken);
    elevatedToken = ok.json.elevatedToken;
  });

  it('provides host telemetry, keep-awake, push config, simulated power, and panic stop', async () => {
    const health = await apiJson(baseUrl, '/api/host/health', { token });
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(typeof health.json.memPercent, 'number');

    const awake = await apiJson(baseUrl, '/api/host/awake', {
      method: 'POST',
      token,
      body: { enabled: true },
    });
    assert.equal(awake.status, 200);
    assert.equal(awake.json.keepAwake, true);

    const powerBlocked = await apiJson(baseUrl, '/api/host/power', {
      method: 'POST',
      token,
      headers: { 'X-Elevated-Token': elevatedToken },
      body: { action: 'lock' },
    });
    // Power requires explicit PIN (not just elevatedToken)
    assert.equal(powerBlocked.status, 403);

    const powerOk = await apiJson(baseUrl, '/api/host/power', {
      method: 'POST',
      token,
      headers: { 'X-Pocket-Pin': pin },
      body: { action: 'lock' },
    });
    assert.equal(powerOk.status, 200);
    assert.equal(powerOk.json.simulated, true);

    const pushCfg = await apiJson(baseUrl, '/api/host/push-config', {
      method: 'POST',
      token,
      body: { enabled: true, ntfyUrl: 'https://ntfy.sh/test-agp-topic' },
    });
    assert.equal(pushCfg.status, 200);
    assert.equal(pushCfg.json.config.enabled, true);

    const panic = await apiJson(baseUrl, '/api/host/panic', {
      method: 'POST',
      token,
      headers: { 'X-Pocket-Pin': pin },
      body: { rotateSecret: false },
    });
    assert.equal(panic.status, 200);
    assert.equal(panic.json.abortedRuns, true);
  });

  it('manages git status/diff/stage/commit, file CRUD, uploads, artifacts, and blocks traversal', async () => {
    const writeRes = await apiJson(baseUrl, '/api/fs/write', {
      method: 'POST',
      token,
      body: { workspacePath: workspaceDir, relPath: 'notes.txt', content: 'hello master control\n' },
    });
    assert.equal(writeRes.status, 200);

    const readRes = await apiJson(
      baseUrl,
      `/api/fs/read?workspacePath=${encodeURIComponent(workspaceDir)}&relPath=notes.txt`,
      { token },
    );
    assert.equal(readRes.status, 200);
    assert.equal(readRes.json.content, 'hello master control\n');

    // Path traversal must be rejected
    const escapeRes = await apiJson(
      baseUrl,
      `/api/fs/read?workspacePath=${encodeURIComponent(workspaceDir)}&relPath=../../outside/secret.txt`,
      { token },
    );
    assert.equal(escapeRes.status, 403);

    // Git status + commit
    const gStatus = await apiJson(
      baseUrl,
      `/api/git/status?workspacePath=${encodeURIComponent(workspaceDir)}`,
      { token },
    );
    assert.equal(gStatus.status, 200);
    assert.equal(gStatus.json.isGit, true);
    assert.ok(gStatus.json.untracked.includes('notes.txt'));

    const commitRes = await apiJson(baseUrl, '/api/git/commit', {
      method: 'POST',
      token,
      body: { workspacePath: workspaceDir, message: 'Add notes.txt', files: ['notes.txt'] },
    });
    assert.equal(commitRes.status, 200);
    assert.equal(commitRes.json.ok, true);

    // File upload + search
    const uploadRes = await apiJson(baseUrl, '/api/workspaces/upload', {
      method: 'POST',
      token,
      body: {
        workspacePath: workspaceDir,
        filename: 'shot.png',
        mimeType: 'image/png',
        base64: Buffer.from('fake-png-bytes').toString('base64'),
      },
    });
    assert.equal(uploadRes.status, 201);
    assert.match(uploadRes.json.relativePath, /\.pocket-uploads/);

    const searchRes = await apiJson(
      baseUrl,
      `/api/workspaces/files?workspacePath=${encodeURIComponent(workspaceDir)}&q=notes`,
      { token },
    );
    assert.equal(searchRes.status, 200);
    assert.ok(searchRes.json.files.includes('notes.txt'));

    // Artifacts
    const artList = await apiJson(baseUrl, '/api/artifacts?conversationId=conv-test-1234', { token });
    assert.equal(artList.status, 200);
    assert.ok(artList.json.artifacts.some((a) => a.filename === 'PLAN.md'));

    const artRead = await apiJson(baseUrl, '/api/artifacts/conv-test-1234/PLAN.md', { token });
    assert.equal(artRead.status, 200);
    assert.match(artRead.json.content, /Test Plan/);
  });

  it('supports elevated terminal exec, localhost preview proxy, and remote screen peek/tap', async () => {
    const execRes = await apiJson(baseUrl, '/api/terminal/exec', {
      method: 'POST',
      token,
      headers: { 'X-Elevated-Token': elevatedToken },
      body: { workspacePath: workspaceDir, command: 'echo master-ok' },
    });
    assert.equal(execRes.status, 200);
    assert.equal(execRes.json.exitCode, 0);

    // Preview proxy blocks bridge/admin ports and proxies valid target port with signed token
    const blockedPort = await apiJson(baseUrl, '/api/preview/session', {
      method: 'POST',
      token,
      body: { port: 4790 },
    });
    assert.equal(blockedPort.status, 403);

    const previewSession = await apiJson(baseUrl, '/api/preview/session', {
      method: 'POST',
      token,
      body: { port: previewTargetPort },
    });
    assert.equal(previewSession.status, 200);
    assert.ok(previewSession.json.path);

    const unauthPreview = await fetch(`${baseUrl}/preview/${previewTargetPort}/hello`);
    assert.equal(unauthPreview.status, 401);

    const authPreview = await fetch(`${baseUrl}${previewSession.json.path}`);
    assert.equal(authPreview.status, 200);
    const previewHtml = await authPreview.text();
    assert.match(previewHtml, /Preview OK/);

    // Screen peek & tap (mockMode)
    const sInfo = await apiJson(baseUrl, '/api/screen/info', { token });
    assert.equal(sInfo.status, 200);
    assert.equal(sInfo.json.available, true);

    const frameRes = await fetch(`${baseUrl}/api/screen/frame?quality=50&scale=0.5`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(frameRes.status, 200);
    assert.equal(frameRes.headers.get('content-type'), 'image/jpeg');

    const tapRes = await apiJson(baseUrl, '/api/screen/input', {
      method: 'POST',
      token,
      headers: { 'X-Elevated-Token': elevatedToken },
      body: { action: 'click', nx: 0.5, ny: 0.5 },
    });
    assert.equal(tapRes.status, 200);
    assert.equal(tapRes.json.ok, true);
  });

  it('manages macros, approvals, notifications (including WS push), social hub, and schedules', async () => {
    const ws = new WebSocket(`${baseUrl.replace('http://', 'ws://')}/ws`);
    const wsMessages = [];
    await new Promise((resolve, reject) => {
      ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token })));
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        wsMessages.push(msg);
        if (msg.type === 'auth_ok') resolve();
      });
      ws.on('error', reject);
    });

    const macrosList = await apiJson(baseUrl, '/api/macros', { token });
    assert.equal(macrosList.status, 200);
    assert.ok(macrosList.json.macros.length >= 5);

    const createdMacro = await apiJson(baseUrl, '/api/macros', {
      method: 'POST',
      token,
      body: { label: 'Deploy Check', prompt: 'Check deployment health' },
    });
    assert.equal(createdMacro.status, 201);

    // Approvals flow + WS broadcast
    const reqApp = await apiJson(baseUrl, '/api/approvals', {
      method: 'POST',
      token,
      body: { kind: 'shell', title: 'Run db migration', detail: 'npm run migrate' },
    });
    assert.equal(reqApp.status, 201);

    const decApp = await apiJson(baseUrl, `/api/approvals/${reqApp.json.approval.id}/decide`, {
      method: 'POST',
      token,
      body: { decision: 'approve' },
    });
    assert.equal(decApp.status, 200);
    assert.equal(decApp.json.approval.status, 'approved');

    // Notifications
    const testNotif = await apiJson(baseUrl, '/api/notifications/test', { method: 'POST', token });
    assert.equal(testNotif.status, 200);
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(wsMessages.some((m) => m.type === 'notification'));

    // Social Hub
    const social = await apiJson(baseUrl, '/api/hub/social', { token });
    assert.equal(social.status, 200);
    assert.equal(social.json.available, true);
    assert.equal(social.json.accounts.length, 1);

    const qSocial = await apiJson(baseUrl, '/api/hub/social/queue', {
      method: 'POST',
      token,
      body: { accountId: 'instagram:demo', action: 'sync_instagram_audience', label: 'Sync IG' },
    });
    assert.equal(qSocial.status, 201);

    // Schedules CRUD + Run Now
    const sched = await apiJson(baseUrl, '/api/hub/schedules', {
      method: 'POST',
      token,
      body: {
        name: 'Morning Health Check',
        prompt: 'Check status',
        workspacePath: workspaceDir,
        intervalMinutes: 60,
      },
    });
    assert.equal(sched.status, 201);

    const ran = await apiJson(baseUrl, `/api/hub/schedules/${sched.json.schedule.id}/run`, {
      method: 'POST',
      token,
    });
    assert.equal(ran.status, 200);
    assert.equal(ran.json.ok, true);

    ws.close();
  });
});
