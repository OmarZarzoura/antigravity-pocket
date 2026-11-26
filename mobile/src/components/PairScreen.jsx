import React, { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';
import {
  QrCode,
  Camera,
  ImagePlus,
  KeyRound,
  Link2,
  ShieldCheck,
  AlertTriangle,
  Loader2,
  CheckCircle2,
  X,
  ClipboardPaste,
} from 'lucide-react';
import {
  createApiClient,
  normalizeServerUrl,
  parsePairingPayload,
} from '../api/client.js';

function getDefaultDeviceName() {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
  if (/Android/i.test(ua)) return 'Android Pocket';
  if (/iPhone|iPad/i.test(ua)) return 'iOS Pocket';
  return 'Mobile Browser';
}

export default function PairScreen({
  initialServerUrl = '',
  initialPairingSecret = '',
  initialError = '',
  onPaired,
}) {
  const [serverUrl, setServerUrl] = useState(initialServerUrl);
  const [pairingSecret, setPairingSecret] = useState(initialPairingSecret);
  const [pin, setPin] = useState('');
  const [deviceName, setDeviceName] = useState(getDefaultDeviceName);
  const [pasteInput, setPasteInput] = useState('');

  const [scanning, setScanning] = useState(false);
  const [scanHint, setScanHint] = useState('');
  const [healthInfo, setHealthInfo] = useState(null);
  const [checkingHealth, setCheckingHealth] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(initialError);
  const [lockoutSec, setLockoutSec] = useState(0);

  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const streamRef = useRef(null);
  const rafRef = useRef(null);
  const fileInputRef = useRef(null);
  const scanCancelledRef = useRef(false);
  const scanSessionRef = useRef(0);

  useEffect(() => {
    if (initialError) setError(initialError);
  }, [initialError]);

  useEffect(() => {
    if (lockoutSec <= 0) return undefined;
    const timer = setInterval(() => {
      setLockoutSec((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [lockoutSec]);

  function stopCamera() {
    scanCancelledRef.current = true;
    scanSessionRef.current += 1;
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    setScanning(false);
  }

  useEffect(() => {
    return () => {
      scanCancelledRef.current = true;
      stopCamera();
    };
  }, []);

  function applyPairingRaw(raw) {
    try {
      const { url, secret } = parsePairingPayload(raw);
      setServerUrl(url);
      setPairingSecret(secret);
      setPasteInput('');
      setError('');
      setScanHint('QR pairing details loaded. Enter your 6-digit PIN.');
      stopCamera();
      return true;
    } catch (err) {
      setError(err.message || 'Could not parse pairing code.');
      return false;
    }
  }

  async function startCameraScan() {
    setError('');
    setScanHint('');
    if (!navigator?.mediaDevices?.getUserMedia) {
      setError('Camera API unavailable here. Use Photo QR or Paste Pairing Code.');
      return;
    }

    stopCamera();
    scanCancelledRef.current = false;
    const scanId = ++scanSessionRef.current;
    setScanning(true);

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });

      if (scanCancelledRef.current || scanSessionRef.current !== scanId) {
        for (const track of stream.getTracks()) {
          track.stop();
        }
        return;
      }

      streamRef.current = stream;

      requestAnimationFrame(() => {
        if (
          scanCancelledRef.current ||
          scanSessionRef.current !== scanId ||
          !videoRef.current
        ) {
          return;
        }
        videoRef.current.srcObject = stream;
        videoRef.current.setAttribute('playsinline', 'true');
        videoRef.current.play().catch(() => {});

        const scanFrame = () => {
          if (scanCancelledRef.current || scanSessionRef.current !== scanId) return;
          const video = videoRef.current;
          const canvas = canvasRef.current;
          if (!video || !canvas || !streamRef.current) return;

          if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
            canvas.width = video.videoWidth;
            canvas.height = video.videoHeight;
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            if (ctx) {
              ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
              const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
              const code = jsQR(imageData.data, imageData.width, imageData.height, {
                inversionAttempts: 'dontInvert',
              });
              if (code?.data) {
                applyPairingRaw(code.data);
                return;
              }
            }
          }
          rafRef.current = requestAnimationFrame(scanFrame);
        };
        rafRef.current = requestAnimationFrame(scanFrame);
      });
    } catch (err) {
      if (scanCancelledRef.current || scanSessionRef.current !== scanId) return;
      stopCamera();
      setError(
        err?.name === 'NotAllowedError'
          ? 'Camera permission denied. Use Photo QR or Paste Pairing Code.'
          : err?.message || 'Unable to start camera.',
      );
    }
  }

  function handlePhotoSelected(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    setError('');
    setScanHint('');
    const img = new Image();
    const objectUrl = URL.createObjectURL(file);

    img.onload = () => {
      try {
        const maxDim = 1400;
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
        const width = Math.max(1, Math.round(img.width * scale));
        const height = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, width, height);
        const imageData = ctx.getImageData(0, 0, width, height);
        const code = jsQR(imageData.data, width, height, {
          inversionAttempts: 'attemptBoth',
        });
        if (code?.data) {
          applyPairingRaw(code.data);
        } else {
          setError('No QR code detected in that photo. Try closer framing or paste the code.');
        }
      } catch (err) {
        setError(err?.message || 'Failed to decode QR image.');
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
    };

    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      setError('Could not load selected image.');
    };

    img.src = objectUrl;
  }

  function handlePasteChange(value) {
    setPasteInput(value);
    const trimmed = value.trim();
    if (trimmed.startsWith('agp://') || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
      try {
        const { url, secret } = parsePairingPayload(trimmed);
        setServerUrl(url);
        setPairingSecret(secret);
        setScanHint('Pairing code parsed. Enter PIN to connect.');
        setError('');
      } catch {
        // Wait for user to finish pasting or click Apply
      }
    }
  }

  async function handleCheckHealth() {
    const cleanUrl = normalizeServerUrl(serverUrl);
    if (!cleanUrl) {
      setError('Enter the bridge server URL first.');
      return;
    }
    setCheckingHealth(true);
    setError('');
    setHealthInfo(null);
    try {
      const api = createApiClient({ serverUrl: cleanUrl });
      const res = await api.health();
      setHealthInfo(res);
    } catch (err) {
      setError(err.message || 'Server health check failed.');
    } finally {
      setCheckingHealth(false);
    }
  }

  async function handleConnect(event) {
    event.preventDefault();
    if (lockoutSec > 0) return;

    const cleanUrl = normalizeServerUrl(serverUrl);
    const cleanSecret = pairingSecret.trim();
    const cleanPin = pin.trim();

    if (!cleanUrl) {
      setError('Bridge server URL is required.');
      return;
    }
    if (!cleanSecret) {
      setError('Pairing secret is required.');
      return;
    }
    if (!/^\d{6}$/.test(cleanPin)) {
      setError('Enter the 6-digit PIN shown in your laptop Admin UI.');
      return;
    }

    setSubmitting(true);
    setError('');

    try {
      const api = createApiClient({ serverUrl: cleanUrl });
      const auth = await api.login({
        pairingSecret: cleanSecret,
        pin: cleanPin,
        deviceName: deviceName.trim() || getDefaultDeviceName(),
      });
      onPaired({
        serverUrl: cleanUrl,
        pairingSecret: cleanSecret,
        token: auth.token,
        expiresAt: auth.expiresAt,
        deviceId: auth.deviceId,
      });
    } catch (err) {
      if (err.status === 429) {
        const wait = err.retryAfterSec || 60;
        setLockoutSec(wait);
        setError(`Too many PIN attempts. Locked for ${wait}s.`);
      } else if (err.status === 401) {
        setError(err.message || 'Invalid pairing secret or PIN.');
      } else {
        setError(err.message || 'Connection failed.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="pair-page">
      <div className="pair-container">
        <header className="pair-hero">
          <div className="pair-logo">
            <ShieldCheck size={28} />
          </div>
          <div>
            <h1 className="pair-title">Antigravity Pocket</h1>
            <p className="pair-subtitle">
              Pair securely with your laptop&apos;s Antigravity CLI bridge.
            </p>
          </div>
        </header>

        <section className="card pair-card">
          <div className="card-header-row">
            <span className="card-title">
              <QrCode size={16} />
              Quick Pair
            </span>
          </div>

          <div className="pair-actions-grid">
            <button
              type="button"
              className={`btn ${scanning ? 'btn-danger' : 'btn-secondary'}`}
              onClick={scanning ? stopCamera : startCameraScan}
            >
              {scanning ? <X size={18} /> : <Camera size={18} />}
              <span>{scanning ? 'Stop Camera' : 'Scan QR Code'}</span>
            </button>

            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => fileInputRef.current?.click()}
            >
              <ImagePlus size={18} />
              <span>Photo QR</span>
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              className="sr-only"
              onChange={handlePhotoSelected}
            />
          </div>

          {scanning && (
            <div className="qr-scanner-box">
              <video ref={videoRef} className="qr-video" muted playsInline />
              <canvas ref={canvasRef} className="sr-only" />
              <div className="qr-reticle" aria-hidden="true" />
              <p className="qr-hint">Point camera at the Admin UI QR code</p>
            </div>
          )}

          <div className="paste-row">
            <div className="input-with-icon flex-1">
              <ClipboardPaste size={16} className="input-icon" />
              <input
                type="text"
                className="input"
                placeholder="Paste pairing code (agp://... or JSON)"
                value={pasteInput}
                onChange={(e) => handlePasteChange(e.target.value)}
                aria-label="Paste pairing code"
              />
            </div>
            {pasteInput.trim() && (
              <button
                type="button"
                className="btn btn-secondary btn-compact"
                onClick={() => applyPairingRaw(pasteInput)}
              >
                Apply
              </button>
            )}
          </div>

          {scanHint && (
            <div className="banner banner-info">
              <CheckCircle2 size={16} />
              <span>{scanHint}</span>
            </div>
          )}
        </section>

        <form className="card pair-card" onSubmit={handleConnect}>
          <div className="card-header-row">
            <span className="card-title">
              <KeyRound size={16} />
              Laptop Bridge Credentials
            </span>
            <button
              type="button"
              className="btn-link"
              onClick={handleCheckHealth}
              disabled={checkingHealth || !serverUrl.trim()}
            >
              {checkingHealth ? 'Checking...' : 'Test URL'}
            </button>
          </div>

          <label className="field">
            <span className="field-label">Bridge Tunnel URL</span>
            <div className="input-with-icon">
              <Link2 size={16} className="input-icon" />
              <input
                type="url"
                className="input"
                placeholder="https://xxxx.trycloudflare.com"
                value={serverUrl}
                onChange={(e) => setServerUrl(e.target.value)}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                required
              />
            </div>
          </label>

          <label className="field">
            <span className="field-label">Pairing Secret</span>
            <input
              type="password"
              className="input"
              placeholder="Secret from QR or Admin UI"
              value={pairingSecret}
              onChange={(e) => setPairingSecret(e.target.value)}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              required
            />
          </label>

          <div className="field-row">
            <label className="field flex-1">
              <span className="field-label">6-Digit PIN</span>
              <input
                type="text"
                inputMode="numeric"
                pattern="\d{6}"
                maxLength={6}
                className="input input-pin"
                placeholder="000000"
                value={pin}
                onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                required
              />
            </label>

            <label className="field flex-1">
              <span className="field-label">Device Name</span>
              <input
                type="text"
                className="input"
                placeholder="Android Pocket"
                value={deviceName}
                onChange={(e) => setDeviceName(e.target.value)}
                maxLength={40}
              />
            </label>
          </div>

          {healthInfo && (
            <div className="banner banner-success">
              <CheckCircle2 size={16} />
              <span>
                Reachable: {healthInfo.name || 'Bridge'} v{healthInfo.version || '?'} •{' '}
                {healthInfo.mockMode
                  ? 'Mock mode'
                  : healthInfo.agyInstalled
                    ? 'agy ready'
                    : 'agy missing'}
              </span>
            </div>
          )}

          {error && (
            <div className="banner banner-error" role="alert">
              <AlertTriangle size={16} />
              <span>
                {lockoutSec > 0
                  ? `Too many failed attempts. Retry in ${lockoutSec}s.`
                  : error}
              </span>
            </div>
          )}

          <button
            type="submit"
            className="btn btn-primary btn-block"
            disabled={submitting || lockoutSec > 0}
          >
            {submitting ? (
              <>
                <Loader2 size={18} className="spin" />
                <span>Connecting...</span>
              </>
            ) : lockoutSec > 0 ? (
              <span>Locked ({lockoutSec}s)</span>
            ) : (
              <span>Connect to Laptop</span>
            )}
          </button>
        </form>
      </div>
    </div>
  );
}
