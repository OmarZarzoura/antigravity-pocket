export class ApiError extends Error {
  constructor(message, { status = 0, retryAfterSec = null, data = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.retryAfterSec = retryAfterSec;
    this.data = data;
  }
}

export function normalizeServerUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  return rawUrl.trim().replace(/\/+$/, '');
}

function decodeBase64Url(input) {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + '='.repeat(padLen);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

/**
 * Parses `agp://<base64url(JSON)>` or raw JSON `{ url, secret }`.
 * Normalizes trailing slashes on `url`.
 */
export function parsePairingPayload(raw) {
  if (typeof raw !== 'string') {
    throw new Error('Pairing payload must be a string.');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Pairing payload is empty.');
  }

  let jsonText = trimmed;
  if (trimmed.toLowerCase().startsWith('agp://')) {
    const encoded = trimmed.slice(6).trim();
    if (!encoded) {
      throw new Error('Missing encoded data after agp://.');
    }
    try {
      jsonText = decodeBase64Url(encoded);
    } catch {
      throw new Error('Invalid base64url encoding in agp:// pairing code.');
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error('Pairing payload is not valid JSON.');
  }

  const url = normalizeServerUrl(parsed?.url || '');
  const secret = typeof parsed?.secret === 'string' ? parsed.secret.trim() : '';

  if (!url || !/^https?:\/\/.+/i.test(url)) {
    throw new Error('Pairing payload is missing a valid http(s) URL.');
  }
  if (!secret) {
    throw new Error('Pairing payload is missing the pairing secret.');
  }

  return { url, secret };
}

export function createApiClient({ serverUrl, token = '', onUnauthorized } = {}) {
  const baseUrl = normalizeServerUrl(serverUrl);

  async function request(path, { method = 'GET', body, auth = true, headers: extraHeaders, signal } = {}) {
    if (!baseUrl) {
      throw new ApiError('Bridge server URL is not configured.', { status: 0 });
    }

    const headers = {
      Accept: 'application/json',
      ...(extraHeaders || {}),
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (auth && token) {
      headers.Authorization = `Bearer ${token}`;
    }

    let res;
    try {
      res = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal,
      });
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      throw new ApiError(
        err?.message || 'Unable to reach bridge server. Check URL and tunnel.',
        { status: 0 },
      );
    }

    const contentType = res.headers.get('content-type') || '';
    let data = null;
    if (contentType.includes('application/json')) {
      try {
        data = await res.json();
      } catch {
        data = null;
      }
    } else {
      const text = await res.text().catch(() => '');
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = { message: text };
        }
      }
    }

    if (!res.ok) {
      if (res.status === 401 && auth && typeof onUnauthorized === 'function') {
        onUnauthorized();
      }
      const retryAfterSec =
        typeof data?.retryAfterSec === 'number'
          ? data.retryAfterSec
          : res.headers.get('retry-after')
            ? Number(res.headers.get('retry-after')) || null
            : null;
      const msg =
        data?.error ||
        data?.message ||
        `Request failed (${res.status} ${res.statusText || 'Error'})`;
      throw new ApiError(msg, {
        status: res.status,
        retryAfterSec,
        data,
      });
    }

    return data;
  }

  async function requestBlob(path, { signal } = {}) {
    if (!baseUrl) {
      throw new ApiError('Bridge server URL is not configured.', { status: 0 });
    }
    const headers = {};
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    let res;
    try {
      res = await fetch(`${baseUrl}${path}`, { headers, signal });
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      throw new ApiError(err?.message || 'Unable to reach bridge server.', { status: 0 });
    }
    if (!res.ok) {
      if (res.status === 401 && typeof onUnauthorized === 'function') {
        onUnauthorized();
      }
      const text = await res.text().catch(() => '');
      let msg = `Request failed (${res.status})`;
      try {
        const parsed = JSON.parse(text);
        if (parsed?.error) msg = parsed.error;
      } catch {
        if (text) msg = text.slice(0, 160);
      }
      throw new ApiError(msg, { status: res.status });
    }
    const blob = await res.blob();
    const disposition = res.headers.get('content-disposition') || '';
    let filename = '';
    const utf8Match = disposition.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
    const plainMatch = disposition.match(/filename\s*=\s*"?([^";]+)"?/i);
    if (utf8Match?.[1]) {
      try {
        filename = decodeURIComponent(utf8Match[1].trim());
      } catch {
        filename = utf8Match[1].trim();
      }
    } else if (plainMatch?.[1]) {
      filename = plainMatch[1].trim();
    }
    return {
      blob,
      filename,
      url: URL.createObjectURL(blob),
      width: Number(res.headers.get('x-screen-width') || 0) || null,
      height: Number(res.headers.get('x-screen-height') || 0) || null,
      contentType: res.headers.get('content-type') || blob.type || '',
    };
  }

  function pinHeaders({ pin, elevatedToken } = {}) {
    const h = {};
    if (pin) h['X-Pocket-Pin'] = String(pin);
    if (elevatedToken) h['X-Elevated-Token'] = String(elevatedToken);
    return h;
  }

  return {
    baseUrl,
    token,
    health: (signal) => request('/api/health', { auth: false, signal }),
    login: ({ pairingSecret, pin, deviceName }) =>
      request('/api/auth/login', {
        method: 'POST',
        auth: false,
        body: { pairingSecret, pin, deviceName },
      }),
    elevate: ({ pin }) =>
      request('/api/auth/elevate', {
        method: 'POST',
        body: { pin },
      }),
    status: (signal) => request('/api/status', { signal }),
    workspaces: (signal) => request('/api/workspaces', { signal }),
    searchWorkspaceFiles: (workspacePath, q = '', signal) =>
      request(
        `/api/workspaces/files?workspacePath=${encodeURIComponent(workspacePath)}&q=${encodeURIComponent(q)}`,
        { signal },
      ),
    uploadWorkspaceFile: ({ workspacePath, filename, mimeType, base64 }) =>
      request('/api/workspaces/upload', {
        method: 'POST',
        body: { workspacePath, filename, mimeType, base64 },
      }),
    listSessions: (signal) => request('/api/sessions', { signal }),
    createSession: ({ workspacePath, title, model }) =>
      request('/api/sessions', {
        method: 'POST',
        body: {
          workspacePath,
          ...(title ? { title } : {}),
          ...(model ? { model } : {}),
        },
      }),
    getSession: (id, signal) =>
      request(`/api/sessions/${encodeURIComponent(id)}`, { signal }),
    deleteSession: (id) =>
      request(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    sendPrompt: (id, { prompt, model, autoApprove }) =>
      request(`/api/sessions/${encodeURIComponent(id)}/prompt`, {
        method: 'POST',
        body: {
          prompt,
          ...(model ? { model } : {}),
          ...(typeof autoApprove === 'boolean' ? { autoApprove } : {}),
        },
      }),
    stopSession: (id) =>
      request(`/api/sessions/${encodeURIComponent(id)}/stop`, { method: 'POST' }),
    sentryStatus: (signal) => request('/api/sentry/status', { signal }),
    listChats: (includeSubagents = false, signal) =>
      request(`/api/chats?includeSubagents=${includeSubagents ? 1 : 0}`, { signal }),
    getChat: (conversationId, signal) =>
      request(`/api/chats/${encodeURIComponent(conversationId)}`, { signal }),
    attachChat: (conversationId, { workspacePath } = {}) =>
      request(`/api/chats/${encodeURIComponent(conversationId)}/attach`, {
        method: 'POST',
        body: workspacePath ? { workspacePath } : {},
      }),
    sentryControl: (signal) => request('/api/sentry/control', { signal }),
    updateSentryConfig: (patch) =>
      request('/api/sentry/config', { method: 'POST', body: patch }),
    sendSentrySteer: ({ conversationId, text, to } = {}) =>
      request('/api/sentry/steer', {
        method: 'POST',
        body: {
          ...(conversationId ? { conversationId } : {}),
          text,
          ...(to ? { to } : {}),
        },
      }),
    clearSentryNotices: ({ conversationId } = {}) =>
      request('/api/sentry/notices/clear', {
        method: 'POST',
        body: conversationId ? { conversationId } : {},
      }),
    sentryCacheAction: ({ action, query } = {}) =>
      request('/api/sentry/cache', {
        method: 'POST',
        body: {
          action,
          ...(query !== undefined ? { query } : {}),
        },
      }),
    sentryReport: (days = 7, signal) =>
      request(`/api/sentry/report?days=${encodeURIComponent(days)}`, { signal }),
    sentryRecap: (day = 'today', signal) =>
      request(`/api/sentry/recap?day=${encodeURIComponent(day)}`, { signal }),

    // --- Master Control: Host ---
    hostHealth: (signal) => request('/api/host/health', { signal }),
    hostSetAwake: (enabled) =>
      request('/api/host/awake', { method: 'POST', body: { enabled: Boolean(enabled) } }),
    hostPower: ({ action, pin, elevatedToken }) =>
      request('/api/host/power', {
        method: 'POST',
        headers: pinHeaders({ pin, elevatedToken }),
        body: { action },
      }),
    hostPanic: ({ pin, elevatedToken, rotateSecret = false }) =>
      request('/api/host/panic', {
        method: 'POST',
        headers: pinHeaders({ pin, elevatedToken }),
        body: { rotateSecret: Boolean(rotateSecret) },
      }),
    hostLogs: (lines = 80, signal) =>
      request(`/api/host/logs?lines=${encodeURIComponent(lines)}`, { signal }),
    hostSetAutostart: (enabled, pin) =>
      request('/api/host/autostart', {
        method: 'POST',
        headers: pinHeaders({ pin }),
        body: { enabled: Boolean(enabled) },
      }),
    hostGetPushConfig: (signal) => request('/api/host/push-config', { signal }),
    hostUpdatePushConfig: (patch) =>
      request('/api/host/push-config', { method: 'POST', body: patch }),
    hostApkInfo: (signal) => request('/api/host/apk', { signal }),
    downloadApkBlob: (signal) => requestBlob('/api/host/apk/download', { signal }),

    // --- Master Control: Notifications & Approvals ---
    listNotifications: (limit = 50, signal) =>
      request(`/api/notifications?limit=${encodeURIComponent(limit)}`, { signal }),
    markNotificationsRead: ({ id, all } = {}) =>
      request('/api/notifications/read', { method: 'POST', body: { id, all } }),
    testNotification: () => request('/api/notifications/test', { method: 'POST', body: {} }),
    listApprovals: (status, signal) =>
      request(
        status ? `/api/approvals?status=${encodeURIComponent(status)}` : '/api/approvals',
        { signal },
      ),
    decideApproval: (id, decision) =>
      request(`/api/approvals/${encodeURIComponent(id)}/decide`, {
        method: 'POST',
        body: { decision },
      }),

    // --- Master Control: Macros ---
    listMacros: (signal) => request('/api/macros', { signal }),
    createMacro: (macro) => request('/api/macros', { method: 'POST', body: macro }),
    deleteMacro: (id) => request(`/api/macros/${encodeURIComponent(id)}`, { method: 'DELETE' }),

    // --- Master Control: Git, Files, Artifacts ---
    gitStatus: (workspacePath, signal) =>
      request(`/api/git/status?workspacePath=${encodeURIComponent(workspacePath)}`, { signal }),
    gitDiff: (workspacePath, { file = '', staged = false } = {}, signal) =>
      request(
        `/api/git/diff?workspacePath=${encodeURIComponent(workspacePath)}&file=${encodeURIComponent(file)}&staged=${staged ? 1 : 0}`,
        { signal },
      ),
    gitStage: (workspacePath, files) =>
      request('/api/git/stage', { method: 'POST', body: { workspacePath, files } }),
    gitUnstage: (workspacePath, files) =>
      request('/api/git/unstage', { method: 'POST', body: { workspacePath, files } }),
    gitCommit: (workspacePath, { message, files }) =>
      request('/api/git/commit', { method: 'POST', body: { workspacePath, message, files } }),
    gitPush: (workspacePath, { pin, elevatedToken } = {}) =>
      request('/api/git/push', {
        method: 'POST',
        headers: pinHeaders({ pin, elevatedToken }),
        body: { workspacePath },
      }),
    gitDiscard: (workspacePath, { file, pin, elevatedToken } = {}) =>
      request('/api/git/discard', {
        method: 'POST',
        headers: pinHeaders({ pin, elevatedToken }),
        body: { workspacePath, ...(file ? { file } : {}) },
      }),
    fsList: (workspacePath, relPath = '', signal) =>
      request(
        `/api/fs/list?workspacePath=${encodeURIComponent(workspacePath)}&relPath=${encodeURIComponent(relPath)}`,
        { signal },
      ),
    fsRead: (workspacePath, relPath, signal) =>
      request(
        `/api/fs/read?workspacePath=${encodeURIComponent(workspacePath)}&relPath=${encodeURIComponent(relPath)}`,
        { signal },
      ),
    fsWrite: (workspacePath, relPath, content) =>
      request('/api/fs/write', { method: 'POST', body: { workspacePath, relPath, content } }),
    getPackageScripts: (workspacePath, signal) =>
      request(`/api/fs/scripts?workspacePath=${encodeURIComponent(workspacePath)}`, { signal }),
    downloadWorkspaceFile: async ({ workspacePath, filePath, signal } = {}) => {
      const res = await requestBlob(
        `/api/fs/download?workspacePath=${encodeURIComponent(workspacePath)}&filePath=${encodeURIComponent(filePath)}`,
        { signal },
      );
      const fallbackName = String(filePath || 'download').split(/[\\/]/).filter(Boolean).pop() || 'download';
      return {
        blob: res.blob,
        filename: res.filename || fallbackName,
        url: res.url,
        contentType: res.contentType,
      };
    },
    exportWorkspaceZip: async ({ workspacePath, mode = 'changed', subPath = '', signal } = {}) => {
      const res = await requestBlob(
        `/api/fs/export-zip?workspacePath=${encodeURIComponent(workspacePath)}&mode=${encodeURIComponent(mode)}&subPath=${encodeURIComponent(subPath)}`,
        { signal },
      );
      return {
        blob: res.blob,
        filename: res.filename || `workspace-${mode || 'export'}.zip`,
        url: res.url,
        contentType: res.contentType,
      };
    },
    listArtifacts: (conversationId, signal) =>
      request(`/api/artifacts?conversationId=${encodeURIComponent(conversationId)}`, { signal }),
    readArtifact: (conversationId, filename, signal) =>
      request(
        `/api/artifacts/${encodeURIComponent(conversationId)}/${encodeURIComponent(filename)}`,
        { signal },
      ),
    fetchArtifactBlobUrl: (conversationId, filename, signal) =>
      requestBlob(
        `/api/artifacts/${encodeURIComponent(conversationId)}/${encodeURIComponent(filename)}`,
        { signal },
      ),

    // --- Master Control: Terminal & Preview Proxy ---
    terminalExec: ({ workspacePath, command, pin, elevatedToken }) =>
      request('/api/terminal/exec', {
        method: 'POST',
        headers: pinHeaders({ pin, elevatedToken }),
        body: { workspacePath, command },
      }),
    previewPorts: (signal) => request('/api/preview/ports', { signal }),
    createPreviewSession: (port) =>
      request('/api/preview/session', { method: 'POST', body: { port: Number(port) } }),

    // --- Master Control: Screen Peek & Tap ---
    screenInfo: (signal) => request('/api/screen/info', { signal }),
    fetchScreenFrame: ({ quality = 55, scale = 0.6, monitor, signal } = {}) => {
      const monitorParam =
        monitor !== undefined && monitor !== null && monitor !== ''
          ? `&monitor=${encodeURIComponent(monitor)}`
          : '';
      return requestBlob(
        `/api/screen/frame?quality=${encodeURIComponent(quality)}&scale=${encodeURIComponent(scale)}${monitorParam}&t=${Date.now()}`,
        { signal },
      );
    },
    screenInput: ({
      action,
      nx,
      ny,
      fromNx,
      fromNy,
      toNx,
      toNy,
      deltaY,
      text,
      key,
      monitor,
      pin,
      elevatedToken,
    }) =>
      request('/api/screen/input', {
        method: 'POST',
        headers: pinHeaders({ pin, elevatedToken }),
        body: {
          action,
          nx,
          ny,
          ...(fromNx !== undefined ? { fromNx } : {}),
          ...(fromNy !== undefined ? { fromNy } : {}),
          ...(toNx !== undefined ? { toNx } : {}),
          ...(toNy !== undefined ? { toNy } : {}),
          deltaY,
          text,
          key,
          ...(monitor !== undefined && monitor !== null && monitor !== '' ? { monitor } : {}),
        },
      }),

    // --- Master Control v3: System Clipboard, Apps & Processes ---
    getClipboard: (signal) => request('/api/system/clipboard', { signal }),
    setClipboard: ({ text, elevatedToken, pin }) =>
      request('/api/system/clipboard', {
        method: 'POST',
        headers: pinHeaders({ pin, elevatedToken }),
        body: { text },
      }),
    listProcesses: (signal) => request('/api/system/processes', { signal }),
    focusWindow: ({ pid, hwnd, elevatedToken, pin }) =>
      request('/api/system/windows/focus', {
        method: 'POST',
        headers: pinHeaders({ pin, elevatedToken }),
        body: {
          ...(pid !== undefined ? { pid } : {}),
          ...(hwnd !== undefined ? { hwnd } : {}),
        },
      }),
    killProcess: ({ pid, elevatedToken, pin }) =>
      request('/api/system/processes/kill', {
        method: 'POST',
        headers: pinHeaders({ pin, elevatedToken }),
        body: { pid },
      }),
    launchApp: ({ appId, elevatedToken, pin }) =>
      request('/api/system/apps/launch', {
        method: 'POST',
        headers: pinHeaders({ pin, elevatedToken }),
        body: { appId },
      }),

    // --- Master Control: Hub (Social + Schedules) ---
    hubSocial: (signal) => request('/api/hub/social', { signal }),
    hubSocialQueue: ({ accountId, action, label }) =>
      request('/api/hub/social/queue', { method: 'POST', body: { accountId, action, label } }),
    hubListSchedules: (signal) => request('/api/hub/schedules', { signal }),
    hubCreateSchedule: (schedule) =>
      request('/api/hub/schedules', { method: 'POST', body: schedule }),
    hubUpdateSchedule: (id, patch) =>
      request(`/api/hub/schedules/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
    hubDeleteSchedule: (id) =>
      request(`/api/hub/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    hubRunSchedule: (id) =>
      request(`/api/hub/schedules/${encodeURIComponent(id)}/run`, { method: 'POST', body: {} }),
  };
}
