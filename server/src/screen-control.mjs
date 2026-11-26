import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PS_TIMEOUT_MS = 8000;
const ALLOWED_ACTIONS = new Set([
  'click',
  'right_click',
  'double_click',
  'scroll',
  'move',
  'drag',
  'type',
  'key',
]);

const KEY_SENDKEYS_MAP = {
  Enter: '{ENTER}',
  Escape: '{ESC}',
  Backspace: '{BACKSPACE}',
  Tab: '{TAB}',
  Up: '{UP}',
  Down: '{DOWN}',
  Left: '{LEFT}',
  Right: '{RIGHT}',
  'Ctrl+C': '^c',
  'Ctrl+V': '^v',
  'Ctrl+A': '^a',
  'Ctrl+S': '^s',
  'Ctrl+Z': '^z',
  'Alt+Tab': '%{TAB}',
  'Alt+F4': '%{F4}',
  F5: '{F5}',
};

const WIN32_KEY_SEQUENCES = {
  Win: [0x5b],
  'Win+D': [0x5b, 0x44],
  'Win+E': [0x5b, 0x45],
  'Ctrl+Shift+Esc': [0x11, 0x10, 0x1b],
};

// Minimal valid 1x1 white JPEG for mockMode captureFrame responses.
const MOCK_TINY_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  'base64',
);

// Enable Per-Monitor V2 DPI awareness before loading System.Windows.Forms so screen
// bounds, CopyFromScreen, and SetCursorPos use true physical pixels on scaled displays.
const DPI_AWARENESS_PREAMBLE = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class AgpDpiAwareness {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr value);
}
"@
$dpiOk = $false
try { $dpiOk = ([AgpDpiAwareness]::SetProcessDpiAwarenessContext([IntPtr](-4)) -ne [IntPtr]::Zero) } catch {}
if (-not $dpiOk) { try { [AgpDpiAwareness]::SetProcessDPIAware() | Out-Null } catch {} }
`;

function createHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function clamp(val, min, max, fallback) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function escapeSendKeysText(text) {
  return String(text).replace(/[+^%~(){}[\]]/g, '{$&}');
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

export function createScreenControl({ mockMode = false } = {}) {
  async function getInfo() {
    if (mockMode) {
      return {
        available: true,
        simulated: true,
        width: 1920,
        height: 1080,
        monitors: [{ index: 0, width: 1920, height: 1080, primary: true }],
      };
    }

    if (process.platform !== 'win32') {
      return {
        available: false,
        width: 0,
        height: 0,
        monitors: [],
      };
    }

    const script = `
${DPI_AWARENESS_PREAMBLE}
Add-Type -AssemblyName System.Windows.Forms
$screens = [System.Windows.Forms.Screen]::AllScreens
$primary = [System.Windows.Forms.Screen]::PrimaryScreen
$monitors = @()
for ($i = 0; $i -lt $screens.Length; $i++) {
  $s = $screens[$i]
  $monitors += [PSCustomObject]@{
    index = $i
    width = $s.Bounds.Width
    height = $s.Bounds.Height
    primary = [bool]$s.Primary
  }
}
[PSCustomObject]@{
  available = $true
  width = $primary.Bounds.Width
  height = $primary.Bounds.Height
  monitors = $monitors
} | ConvertTo-Json -Compress -Depth 3
`;
    const { stdout } = await runPowerShell(script);
    const parsed = JSON.parse(stdout.trim());
    const monitors = Array.isArray(parsed.monitors) ? parsed.monitors : [parsed.monitors].filter(Boolean);
    return {
      available: Boolean(parsed.available),
      width: Number(parsed.width) || 0,
      height: Number(parsed.height) || 0,
      monitors,
    };
  }

  async function captureFrame({ quality = 55, scale = 0.6, monitor = 0 } = {}) {
    const clampedQuality = Math.round(clamp(quality, 20, 90, 55));
    const clampedScale = clamp(scale, 0.25, 1.0, 0.6);
    const requestedMonitor = Math.max(0, Math.floor(Number.isFinite(Number(monitor)) ? Number(monitor) : 0));

    if (mockMode) {
      return {
        buffer: Buffer.from(MOCK_TINY_JPEG),
        mimeType: 'image/jpeg',
        width: 1,
        height: 1,
        monitor: 0,
      };
    }

    if (process.platform !== 'win32') {
      throw createHttpError(501, 'Screen capture is only supported on Windows');
    }

    const script = `
