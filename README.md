# Antigravity Pocket

Control Google Antigravity (`agy`) on your Windows laptop remotely from your Android phone over a secure Cloudflare Tunnel (`cloudflared`), paired with a QR secret, 6-digit PIN, and JWT session auth.

## Architecture

- **Laptop Bridge (`server/`, port `4789`, tunneled via `cloudflared`)**: Express + WebSocket Master Control bridge supporting workspace discovery, `agy` CLI streaming/resume/abort, Git status/diff/stage/commit/push/discard, sandboxed file explorer/editor/upload, artifact viewer, interactive PIN-gated Pocket Terminal, signed Localhost Preview Proxy, on-demand Windows Screen Peek & Tap, Keep-Awake & Power/Panic controls, Social Hub & SENTRY Overwatch control, automated prompt Scheduler, Approval Queue, and ntfy/webhook Push Notifications.
- **Local Companion Admin UI (`127.0.0.1:4790`, local-only, never tunneled)**: Displays the live Cloudflare Tunnel URL, scannable pairing QR code (`agp://...`), copyable pairing link, 6-digit PIN, PIN/secret rotation (revoking paired phones), workspace root allowlist manager, and `agy`/SENTRY status.
- **Android App (`mobile/`, `dist/antigravity-pocket-debug.apk`)**: Capacitor 7 + React + Vite 5-tab Master Control app (`Chats`, `Chat`, `Code`, `Hub`, `Host`) with voice dictation, image/file attachments, `/` slash & `@file` autocomplete, quick macros, artifact viewer, Git/Files/Terminal/Preview, SENTRY + Social Hub + Schedules + Approvals/Alerts, live Laptop telemetry, Screen Peek & Touch control, APK self-update, and PIN-gated Panic Kill Switch.
- **24/7 Auto-Start Scripts (`scripts/install-autostart.ps1`, `scripts/uninstall-autostart.ps1`)**: Registers a Windows logon Scheduled Task (`AntigravityPocketHost`) with optional permanent tunnel credentials in `server/data/tunnel.env`.

---

## Prerequisites Checked on This Machine

- **Antigravity CLI (`agy` 1.5.12)**: Installed at `%LOCALAPPDATA%\agy\bin\agy.exe` and authenticated. (If you ever move to another machine or sign out, run `agy` once interactively in PowerShell to sign in.)
- **Node.js `v24.19.0`** & **`cloudflared`**: Installed and ready.

---

## Quickstart

### 1. Start the Laptop Host
Double-click **`start-host.bat`** (or run `npm.cmd run start:host` from this folder).

This launches:
- Bridge API/WS on `127.0.0.1:4789`
- Local Companion Admin UI at `http://127.0.0.1:4790` (opens automatically in your browser)
- A live Cloudflare Quick Tunnel (`https://*.trycloudflare.com`)

> Keep your laptop awake and plugged in while away (Windows Power settings -> Plugged in -> Sleep: **Never**).

### 2. Install the Android App
Transfer `dist/antigravity-pocket-debug.apk` to your Android phone (USB, Drive, Nearby Share, etc.) or install via ADB:

```powershell
adb install -r dist\antigravity-pocket-debug.apk
```

### 3. Pair & Run Tasks from Your Phone
1. Open **Antigravity Pocket** on your Android phone.
2. Tap **Scan QR Code** (or copy/paste the `agp://...` pairing string from `http://127.0.0.1:4790`).
3. Enter the **6-digit PIN** shown in your laptop's Admin UI or terminal banner and tap **Connect to Laptop**.
4. Open the sidebar drawer to pick an allowed workspace folder, create a session, and prompt Antigravity remotely.

---

## Security Notes

- **Two-factor pairing**: The QR code (`agp://...`) contains only the tunnel URL and `pairingSecret` — the 6-digit PIN is never embedded in the QR payload.
- **Rate limiting**: 5 failed PIN/secret attempts from an IP lock out logins for 15 minutes (`HTTP 429`).
- **Instant revocation**: Click **Rotate Secret** in `http://127.0.0.1:4790` to immediately invalidate all paired phone JWTs and WebSocket sessions.
- **Workspace containment**: Sessions can only target real directories inside your configured **Allowed Roots** (symlinks/junctions and `..` traversal outside allowed roots are rejected with `HTTP 403`).
- **Local-only Admin UI**: Port `4790` binds strictly to `127.0.0.1` and is never exposed through `cloudflared`.

---

## Optional: Permanent Named Cloudflare Tunnel

Quick tunnels generate a new `*.trycloudflare.com` URL each time `start-host.bat` restarts. To keep one permanent URL across restarts, configure a Cloudflare Tunnel token in your environment before starting the host:

```powershell
$env:CLOUDFLARED_TUNNEL_TOKEN = "<your-tunnel-token>"
$env:CLOUDFLARED_PUBLIC_URL = "https://agy.yourdomain.com"
node server/src/index.mjs
```

---

## Useful Commands

```powershell
# Run server automated test suite (mock agy + no tunnel)
npm.cmd --prefix server test

# Build mobile web assets
npm.cmd --prefix mobile run build

# Rebuild Android debug APK (requires JDK 21 + Android SDK)
npm.cmd run build:apk
```
