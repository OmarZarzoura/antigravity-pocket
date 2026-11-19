import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { resolveAgyBinary } from './config.mjs';

const execFileAsync = promisify(execFile);

const PS_TIMEOUT_MS = 8000;
const MAX_CLIPBOARD_CHARS = 65536;

const CRITICAL_PROCESS_NAMES = new Set([
  'system',
  'idle',
  'csrss',
  'lsass',
  'smss',
  'services',
  'wininit',
  'winlogon',
  'explorer',
  'svchost',
  'dwm',
]);

const ALLOWED_APP_IDS = new Set([
  'antigravity',
  'vscode',
  'terminal',
  'chrome',
  'edge',
  'explorer',
  'taskmgr',
  'notepad',
  'calc',
]);

const MOCK_WINDOWS = [
  {
    pid: 10420,
    hwnd: 65912,
    name: 'Code',
    title: 'antigravity-pocket - Visual Studio Code',
    isMinimized: false,
  },
  {
    pid: 11204,
    hwnd: 131420,
    name: 'chrome',
    title: 'Antigravity Docs - Google Chrome',
    isMinimized: false,
  },
  {
    pid: 12088,
    hwnd: 197014,
    name: 'WindowsTerminal',
    title: 'PowerShell',
    isMinimized: true,
  },
];

const MOCK_PROCESSES = [
  {
    pid: 10420,
    name: 'Code',
    cpuSec: 18.4,
    memoryMb: 412.5,
    title: 'antigravity-pocket - Visual Studio Code',
  },
  {
    pid: 11204,
    name: 'chrome',
    cpuSec: 42.1,
    memoryMb: 685.2,
    title: 'Antigravity Docs - Google Chrome',
  },
  {
    pid: 12088,
    name: 'WindowsTerminal',
    cpuSec: 3.2,
    memoryMb: 94.8,
    title: 'PowerShell',
  },
  {
    pid: 408,
    name: 'svchost',
    cpuSec: 12.1,
    memoryMb: 84.0,
    title: '',
  },
  {
    pid: 412,
    name: 'explorer',
    cpuSec: 15.4,
    memoryMb: 142.3,
    title: 'Program Manager',
  },
  {
    pid: 9012,
    name: 'node',
    cpuSec: 1.9,
    memoryMb: 68.4,
    title: '',
  },
];

function createHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function normalizeProcessName(name) {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.exe$/, '');
}

function parsePositiveInt(value, fieldName) {
  let num = NaN;
  if (typeof value === 'number') {
    num = value;
  } else if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    num = Number(value.trim());
  }
  if (!Number.isInteger(num) || num <= 0 || num > 0x7fffffff) {
    throw createHttpError(400, `${fieldName} must be a positive integer`);
  }
  return num;
}

async function runPowerShell(script, { maxBuffer = 4 * 1024 * 1024 } = {}) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const { stdout, stderr } = await execFileAsync(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded],
    {
      shell: false,
      timeout: PS_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer,
      encoding: 'utf8',
    },
  );
  return { stdout: stdout || '', stderr: stderr || '' };
}

