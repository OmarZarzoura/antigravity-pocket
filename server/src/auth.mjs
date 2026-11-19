import crypto from 'node:crypto';
import { join } from 'node:path';
import { readJsonSafe, resolveDataDir, writeJsonAtomic } from './config.mjs';

const SEVEN_DAYS_SEC = 7 * 24 * 60 * 60;
const RATE_LIMIT_MAX_FAILURES = 5;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

function generatePin() {
  return String(crypto.randomInt(100000, 1000000));
}

function hashPin(pin, salt) {
  return crypto.scryptSync(pin, salt, 64).toString('hex');
}

function createInitialAuthState() {
  const pin = generatePin();
  const pinSalt = crypto.randomBytes(16).toString('hex');
  return {
    pairingSecret: crypto.randomBytes(32).toString('hex'),
    pin,
    pinSalt,
    pinHash: hashPin(pin, pinSalt),
    jwtSecret: crypto.randomBytes(32).toString('hex'),
    tokenVersion: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function constantTimeStringEqual(a, b) {
  const bufA = Buffer.from(String(a ?? ''), 'utf8');
  const bufB = Buffer.from(String(b ?? ''), 'utf8');
  if (bufA.length !== bufB.length) {
    // Compare dummy equal-length buffers so timing remains uniform.
    crypto.timingSafeEqual(Buffer.alloc(32), Buffer.alloc(32));
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function createAuthStore(overrideDir) {
  const dataDir = resolveDataDir(overrideDir);
  const authPath = join(dataDir, 'auth.json');
  const failureMap = new Map();

  function loadState() {
    const raw = readJsonSafe(authPath, null);
    if (
      raw &&
      typeof raw === 'object' &&
      typeof raw.pairingSecret === 'string' &&
      typeof raw.pinHash === 'string' &&
      typeof raw.pinSalt === 'string' &&
      typeof raw.jwtSecret === 'string' &&
      Number.isInteger(raw.tokenVersion)
    ) {
      return raw;
    }
    const fresh = createInitialAuthState();
    writeJsonAtomic(authPath, fresh);
    return fresh;
  }

  let state = loadState();

  function persistState(nextState) {
    state = { ...nextState, updatedAt: new Date().toISOString() };
    writeJsonAtomic(authPath, state);
    return state;
  }

  function getPublicAdminState() {
    return {
      pairingSecret: state.pairingSecret,
      pin: state.pin,
      tokenVersion: state.tokenVersion,
      updatedAt: state.updatedAt,
    };
  }

  function verifyCredentials(secret, pin) {
    if (typeof secret !== 'string' || typeof pin !== 'string') {
      // Still run scrypt once to keep response timing consistent.
      crypto.scryptSync('', state.pinSalt, 64);
      return false;
    }

    const secretMatch = constantTimeStringEqual(secret.trim(), state.pairingSecret);
    const derivedBuf = crypto.scryptSync(pin.trim(), state.pinSalt, 64);
    const expectedPinBuf = Buffer.from(state.pinHash, 'hex');
    const pinMatch =
      derivedBuf.length === expectedPinBuf.length &&
      crypto.timingSafeEqual(derivedBuf, expectedPinBuf);

    return secretMatch && pinMatch;
  }

  function signToken({ deviceId = crypto.randomUUID(), deviceName = 'mobile', ttlSec = SEVEN_DAYS_SEC } = {}) {
    const nowSec = Math.floor(Date.now() / 1000);
    const expSec = nowSec + ttlSec;
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'utf8').toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        sub: deviceId,
        deviceName,
        tv: state.tokenVersion,
        iat: nowSec,
        exp: expSec,
      }),
      'utf8',
    ).toString('base64url');
    const signingInput = `${header}.${payload}`;
    const signature = crypto
      .createHmac('sha256', state.jwtSecret)
      .update(signingInput)
      .digest('base64url');

    return {
      token: `${signingInput}.${signature}`,
      expiresAt: new Date(expSec * 1000).toISOString(),
      deviceId,
    };
  }

  function verifyToken(token) {
    if (typeof token !== 'string' || !token) {
      return { valid: false, error: 'Missing token' };
    }
    const parts = token.split('.');
    if (parts.length !== 3) {
      return { valid: false, error: 'Malformed token' };
    }
    const [headerB64, payloadB64, sigB64] = parts;
    const expectedSig = crypto
      .createHmac('sha256', state.jwtSecret)
      .update(`${headerB64}.${payloadB64}`)
      .digest();
    let actualSig;
    try {
      actualSig = Buffer.from(sigB64, 'base64url');
    } catch {
      return { valid: false, error: 'Invalid signature encoding' };
    }
    if (
      actualSig.length !== expectedSig.length ||
      !crypto.timingSafeEqual(actualSig, expectedSig)
    ) {
      return { valid: false, error: 'Invalid signature' };
    }

    let header;
    let payload;
    try {
      header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
      payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    } catch {
      return { valid: false, error: 'Invalid token JSON' };
    }

    if (header?.alg !== 'HS256') {
      return { valid: false, error: 'Unsupported algorithm' };
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload?.exp !== 'number' || nowSec >= payload.exp) {
      return { valid: false, error: 'Token expired' };
    }
    if (payload?.tv !== state.tokenVersion) {
      return { valid: false, error: 'Token revoked' };
    }

    return {
      valid: true,
      deviceId: payload.sub,
      deviceName: payload.deviceName || 'mobile',
      tokenVersion: payload.tv,
      exp: payload.exp,
    };
  }

  function rotatePin(customPin) {
    let nextPin;
    if (customPin !== undefined && customPin !== null && customPin !== '') {
      if (typeof customPin !== 'string' || !/^\d{6}$/.test(customPin.trim())) {
        const err = new Error('PIN must be exactly 6 digits');
        err.code = 'INVALID_PIN';
        throw err;
      }
      nextPin = customPin.trim();
    } else {
      nextPin = generatePin();
    }
    const pinSalt = crypto.randomBytes(16).toString('hex');
    const pinHash = hashPin(nextPin, pinSalt);
    persistState({
      ...state,
      pin: nextPin,
      pinSalt,
      pinHash,
    });
    return { pin: nextPin };
  }

  function rotateSecret() {
    const pairingSecret = crypto.randomBytes(32).toString('hex');
    const jwtSecret = crypto.randomBytes(32).toString('hex');
    const tokenVersion = state.tokenVersion + 1;
    persistState({
      ...state,
      pairingSecret,
      jwtSecret,
      tokenVersion,
    });
    return { pairingSecret, tokenVersion };
  }

  function pruneFailures(ip, now = Date.now()) {
    const entries = failureMap.get(ip) || [];
    const active = entries.filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
    if (active.length === 0) {
      failureMap.delete(ip);
    } else {
      failureMap.set(ip, active);
    }
    return active;
  }

  function checkRateLimit(ip, now = Date.now()) {
    const key = String(ip || 'unknown');
    const active = pruneFailures(key, now);
    if (active.length >= RATE_LIMIT_MAX_FAILURES) {
      const oldest = active[0];
      const retryAfterSec = Math.max(1, Math.ceil((oldest + RATE_LIMIT_WINDOW_MS - now) / 1000));
      return { allowed: false, retryAfterSec, failedAttempts: active.length };
    }
    return { allowed: true, retryAfterSec: 0, failedAttempts: active.length };
  }

  function recordLoginFailure(ip, now = Date.now()) {
    const key = String(ip || 'unknown');
    const active = pruneFailures(key, now);
    active.push(now);
    failureMap.set(key, active);
    return active.length;
  }

  function clearLoginFailures(ip) {
    failureMap.delete(String(ip || 'unknown'));
  }

  function verifyPin(pin) {
    if (typeof pin !== 'string' || !pin.trim()) {
      crypto.scryptSync('', state.pinSalt, 64);
      return false;
    }
    const derivedBuf = crypto.scryptSync(pin.trim(), state.pinSalt, 64);
    const expectedPinBuf = Buffer.from(state.pinHash, 'hex');
    return (
      derivedBuf.length === expectedPinBuf.length &&
      crypto.timingSafeEqual(derivedBuf, expectedPinBuf)
    );
  }

  function signElevatedToken({ deviceId = 'mobile', ttlSec = 900 } = {}) {
    const nowSec = Math.floor(Date.now() / 1000);
    const expSec = nowSec + ttlSec;
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'utf8').toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        sub: deviceId,
        scope: 'elevated',
        tv: state.tokenVersion,
        iat: nowSec,
        exp: expSec,
      }),
      'utf8',
    ).toString('base64url');
    const signingInput = `${header}.${payload}`;
    const signature = crypto
      .createHmac('sha256', state.jwtSecret)
      .update(signingInput)
      .digest('base64url');
    return {
      elevatedToken: `${signingInput}.${signature}`,
      expiresAt: new Date(expSec * 1000).toISOString(),
    };
  }

  function verifyElevatedToken(token, expectedDeviceId = null) {
    if (typeof token !== 'string' || !token) {
      return { valid: false, error: 'Missing elevated token' };
    }
    const parts = token.split('.');
    if (parts.length !== 3) {
      return { valid: false, error: 'Malformed elevated token' };
    }
    const [headerB64, payloadB64, sigB64] = parts;
    const expectedSig = crypto
      .createHmac('sha256', state.jwtSecret)
      .update(`${headerB64}.${payloadB64}`)
      .digest();
    let actualSig;
    try {
      actualSig = Buffer.from(sigB64, 'base64url');
    } catch {
      return { valid: false, error: 'Invalid signature encoding' };
    }
    if (
      actualSig.length !== expectedSig.length ||
      !crypto.timingSafeEqual(actualSig, expectedSig)
    ) {
      return { valid: false, error: 'Invalid elevated signature' };
    }
    let header;
    let payload;
    try {
      header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
      payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    } catch {
      return { valid: false, error: 'Invalid elevated token JSON' };
    }
    if (header?.alg !== 'HS256' || payload?.scope !== 'elevated') {
      return { valid: false, error: 'Invalid elevated token scope' };
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload?.exp !== 'number' || nowSec >= payload.exp) {
      return { valid: false, error: 'Elevated token expired' };
    }
    if (payload?.tv !== state.tokenVersion) {
      return { valid: false, error: 'Elevated token revoked' };
    }
    if (expectedDeviceId && payload.sub !== expectedDeviceId) {
      return { valid: false, error: 'Elevated token device mismatch' };
    }
    return { valid: true, deviceId: payload.sub, exp: payload.exp };
  }

  return {
    authPath,
    getPublicAdminState,
    verifyCredentials,
    verifyPin,
    signToken,
    verifyToken,
    signElevatedToken,
    verifyElevatedToken,
    rotatePin,
    rotateSecret,
    checkRateLimit,
    recordLoginFailure,
    clearLoginFailures,
  };
}