${DPI_AWARENESS_PREAMBLE}
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$screens = [System.Windows.Forms.Screen]::AllScreens
if ($screens.Length -eq 0) { throw "No screens available" }
$mon = [Math]::Min($screens.Length - 1, [Math]::Max(0, ${requestedMonitor}))
$bounds = $screens[$mon].Bounds
$srcW = $bounds.Width
$srcH = $bounds.Height
$dstW = [Math]::Max(1, [int][Math]::Round($srcW * ${clampedScale.toFixed(4)}))
$dstH = [Math]::Max(1, [int][Math]::Round($srcH * ${clampedScale.toFixed(4)}))

$srcBmp = New-Object System.Drawing.Bitmap($srcW, $srcH)
$srcGfx = [System.Drawing.Graphics]::FromImage($srcBmp)
$srcGfx.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)

$dstBmp = New-Object System.Drawing.Bitmap($dstW, $dstH)
$dstGfx = [System.Drawing.Graphics]::FromImage($dstBmp)
$dstGfx.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBilinear
$dstGfx.DrawImage($srcBmp, 0, 0, $dstW, $dstH)

$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
$encParams = New-Object System.Drawing.Imaging.EncoderParameters(1)
$encParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]${clampedQuality})

$ms = New-Object System.IO.MemoryStream
$dstBmp.Save($ms, $codec, $encParams)
$b64 = [Convert]::ToBase64String($ms.ToArray())

$ms.Dispose()
$dstGfx.Dispose()
$dstBmp.Dispose()
$srcGfx.Dispose()
$srcBmp.Dispose()

[Console]::Out.Write("$dstW|$dstH|$b64")
`;

    const { stdout } = await runPowerShell(script, { maxBuffer: 16 * 1024 * 1024 });
    const parts = stdout.trim().split('|');
    if (parts.length !== 3) {
      throw createHttpError(500, 'Unexpected screen capture output format');
    }
    const width = Number.parseInt(parts[0], 10);
    const height = Number.parseInt(parts[1], 10);
    const buffer = Buffer.from(parts[2], 'base64');

    return {
      buffer,
      mimeType: 'image/jpeg',
      width,
      height,
    };
  }

  async function sendInput({ action, nx, ny, fromNx, fromNy, toNx, toNy, monitor = 0, deltaY, text, key } = {}) {
    if (typeof action !== 'string' || !ALLOWED_ACTIONS.has(action)) {
      throw createHttpError(400, `Unsupported action "${action}"`);
    }

    const requestedMonitor = Math.max(0, Math.floor(Number.isFinite(Number(monitor)) ? Number(monitor) : 0));
    const clampedNx = clamp(nx, 0, 1, 0.5);
    const clampedNy = clamp(ny, 0, 1, 0.5);
    const clampedFromNx = clamp(fromNx, 0, 1, 0.5);
    const clampedFromNy = clamp(fromNy, 0, 1, 0.5);
    const clampedToNx = clamp(toNx, 0, 1, 0.5);
    const clampedToNy = clamp(toNy, 0, 1, 0.5);

    if (action === 'type') {
      if (typeof text !== 'string' || text.length === 0 || text.length > 2000) {
        throw createHttpError(400, 'Text must be a non-empty string up to 2000 characters');
      }
    }

    if (action === 'key') {
      if (
        typeof key !== 'string' ||
        (!Object.hasOwn(WIN32_KEY_SEQUENCES, key) && !Object.hasOwn(KEY_SENDKEYS_MAP, key))
      ) {
        throw createHttpError(400, `Unsupported key "${key}"`);
      }
    }

    if (mockMode) {
      return { ok: true, simulated: true, action };
    }

    if (process.platform !== 'win32') {
      throw createHttpError(501, 'Screen control is only supported on Windows');
    }

    let script = '';

    const buildMouseBoundsPreamble = (monIdx) => `
${DPI_AWARENESS_PREAMBLE}
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class AgpUser32 {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, UIntPtr dwExtraInfo);
}
"@
$screens = [System.Windows.Forms.Screen]::AllScreens
if ($screens.Length -eq 0) { throw "No screens available" }
$mon = [Math]::Min($screens.Length - 1, [Math]::Max(0, ${monIdx}))
$bounds = $screens[$mon].Bounds
`;

    if (action === 'drag') {
      script = `${buildMouseBoundsPreamble(requestedMonitor)}