function resolveAppCandidates(appId) {
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  const progFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const progFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

  switch (appId) {
    case 'notepad':
      return [{ command: 'notepad.exe', args: [] }];
    case 'calc':
      return [{ command: 'calc.exe', args: [] }];
    case 'explorer':
      return [{ command: 'explorer.exe', args: [] }];
    case 'taskmgr':
      return [{ command: 'taskmgr.exe', args: [] }];
    case 'terminal':
      return [
        { command: 'wt.exe', args: [] },
        { command: 'powershell.exe', args: ['-NoExit'] },
      ];
    case 'edge':
      return [
        { command: join(progFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), args: [], checkExists: true },
        { command: join(progFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), args: [], checkExists: true },
        { command: 'msedge.exe', args: [] },
      ];
    case 'chrome':
      return [
        { command: join(progFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'), args: [], checkExists: true },
        { command: join(progFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'), args: [], checkExists: true },
        { command: join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'), args: [], checkExists: true },
        { command: 'chrome.exe', args: [] },
      ];
    case 'vscode':
      return [
        { command: join(localAppData, 'Programs', 'Microsoft VS Code', 'Code.exe'), args: [], checkExists: true },
        { command: join(progFiles, 'Microsoft VS Code', 'Code.exe'), args: [], checkExists: true },
        { command: 'Code.exe', args: [] },
      ];
    case 'antigravity': {
      const agy = resolveAgyBinary();
      const candidates = [];
      if (agy && agy.toLowerCase().endsWith('.exe')) {
        candidates.push({ command: agy, args: [], checkExists: true });
      }
      candidates.push(
        { command: join(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'), args: [], checkExists: true },
        { command: join(localAppData, 'agy', 'bin', 'agy.exe'), args: [], checkExists: true },
        { command: 'Antigravity.exe', args: [] },
      );
      return candidates;
    }
    default:
      return [];
  }
}

function trySpawnDetached(command, args) {
  return new Promise((resolveSpawn, rejectSpawn) => {
    let settled = false;
    const child = spawn(command, args, {
      shell: false,
      detached: true,
      stdio: 'ignore',
    });

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      rejectSpawn(err);
    });

    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolveSpawn(child.pid ?? null);
    });
  });
}

async function lookupWindowsProcessName(pid) {
  try {
    const { stdout } = await execFileAsync(
      'tasklist',
      ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
      { shell: false, timeout: 4000, windowsHide: true, encoding: 'utf8' },
    );
    const line = String(stdout || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.startsWith('"'));
    if (!line) return null;
    const firstComma = line.indexOf('","');
    const rawName = firstComma > 0 ? line.slice(1, firstComma) : line.replace(/^"|"$/g, '');
    return normalizeProcessName(rawName);
  } catch {
    return null;
  }
}

export function createSystemControl({ mockMode = false } = {}) {
  let mockClip = 'Antigravity Pocket mock clipboard';

  async function getClipboard() {
    if (mockMode) {
      const truncated = mockClip.length > MAX_CLIPBOARD_CHARS;
      const text = truncated ? mockClip.slice(0, MAX_CLIPBOARD_CHARS) : mockClip;
      return { ok: true, text, truncated, length: text.length };
    }

    if (process.platform !== 'win32') {
      throw createHttpError(501, 'Clipboard sync is only supported on Windows');
    }

    const script = `
$txt = Get-Clipboard -Raw
if ($null -eq $txt) { $txt = '' }
$bytes = [System.Text.Encoding]::UTF8.GetBytes([string]$txt)
[Console]::Out.Write([Convert]::ToBase64String($bytes))
`;
    const { stdout } = await runPowerShell(script, { maxBuffer: 4 * 1024 * 1024 });
    const b64 = stdout.trim();
    const rawText = b64 ? Buffer.from(b64, 'base64').toString('utf8') : '';
    const truncated = rawText.length > MAX_CLIPBOARD_CHARS;
    const text = truncated ? rawText.slice(0, MAX_CLIPBOARD_CHARS) : rawText;
    return {
      ok: true,
      text,
      truncated,
      length: text.length,
    };
  }

  async function setClipboard(text) {
    if (typeof text !== 'string') {
      throw createHttpError(400, 'Clipboard text must be a string');
    }
    if (text.length > MAX_CLIPBOARD_CHARS) {
      throw createHttpError(400, `Clipboard text exceeds ${MAX_CLIPBOARD_CHARS} character limit`);
    }

    if (mockMode) {
      mockClip = text;
      return { ok: true, length: text.length };
    }

    if (process.platform !== 'win32') {
      throw createHttpError(501, 'Clipboard sync is only supported on Windows');
    }

    if (text.length === 0) {
      await runPowerShell(`
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Clipboard]::Clear()
`);
      return { ok: true, length: 0 };
    }

    const b64 = Buffer.from(text, 'utf16le').toString('base64');
    const script = `[System.Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${b64}')) | Set-Clipboard`;
    await runPowerShell(script);
    return { ok: true, length: text.length };
  }

  async function listProcesses() {
    if (mockMode) {
      return {
        ok: true,
        simulated: true,
        windows: MOCK_WINDOWS.map((w) => ({ ...w })),
        processes: MOCK_PROCESSES.map((p) => ({ ...p })),
      };
    }

    if (process.platform !== 'win32') {
      throw createHttpError(501, 'Process manager is only supported on Windows');
    }

    const script = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class AgpWinEnum {
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
}
"@
$all = Get-Process
$windows = @()
foreach ($p in $all) {
  if ($p.MainWindowHandle -ne [IntPtr]::Zero -and -not [string]::IsNullOrWhiteSpace($p.MainWindowTitle)) {
    if ([AgpWinEnum]::IsWindowVisible($p.MainWindowHandle)) {
      $windows += [PSCustomObject]@{
        pid = [int]$p.Id
        hwnd = [int64]$p.MainWindowHandle.ToInt64()
        name = [string]$p.ProcessName
        title = [string]$p.MainWindowTitle
        isMinimized = [bool][AgpWinEnum]::IsIconic($p.MainWindowHandle)
      }
    }
  }
}
$topProcs = $all | Sort-Object WorkingSet64 -Descending | Select-Object -First 30
$processes = @()
foreach ($p in $topProcs) {
  $cpuVal = 0.0
  try {
    if ($null -ne $p.CPU) { $cpuVal = [Math]::Round([double]$p.CPU, 1) }
  } catch { $cpuVal = 0.0 }
  $winTitle = ''
  if ($null -ne $p.MainWindowTitle) { $winTitle = [string]$p.MainWindowTitle }
  $processes += [PSCustomObject]@{
    pid = [int]$p.Id
    name = [string]$p.ProcessName
    cpuSec = $cpuVal
    memoryMb = [Math]::Round([double]($p.WorkingSet64 / 1MB), 1)
    title = $winTitle
  }
}
$json = [PSCustomObject]@{
  windows = @($windows)
  processes = @($processes)
} | ConvertTo-Json -Compress -Depth 3
$bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
[Console]::Out.Write([Convert]::ToBase64String($bytes))
`;
    const { stdout } = await runPowerShell(script, { maxBuffer: 4 * 1024 * 1024 });
    const rawJson = Buffer.from(stdout.trim(), 'base64').toString('utf8');
    const parsed = JSON.parse(rawJson);
    const windows = Array.isArray(parsed?.windows)
      ? parsed.windows
      : parsed?.windows
        ? [parsed.windows]
        : [];
    const processes = Array.isArray(parsed?.processes)
      ? parsed.processes
      : parsed?.processes
        ? [parsed.processes]
        : [];
    return { ok: true, windows, processes };
  }

  async function focusWindow({ pid, hwnd } = {}) {
    const hasPid = pid !== undefined && pid !== null && pid !== '';
    const hasHwnd = hwnd !== undefined && hwnd !== null && hwnd !== '';
    if (!hasPid && !hasHwnd) {
      throw createHttpError(400, 'pid or hwnd is required');
    }

    const validPid = hasPid ? parsePositiveInt(pid, 'pid') : null;
    const validHwnd = hasHwnd ? parsePositiveInt(hwnd, 'hwnd') : null;

    if (mockMode) {
      return { ok: true, focused: true };
    }

    if (process.platform !== 'win32') {
      throw createHttpError(501, 'Window focus is only supported on Windows');
    }

    const script = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class AgpWinFocus {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
}
"@
$target = [IntPtr]::Zero
${validHwnd !== null ? `$target = [IntPtr][int64]${validHwnd}` : ''}
if ($target -eq [IntPtr]::Zero -and ${validPid !== null ? '1' : '0'} -eq 1) {
  $proc = Get-Process -Id ${validPid ?? 0} -ErrorAction SilentlyContinue
  if ($proc) { $target = $proc.MainWindowHandle }
}
$focused = $false
if ($target -ne [IntPtr]::Zero -and [AgpWinFocus]::IsWindow($target)) {
  if ([AgpWinFocus]::IsIconic($target)) {
    [AgpWinFocus]::ShowWindow($target, 9) | Out-Null
  }
  $focused = [bool][AgpWinFocus]::SetForegroundWindow($target)
}
[Console]::Out.Write(([PSCustomObject]@{ focused = $focused } | ConvertTo-Json -Compress))
`;
    const { stdout } = await runPowerShell(script);
    const parsed = JSON.parse(stdout.trim());
    return { ok: true, focused: Boolean(parsed?.focused) };
  }

  async function killProcess(pidInput, opts = {}) {
    let rawPid = pidInput;
    let hintedName = opts?.name || opts?.processName || '';
    if (pidInput && typeof pidInput === 'object') {
      rawPid = pidInput.pid;
      hintedName = pidInput.name || pidInput.processName || hintedName;
    }

    const pid = parsePositiveInt(rawPid, 'pid');

    if (pid <= 4 || pid === process.pid || (process.ppid && pid === process.ppid)) {
      throw createHttpError(403, `Refusing to terminate protected PID ${pid}`);
    }

    const normalizedHint = normalizeProcessName(hintedName);
    if (normalizedHint && CRITICAL_PROCESS_NAMES.has(normalizedHint)) {
      throw createHttpError(403, `Refusing to terminate critical OS process "${normalizedHint}"`);
    }

    if (mockMode) {
      const mockProc = MOCK_PROCESSES.find((p) => p.pid === pid);
      if (mockProc && CRITICAL_PROCESS_NAMES.has(normalizeProcessName(mockProc.name))) {
        throw createHttpError(403, `Refusing to terminate critical OS process "${mockProc.name}"`);
      }
      return { ok: true, pid };
    }

    if (process.platform !== 'win32') {
      throw createHttpError(501, 'Process termination is only supported on Windows');
    }

    const procName = await lookupWindowsProcessName(pid);
    if (procName && CRITICAL_PROCESS_NAMES.has(procName)) {
      throw createHttpError(403, `Refusing to terminate critical OS process "${procName}"`);
    }

    try {
      await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        shell: false,
        timeout: 6000,
        windowsHide: true,
        encoding: 'utf8',
      });
    } catch (err) {
      const detail = String(err?.stderr || err?.stdout || err?.message || 'taskkill failed').trim();
      throw createHttpError(400, detail);
    }

    return { ok: true, pid };
  }

  async function launchApp(appId) {
    if (typeof appId !== 'string') {
      throw createHttpError(400, 'appId must be a string');
    }
    const cleanId = appId.trim().toLowerCase();
    if (!ALLOWED_APP_IDS.has(cleanId)) {
      throw createHttpError(400, `Unsupported appId "${appId}"`);
    }

    if (mockMode) {
      return { ok: true, appId: cleanId, launched: true };
    }

    if (process.platform !== 'win32') {
      throw createHttpError(501, 'App launcher is only supported on Windows');
    }

    const candidates = resolveAppCandidates(cleanId);
    let lastError = null;
    for (const candidate of candidates) {
      if (candidate.checkExists && !existsSync(candidate.command)) {
        continue;
      }
      try {
        await trySpawnDetached(candidate.command, candidate.args);
        return { ok: true, appId: cleanId, launched: true };
      } catch (err) {
        lastError = err;
      }
    }

    throw createHttpError(500, lastError?.message || `Failed to launch "${cleanId}"`);
  }

  return {
    getClipboard,
    setClipboard,
    listProcesses,
    focusWindow,
    killProcess,
    launchApp,
  };
}
