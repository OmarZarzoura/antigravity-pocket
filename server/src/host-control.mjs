import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync, readFileSync, statSync, statfsSync } from 'node:fs';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { isMockMode, resolveDataDir, SERVER_ROOT } from './config.mjs';

const execFileAsync = promisify(execFile);

const MAX_LOG_ENTRIES = 300;
const TASK_NAME = 'AntigravityPocketHost';
const VALID_POWER_ACTIONS = new Set(['lock', 'sleep', 'restart', 'restart_bridge']);
const HEALTH_CACHE_TTL_MS = 3000;
const SYSTEM_PROCESS_NAMES = new Set([
  'svchost',
  'system',
  'lsass',
  'wininit',
  'services',
  'wmiprvse',
  'searchhost',
  'msmpeng',
  'spoolsv',
  'idle',
  'registry',
  'smss',
  'csrss',
]);
const INTERNAL_WINDOWS_PORTS = new Set([5040, 5357, 7680]);

function makeHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function readCpuTimes() {
  const cpus = os.cpus() || [];
  return cpus.map((cpu) => {
    const t = cpu.times || {};
    const idle = Number(t.idle || 0);
    const total =
      Number(t.user || 0) +
      Number(t.nice || 0) +
      Number(t.sys || 0) +
      Number(t.irq || 0) +
      idle;
    return { idle, total };
  });
}

function computeCpuDeltaPercent(prev, curr) {
  if (!Array.isArray(prev) || !Array.isArray(curr) || prev.length === 0 || prev.length !== curr.length) {
    return 0;
  }
  let idleDelta = 0;
  let totalDelta = 0;
  for (let i = 0; i < curr.length; i++) {
    idleDelta += Math.max(0, curr[i].idle - prev[i].idle);
    totalDelta += Math.max(0, curr[i].total - prev[i].total);
  }
  if (totalDelta <= 0) return 0;
  const used = ((totalDelta - idleDelta) / totalDelta) * 100;
  return Math.max(0, Math.min(100, Math.round(used * 10) / 10));
}

async function runPowerShellJson(script, timeout = 4000) {
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { timeout, windowsHide: true, encoding: 'utf8', maxBuffer: 1024 * 1024 },
  );
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return null;
  return JSON.parse(trimmed);
}

