import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { resolveCloudflaredBinary, resolveDataDir } from './config.mjs';
import { killProcessTree } from './agy-runner.mjs';

const TRY_CLOUDFLARE_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
const REGISTERED_TUNNEL_RE = /Registered tunnel connection/i;
const MAX_LOGS = 50;

function writeTextAtomic(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const rand = Math.random().toString(36).slice(2, 8);
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${rand}.tmp`;
  writeFileSync(tmp, content, 'utf8');
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      renameSync(tmp, filePath);
      return;
    } catch {
      if (attempt === 2) {
        try {
          writeFileSync(filePath, content, 'utf8');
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

export function createTunnelManager({ bridgePort, dataDir, onStateChange } = {}) {
  const resolvedDataDir = resolveDataDir(dataDir);
  const tunnelEnvPath = join(resolvedDataDir, 'tunnel.env');
  let child = null;
  let stopping = false;
  let urlWaiters = [];

  const state = {
    status: 'stopped',
    url: null,
    registered: false,
    pid: null,
    error: null,
    disabled: false,
    mode: 'quick',
    startedAt: null,
    logs: [],
  };

  function isTunnelDisabled() {
    return process.env.DISABLE_TUNNEL === '1' || process.env.DISABLE_TUNNEL === 'true';
  }

  function readTunnelEnvFile() {
    if (!existsSync(tunnelEnvPath)) return {};
    try {
      const raw = readFileSync(tunnelEnvPath, 'utf8');
      const vars = {};
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx <= 0) continue;
        const key = trimmed.slice(0, eqIdx).trim();
        let val = trimmed.slice(eqIdx + 1).trim();
        if (
          (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
          (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
        ) {
          val = val.slice(1, -1);
        }
        vars[key] = val;
      }
      return vars;
    } catch {
      return {};
    }
  }

  function readEffectiveTunnelVars() {
    const fileVars = readTunnelEnvFile();
    const envToken = (process.env.CLOUDFLARED_TUNNEL_TOKEN || '').trim();
    const envUrl = (process.env.CLOUDFLARED_PUBLIC_URL || '').trim();
    const token = envToken || (fileVars.CLOUDFLARED_TUNNEL_TOKEN || '').trim();
    const publicUrl = envUrl || (fileVars.CLOUDFLARED_PUBLIC_URL || '').trim();
    return { token, publicUrl };
  }

  function getTunnelConfig() {
    const { token, publicUrl } = readEffectiveTunnelVars();
    return {
      mode: token && publicUrl ? 'named' : 'quick',
      publicUrl: publicUrl || null,
      hasToken: Boolean(token),
    };
  }

  function pushLog(line) {
    const trimmed = String(line ?? '').trim();
    if (!trimmed) return;
    state.logs.push(trimmed);
    if (state.logs.length > MAX_LOGS) {
      state.logs.splice(0, state.logs.length - MAX_LOGS);
    }
  }

  function notify() {
    try {
      onStateChange?.(getState());
    } catch {
      // Ignore callback errors.
    }
  }

  function resolveWaiters(url) {
    const waiters = urlWaiters;
    urlWaiters = [];
    for (const w of waiters) {
      w(url);
    }
  }

  function getState() {
    const mode = state.mode === 'token' ? 'named' : state.mode;
    return {
      status: state.status,
      url: state.url,
      registered: state.registered,
      pid: state.pid,
      error: state.error,
      disabled: state.disabled,
      mode,
      permanent: state.mode === 'named' || state.mode === 'token',
      startedAt: state.startedAt,
      logs: state.logs.slice(),
    };
  }

  function processOutputLine(line) {
    pushLog(line);
    const match = line.match(TRY_CLOUDFLARE_RE);
    let changed = false;
    if (match && match[0]) {
      const discovered = match[0];
      if (state.url !== discovered || state.status !== 'connected') {
        state.url = discovered;
        state.status = 'connected';
        state.error = null;
        changed = true;
      }
    }
    if (REGISTERED_TUNNEL_RE.test(line)) {
      if (!state.registered) {
        state.registered = true;
        changed = true;
      }
    }
    if (state.url && state.registered) {
      resolveWaiters(state.url);
    }
    if (changed) {
      notify();
    }
  }

  function attachStream(stream) {
    if (!stream) return;
    const decoder = new StringDecoder('utf8');
    let buf = '';
    stream.on('data', (chunk) => {
      buf += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const line of lines) {
        processOutputLine(line);
      }
    });
    stream.on('end', () => {
      buf += decoder.end();
      if (buf.trim()) processOutputLine(buf);
    });
  }

  function start() {
    if (isTunnelDisabled()) {
      state.status = 'disabled';
      state.disabled = true;
      state.mode = 'disabled';
      state.url = null;
      state.pid = null;
      state.error = null;
      resolveWaiters(null);
      notify();
      return getState();
    }

    if (child && child.exitCode === null) {
      return getState();
    }

    const binary = resolveCloudflaredBinary();
    if (!binary) {
      state.status = 'unavailable';
      state.disabled = false;
      state.mode = 'none';
      state.url = null;
      state.pid = null;
      state.error = 'cloudflared executable not found';
      resolveWaiters(null);
      notify();
      return getState();
    }

    const { token, publicUrl } = readEffectiveTunnelVars();
    const protocol = (process.env.CLOUDFLARED_PROTOCOL || 'http2').trim();
    const resolvedPort = typeof bridgePort === 'function' ? bridgePort() : bridgePort;
    const port = Number(resolvedPort || process.env.BRIDGE_PORT || 4789);
    const args = token
      ? ['tunnel', '--no-autoupdate', '--protocol', protocol, 'run', '--token', token]
      : ['tunnel', '--no-autoupdate', '--protocol', protocol, '--url', `http://127.0.0.1:${port}`];

    stopping = false;
    state.disabled = false;
    state.mode = token ? 'named' : 'quick';
    state.status = 'connecting';
    state.url = token ? (publicUrl || null) : null;
    state.registered = false;
    state.error = null;
    state.startedAt = new Date().toISOString();
    state.logs = [];

    try {
      const proc = spawn(binary, args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child = proc;
      state.pid = proc.pid ?? null;
      notify();

      attachStream(proc.stdout);
      attachStream(proc.stderr);

      if (token && state.url) {
        state.status = 'connected';
        resolveWaiters(state.url);
        notify();
      }

      proc.on('error', (err) => {
        if (child === proc) child = null;
        state.pid = null;
        state.status = 'error';
        state.error = err?.message || 'cloudflared failed';
        resolveWaiters(null);
        notify();
      });

      proc.on('close', (code) => {
        if (child === proc) child = null;
        state.pid = null;
        if (stopping) {
          state.status = 'stopped';
        } else {
          state.status = 'error';
          state.error = `cloudflared exited with code ${code}`;
        }
        resolveWaiters(state.url);
        notify();
      });
    } catch (err) {
      state.status = 'error';
      state.error = err?.message || 'Failed to spawn cloudflared';
      resolveWaiters(null);
      notify();
    }

    return getState();
  }

  function waitForUrl(timeoutMs = 8000) {
    if (state.url && (state.registered || state.mode === 'named' || state.mode === 'token')) {
      return Promise.resolve(state.url);
    }
    if (state.disabled || state.status === 'unavailable' || state.status === 'error') {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        urlWaiters = urlWaiters.filter((fn) => fn !== onReady);
        resolve(state.url);
      }, timeoutMs);

      function onReady(url) {
        clearTimeout(timer);
        resolve(url);
      }

      urlWaiters.push(onReady);
    });
  }

  async function stop() {
    stopping = true;
    const proc = child;
    child = null;
    if (proc && proc.exitCode === null) {
      await killProcessTree(proc);
    }
    state.pid = null;
    state.url = null;
    state.registered = false;
    state.status = isTunnelDisabled() ? 'disabled' : 'stopped';
    resolveWaiters(null);
    notify();
    return getState();
  }

  async function restart(waitMs = 6000) {
    await stop();
    start();
    if (!isTunnelDisabled() && state.status === 'connecting') {
      await waitForUrl(waitMs);
    }
    return getState();
  }

  async function setTunnelConfig({ mode, token, publicUrl } = {}) {
    if (mode !== 'quick' && mode !== 'named') {
      const err = new Error('Tunnel mode must be "quick" or "named"');
      err.status = 400;
      err.code = 'INVALID_TUNNEL_CONFIG';
      throw err;
    }

    if (mode === 'named') {
      if (typeof token !== 'string' || /[\r\n\0]/.test(token) || !token.trim()) {
        const err = new Error('Tunnel token must be a non-empty single-line string');
        err.status = 400;
        err.code = 'INVALID_TUNNEL_CONFIG';
        throw err;
      }
      if (typeof publicUrl !== 'string' || /[\r\n\0]/.test(publicUrl)) {
        const err = new Error('Public URL must be a valid https:// URL');
        err.status = 400;
        err.code = 'INVALID_TUNNEL_CONFIG';
        throw err;
      }
      const cleanUrl = publicUrl.trim().replace(/\/+$/, '');
      if (!cleanUrl.startsWith('https://')) {
        const err = new Error('Public URL must start with https://');
        err.status = 400;
        err.code = 'INVALID_TUNNEL_CONFIG';
        throw err;
      }
      let parsedUrl;
      try {
        parsedUrl = new URL(cleanUrl);
      } catch {
        const err = new Error('Public URL must be a valid https:// URL');
        err.status = 400;
        err.code = 'INVALID_TUNNEL_CONFIG';
        throw err;
      }
      if (parsedUrl.protocol !== 'https:' || !parsedUrl.hostname) {
        const err = new Error('Public URL must be a valid https:// URL');
        err.status = 400;
        err.code = 'INVALID_TUNNEL_CONFIG';
        throw err;
      }

      const content = `CLOUDFLARED_TUNNEL_TOKEN=${token.trim()}\nCLOUDFLARED_PUBLIC_URL=${cleanUrl}\n`;
      writeTextAtomic(tunnelEnvPath, content);
    } else {
      rmSync(tunnelEnvPath, { force: true });
    }

    return restart(6000);
  }

  return {
    start,
    stop,
    restart,
    waitForUrl,
    getState,
    getTunnelConfig,
    setTunnelConfig,
  };
}
