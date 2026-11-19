import { execFile, spawn } from 'node:child_process';
import { resolveAllowedDirectory } from './workspaces.mjs';

const MAX_CONCURRENT_SESSIONS = 5;
const MAX_EXEC_OUTPUT_BYTES = 128 * 1024;
const TERM_ID_RE = /^[a-zA-Z0-9_.:-]{1,80}$/;

function createHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function killProcessTree(child) {
  if (!child || child.killed) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore if already exited.
        }
      });
      return;
    } catch {
      // Fallback below.
    }
  }
  try {
    child.kill('SIGTERM');
    setTimeout(() => {
      if (!child.killed) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore if already exited.
        }
      }
    }, 1000).unref?.();
  } catch {
    // Ignore if already exited.
  }
}

export function createTerminalManager({ getAllowedRoots, mockMode = false } = {}) {
  const sessions = new Map();

  function getRoots() {
    return typeof getAllowedRoots === 'function' ? getAllowedRoots() : [];
  }

  function requireWorkspace(workspacePath) {
    const realWorkspace = resolveAllowedDirectory(workspacePath, getRoots());
    if (!realWorkspace) {
      throw createHttpError(403, 'Workspace is not allowed or does not exist');
    }
    return realWorkspace;
  }

  function startSession({ termId, workspacePath, onOutput, onExit } = {}) {
    if (typeof termId !== 'string' || !TERM_ID_RE.test(termId)) {
      throw createHttpError(400, 'Invalid termId');
    }
    if (sessions.has(termId)) {
      throw createHttpError(409, `Terminal session "${termId}" already exists`);
    }
    if (sessions.size >= MAX_CONCURRENT_SESSIONS) {
      throw createHttpError(429, `Maximum concurrent terminal sessions (${MAX_CONCURRENT_SESSIONS}) reached`);
    }

    const realWorkspace = requireWorkspace(workspacePath);
    const startedAt = new Date().toISOString();

    if (mockMode) {
      const mockSession = {
        termId,
        workspacePath: realWorkspace,
        startedAt,
        mock: true,
        onOutput,
        onExit,
        closed: false,
      };
      sessions.set(termId, mockSession);
      queueMicrotask(() => {
        if (!mockSession.closed && typeof onOutput === 'function') {
          onOutput({ termId, stream: 'stdout', text: `[mock shell] ${realWorkspace}> ` });
        }
      });
      return { termId, workspacePath: realWorkspace, startedAt };
    }

    const shellCmd = process.platform === 'win32' ? 'powershell.exe' : '/bin/sh';
    const shellArgs = process.platform === 'win32' ? ['-NoLogo', '-NoProfile'] : [];

    const child = spawn(shellCmd, shellArgs, {
      cwd: realWorkspace,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });

    const session = {
      termId,
      workspacePath: realWorkspace,
      startedAt,
      child,
      mock: false,
      onOutput,
      onExit,
      closed: false,
    };
    sessions.set(termId, session);

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');

    child.stdout?.on('data', (chunk) => {
      if (typeof onOutput === 'function') {
        onOutput({ termId, stream: 'stdout', text: String(chunk) });
      }
    });

    child.stderr?.on('data', (chunk) => {
      if (typeof onOutput === 'function') {
        onOutput({ termId, stream: 'stderr', text: String(chunk) });
      }
    });

    const handleClose = (exitCode, signal) => {
      if (session.closed) return;
      session.closed = true;
      sessions.delete(termId);
      if (typeof onExit === 'function') {
        onExit({ termId, exitCode: exitCode ?? null, signal: signal ?? null });
      }
    };

    child.on('error', (err) => {
      if (typeof onOutput === 'function') {
        onOutput({ termId, stream: 'stderr', text: `${err.message}\n` });
      }
      handleClose(1, null);
    });

    child.on('close', handleClose);

    return { termId, workspacePath: realWorkspace, startedAt };
  }

  function sendInput(termId, data, { appendNewline = false } = {}) {
    const session = sessions.get(termId);
    if (!session || session.closed) {
      throw createHttpError(404, `Terminal session "${termId}" not found`);
    }
    if (typeof data !== 'string') {
      throw createHttpError(400, 'Terminal input must be a string');
    }

    const payload = appendNewline && !/[\r\n]$/.test(data) ? `${data}\n` : data;

    if (session.mock) {
      const cleaned = payload.replace(/\r/g, '');
      if (typeof session.onOutput === 'function') {
        session.onOutput({ termId, stream: 'stdout', text: `[mock echo] ${cleaned}` });
      }
      return { ok: true };
    }

    if (!session.child?.stdin || session.child.stdin.destroyed) {
      throw createHttpError(409, 'Terminal stdin is closed');
    }
    session.child.stdin.write(payload);
    return { ok: true };
  }

  function killSession(termId) {
    const session = sessions.get(termId);
    if (!session) return false;
    sessions.delete(termId);

    if (session.mock) {
      if (!session.closed) {
        session.closed = true;
        if (typeof session.onExit === 'function') {
          session.onExit({ termId, exitCode: 0, signal: 'SIGTERM' });
        }
      }
      return true;
    }

    killProcessTree(session.child);
    return true;
  }

  function killAll() {
    const ids = Array.from(sessions.keys());
    for (const id of ids) {
      killSession(id);
    }
  }

  async function execOnce({ workspacePath, command, timeoutMs = 20_000 } = {}) {
    const realWorkspace = requireWorkspace(workspacePath);
    if (typeof command !== 'string' || !command.trim()) {
      throw createHttpError(400, 'Command is required');
    }

    const effectiveTimeout = Math.min(120_000, Math.max(500, Number(timeoutMs) || 20_000));
    const started = Date.now();

    if (mockMode) {
      return {
        exitCode: 0,
        stdout: `[mock exec] ${command}\n`,
        stderr: '',
        timedOut: false,
        durationMs: Math.max(1, Date.now() - started),
      };
    }

    const shellCmd = process.platform === 'win32' ? 'powershell.exe' : '/bin/sh';
    const shellArgs = process.platform === 'win32'
      ? ['-NoLogo', '-NoProfile', '-Command', command]
      : ['-c', command];

    return new Promise((resolvePromise) => {
      const child = spawn(shellCmd, shellArgs, {
        cwd: realWorkspace,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env,
      });

      const stdoutChunks = [];
      const stderrChunks = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let timedOut = false;
      let settled = false;

      const finish = (exitCode) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise({
          exitCode: exitCode ?? (timedOut ? 124 : 1),
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          timedOut,
          durationMs: Date.now() - started,
        });
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
      }, effectiveTimeout);
      timer.unref?.();

      child.stdout?.on('data', (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (stdoutBytes < MAX_EXEC_OUTPUT_BYTES) {
          const remaining = MAX_EXEC_OUTPUT_BYTES - stdoutBytes;
          const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
          stdoutChunks.push(slice);
          stdoutBytes += slice.length;
        }
      });

      child.stderr?.on('data', (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (stderrBytes < MAX_EXEC_OUTPUT_BYTES) {
          const remaining = MAX_EXEC_OUTPUT_BYTES - stderrBytes;
          const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
          stderrChunks.push(slice);
          stderrBytes += slice.length;
        }
      });

      child.on('error', (err) => {
        const msg = Buffer.from(`${err.message}\n`, 'utf8');
        if (stderrBytes < MAX_EXEC_OUTPUT_BYTES) {
          stderrChunks.push(msg.subarray(0, MAX_EXEC_OUTPUT_BYTES - stderrBytes));
        }
        finish(1);
      });

      child.on('close', (code) => {
        finish(code);
      });
    });
  }

  function listSessions() {
    return Array.from(sessions.values()).map(({ termId, workspacePath, startedAt }) => ({
      termId,
      workspacePath,
      startedAt,
    }));
  }

  return {
    startSession,
    sendInput,
    killSession,
    killAll,
    execOnce,
    listSessions,
  };
}
