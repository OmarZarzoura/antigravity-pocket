# Antigravity Pocket — Size: L Implementation Plan

## Architecture Overview
**Antigravity Pocket** provides remote control of the official Antigravity CLI (`agy`) running on this Windows laptop from an Android phone over a Cloudflare Tunnel (`cloudflared`), secured by QR pairing secret (`pairingSecret`), 6-digit PIN, and JWT authentication.

- **Laptop Host (`server/`)**: Node.js ESM service exposing:
  - **Bridge API & WebSocket (`127.0.0.1:4789`, tunneled via `cloudflared`)**: REST + authenticated WebSocket streaming of `agy` NDJSON output, workspace discovery, session management, abort (`taskkill /T /F`), and read-only SENTRY status.
  - **Local-Only Admin UI (`127.0.0.1:4790`, never tunneled)**: Companion dashboard with scannable QR code (`agp://...`), PIN display/rotation, secret rotation (revokes all devices), workspace root allowlist, tunnel status/restart, and `agy` / SENTRY telemetry.
- **Android Client (`mobile/`)**: React + Vite + Capacitor 7 Android APK (`dev.antigravity.pocket`) featuring QR code pairing (camera + photo + paste), PIN login, workspace/session drawer, SENTRY card, live markdown + thinking + tool-call streaming, and Stop/abort control.

---

## Shared Contracts
- **Bridge REST (`127.0.0.1:4789`)**: `GET /api/health`, `POST /api/auth/login`, `GET /api/status`, `GET /api/workspaces`, `GET /api/sessions`, `POST /api/sessions`, `GET /api/sessions/:id`, `DELETE /api/sessions/:id`, `POST /api/sessions/:id/prompt`, `POST /api/sessions/:id/stop`, `GET /api/sentry/status`.
- **Bridge WS (`wss://<tunnel>/ws`)**: First-frame `{ type: "auth", token }` within 5s -> `auth_ok` / `auth_error` (4001); `subscribe` / `unsubscribe` / `ping` -> `pong` / `session_updated` / `event` (`StreamEvent`).
- **Pairing Payload**: `agp://<base64url(JSON)>` or JSON with `{ url, secret }` (PIN never included in QR).
- **Local Admin (`127.0.0.1:4790`)**: `GET /`, `GET /admin/api/state`, `POST /admin/api/pin`, `POST /admin/api/rotate-secret`, `POST /admin/api/roots`, `POST /admin/api/tunnel/restart`.

---

## Phases & Pieces

### Phase 1: Environment Setup & `PLAN.md` (Coordinator)
- **Goal**: Prepare `agy` CLI (verify real flags into `server/AGY_CLI_FLAGS.txt`), JDK 21, and Android SDK (`platform-tools`, `platforms;android-35`, `build-tools;35.0.0`).
- **Done when**: `agy --version`, `agy --help`, Java 21, and Android SDK `android.jar` are verified.

### Phase 2A: Laptop Bridge Backend (`builder`, `Model: "pro"`)
- **Goal**: Build Node.js ESM backend + local Admin UI + automated test suite.
- **May touch**: `server/**`
- **Must not touch**: `mobile/**`, root files outside `server/`
- **Done when**: All endpoints, WS auth/streaming, Windows `taskkill`, `cloudflared` tunnel runner, `AGY_MOCK=1`, SENTRY adapter, and `server/test/server.test.mjs` pass.
- **Test command**: `npm.cmd --prefix server install && npm.cmd --prefix server test`

### Phase 2B: Android Capacitor Frontend (`builder`, `Model: "flash"`)
- **Goal**: Build mobile-first React + Vite + Capacitor 7 UI matching the Shared Contract.
- **May touch**: `mobile/**` (no `mobile/android/` or Gradle)
- **Must not touch**: `server/**`, root files outside `mobile/`
- **Done when**: Pairing (camera QR + paste + manual + PIN), workspace/session drawer, SENTRY card, safe MarkdownView, ToolCard, and live WS streaming build cleanly.
- **Test command**: `npm.cmd --prefix mobile install && npm.cmd --prefix mobile run build`

### Phase 3: Integration, Live Tunnel Smoke Test & APK Compilation (Coordinator)
- **Goal**: Add root `package.json`, `start-host.bat`, `README.md`; run server tests; verify live `cloudflared` tunnel & local admin UI; generate `mobile/android`, patch manifest/camera permissions, and compile `dist/antigravity-pocket-debug.apk`.
- **Done when**: Server tests pass, live tunnel `/api/health` returns 200, and `dist/antigravity-pocket-debug.apk` exists.

### Phase 4: Security & Integration Review (`reviewer`, `Model: "flash"`)
- **Goal**: Audit auth, path traversal, shell safety, admin isolation, contract parity, and build artifacts.
- **Done when**: `reviewer` issues `PASS` (or all findings are resolved and re-verified).
