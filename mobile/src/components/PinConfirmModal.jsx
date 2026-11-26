import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Eye, EyeOff, Fingerprint, Loader2, Lock, ShieldAlert, X } from 'lucide-react';
import { authenticateBiometric, getBiometricPinHelper } from '../utils/biometric.js';

/**
 * Dark-glass PIN confirmation modal for elevated or destructive Master Control actions.
 * Supports optional Fingerprint Quick Unlock when `biometricReady` is true while
 * preserving the manual 6-digit PIN input form.
 */
export default function PinConfirmModal({
  open,
  title = 'Confirm with PIN',
  description = 'Enter your 6-digit Pocket PIN to continue.',
  danger = false,
  busy = false,
  error = '',
  biometricReady = false,
  onBiometricUnlock,
  onCancel,
  onConfirm,
}) {
  const [pin, setPin] = useState('');
  const [showPin, setShowPin] = useState(false);
  const [bioBusy, setBioBusy] = useState(false);
  const [bioError, setBioError] = useState('');
  const inputRef = useRef(null);
  const autoPromptedRef = useRef(false);
  const bioTapRef = useRef(null);
  const biometricReadyRef = useRef(biometricReady);
  biometricReadyRef.current = biometricReady;

  const handleBiometricTap = useCallback(async () => {
    if (busy || bioBusy || !biometricReady) return;
    setBioBusy(true);
    setBioError('');
    try {
      if (typeof onBiometricUnlock === 'function') {
        const result = await onBiometricUnlock();
        if (result?.error) {
          setBioError(result.error);
        }
        return;
      }
      const ok = await authenticateBiometric({
        title,
        subtitle: description,
      });
      if (!ok) {
        setBioError('Fingerprint verification canceled. Enter PIN below.');
        return;
      }
      const savedPin = getBiometricPinHelper();
      if (!savedPin) {
        setBioError('Saved PIN unavailable. Enter your 6-digit PIN below.');
        return;
      }
      onConfirm?.({ pin: savedPin, elevatedToken: '' });
    } catch (err) {
      setBioError(err?.message || 'Fingerprint verification failed. Enter PIN below.');
    } finally {
      setBioBusy(false);
    }
  }, [busy, bioBusy, biometricReady, onBiometricUnlock, title, description, onConfirm]);

  bioTapRef.current = handleBiometricTap;

  useEffect(() => {
    if (!open) {
      setPin('');
      setShowPin(false);
      setBioBusy(false);
      setBioError('');
      autoPromptedRef.current = false;
      return undefined;
    }
    const timer = setTimeout(() => {
      if (biometricReadyRef.current && !autoPromptedRef.current) {
        autoPromptedRef.current = true;
        bioTapRef.current?.();
      } else {
        inputRef.current?.focus();
      }
    }, 50);
    return () => clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    function handleKeyDown(e) {
      if (e.key === 'Escape' && !busy && !bioBusy) {
        onCancel?.();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, busy, bioBusy, onCancel]);

  if (!open) return null;

  const isWorking = busy || bioBusy;
  const displayError = error || bioError;

  function handlePinChange(e) {
    const digitsOnly = e.target.value.replace(/\D/g, '').slice(0, 6);
    setPin(digitsOnly);
  }

  function handleSubmit(e) {
    e.preventDefault();
    if (isWorking || !pin) return;
    onConfirm?.(pin);
  }

  return (
    <div
      className="mc-modal-backdrop"
      role="presentation"
      onClick={() => {
        if (!isWorking) onCancel?.();
      }}
    >
      <div
        className="mc-modal-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="mc-pin-modal-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mc-modal-header">
          <div className="mc-modal-title-wrap">
            {danger ? (
              <ShieldAlert size={18} className="text-red" />
            ) : (
              <Lock size={18} className="text-cyan" />
            )}
            <h2 id="mc-pin-modal-title" className="mc-pin-modal-title">{title}</h2>
          </div>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            onClick={() => {
              if (!isWorking) onCancel?.();
            }}
            disabled={isWorking}
            aria-label="Close PIN confirmation"
          >
            <X size={18} />
          </button>
        </div>

        <form
          onSubmit={handleSubmit}
          className="mc-modal-body"
          style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
        >
          {description && <p className="mc-modal-desc">{description}</p>}

          {biometricReady && (
            <button
              type="button"
              className="btn btn-secondary btn-block mc-bio-btn"
              onClick={handleBiometricTap}
              disabled={isWorking}
            >
              {bioBusy ? (
                <Loader2 size={16} className="spin" />
              ) : (
                <Fingerprint size={17} className="text-cyan" />
              )}
              <span>{bioBusy ? 'Verifying Fingerprint...' : 'Unlock with Fingerprint'}</span>
            </button>
          )}

          <div className="mc-pin-input-wrap">
            <input
              ref={inputRef}
              type={showPin ? 'text' : 'password'}
              inputMode="numeric"
              pattern="[0-9]*"
              autoComplete="one-time-code"
              maxLength={6}
              className="input input-pin mc-pin-input"
              placeholder="••••••"
              value={pin}
              onChange={handlePinChange}
              disabled={isWorking}
              aria-label="6-digit numeric PIN"
            />
            <button
              type="button"
              className="icon-btn icon-btn-sm mc-pin-eye-btn"
              onClick={() => setShowPin((v) => !v)}
              disabled={isWorking}
              aria-label={showPin ? 'Hide PIN' : 'Show PIN'}
            >
              {showPin ? <EyeOff size={16} /> : <Eye size={16} />}
            </button>
          </div>

          {displayError && (
            <div className="banner banner-error mc-modal-error" role="alert">
              <span>{displayError}</span>
            </div>
          )}

          <div className="mc-modal-actions">
            <button
              type="button"
              className="btn btn-secondary flex-1"
              onClick={() => onCancel?.()}
              disabled={isWorking}
            >
              Cancel
            </button>
            <button
              type="submit"
              className={`btn flex-1 ${danger ? 'btn-danger' : 'btn-primary'}`}
              disabled={isWorking || pin.length === 0}
            >
              {busy ? <Loader2 size={15} className="spin" /> : null}
              <span>{busy ? 'Verifying...' : 'Confirm'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