$x1 = $bounds.X + [int][Math]::Round(${clampedFromNx.toFixed(6)} * [Math]::Max(0, $bounds.Width - 1))
$y1 = $bounds.Y + [int][Math]::Round(${clampedFromNy.toFixed(6)} * [Math]::Max(0, $bounds.Height - 1))
$x2 = $bounds.X + [int][Math]::Round(${clampedToNx.toFixed(6)} * [Math]::Max(0, $bounds.Width - 1))
$y2 = $bounds.Y + [int][Math]::Round(${clampedToNy.toFixed(6)} * [Math]::Max(0, $bounds.Height - 1))
[AgpUser32]::SetCursorPos($x1, $y1) | Out-Null
Start-Sleep -Milliseconds 15
[AgpUser32]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
for ($i = 1; $i -le 8; $i++) {
  $sx = $x1 + [int][Math]::Round((($x2 - $x1) * $i) / 8.0)
  $sy = $y1 + [int][Math]::Round((($y2 - $y1) * $i) / 8.0)
  [AgpUser32]::SetCursorPos($sx, $sy) | Out-Null
  Start-Sleep -Milliseconds 15
}
[AgpUser32]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
`;
    } else if (action === 'move' || action === 'click' || action === 'right_click' || action === 'double_click' || action === 'scroll') {
      const wheelDelta = Math.round(clamp(deltaY, -2400, 2400, -120));
      let mouseBlock = '';
      if (action === 'click') {
        mouseBlock = '[AgpUser32]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero); [AgpUser32]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)';
      } else if (action === 'right_click') {
        mouseBlock = '[AgpUser32]::mouse_event(0x0008, 0, 0, 0, [UIntPtr]::Zero); [AgpUser32]::mouse_event(0x0010, 0, 0, 0, [UIntPtr]::Zero)';
      } else if (action === 'double_click') {
        mouseBlock = '[AgpUser32]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero); [AgpUser32]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 40; [AgpUser32]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero); [AgpUser32]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)';
      } else if (action === 'scroll') {
        mouseBlock = `[AgpUser32]::mouse_event(0x0800, 0, 0, ${wheelDelta}, [UIntPtr]::Zero)`;
      }

      script = `${buildMouseBoundsPreamble(requestedMonitor)}
$x = $bounds.X + [int][Math]::Round(${clampedNx.toFixed(6)} * [Math]::Max(0, $bounds.Width - 1))
$y = $bounds.Y + [int][Math]::Round(${clampedNy.toFixed(6)} * [Math]::Max(0, $bounds.Height - 1))
[AgpUser32]::SetCursorPos($x, $y) | Out-Null
Start-Sleep -Milliseconds 15
${mouseBlock}
`;
    } else if (action === 'type') {
      const escaped = escapeSendKeysText(text);
      const b64 = Buffer.from(escaped, 'utf8').toString('base64');
      script = `
Add-Type -AssemblyName System.Windows.Forms
$txt = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'))
[System.Windows.Forms.SendKeys]::SendWait($txt)
`;
    } else if (action === 'key') {
      if (Object.hasOwn(WIN32_KEY_SEQUENCES, key)) {
        const vkCodes = WIN32_KEY_SEQUENCES[key];
        const pressLines = vkCodes
          .map((vk) => `[AgpKey32]::keybd_event(0x${vk.toString(16)}, 0, 0, [UIntPtr]::Zero)`)
          .join('\n');
        const releaseLines = vkCodes
          .slice()
          .reverse()
          .map((vk) => `[AgpKey32]::keybd_event(0x${vk.toString(16)}, 0, 2, [UIntPtr]::Zero)`)
          .join('\n');
        script = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class AgpKey32 {
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
}
"@
${pressLines}
Start-Sleep -Milliseconds 20
${releaseLines}
`;
      } else {
        const mapped = KEY_SENDKEYS_MAP[key];
        const b64 = Buffer.from(mapped, 'utf8').toString('base64');
        script = `
Add-Type -AssemblyName System.Windows.Forms
$seq = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'))
[System.Windows.Forms.SendKeys]::SendWait($seq)
`;
      }
    }

    await runPowerShell(script);
    return { ok: true, action };
  }

  return {
    getInfo,
    captureFrame,
    sendInput,
  };
}
