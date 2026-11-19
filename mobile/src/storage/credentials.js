import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';

const KEYS = {
  serverUrl: 'agp_server_url',
  pairingSecret: 'agp_pairing_secret',
  token: 'agp_auth_token',
  lastSessionId: 'agp_last_session_id',
};

function isNative() {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

async function getItem(key) {
  if (isNative()) {
    const { value } = await Preferences.get({ key });
    return value ?? null;
  }
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

async function setItem(key, value) {
  if (value === undefined || value === null || value === '') {
    return removeItem(key);
  }
  const str = String(value);
  if (isNative()) {
    await Preferences.set({ key, value: str });
    return;
  }
  try {
    window.localStorage.setItem(key, str);
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

async function removeItem(key) {
  if (isNative()) {
    await Preferences.remove({ key });
    return;
  }
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Ignore
  }
}

export async function loadCredentials() {
  const [serverUrl, pairingSecret, token, lastSessionId] = await Promise.all([
    getItem(KEYS.serverUrl),
    getItem(KEYS.pairingSecret),
    getItem(KEYS.token),
    getItem(KEYS.lastSessionId),
  ]);

  return {
    serverUrl: serverUrl || '',
    pairingSecret: pairingSecret || '',
    token: token || '',
    lastSessionId: lastSessionId || '',
  };
}

export async function saveCredentials(partial) {
  const ops = [];
  if ('serverUrl' in partial) {
    ops.push(setItem(KEYS.serverUrl, partial.serverUrl));
  }
  if ('pairingSecret' in partial) {
    ops.push(setItem(KEYS.pairingSecret, partial.pairingSecret));
  }
  if ('token' in partial) {
    ops.push(setItem(KEYS.token, partial.token));
  }
  if ('lastSessionId' in partial) {
    ops.push(setItem(KEYS.lastSessionId, partial.lastSessionId));
  }
  await Promise.all(ops);
}

export async function setLastSessionId(sessionId) {
  await setItem(KEYS.lastSessionId, sessionId || '');
}

export async function clearCredentials({ keepServer = false } = {}) {
  const ops = [removeItem(KEYS.token), removeItem(KEYS.lastSessionId)];
  if (!keepServer) {
    ops.push(removeItem(KEYS.serverUrl), removeItem(KEYS.pairingSecret));
  }
  await Promise.all(ops);
}
