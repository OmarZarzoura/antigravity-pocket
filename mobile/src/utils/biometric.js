import { registerPlugin } from '@capacitor/core';

const PocketBiometric = registerPlugin('PocketBiometric');

const BIOMETRIC_ENABLED_KEY = 'agp_biometric_enabled';
const BIOMETRIC_PIN_HELPER_KEY = 'agp_biometric_pin_helper';

let inMemoryPinHelper = '';

function safeGetStorage(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSetStorage(key, value) {
  try {
    window.localStorage.setItem(key, String(value));
  } catch {
    // Ignore storage errors (private mode / quota)
  }
}

function safeRemoveStorage(key) {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Ignore
  }
}

function encodePinHelper(pin) {
  const clean = String(pin || '').replace(/\D/g, '').slice(0, 6);
  if (!clean) return '';
  try {
    return btoa(`agp:v3:${clean.split('').reverse().join('')}`);
  } catch {
    return clean;
  }
}

function decodePinHelper(raw) {
  if (!raw) return '';
  try {
    const decoded = atob(raw);
    if (decoded.startsWith('agp:v3:')) {
      return decoded.slice(7).split('').reverse().join('');
    }
  } catch {
    // Fallback to raw digits check
  }
  return /^\d{4,6}$/.test(raw) ? raw : '';
}

/**
 * Checks whether native biometric hardware/enrollment is available via PocketBiometric.
 * Returns `{ available: false }` on web or error.
 */
export async function isBiometricAvailable() {
  try {
    const res = await PocketBiometric.isAvailable();
    return {
      ...(res && typeof res === 'object' ? res : {}),
      available: Boolean(res?.available),
    };
  } catch {
    return { available: false };
  }
}

/**
 * Prompts native biometric authentication via PocketBiometric.
 * Returns boolean indicating whether authentication succeeded.
 */
export async function authenticateBiometric({
  title = 'Biometric Unlock',
  subtitle = 'Verify your identity to unlock elevated controls',
} = {}) {
  try {
    const res = await PocketBiometric.authenticate({ title, subtitle });
    if (typeof res === 'boolean') return res;
    return Boolean(res?.authenticated ?? res?.success ?? false);
  } catch {
    return false;
  }
}

export function isBiometricEnabled() {
  return safeGetStorage(BIOMETRIC_ENABLED_KEY) === 'true';
}

export function setBiometricEnabled(enabled) {
  const flag = Boolean(enabled);
  safeSetStorage(BIOMETRIC_ENABLED_KEY, flag ? 'true' : 'false');
  if (!flag) {
    clearBiometricPinHelper();
  }
  return flag;
}

export function setBiometricPinHelper(pin) {
  const clean = String(pin || '').replace(/\D/g, '').slice(0, 6);
  inMemoryPinHelper = clean;
  if (!clean) {
    safeRemoveStorage(BIOMETRIC_PIN_HELPER_KEY);
    return;
  }
  safeSetStorage(BIOMETRIC_PIN_HELPER_KEY, encodePinHelper(clean));
}

export function getBiometricPinHelper() {
  if (inMemoryPinHelper) return inMemoryPinHelper;
  const raw = safeGetStorage(BIOMETRIC_PIN_HELPER_KEY);
  const decoded = decodePinHelper(raw);
  if (decoded) {
    inMemoryPinHelper = decoded;
  }
  return decoded;
}

export function clearBiometricPinHelper() {
  inMemoryPinHelper = '';
  safeRemoveStorage(BIOMETRIC_PIN_HELPER_KEY);
}

export function clearBiometricQuickUnlock() {
  safeRemoveStorage(BIOMETRIC_ENABLED_KEY);
  clearBiometricPinHelper();
}