export function createHostControl({
  dataDir,
  projectRoot,
  mockMode,
  onLog,
  onRestartBridge,
} = {}) {
  resolveDataDir(dataDir);
  const effectiveProjectRoot = projectRoot ? resolve(projectRoot) : resolve(SERVER_ROOT, '..');
  const effectiveMockMode = typeof mockMode === 'boolean' ? mockMode : isMockMode();

  const logs = [];
  let prevCpuSample = null;
  let keepAwake = false;
  let keepAwakeChild = null;
  let mockAutostartInstalled = false;
  let apkHashCache = { path: null, mtimeMs: -1, size: -1, sha256: null };
  let healthCache = null; // { expiresAt, value }
  let healthInFlight = null;

  function pushLog(level = 'info', message = '') {
    const entry = {
      id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      ts: new Date().toISOString(),
      level: String(level || 'info'),
      message: String(message ?? ''),
    };
    logs.push(entry);
    if (logs.length > MAX_LOG_ENTRIES) {
      logs.splice(0, logs.length - MAX_LOG_ENTRIES);
    }
    try {
      onLog?.(entry);
    } catch {
      // Ignore log listener errors.
    }
    return entry;
  }

  function getLogs(lines = 100) {
    const count = Math.max(1, Math.min(MAX_LOG_ENTRIES, Number(lines) || 100));
    return logs.slice(-count);
  }

  function getApkInfo() {
    const filename = 'antigravity-pocket-debug.apk';
    const apkPath = join(effectiveProjectRoot, 'dist', filename);
    if (!existsSync(apkPath)) {
      return {
        exists: false,
        path: apkPath,
        filename,
        sizeBytes: 0,
        updatedAt: null,
        sha256: null,
      };
    }
    try {
      const st = statSync(apkPath);
      if (!st.isFile()) {
        return {
          exists: false,
          path: apkPath,
          filename,
          sizeBytes: 0,
          updatedAt: null,
          sha256: null,
        };
      }
      let sha256 = apkHashCache.sha256;
      if (
        apkHashCache.path !== apkPath ||
        apkHashCache.mtimeMs !== st.mtimeMs ||
        apkHashCache.size !== st.size ||
        !sha256
      ) {
        sha256 = crypto.createHash('sha256').update(readFileSync(apkPath)).digest('hex');
        apkHashCache = { path: apkPath, mtimeMs: st.mtimeMs, size: st.size, sha256 };
      }
      return {
        exists: true,
        path: apkPath,
        filename,
        sizeBytes: st.size,
        updatedAt: st.mtime.toISOString(),
        sha256,
      };
    } catch {
      return {
        exists: false,
        path: apkPath,
        filename,
        sizeBytes: 0,
        updatedAt: null,
        sha256: null,
      };
    }
  }

  async function sampleCpuPercent() {
    if (!prevCpuSample) {
      const first = readCpuTimes();
      await new Promise((r) => setTimeout(r, 80));
      const second = readCpuTimes();
      prevCpuSample = second;
      return computeCpuDeltaPercent(first, second);
    }
    const curr = readCpuTimes();
    const pct = computeCpuDeltaPercent(prevCpuSample, curr);
    prevCpuSample = curr;
    return pct;
  }

  async function probeBattery() {
    if (effectiveMockMode) {
      return { percent: 88, charging: true, available: true };
    }
    if (process.platform !== 'win32') {
      return { percent: null, charging: false, available: false };
    }
    try {
      const raw = await runPowerShellJson(
        'Get-CimInstance -ClassName Win32_Battery -ErrorAction SilentlyContinue | Select-Object -First 1 EstimatedChargeRemaining, BatteryStatus | ConvertTo-Json -Compress',
      );
      if (!raw || typeof raw !== 'object') {
        return { percent: null, charging: false, available: false };
      }
      const status = Number(raw.BatteryStatus);
      const charging = [2, 6, 7, 8, 9].includes(status);
      const percent = Number.isFinite(Number(raw.EstimatedChargeRemaining))
        ? Math.max(0, Math.min(100, Number(raw.EstimatedChargeRemaining)))
        : null;
      return { percent, charging, available: percent !== null };
    } catch {
      return { percent: null, charging: false, available: false };
    }
  }

  async function probeDisks() {
    if (effectiveMockMode) {
      const totalBytes = 512 * 1024 ** 3;
      const freeBytes = 210 * 1024 ** 3;
      const usedPercent = Math.round(((totalBytes - freeBytes) / totalBytes) * 1000) / 10;
      return [{ mount: 'C:', totalBytes, freeBytes, usedPercent }];
    }
    if (process.platform === 'win32') {
      try {
        const raw = await runPowerShellJson(
          'Get-CimInstance -ClassName Win32_LogicalDisk -Filter "DriveType=3" -ErrorAction SilentlyContinue | Select-Object DeviceID, Size, FreeSpace | ConvertTo-Json -Compress',
        );
        const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
        const disks = list
          .map((d) => {
            const totalBytes = Number(d?.Size || 0);
            const freeBytes = Number(d?.FreeSpace || 0);
            if (!d?.DeviceID || totalBytes <= 0) return null;
            const usedPercent = Math.round(((totalBytes - freeBytes) / totalBytes) * 1000) / 10;
            return { mount: String(d.DeviceID), totalBytes, freeBytes, usedPercent };
          })
          .filter(Boolean);
        if (disks.length > 0) return disks;
      } catch {
        // Fall through to statfsSync fallback.
      }
    }
    try {
      const root = process.platform === 'win32' ? 'C:\\' : '/';
      const st = statfsSync(root);
      const totalBytes = Number(st.blocks) * Number(st.bsize);
      const freeBytes = Number(st.bavail) * Number(st.bsize);
      const usedPercent =
        totalBytes > 0 ? Math.round(((totalBytes - freeBytes) / totalBytes) * 1000) / 10 : 0;
      return [{ mount: root, totalBytes, freeBytes, usedPercent }];
    } catch {
      return [];
    }
  }

  async function probeListeningPorts() {
    if (effectiveMockMode) {
      return [{ port: 5173, pid: 1234, name: 'vite' }];
    }
    if (process.platform !== 'win32') {
      return [];
    }
    try {
      const script = [
        '$conns = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |',
        'Where-Object { $_.LocalPort -ge 3000 -and $_.LocalPort -le 9999 -and $_.LocalPort -ne 4789 -and $_.LocalPort -ne 4790 };',
        '$seen = @{}; $out = @();',
        'foreach ($c in $conns) {',
        '  if ($seen.ContainsKey($c.LocalPort)) { continue };',
        '  $seen[$c.LocalPort] = $true;',
        '  $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue;',
        '  $pname = if ($p) { $p.ProcessName } else { "" };',
        '  $out += [PSCustomObject]@{ port = [int]$c.LocalPort; pid = [int]$c.OwningProcess; name = $pname }',
        '}',
        '$out | Sort-Object port | ConvertTo-Json -Compress',
      ].join(' ');
      const raw = await runPowerShellJson(script, 5000);
      const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
      return list
        .filter((item) => item && Number.isFinite(Number(item.port)))
        .map((item) => ({
          port: Number(item.port),
          pid: Number(item.pid || 0),
          name: String(item.name || ''),
        }))
        .filter((item) => {
          if (INTERNAL_WINDOWS_PORTS.has(item.port)) return false;
          const lowerName = item.name.trim().toLowerCase();
          if (lowerName && SYSTEM_PROCESS_NAMES.has(lowerName)) return false;
          return true;
        });
    } catch {
      return [];
    }
  }

  async function getAutostartStatus() {
    if (effectiveMockMode) {
      return {
        installed: mockAutostartInstalled,
        taskName: TASK_NAME,
        simulated: true,
      };
    }
    if (process.platform !== 'win32') {
      return { installed: false, taskName: TASK_NAME, simulated: false };
    }
    try {
      await execFileAsync('schtasks.exe', ['/Query', '/TN', TASK_NAME], {
        timeout: 4000,
        windowsHide: true,
      });
      return { installed: true, taskName: TASK_NAME, simulated: false };
    } catch {
      return { installed: false, taskName: TASK_NAME, simulated: false };
    }
  }

  async function setAutostart(enabled) {
    healthCache = null;
    const next = Boolean(enabled);
    if (effectiveMockMode) {
      mockAutostartInstalled = next;
      pushLog('info', `Autostart ${next ? 'enabled' : 'disabled'} (simulated)`);
      return {
        installed: mockAutostartInstalled,
        taskName: TASK_NAME,
        simulated: true,
      };
    }
    if (process.platform !== 'win32') {
      throw makeHttpError(400, 'Windows Task Scheduler autostart is only supported on win32');
    }
    const scriptName = next ? 'install-autostart.ps1' : 'uninstall-autostart.ps1';
    const scriptPath = join(effectiveProjectRoot, 'scripts', scriptName);
    if (!existsSync(scriptPath)) {
      throw makeHttpError(500, `Autostart script not found: ${scriptPath}`);
    }
    await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
      { cwd: effectiveProjectRoot, timeout: 15000, windowsHide: true },
    );
    pushLog('info', `Autostart ${next ? 'installed' : 'uninstalled'}`);
    return getAutostartStatus();
  }

  function stopKeepAwakeChild() {
    if (keepAwakeChild) {
      try {
        keepAwakeChild.kill();
      } catch {
        // Ignore kill failures on already-exited child.
      }
      keepAwakeChild = null;
    }
  }

  function setKeepAwake(enabled) {
    healthCache = null;
    const next = Boolean(enabled);
    if (!next) {
      stopKeepAwakeChild();
      keepAwake = false;
      pushLog('info', 'Keep-awake disabled');
      return { keepAwake: false };
    }

    if (effectiveMockMode || process.platform !== 'win32') {
      keepAwake = true;
      pushLog('info', `Keep-awake enabled${effectiveMockMode ? ' (simulated)' : ''}`);
      return { keepAwake: true };
    }

    if (!keepAwakeChild) {
      const psScript = [
        'Add-Type -TypeDefinition @"',
        'using System;',
        'using System.Runtime.InteropServices;',
        'public class PowerState {',
        '  [DllImport("kernel32.dll")]',
        '  public static extern uint SetThreadExecutionState(uint esFlags);',
        '}',
        '"@;',
        'while ($true) {',
        '  [void][PowerState]::SetThreadExecutionState([uint32]2147483649);',
        '  Start-Sleep -Seconds 30;',
        '}',
      ].join(' ');
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
        { windowsHide: true, stdio: 'ignore' },
      );
      child.on('exit', () => {
        if (keepAwakeChild === child) {
          keepAwakeChild = null;
          keepAwake = false;
        }
      });
      child.on('error', () => {
        if (keepAwakeChild === child) {
          keepAwakeChild = null;
          keepAwake = false;
        }
      });
      keepAwakeChild = child;
    }
    keepAwake = true;
    pushLog('info', 'Keep-awake enabled');
    return { keepAwake: true };
  }

  async function executePowerAction(action) {
    if (!VALID_POWER_ACTIONS.has(action)) {
      throw makeHttpError(400, `Invalid power action: ${String(action)}`);
    }
    if (effectiveMockMode) {
      pushLog('info', `Power action '${action}' executed (simulated)`);
      return { ok: true, action, simulated: true };
    }

    if (action === 'restart_bridge') {
      pushLog('warn', 'Bridge restart requested');
      await Promise.resolve(onRestartBridge?.());
      return { ok: true, action, simulated: false };
    }

    if (process.platform !== 'win32') {
      throw makeHttpError(400, `Power action '${action}' is only supported on win32`);
    }

    if (action === 'lock') {
      await execFileAsync('rundll32.exe', ['user32.dll,LockWorkStation'], {
        timeout: 4000,
        windowsHide: true,
      });
    } else if (action === 'sleep') {
      await execFileAsync('rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0'], {
        timeout: 5000,
        windowsHide: true,
      });
    } else if (action === 'restart') {
      await execFileAsync('shutdown.exe', ['/r', '/t', '5'], {
        timeout: 4000,
        windowsHide: true,
      });
    }
    pushLog('warn', `Power action '${action}' executed`);
    return { ok: true, action, simulated: false };
  }

  async function computeHealth() {
    const [cpuPercent, battery, disks, listeningPorts, autostart] = await Promise.all([
      sampleCpuPercent(),
      probeBattery(),
      probeDisks(),
      probeListeningPorts(),
      getAutostartStatus(),
    ]);
    const memTotalBytes = os.totalmem();
    const memFreeBytes = os.freemem();
    const memUsedBytes = Math.max(0, memTotalBytes - memFreeBytes);
    const memPercent =
      memTotalBytes > 0 ? Math.round((memUsedBytes / memTotalBytes) * 1000) / 10 : 0;

    return {
      hostname: os.hostname(),
      platform: process.platform,
      arch: process.arch,
      uptimeSec: Math.floor(os.uptime()),
      cpuPercent,
      memTotalBytes,
      memUsedBytes,
      memPercent,
      battery,
      disks,
      listeningPorts,
      keepAwake,
      autostartInstalled: Boolean(autostart.installed),
      apk: getApkInfo(),
    };
  }

  async function getHealth() {
    const now = Date.now();
    if (healthCache && now < healthCache.expiresAt) {
      return healthCache.value;
    }
    if (healthInFlight) {
      return healthInFlight;
    }
    const promise = computeHealth()
      .then((snapshot) => {
        healthCache = { expiresAt: Date.now() + HEALTH_CACHE_TTL_MS, value: snapshot };
        return snapshot;
      })
      .finally(() => {
        if (healthInFlight === promise) {
          healthInFlight = null;
        }
      });
    healthInFlight = promise;
    return promise;
  }

  function stop() {
    stopKeepAwakeChild();
    keepAwake = false;
    healthCache = null;
    healthInFlight = null;
  }

  return {
    pushLog,
    getLogs,
    getHealth,
    setKeepAwake,
    executePowerAction,
    getAutostartStatus,
    setAutostart,
    getApkInfo,
    stop,
  };
}
