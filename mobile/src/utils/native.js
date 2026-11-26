import { Capacitor, registerPlugin } from '@capacitor/core';

const PocketNative = registerPlugin('PocketNative');

/**
 * Returns true when running inside the Capacitor Android native shell.
 */
export function isNativeAndroid() {
  try {
    return Boolean(Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android');
  } catch {
    return false;
  }
}

/**
 * Opens an external http(s) URL in the system browser on Android or a new tab on web.
 */
export async function openExternalUrl(url) {
  const target = typeof url === 'string' ? url.trim() : '';
  if (!/^https?:\/\//i.test(target)) {
    throw new Error('Only http(s) URLs are supported');
  }

  if (isNativeAndroid()) {
    return PocketNative.openExternalUrl({ url: target });
  }

  window.open(target, '_blank', 'noopener,noreferrer');
  return { ok: true };
}

function triggerWebBlobDownload(blob, filename) {
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename || 'download.bin';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

async function runWebDownloadFallback({ url, token, filename, fallbackBlobFn }) {
  if (typeof fallbackBlobFn === 'function') {
    const result = await fallbackBlobFn({ url, token, filename });
    if (typeof Blob !== 'undefined' && result instanceof Blob) {
      triggerWebBlobDownload(result, filename);
      return { ok: true, filename, bytes: result.size };
    }
    return result && typeof result === 'object' ? result : { ok: true, filename };
  }

  if (!url) {
    throw new Error('Download URL is required');
  }

  const headers = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const response = await fetch(url, { headers });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  const blob = await response.blob();
  triggerWebBlobDownload(blob, filename);
  return { ok: true, filename, bytes: blob.size };
}

/**
 * Downloads a file natively on Android (with optional MediaStore save + Share sheet)
 * or triggers a browser download on web.
 */
export async function nativeDownloadFile({
  url,
  token,
  filename = 'download.bin',
  mimeType = 'application/octet-stream',
  share = true,
  fallbackBlobFn,
} = {}) {
  if (isNativeAndroid()) {
    return PocketNative.downloadFile({ url, token, filename, mimeType, share });
  }
  return runWebDownloadFallback({ url, token, filename, fallbackBlobFn });
}

/**
 * Downloads an APK and opens the Android package installer natively,
 * or triggers a browser download on web.
 */
export async function nativeDownloadAndInstallApk({
  url,
  token,
  filename = 'antigravity-pocket-debug.apk',
  fallbackBlobFn,
} = {}) {
  if (isNativeAndroid()) {
    return PocketNative.downloadAndInstallApk({ url, token, filename });
  }
  return runWebDownloadFallback({ url, token, filename, fallbackBlobFn });
}

/**
 * Starts native Android speech recognition and returns `{ ok, text }` or `{ ok: false, canceled|unsupported }`.
 */
export async function nativeVoiceInput({ prompt, language } = {}) {
  if (!isNativeAndroid()) {
    return { ok: false, unsupported: true };
  }
  try {
    return await PocketNative.startVoiceInput({ prompt, language });
  } catch (err) {
    return { ok: false, error: err?.message || 'Voice input failed' };
  }
}

/**
 * Posts a local Android notification safely; no-ops cleanly on web or if permission is missing.
 */
export async function nativeShowNotification({ id, title, body, tab } = {}) {
  if (!isNativeAndroid()) {
    return { ok: false, unsupported: true };
  }
  try {
    const payload = { title, body, tab };
    if (Number.isInteger(id)) {
      payload.id = id;
    }
    return await PocketNative.showNotification(payload);
  } catch (err) {
    return { ok: false, error: err?.message || 'Notification failed' };
  }
}

/**
 * Copies text to the system clipboard with an execCommand fallback; never throws.
 */
export async function copyToClipboard(text) {
  const value = text == null ? '' : String(text);

  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // Fall back to hidden textarea + execCommand
  }

  try {
    if (typeof document === 'undefined' || !document.body) {
      return false;
    }
    const textarea = document.createElement('textarea');
    textarea.value = value;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.left = '-9999px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, value.length);
    const copied = Boolean(document.execCommand('copy'));
    document.body.removeChild(textarea);
    return copied;
  } catch {
    return false;
  }
}
