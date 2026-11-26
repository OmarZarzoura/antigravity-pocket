import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  AppWindow,
  ArrowDown,
  ArrowUp,
  Battery,
  BatteryCharging,
  Bell,
  Check,
  CheckCircle2,
  Clipboard,
  Copy,
  Cpu,
  Download,
  Eye,
  EyeOff,
  FileText,
  Fingerprint,
  HardDrive,
  Keyboard,
  LayoutGrid,
  Loader2,
  Lock,
  Maximize2,
  Menu,
  Minimize2,
  Monitor,
  MousePointer,
  Power,
  RefreshCw,
  RotateCw,
  Search,
  Send,
  ShieldAlert,
  Trash2,
  Unlock,
  Wifi,
  X,
  Zap,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  clearBiometricQuickUnlock,
  isBiometricAvailable,
  isBiometricEnabled,
  setBiometricEnabled,
  setBiometricPinHelper,
} from '../utils/biometric.js';
import { nativeDownloadAndInstallApk, copyToClipboard } from '../utils/native.js';
import { normalizeServerUrl } from '../api/client.js';

const REFRESH_MODES = [
  { id: 'manual', label: 'Manual', ms: 0 },
  { id: '2s', label: '2s', ms: 2000 },
  { id: '1s', label: '1s', ms: 1000 },
];

const QUALITY_PRESETS = {
  low: { label: 'Low', quality: 45, scale: 0.45 },
  med: { label: 'Med', quality: 65, scale: 0.65 },
  high: { label: 'High', quality: 85, scale: 0.9 },
};

const TAP_MODES = [
  { id: 'click', label: 'Tap' },
  { id: 'double_click', label: 'Double' },
  { id: 'right_click', label: 'Right' },
  { id: 'drag', label: 'Drag' },
];

const QUICK_KEYS = [
  'Enter',
  'Escape',
  'Tab',
  'Backspace',
  'Alt+Tab',
  'Ctrl+C',
  'Ctrl+V',
  'Win+D',
  'Win+E',
  'Alt+F4',
  'Ctrl+Shift+Esc',
  'Ctrl+S',
  'Ctrl+Z',
  'F5',
];

const FS_QUICK_KEYS = [
  { label: 'Esc', key: 'Escape' },
  { label: 'Enter', key: 'Enter' },
  { label: 'Tab', key: 'Tab' },
  { label: 'Alt+Tab', key: 'Alt+Tab' },
  { label: 'Win+D', key: 'Win+D' },
  { label: 'Ctrl+C', key: 'Ctrl+C' },
  { label: 'Ctrl+V', key: 'Ctrl+V' },
];

const QUICK_APPS = [
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'vscode', label: 'VS Code' },
  { id: 'terminal', label: 'Terminal' },
  { id: 'chrome', label: 'Chrome' },
  { id: 'edge', label: 'Edge' },
  { id: 'explorer', label: 'Explorer' },
  { id: 'taskmgr', label: 'Task Mgr' },
  { id: 'notepad', label: 'Notepad' },
  { id: 'calc', label: 'Calc' },
];

const POWER_ACTIONS = [
  { id: 'lock', label: 'Lock Screen', danger: false },
  { id: 'sleep', label: 'Sleep', danger: false },
  { id: 'restart_bridge', label: 'Restart Bridge', danger: false },
  { id: 'restart', label: 'Reboot Laptop', danger: true },
];

function extractAuth(authResult) {
  if (!authResult) return { pin: '', elevatedToken: '' };
  if (typeof authResult === 'string') return { pin: authResult, elevatedToken: '' };
  return {
    pin: authResult.pin || '',
    elevatedToken: authResult.elevatedToken || '',
  };
}

function is403Error(err) {
  return (
    err?.status === 403 ||
    err?.data?.code === 'PIN_REQUIRED' ||
    err?.data?.code === 'INVALID_PIN'
  );
}

function getTouchDistance(touches) {
  if (!touches || touches.length < 2) return 0;
  return Math.hypot(
    touches[0].clientX - touches[1].clientX,
    touches[0].clientY - touches[1].clientY,
  );
}

function formatUptime(sec) {
  const s = Number(sec);
  if (!Number.isFinite(s) || s < 0) return typeof sec === 'string' ? sec : '—';
  const days = Math.floor(s / 86400);
  const hrs = Math.floor((s % 86400) / 3600);
  const mins = Math.floor((s % 3600) / 60);
  if (days > 0) return `${days}d ${hrs}h`;
  if (hrs > 0) return `${hrs}h ${mins}m`;
  return `${mins}m`;
}

function formatBytes(bytes) {
  const b = Number(bytes);
  if (!Number.isFinite(b) || b <= 0) return '—';
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  if (b >= 1024) return `${Math.round(b / 1024)} KB`;
  return `${b} B`;
}

function formatPercent(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return '—';
  return `${Math.round(n)}%`;
}

/**
 * Host Master Control tab: Laptop telemetry, Keep Awake, 24/7 Auto-Start,
 * Push Notifications, APK Self-Update, Power, Panic Kill Switch, and Screen Peek.
 */
export default function HostTab({
  api,
  serverUrl = '',
  token = '',
  elevatedToken = '',
  isElevatedValid = false,
  onClearElevated,
  requestedSubTab = null,
  onRequestPin,
  onEnsureElevated,
  onElevatedToken,
  onBiometricChanged,
  onOpenMenu,
  onPanicDone,
}) {
  const [subTab, setSubTab] = useState(() => {
    const next = requestedSubTab?.subTab;
    return next === 'screen' || next === 'apps' || next === 'laptop' ? next : 'laptop';
  });
  const [errorMsg, setErrorMsg] = useState('');
  const [statusMsg, setStatusMsg] = useState('');

  // Laptop health & controls state
  const [healthLoading, setHealthLoading] = useState(false);
  const [health, setHealth] = useState(null);
  const [awakeBusy, setAwakeBusy] = useState(false);
  const [autostartBusy, setAutostartBusy] = useState(false);
  const [powerBusy, setPowerBusy] = useState('');

  // Biometric Quick Unlock state
  const [bioAvailable, setBioAvailable] = useState(false);
  const [bioInfo, setBioInfo] = useState(null);
  const [bioEnabled, setBioEnabledState] = useState(() => isBiometricEnabled());
  const [bioBusy, setBioBusy] = useState(false);

  // Push notifications config state
  const [pushEnabled, setPushEnabled] = useState(false);
  const [ntfyUrl, setNtfyUrl] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [pushSaving, setPushSaving] = useState(false);
  const [pushTesting, setPushTesting] = useState(false);

  // Logs & Panic state
  const [logsOpen, setLogsOpen] = useState(false);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsText, setLogsText] = useState('');
  const [rotateSecret, setRotateSecret] = useState(false);
  const [panicBusy, setPanicBusy] = useState(false);

  // Screen Peek state
  const [frameUrl, setFrameUrl] = useState('');
  const [frameLoading, setFrameLoading] = useState(false);
  const [refreshMode, setRefreshMode] = useState('manual');
  const [qualityKey, setQualityKey] = useState('med');
  const [monitors, setMonitors] = useState([]);
  const [selectedMonitor, setSelectedMonitor] = useState(undefined);
  const [touchUnlocked, setTouchUnlocked] = useState(false);
  const [tapMode, setTapMode] = useState('click');
  const [dragStart, setDragStart] = useState(null); // { nx, ny, xPct, yPct }
  const [tapDot, setTapDot] = useState(null); // { xPct, yPct, key }
  const [typeText, setTypeText] = useState('');
  const [inputBusy, setInputBusy] = useState(false);

  // Full-screen Screen Peek state
  const [screenFullscreen, setScreenFullscreen] = useState(false);
  const [fsHudVisible, setFsHudVisible] = useState(true);
  const [fsKeyboardOpen, setFsKeyboardOpen] = useState(false);
  const [fsQuickKeysOpen, setFsQuickKeysOpen] = useState(false);
  const [fsZoom, setFsZoom] = useState(1);
  const [fsRotated, setFsRotated] = useState(false);
  const [imgNaturalSize, setImgNaturalSize] = useState({ width: 16, height: 9 });
  const [viewportSize, setViewportSize] = useState(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 390,
    height: typeof window !== 'undefined' ? window.innerHeight : 844,
  }));

  // Apps & Clipboard state
  const [clipText, setClipText] = useState('');
  const [clipBusy, setClipBusy] = useState(false);
  const [launchingAppId, setLaunchingAppId] = useState('');
  const [procLoading, setProcLoading] = useState(false);
  const [procQuery, setProcQuery] = useState('');
  const [windowsList, setWindowsList] = useState([]);
  const [processesList, setProcessesList] = useState([]);
  const [procBusyKey, setProcBusyKey] = useState('');

  const activeBlobUrlRef = useRef('');
  const screenImgRef = useRef(null);
  const frameInFlightRef = useRef(false);
  const frameAbortRef = useRef(null);
  const mountedSubTabRef = useRef(false);
  const touchStartDistRef = useRef(0);
  const touchStartZoomRef = useRef(1);
  const isPinchingRef = useRef(false);
  const pinchTimerRef = useRef(null);

  const revokeActiveBlob = useCallback(() => {
    if (activeBlobUrlRef.current && activeBlobUrlRef.current.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(activeBlobUrlRef.current);
      } catch {
        // Ignore revoke errors
      }
    }
    activeBlobUrlRef.current = '';
  }, []);

  useEffect(() => {
    return () => {
      revokeActiveBlob();
      frameAbortRef.current?.abort();
      if (pinchTimerRef.current) clearTimeout(pinchTimerRef.current);
    };
  }, [revokeActiveBlob]);

  // Sync subTab from Android home-screen widget deep link
  useEffect(() => {
    const next = requestedSubTab?.subTab;
    if (next === 'laptop' || next === 'screen' || next === 'apps') {
      setSubTab(next);
    }
  }, [requestedSubTab?.subTab, requestedSubTab?.ts]);

  // Check native biometric hardware capability
  useEffect(() => {
    let mounted = true;
    isBiometricAvailable().then((res) => {
      if (!mounted) return;
      setBioAvailable(Boolean(res?.available));
      setBioInfo(res || null);
      setBioEnabledState(isBiometricEnabled());
    });
    return () => {
      mounted = false;
    };
  }, []);

  // Clear dragStart when leaving drag mode or locking touch
  useEffect(() => {
    if (tapMode !== 'drag' || !touchUnlocked) {
      setDragStart(null);
    }
  }, [tapMode, touchUnlocked]);

  const loadLaptopHealth = useCallback(async () => {
    if (!api?.hostHealth) return;
    setHealthLoading(true);
    setErrorMsg('');
    try {
      const [hData, pushData] = await Promise.all([
        api.hostHealth(),
        api.hostGetPushConfig ? api.hostGetPushConfig().catch(() => null) : Promise.resolve(null),
      ]);
      setHealth(hData || null);
      if (pushData) {
        const cfg = pushData.config || pushData;
        setPushEnabled(Boolean(cfg.enabled));
        setNtfyUrl(cfg.ntfyUrl || cfg.ntfyTopicUrl || '');
        setWebhookUrl(cfg.webhookUrl || '');
      }
    } catch (err) {
      setErrorMsg(err?.message || 'Failed to load host telemetry.');
    } finally {
      setHealthLoading(false);
    }
  }, [api]);

  const loadScreenInfo = useCallback(async () => {
    if (!api?.screenInfo) return;
    try {
      const info = await api.screenInfo();
      const rawMonitors = Array.isArray(info?.monitors)
        ? info.monitors
        : Array.isArray(info?.displays)
          ? info.displays
          : [];
      const normalized = rawMonitors.map((m, idx) => ({
        id: m?.id ?? m?.index ?? idx,
        label: m?.label || m?.name || `Display ${idx + 1}`,
        primary: Boolean(m?.primary),
        width: m?.width,
        height: m?.height,
      }));
      setMonitors(normalized);
      if (normalized.length > 0) {
        setSelectedMonitor((prev) => {
          if (prev !== undefined && normalized.some((m) => m.id === prev)) return prev;
          const primary = normalized.find((m) => m.primary);
          return primary ? primary.id : normalized[0].id;
        });
      }
    } catch {
      // Ignore screen info failures; single-monitor fallback still works
    }
  }, [api]);

  const fetchFrame = useCallback(
    async (monitorOverride) => {
      if (!api?.fetchScreenFrame || frameInFlightRef.current) return;
      frameInFlightRef.current = true;
      const controller = new AbortController();
      frameAbortRef.current = controller;
      setFrameLoading(true);
      setErrorMsg('');
      try {
        const preset = QUALITY_PRESETS[qualityKey] || QUALITY_PRESETS.med;
        const hasValidOverride =
          typeof monitorOverride === 'string' || typeof monitorOverride === 'number';
        const targetMonitor = hasValidOverride ? monitorOverride : selectedMonitor;
        const result = await api.fetchScreenFrame({
          quality: preset.quality,
          scale: preset.scale,
          monitor: targetMonitor,
          signal: controller.signal,
        });
        let nextUrl = '';
        if (typeof result === 'string') {
          nextUrl = result;
        } else if (result instanceof Blob) {
          nextUrl = URL.createObjectURL(result);
        } else if (result?.url) {
          nextUrl = result.url;
        }
        if (!nextUrl) {
          throw new Error('Empty screen frame response.');
        }
        revokeActiveBlob();
        activeBlobUrlRef.current = nextUrl;
        setFrameUrl(nextUrl);
      } catch (err) {
        if (err?.name === 'AbortError') return;
        setErrorMsg(err?.message || 'Failed to capture laptop screen.');
      } finally {
        if (frameAbortRef.current === controller) {
          frameAbortRef.current = null;
        }
        frameInFlightRef.current = false;
        setFrameLoading(false);
      }
    },
    [api, qualityKey, selectedMonitor, revokeActiveBlob],
  );

  const loadProcessesAndWindows = useCallback(async () => {
    if (!api?.listProcesses) return;
    setProcLoading(true);
    setErrorMsg('');
    try {
      const res = await api.listProcesses();
      const rawProcs = Array.isArray(res)
        ? res
        : Array.isArray(res?.processes)
          ? res.processes
          : [];
      const rawWindows = Array.isArray(res?.windows)
        ? res.windows
        : rawProcs.filter((p) => Boolean(p?.windowTitle || p?.title || p?.hasWindow));
      setWindowsList(rawWindows);
      setProcessesList(rawProcs);
    } catch (err) {
      setErrorMsg(err?.message || 'Failed to load open windows & processes.');
    } finally {
      setProcLoading(false);
    }
  }, [api]);

  // Always load laptop health on mount (even on widget deep-link to screen or apps)
  useEffect(() => {
    loadLaptopHealth();
  }, [loadLaptopHealth]);

  useEffect(() => {
    if (!mountedSubTabRef.current) {
      mountedSubTabRef.current = true;
      if (subTab === 'laptop') return;
    }
    if (subTab === 'laptop') {
      loadLaptopHealth();
    } else if (subTab === 'screen') {
      if (monitors.length === 0) {
        loadScreenInfo();
      }
      if (!frameUrl) {
        fetchFrame();
      }
    } else if (subTab === 'apps') {
      loadProcessesAndWindows();
    }
  }, [
    subTab,
    loadLaptopHealth,
    loadScreenInfo,
    monitors.length,
    fetchFrame,
    frameUrl,
    loadProcessesAndWindows,
  ]);

  // Auto-refresh interval for Screen Peek
  useEffect(() => {
    if (subTab !== 'screen') return undefined;
    const mode = REFRESH_MODES.find((m) => m.id === refreshMode);
    if (!mode || !mode.ms) return undefined;
    const timer = setInterval(() => {
      fetchFrame();
    }, mode.ms);
    return () => clearInterval(timer);
  }, [subTab, refreshMode, fetchFrame]);

  // Escape key exits Full-Screen Screen Peek cleanly & resize updates viewportSize
  useEffect(() => {
    if (!screenFullscreen) return undefined;
    const syncViewport = () => {
      setViewportSize({
        width: window.innerWidth || 390,
        height: window.innerHeight || 844,
      });
    };
    syncViewport();
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        setScreenFullscreen(false);
        setFsKeyboardOpen(false);
        setFsQuickKeysOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', syncViewport);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', syncViewport);
      try {
        window.screen?.orientation?.unlock?.();
      } catch {
        // Ignore unsupported orientation unlock
      }
    };
  }, [screenFullscreen]);

  async function handleToggleAwake() {
    if (!api?.hostSetAwake || awakeBusy) return;
    const nextEnabled = !Boolean(health?.keepAwake);
    setAwakeBusy(true);
    setErrorMsg('');
    try {
      await api.hostSetAwake(nextEnabled);
      setHealth((prev) => (prev ? { ...prev, keepAwake: nextEnabled } : { keepAwake: nextEnabled }));
      setStatusMsg(`Keep Awake ${nextEnabled ? 'enabled' : 'disabled'}.`);
    } catch (err) {
      setErrorMsg(err?.message || 'Failed to toggle Keep Awake.');
    } finally {
      setAwakeBusy(false);
    }
  }

  async function handleToggleAutostart() {
    if (!api?.hostSetAutostart || autostartBusy) return;
    const currentlyInstalled = Boolean(
      health?.autostartInstalled ?? health?.autostart?.installed ?? health?.autostartEnabled ?? health?.autostart,
    );
    const nextEnabled = !currentlyInstalled;
    let auth = null;
    try {
      auth = await onRequestPin?.({
        title: nextEnabled ? 'Install 24/7 Auto-Start' : 'Uninstall 24/7 Auto-Start',
        description: nextEnabled
          ? 'Register Antigravity Pocket Bridge to start automatically with Windows/host?'
          : 'Remove 24/7 auto-start service from the host?',
        danger: !nextEnabled,
      });
    } catch (err) {
      setErrorMsg(err?.message || 'PIN verification canceled.');
      return;
    }
    const { pin } = extractAuth(auth);
    if (!pin) return;

    setAutostartBusy(true);
    setErrorMsg('');
    try {
      await api.hostSetAutostart(nextEnabled, pin);
      setStatusMsg(`24/7 Auto-Start ${nextEnabled ? 'installed' : 'removed'}.`);
      await loadLaptopHealth();
    } catch (err) {
      if (is403Error(err)) onClearElevated?.();
      setErrorMsg(err?.message || 'Failed to update auto-start service.');
    } finally {
      setAutostartBusy(false);
    }
  }

  async function handleToggleBiometric() {
    if (bioBusy) return;
    setErrorMsg('');
    setStatusMsg('');
    if (bioEnabled) {
      clearBiometricQuickUnlock();
      setBioEnabledState(false);
      onBiometricChanged?.();
      setStatusMsg('Fingerprint Quick Unlock disabled.');
      return;
    }
    if (!bioAvailable) {
      setErrorMsg('Biometric hardware is unavailable on this device or browser.');
      return;
    }
    let auth = null;
    try {
      auth = await onRequestPin?.({
        title: 'Enable Fingerprint Quick Unlock',
        description: 'Verify your 6-digit Pocket PIN once to enable Fingerprint Quick Unlock.',
        danger: false,
      });
    } catch (err) {
      setErrorMsg(err?.message || 'PIN verification canceled.');
      return;
    }
    const { pin } = extractAuth(auth);
    if (!pin) return;

    setBioBusy(true);
    try {
      const res = await api?.elevate?.({ pin });
      if (res?.elevatedToken) {
        onElevatedToken?.(res.elevatedToken, res.expiresAt);
      }
      setBiometricEnabled(true);
      setBiometricPinHelper(pin);
      setBioEnabledState(true);
      onBiometricChanged?.();
      setStatusMsg('Fingerprint Quick Unlock enabled.');
    } catch (err) {
      if (is403Error(err)) onClearElevated?.();
      setErrorMsg(err?.message || 'Invalid PIN — Fingerprint Quick Unlock not enabled.');
    } finally {
      setBioBusy(false);
    }
  }

  async function handleSavePushConfig(e) {
    e.preventDefault();
    if (!api?.hostUpdatePushConfig || pushSaving) return;
    setPushSaving(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      await api.hostUpdatePushConfig({
        enabled: pushEnabled,
        ntfyUrl: ntfyUrl.trim(),
        webhookUrl: webhookUrl.trim(),
      });
      setStatusMsg('Push notification settings saved.');
    } catch (err) {
      setErrorMsg(err?.message || 'Failed to save push configuration.');
    } finally {
      setPushSaving(false);
    }
  }

  async function handleTestPush() {
    if (!api?.testNotification || pushTesting) return;
    setPushTesting(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      await api.testNotification();
      setStatusMsg('Test push notification sent.');
    } catch (err) {
      setErrorMsg(err?.message || 'Failed to send test push.');
    } finally {
      setPushTesting(false);
    }
  }

  async function handleDownloadApk() {
    const apk = health?.apk || {};
    if (!health?.apk || apk.exists === false) {
      setErrorMsg('No APK build found on laptop bridge.');
      return;
    }
    setErrorMsg('');
    setStatusMsg('Downloading & launching APK installer...');
    try {
      await nativeDownloadAndInstallApk({
        url: `${normalizeServerUrl(serverUrl)}/api/host/apk/download`,
        token,
        filename: apk.filename || 'antigravity-pocket-debug.apk',
        fallbackBlobFn: () => api.downloadApkBlob(),
      });
      setStatusMsg('APK download / installer ready.');
    } catch (err) {
      setErrorMsg(err?.message || 'Failed to download APK.');
    }
  }

  async function handlePowerAction(act) {
    if (!api?.hostPower || powerBusy) return;
    let auth = null;
    try {
      auth = await onRequestPin?.({
        title: `Confirm ${act.label}`,
        description: `Execute "${act.label}" on the host laptop now?`,
        danger: act.danger,
      });
    } catch (err) {
      setErrorMsg(err?.message || 'PIN verification canceled.');
      return;
    }
    const { pin, elevatedToken: authElev } = extractAuth(auth);
    if (!pin && !authElev) return;

    setPowerBusy(act.id);
    setErrorMsg('');
    setStatusMsg('');
    try {
      if (api.hostPower.length >= 2) {
        await api.hostPower(act.id, pin);
      } else {
        await api.hostPower({ action: act.id, pin, elevatedToken: authElev || undefined });
      }
      setStatusMsg(`${act.label} command sent.`);
    } catch (err) {
      if (is403Error(err)) onClearElevated?.();
      setErrorMsg(err?.message || `Failed to execute ${act.label}.`);
    } finally {
      setPowerBusy('');
    }
  }

  async function handleToggleLogs() {
    const nextOpen = !logsOpen;
    setLogsOpen(nextOpen);
    if (!nextOpen || !api?.hostLogs) return;
    setLogsLoading(true);
    setErrorMsg('');
    try {
      const res = await api.hostLogs(80);
      let text = '(No log lines)';
      if (typeof res === 'string') {
        text = res;
      } else if (Array.isArray(res?.lines)) {
        text = res.lines.join('\n') || '(No log lines)';
      } else if (Array.isArray(res?.logs)) {
        text =
          res.logs
            .map((entry) =>
              typeof entry === 'string'
                ? entry
                : `[${entry?.ts || ''}] [${String(entry?.level || 'info').toUpperCase()}] ${entry?.message || ''}`,
            )
            .join('\n') || '(No log lines)';
      } else if (typeof res?.logs === 'string') {
        text = res.logs || '(No log lines)';
      }
      setLogsText(text);
    } catch (err) {
      setErrorMsg(err?.message || 'Failed to load host logs.');
    } finally {
      setLogsLoading(false);
    }
  }

  async function handlePanicKill() {
    if (!api?.hostPanic || panicBusy) return;
    let auth = null;
    try {
      auth = await onRequestPin?.({
        title: 'PANIC KILL SWITCH',
        description: rotateSecret
          ? 'Stop ALL agents & terminals AND rotate pairing secret (revokes all phones)?'
          : 'Immediately stop ALL running agents & terminal processes?',
        danger: true,
      });
    } catch (err) {
      setErrorMsg(err?.message || 'PIN verification canceled.');
      return;
    }
    const { pin, elevatedToken: authElev } = extractAuth(auth);
    if (!pin && !authElev) return;

    setPanicBusy(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      const res = await api.hostPanic({
        pin,
        elevatedToken: authElev || undefined,
        rotateSecret,
      });
      setStatusMsg('Panic stop executed: all agents and terminals terminated.');
      onPanicDone?.(res);
    } catch (err) {
      if (is403Error(err)) onClearElevated?.();
      setErrorMsg(err?.message || 'Panic kill switch failed.');
    } finally {
      setPanicBusy(false);
    }
  }

  // Screen Peek touch & input handlers
  async function ensureTokenForInput() {
    if (isElevatedValid && elevatedToken) return elevatedToken;
    try {
      return (await onEnsureElevated?.()) || '';
    } catch (err) {
      if (is403Error(err)) onClearElevated?.();
      setErrorMsg(err?.message || 'PIN verification canceled or failed.');
      return '';
    }
  }

  async function handleToggleTouchControl() {
    if (touchUnlocked) {
      setTouchUnlocked(false);
      setDragStart(null);
      return;
    }
    const elevTok = await ensureTokenForInput();
    if (elevTok) {
      setTouchUnlocked(true);
    }
  }

  function handleSelectMonitor(monitorId) {
    setSelectedMonitor(monitorId);
    setDragStart(null);
    fetchFrame(monitorId);
  }

  async function handleScreenTap(e, { rotated = false } = {}) {
    if (isPinchingRef.current) return;
    const targetEl = e.currentTarget || screenImgRef.current;
    if (!touchUnlocked || !targetEl || !api?.screenInput) return;
    const rect = targetEl.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const rawU = (e.clientX - rect.left) / rect.width;
    const rawV = (e.clientY - rect.top) / rect.height;
    const nx = Math.max(0, Math.min(1, rotated ? rawV : rawU));
    const ny = Math.max(0, Math.min(1, rotated ? 1 - rawU : rawV));

    if (tapMode === 'drag') {
      if (!dragStart) {
        setDragStart({ nx, ny, xPct: nx * 100, yPct: ny * 100 });
        return;
      }
      const startPt = dragStart;
      setDragStart(null);
      setTapDot({ xPct: nx * 100, yPct: ny * 100, key: Date.now() });
      setTimeout(() => setTapDot(null), 650);

      const elevTok = await ensureTokenForInput();
      if (!elevTok) return;
      setInputBusy(true);
      setErrorMsg('');
      try {
        await api.screenInput({
          action: 'drag',
          fromNx: startPt.nx,
          fromNy: startPt.ny,
          toNx: nx,
          toNy: ny,
          monitor: selectedMonitor,
          elevatedToken: elevTok,
        });
        setTimeout(() => fetchFrame(), 220);
      } catch (err) {
        if (is403Error(err)) onClearElevated?.();
        setErrorMsg(err?.message || 'Screen drag failed.');
      } finally {
        setInputBusy(false);
      }
      return;
    }

    setTapDot({ xPct: nx * 100, yPct: ny * 100, key: Date.now() });
    setTimeout(() => setTapDot(null), 650);

    const elevTok = await ensureTokenForInput();
    if (!elevTok) return;
    setInputBusy(true);
    setErrorMsg('');
    try {
      await api.screenInput({
        action: tapMode,
        nx,
        ny,
        monitor: selectedMonitor,
        elevatedToken: elevTok,
      });
      setTimeout(() => fetchFrame(), 220);
    } catch (err) {
      if (is403Error(err)) onClearElevated?.();
      setErrorMsg(err?.message || 'Screen tap failed.');
    } finally {
      setInputBusy(false);
    }
  }

  function openFullscreenPeek() {
    setFsHudVisible(true);
    setScreenFullscreen(true);
    if (monitors.length === 0) loadScreenInfo();
    if (!frameUrl) fetchFrame();
  }

  function closeFullscreenPeek() {
    setScreenFullscreen(false);
    setFsKeyboardOpen(false);
    setFsQuickKeysOpen(false);
    try {
      window.screen?.orientation?.unlock?.();
    } catch {
      // Ignore
    }
  }

  function stepZoom(delta) {
    setFsZoom((prev) => {
      const next = Math.round((prev + delta) * 100) / 100;
      return Math.max(1, Math.min(3.5, next));
    });
  }

  function handleStageTouchStart(e) {
    if (e.touches.length === 2) {
      if (pinchTimerRef.current) {
        clearTimeout(pinchTimerRef.current);
        pinchTimerRef.current = null;
      }
      isPinchingRef.current = true;
      touchStartDistRef.current = getTouchDistance(e.touches);
      touchStartZoomRef.current = fsZoom;
    }
  }

  function handleStageTouchMove(e) {
    if (e.touches.length === 2 && touchStartDistRef.current > 0) {
      isPinchingRef.current = true;
      const dist = getTouchDistance(e.touches);
      if (dist > 0) {
        const scaled = touchStartZoomRef.current * (dist / touchStartDistRef.current);
        const clamped = Math.max(1, Math.min(3.5, Math.round(scaled * 100) / 100));
        setFsZoom(clamped);
      }
    }
  }

  function handleStageTouchEnd(e) {
    if (e.touches.length < 2 && isPinchingRef.current) {
      touchStartDistRef.current = 0;
      if (pinchTimerRef.current) clearTimeout(pinchTimerRef.current);
      pinchTimerRef.current = setTimeout(() => {
        isPinchingRef.current = false;
        pinchTimerRef.current = null;
      }, 180);
    }
  }

  async function sendScreenKeyOrScroll(payload) {
    if (!api?.screenInput || inputBusy) return;
    const elevTok = await ensureTokenForInput();
    if (!elevTok) return;
    setInputBusy(true);
    setErrorMsg('');
    try {
      await api.screenInput({
        ...payload,
        ...(selectedMonitor !== undefined ? { monitor: selectedMonitor } : {}),
        elevatedToken: elevTok,
      });
      setTimeout(() => fetchFrame(), 220);
    } catch (err) {
      if (is403Error(err)) onClearElevated?.();
      setErrorMsg(err?.message || 'Screen input failed.');
    } finally {
      setInputBusy(false);
    }
  }

  function sendKeyPress(key) {
    return sendScreenKeyOrScroll({ action: 'key', key });
  }

  async function handleTypeSubmit(e) {
    e.preventDefault();
    if (!typeText) return;
    const text = typeText;
    setTypeText('');
    await sendScreenKeyOrScroll({ action: 'type', text });
  }

  // Apps & Clipboard handlers
  async function handlePullClipboard() {
    if (!api?.getClipboard || clipBusy) return;
    setClipBusy(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      const res = await api.getClipboard();
      const text = typeof res === 'string' ? res : res?.text ?? res?.clipboard ?? '';
      setClipText(text);
      setStatusMsg('Pulled laptop clipboard.');
    } catch (err) {
      setErrorMsg(err?.message || 'Failed to read laptop clipboard.');
    } finally {
      setClipBusy(false);
    }
  }

  async function handlePushClipboard() {
    if (!api?.setClipboard || clipBusy) return;
    const elevTok = await ensureTokenForInput();
    if (!elevTok) return;
    setClipBusy(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      await api.setClipboard({ text: clipText, elevatedToken: elevTok });
      setStatusMsg('Pushed clipboard text to laptop.');
    } catch (err) {
      if (is403Error(err)) onClearElevated?.();
      setErrorMsg(err?.message || 'Failed to push clipboard to laptop.');
    } finally {
      setClipBusy(false);
    }
  }

  async function handleCopyToPhone() {
    setErrorMsg('');
    const ok = await copyToClipboard(clipText);
    if (ok) {
      setStatusMsg('Copied text to phone clipboard.');
    } else {
      setErrorMsg('Unable to copy to phone clipboard.');
    }
  }

  async function handleLaunchApp(app) {
    if (!api?.launchApp || launchingAppId) return;
    const elevTok = await ensureTokenForInput();
    if (!elevTok) return;
    setLaunchingAppId(app.id);
    setErrorMsg('');
    setStatusMsg('');
    try {
      await api.launchApp({ appId: app.id, elevatedToken: elevTok });
      setStatusMsg(`Launched ${app.label} on laptop.`);
      setTimeout(() => loadProcessesAndWindows(), 600);
    } catch (err) {
      if (is403Error(err)) onClearElevated?.();
      setErrorMsg(err?.message || `Failed to launch ${app.label}.`);
    } finally {
      setLaunchingAppId('');
    }
  }

  async function handleFocusAndPeek(win) {
    if (!api?.focusWindow || procBusyKey) return;
    const elevTok = await ensureTokenForInput();
    if (!elevTok) return;
    const key = `focus-${win.pid ?? ''}-${win.hwnd ?? ''}`;
    setProcBusyKey(key);
    setErrorMsg('');
    setStatusMsg('');
    try {
      await api.focusWindow({
        pid: win.pid,
        hwnd: win.hwnd,
        elevatedToken: elevTok,
      });
      setSubTab('screen');
      setTimeout(() => fetchFrame(), 250);
    } catch (err) {
      if (is403Error(err)) onClearElevated?.();
      setErrorMsg(err?.message || 'Failed to focus window.');
    } finally {
      setProcBusyKey('');
    }
  }

  async function handleKillProcess(proc) {
    if (!api?.killProcess || procBusyKey || !proc?.pid) return;
    const label = proc.name || proc.processName || `PID ${proc.pid}`;
    let auth = null;
    try {
      auth = await onRequestPin?.({
        title: 'Kill Process',
        description: `Terminate "${label}" (PID ${proc.pid}) on the laptop?`,
        danger: true,
      });
    } catch (err) {
      setErrorMsg(err?.message || 'PIN verification canceled.');
      return;
    }
    const { pin, elevatedToken: authElev } = extractAuth(auth);
    if (!pin && !authElev) return;

    const key = `kill-${proc.pid}`;
    setProcBusyKey(key);
    setErrorMsg('');
    setStatusMsg('');
    try {
      await api.killProcess({
        pid: proc.pid,
        name: proc.name || proc.processName,
        pin,
        elevatedToken: authElev || undefined,
      });
      setStatusMsg(`Terminated ${label} (PID ${proc.pid}).`);
      await loadProcessesAndWindows();
    } catch (err) {
      if (is403Error(err)) onClearElevated?.();
      setErrorMsg(err?.message || `Failed to kill ${label}.`);
    } finally {
      setProcBusyKey('');
    }
  }

  const batteryPct = health?.battery?.percent ?? health?.batteryPercent;
  const batteryCharging = Boolean(health?.battery?.charging ?? health?.batteryCharging);
  const cpuPct = health?.cpu?.percent ?? health?.cpuPercent;
  const ramPct = health?.memPercent ?? health?.ram?.percent ?? health?.ramPercent;
  const diskPct =
    health?.disks?.[0]?.usedPercent ?? health?.disk?.percent ?? health?.diskPercent;
  const listeningPorts = Array.isArray(health?.ports)
    ? health.ports
    : Array.isArray(health?.listeningPorts)
      ? health.listeningPorts
      : [];
  const autostartInstalled = Boolean(
    health?.autostartInstalled ?? health?.autostart?.installed ?? health?.autostartEnabled ?? health?.autostart,
  );
  const apkInfo = health?.apk || null;
  const isPermanentTunnel = Boolean(health?.tunnel?.permanent);

  const normalizedQuery = procQuery.trim().toLowerCase();
  const filteredWindows = useMemo(() => {
    if (!normalizedQuery) return windowsList;
    return windowsList.filter((w) => {
      const hay = `${w?.windowTitle || w?.title || ''} ${w?.name || w?.processName || ''} ${w?.pid || ''}`.toLowerCase();
      return hay.includes(normalizedQuery);
    });
  }, [windowsList, normalizedQuery]);

  const filteredProcesses = useMemo(() => {
    if (!normalizedQuery) return processesList;
    return processesList.filter((p) => {
      const hay = `${p?.name || p?.processName || ''} ${p?.windowTitle || p?.title || ''} ${p?.pid || ''}`.toLowerCase();
      return hay.includes(normalizedQuery);
    });
  }, [processesList, normalizedQuery]);

  return (
    <div className="tab-screen mc-screen">
      <header className="top-bar mc-header">
        <button
          type="button"
          className="icon-btn"
          onClick={onOpenMenu}
          aria-label="Open sessions and workspaces drawer"
        >
          <Menu size={20} />
        </button>

        <div className="top-bar-center">
          <div className="top-bar-title-row">
            <Monitor size={16} className="text-cyan" />
            <h1 className="top-bar-title">Host Control</h1>
          </div>
          <div className="top-bar-meta">
            <span className="text-muted meta-sub-text">
              {health?.hostname || 'Laptop telemetry & remote desktop'}
            </span>
          </div>
        </div>

        <button
          type="button"
          className="icon-btn"
          onClick={() => {
            if (subTab === 'laptop') loadLaptopHealth();
            else if (subTab === 'screen') fetchFrame();
            else if (subTab === 'apps') loadProcessesAndWindows();
          }}
          disabled={healthLoading || frameLoading || procLoading}
          aria-label="Refresh host view"
        >
          <RefreshCw
            size={18}
            className={healthLoading || frameLoading || procLoading ? 'spin' : ''}
          />
        </button>
      </header>

      <nav className="mc-subtabs" aria-label="Host sections">
        <button
          type="button"
          className={`filter-pill mc-subtab-btn ${subTab === 'laptop' ? 'is-active' : ''}`}
          onClick={() => setSubTab('laptop')}
        >
          <Cpu size={14} />
          <span>Laptop</span>
        </button>
        <button
          type="button"
          className={`filter-pill mc-subtab-btn ${subTab === 'screen' ? 'is-active' : ''}`}
          onClick={() => setSubTab('screen')}
        >
          <Monitor size={14} />
          <span>Screen Peek</span>
        </button>
        <button
          type="button"
          className={`filter-pill mc-subtab-btn ${subTab === 'apps' ? 'is-active' : ''}`}
          onClick={() => setSubTab('apps')}
        >
          <LayoutGrid size={14} />
          <span>Apps &amp; Clip</span>
        </button>
      </nav>

      <main className="tab-scroll sentry-tab-scroll mc-scroll">
        {errorMsg && (
          <div className="banner banner-error">
            <AlertTriangle size={15} />
            <span>{errorMsg}</span>
          </div>
        )}
        {statusMsg && (
          <div className="banner banner-success">
            <CheckCircle2 size={15} />
            <span>{statusMsg}</span>
          </div>
        )}

        {/* LAPTOP SUB-TAB */}
        {subTab === 'laptop' && (
          <div className="mc-stack">
            {/* Telemetry Grid */}
            <section className="card sentry-section-card mc-card">
              <div className="card-header-row">
                <span className="card-title">
                  <Cpu size={15} className="text-cyan" />
                  Live Telemetry
                </span>
                <div className="mc-badge-row">
                  <span
                    className={`sentry-status-chip ${
                      isPermanentTunnel ? 'chip-active' : 'chip-muted'
                    }`}
                  >
                    {isPermanentTunnel ? 'Permanent Named Tunnel' : 'Quick Tunnel'}
                  </span>
                  <span className="sentry-status-chip chip-active">
                    <Wifi size={11} />
                    {health?.tunnel?.status || health?.tunnelStatus || 'Online'}
                  </span>
                </div>
              </div>

              <div className="mc-telemetry-grid">
                <div className="sentry-strip-tile">
                  <span className="sentry-metric-label">
                    {batteryCharging ? <BatteryCharging size={12} /> : <Battery size={12} />} Battery
                  </span>
                  <span className="sentry-metric-val">
                    {batteryPct !== undefined && batteryPct !== null
                      ? `${Math.round(Number(batteryPct))}%${batteryCharging ? ' ⚡' : ''}`
                      : 'AC'}
                  </span>
                </div>
                <div className="sentry-strip-tile">
                  <span className="sentry-metric-label">CPU</span>
                  <span className="sentry-metric-val">{formatPercent(cpuPct)}</span>
                </div>
                <div className="sentry-strip-tile">
                  <span className="sentry-metric-label">RAM</span>
                  <span className="sentry-metric-val">{formatPercent(ramPct)}</span>
                </div>
                <div className="sentry-strip-tile">
                  <span className="sentry-metric-label">
                    <HardDrive size={12} /> Disk
                  </span>
                  <span className="sentry-metric-val">{formatPercent(diskPct)}</span>
                </div>
                <div className="sentry-strip-tile">
                  <span className="sentry-metric-label">Uptime</span>
                  <span className="sentry-metric-val">
                    {formatUptime(health?.uptimeSec ?? health?.uptime)}
                  </span>
                </div>
                <div className="sentry-strip-tile">
                  <span className="sentry-metric-label">Host</span>
                  <span className="sentry-metric-val truncate">{health?.hostname || '—'}</span>
                </div>
              </div>

              {listeningPorts.length > 0 && (
                <div className="mc-ports-line text-muted meta-sub-text">
                  Listening ports: {listeningPorts.map((p) => (typeof p === 'object' ? p.port : p)).join(', ')}
                </div>
              )}
            </section>

            {/* Keep Awake, Biometric Quick Unlock & 24/7 Auto-Start */}
            <section className="card sentry-section-card mc-card">
              <div className="card-header-row">
                <span className="card-title">
                  <Zap size={15} className="text-indigo" />
                  Availability &amp; Service
                </span>
              </div>

              <div className="mc-stack">
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(health?.keepAwake)}
                  disabled={awakeBusy}
                  className={`toggle-tile ${health?.keepAwake ? 'is-on' : ''}`}
                  onClick={handleToggleAwake}
                >
                  <div className="toggle-tile-text">
                    <span className="toggle-tile-label">Keep Awake</span>
                    <span className="toggle-tile-desc">Prevent laptop from sleeping while plugged in</span>
                  </div>
                  <span className={`mini-switch ${health?.keepAwake ? 'is-on' : ''}`}>
                    <span className="mini-switch-thumb" />
                  </span>
                </button>

                <button
                  type="button"
                  role="switch"
                  aria-checked={bioEnabled}
                  disabled={bioBusy || (!bioAvailable && !bioEnabled)}
                  className={`toggle-tile ${bioEnabled ? 'is-on' : ''}`}
                  onClick={handleToggleBiometric}
                >
                  <div className="toggle-tile-text">
                    <span className="toggle-tile-label">
                      <Fingerprint size={14} className="text-cyan" /> Fingerprint Quick Unlock
                    </span>
                    <span className="toggle-tile-desc">
                      {bioAvailable
                        ? bioEnabled
                          ? 'Enabled for elevated terminal, screen touch, and protected actions'
                          : 'Use device fingerprint instead of typing your 6-digit PIN'
                        : bioInfo?.reason || 'Biometric sensor unavailable in this environment'}
                    </span>
                  </div>
                  <span className={`mini-switch ${bioEnabled ? 'is-on' : ''}`}>
                    <span className="mini-switch-thumb" />
                  </span>
                </button>

                <div className="mc-service-row">
                  <div>
                    <div className="toggle-tile-label">24/7 Auto-Start Service</div>
                    <div className="toggle-tile-desc">
                      Status: {autostartInstalled ? 'Installed' : 'Not installed'}
                    </div>
                  </div>
                  <button
                    type="button"
                    className={`btn btn-xs ${autostartInstalled ? 'btn-danger' : 'btn-primary'}`}
                    disabled={autostartBusy}
                    onClick={handleToggleAutostart}
                  >
                    {autostartBusy ? (
                      <Loader2 size={13} className="spin" />
                    ) : (
                      <Lock size={13} />
                    )}
                    <span>{autostartInstalled ? 'Uninstall' : 'Install'}</span>
                  </button>
                </div>
              </div>
            </section>

            {/* Push Notifications Config */}
            <section className="card sentry-section-card mc-card">
              <div className="card-header-row">
                <span className="card-title">
                  <Bell size={15} className="text-cyan" />
                  Push Notifications (ntfy.sh / Webhook)
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={pushEnabled}
                  className={`mini-switch ${pushEnabled ? 'is-on' : ''}`}
                  onClick={() => setPushEnabled((v) => !v)}
                  aria-label="Enable push notifications"
                >
                  <span className="mini-switch-thumb" />
                </button>
              </div>

              <form className="mc-stack" onSubmit={handleSavePushConfig}>
                <input
                  type="url"
                  className="input input-sm"
                  placeholder="ntfy.sh topic URL (e.g. https://ntfy.sh/my-pocket)"
                  value={ntfyUrl}
                  onChange={(e) => setNtfyUrl(e.target.value)}
                />
                <input
                  type="url"
                  className="input input-sm"
                  placeholder="Webhook URL (optional)"
                  value={webhookUrl}
                  onChange={(e) => setWebhookUrl(e.target.value)}
                />
                <div className="mc-row-actions">
                  <button
                    type="submit"
                    className="btn btn-primary btn-xs flex-1"
                    disabled={pushSaving}
                  >
                    {pushSaving ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
                    <span>Save</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    disabled={pushTesting}
                    onClick={handleTestPush}
                  >
                    {pushTesting ? <Loader2 size={13} className="spin" /> : <Send size={13} />}
                    <span>Test Push</span>
                  </button>
                </div>
              </form>
            </section>

            {/* Pocket APK Self-Update */}
            <section className="card sentry-section-card mc-card">
              <div className="card-header-row">
                <span className="card-title">
                  <Download size={15} className="text-cyan" />
                  Pocket APK Self-Update
                </span>
                {(!apkInfo || apkInfo.exists === false) && (
                  <span className="sentry-status-chip chip-muted">APK Missing</span>
                )}
              </div>
              {apkInfo && apkInfo.exists !== false ? (
                <div className="mc-apk-meta text-muted meta-sub-text">
                  <div>
                    Built:{' '}
                    {apkInfo.updatedAt || apkInfo.builtAt || apkInfo.timestamp || 'Unknown'}
                  </div>
                  <div>
                    Size: {formatBytes(apkInfo.sizeBytes ?? apkInfo.size)} • SHA-256:{' '}
                    {apkInfo.sha256 ? String(apkInfo.sha256).slice(0, 12) : '—'}
                  </div>
                </div>
              ) : (
                <div className="text-muted meta-sub-text">
                  {apkInfo?.exists === false
                    ? 'No APK build found on laptop bridge yet.'
                    : 'Fetch latest Android build directly from your laptop bridge.'}
                </div>
              )}
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                disabled={!apkInfo || apkInfo.exists === false}
                onClick={handleDownloadApk}
              >
                <Download size={13} />
                <span>Download &amp; Install APK</span>
              </button>
            </section>

            {/* Power Controls */}
            <section className="card sentry-section-card mc-card">
              <div className="card-header-row">
                <span className="card-title">
                  <Power size={15} className="text-amber" />
                  Laptop Power Controls (PIN)
                </span>
              </div>
              <div className="mc-power-grid">
                {POWER_ACTIONS.map((act) => (
                  <button
                    key={act.id}
                    type="button"
                    className={`btn btn-xs ${act.danger ? 'btn-danger' : 'btn-secondary'}`}
                    disabled={Boolean(powerBusy)}
                    onClick={() => handlePowerAction(act)}
                  >
                    {powerBusy === act.id ? (
                      <Loader2 size={13} className="spin" />
                    ) : (
                      <Lock size={13} />
                    )}
                    <span>{act.label}</span>
                  </button>
                ))}
              </div>
            </section>

            {/* Host Logs */}
            <section className="card sentry-section-card mc-card">
              <div className="card-header-row">
                <span className="card-title">
                  <FileText size={15} className="text-cyan" />
                  Host Logs
                </span>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  onClick={handleToggleLogs}
                >
                  {logsOpen ? 'Hide Logs' : 'Show Logs'}
                </button>
              </div>
              {logsOpen && (
                logsLoading ? (
                  <div className="mc-loading-row">
                    <Loader2 size={15} className="spin" />
                    <span>Loading logs...</span>
                  </div>
                ) : (
                  <pre className="mc-console-box">{logsText || '(No logs)'}</pre>
                )
              )}
            </section>

            {/* Red Panic Kill Switch */}
            <section className="card sentry-section-card mc-panic-card">
              <div className="card-header-row">
                <span className="card-title text-red">
                  <ShieldAlert size={16} />
                  Emergency Panic Kill Switch
                </span>
              </div>
              <label className="mc-checkbox-row">
                <input
                  type="checkbox"
                  checked={rotateSecret}
                  onChange={(e) => setRotateSecret(e.target.checked)}
                />
                <span>Also rotate secret &amp; revoke phones</span>
              </label>
              <button
                type="button"
                className="btn btn-danger btn-block"
                disabled={panicBusy}
                onClick={handlePanicKill}
              >
                {panicBusy ? <Loader2 size={15} className="spin" /> : <ShieldAlert size={15} />}
                <span>STOP ALL AGENTS &amp; TERMINALS</span>
              </button>
            </section>
          </div>
        )}

        {/* SCREEN PEEK SUB-TAB */}
        {subTab === 'screen' && (
          <div className="mc-stack">
            <section className="card sentry-section-card mc-card">
              <div className="mc-screen-toolbar">
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  disabled={frameLoading}
                  onClick={() => fetchFrame()}
                >
                  <RefreshCw size={13} className={frameLoading ? 'spin' : ''} />
                  <span>Refresh</span>
                </button>

                <div className="mc-pill-group" role="group" aria-label="Auto refresh">
                  {REFRESH_MODES.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className={`filter-pill ${refreshMode === m.id ? 'is-active' : ''}`}
                      onClick={() => setRefreshMode(m.id)}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>

                <div className="mc-pill-group" role="group" aria-label="Stream quality">
                  {Object.entries(QUALITY_PRESETS).map(([key, preset]) => (
                    <button
                      key={key}
                      type="button"
                      className={`filter-pill ${qualityKey === key ? 'is-active' : ''}`}
                      onClick={() => setQualityKey(key)}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  className="btn btn-primary btn-xs"
                  onClick={openFullscreenPeek}
                  aria-label="Open screen peek in full screen"
                >
                  <Maximize2 size={13} />
                  <span>Full Screen</span>
                </button>
              </div>

              {monitors.length > 1 && (
                <div className="mc-pill-group" role="group" aria-label="Monitor switcher">
                  {monitors.map((m, idx) => (
                    <button
                      key={`mon-${m.id}-${idx}`}
                      type="button"
                      className={`filter-pill ${selectedMonitor === m.id ? 'is-active' : ''}`}
                      onClick={() => handleSelectMonitor(m.id)}
                    >
                      <Monitor size={11} />
                      <span>{m.label || `Display ${idx + 1}`}</span>
                    </button>
                  ))}
                </div>
              )}

              <div className="mc-touch-bar">
                <button
                  type="button"
                  className={`btn btn-xs ${touchUnlocked ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={handleToggleTouchControl}
                >
                  {touchUnlocked ? <Unlock size={13} /> : <Lock size={13} />}
                  <span>
                    {touchUnlocked ? 'Touch Control Unlocked' : 'Unlock Touch Control (PIN)'}
                  </span>
                </button>

                {touchUnlocked && (
                  <div className="mc-pill-group" role="group" aria-label="Tap mode">
                    {TAP_MODES.map((mode) => (
                      <button
                        key={mode.id}
                        type="button"
                        className={`filter-pill ${tapMode === mode.id ? 'is-active' : ''}`}
                        onClick={() => setTapMode(mode.id)}
                      >
                        <MousePointer size={11} />
                        <span>{mode.label}</span>
                      </button>
                    ))}
                  </div>
                )}

                {touchUnlocked && tapMode === 'drag' && (
                  <div className="mc-drag-hint">
                    <span>
                      {dragStart
                        ? 'Drag start marked — tap destination to drop.'
                        : 'Drag mode: tap start point, then tap destination.'}
                    </span>
                    {dragStart && (
                      <button
                        type="button"
                        className="btn-link"
                        onClick={() => setDragStart(null)}
                      >
                        Cancel
                      </button>
                    )}
                  </div>
                )}
              </div>

              <div className="mc-screen-stage">
                {frameUrl ? (
                  <div className="mc-screen-frame-wrap">
                    <img
                      ref={screenImgRef}
                      src={frameUrl}
                      alt="Laptop desktop screen peek"
                      className={`mc-screen-img ${touchUnlocked ? 'is-interactive' : ''}`}
                      onClick={(e) => handleScreenTap(e, { rotated: false })}
                    />
                    <button
                      type="button"
                      className="mc-screen-expand-fab"
                      onClick={(e) => {
                        e.stopPropagation();
                        openFullscreenPeek();
                      }}
                      aria-label="Expand screen peek to full screen"
                      title="Full Screen"
                    >
                      <Maximize2 size={15} />
                    </button>
                    {dragStart && (
                      <span
                        className="mc-drag-start-marker"
                        style={{ left: `${dragStart.xPct}%`, top: `${dragStart.yPct}%` }}
                        title="Drag start"
                      />
                    )}
                    {tapDot && (
                      <span
                        key={tapDot.key}
                        className="mc-tap-ripple"
                        style={{ left: `${tapDot.xPct}%`, top: `${tapDot.yPct}%` }}
                      />
                    )}
                  </div>
                ) : (
                  <div className="mc-loading-row">
                    {frameLoading ? (
                      <>
                        <Loader2 size={16} className="spin" />
                        <span>Capturing laptop desktop...</span>
                      </>
                    ) : (
                      <span>Tap Refresh to capture desktop.</span>
                    )}
                  </div>
                )}
              </div>
            </section>

            {/* Virtual Keyboard & Scroll Bar */}
            <section className="card sentry-section-card mc-card">
              <div className="card-header-row">
                <span className="card-title">
                  <Keyboard size={15} className="text-cyan" />
                  Virtual Keyboard &amp; Scroll
                </span>
                <div className="mc-row-actions">
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    disabled={inputBusy}
                    onClick={() => sendScreenKeyOrScroll({ action: 'scroll', deltaY: 320 })}
                    aria-label="Scroll up"
                  >
                    <ArrowUp size={13} />
                    <span>Up</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    disabled={inputBusy}
                    onClick={() => sendScreenKeyOrScroll({ action: 'scroll', deltaY: -320 })}
                    aria-label="Scroll down"
                  >
                    <ArrowDown size={13} />
                    <span>Down</span>
                  </button>
                </div>
              </div>

              <form className="paste-row" onSubmit={handleTypeSubmit}>
                <input
                  type="text"
                  className="input input-sm"
                  placeholder="Type text onto laptop..."
                  value={typeText}
                  onChange={(e) => setTypeText(e.target.value)}
                />
                <button
                  type="submit"
                  className="btn btn-primary btn-xs"
                  disabled={inputBusy || !typeText}
                >
                  <Send size={13} />
                  <span>Type</span>
                </button>
              </form>

              <div className="mc-quick-chips">
                {QUICK_KEYS.map((k) => (
                  <button
                    key={k}
                    type="button"
                    className="filter-pill"
                    disabled={inputBusy}
                    onClick={() => sendScreenKeyOrScroll({ action: 'key', key: k })}
                  >
                    {k}
                  </button>
                ))}
              </div>
            </section>
          </div>
        )}

        {/* APPS & CLIPBOARD SUB-TAB */}
        {subTab === 'apps' && (
          <div className="mc-stack">
            {/* Clipboard Sync */}
            <section className="card sentry-section-card mc-card">
              <div className="card-header-row">
                <span className="card-title">
                  <Clipboard size={15} className="text-cyan" />
                  Clipboard Sync
                </span>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  disabled={clipBusy}
                  onClick={handlePullClipboard}
                >
                  {clipBusy ? <Loader2 size={13} className="spin" /> : <Download size={13} />}
                  <span>Pull Laptop Clipboard</span>
                </button>
              </div>

              <textarea
                className="mc-textarea mc-clip-textarea"
                rows={4}
                placeholder="Laptop or phone clipboard text..."
                value={clipText}
                onChange={(e) => setClipText(e.target.value)}
              />

              <div className="mc-row-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-xs flex-1"
                  disabled={clipBusy}
                  onClick={handlePushClipboard}
                >
                  <Send size={13} />
                  <span>Push Phone Clipboard to Laptop</span>
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  disabled={!clipText}
                  onClick={handleCopyToPhone}
                >
                  <Copy size={13} />
                  <span>Copy to Phone</span>
                </button>
              </div>
            </section>

            {/* Quick App Launcher */}
            <section className="card sentry-section-card mc-card">
              <div className="card-header-row">
                <span className="card-title">
                  <LayoutGrid size={15} className="text-indigo" />
                  Quick App Launcher
                </span>
              </div>
              <div className="mc-launcher-grid">
                {QUICK_APPS.map((app) => (
                  <button
                    key={app.id}
                    type="button"
                    className="btn btn-secondary btn-xs mc-launcher-btn"
                    disabled={Boolean(launchingAppId)}
                    onClick={() => handleLaunchApp(app)}
                  >
                    {launchingAppId === app.id ? (
                      <Loader2 size={13} className="spin" />
                    ) : (
                      <AppWindow size={13} className="text-cyan" />
                    )}
                    <span className="truncate">{app.label}</span>
                  </button>
                ))}
              </div>
            </section>

            {/* Open Windows & Processes */}
            <section className="card sentry-section-card mc-card">
              <div className="card-header-row">
                <span className="card-title">
                  <AppWindow size={15} className="text-cyan" />
                  Open Windows &amp; Processes
                </span>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  disabled={procLoading}
                  onClick={loadProcessesAndWindows}
                >
                  <RefreshCw size={13} className={procLoading ? 'spin' : ''} />
                  <span>Refresh</span>
                </button>
              </div>

              <div className="input-with-icon">
                <Search size={14} className="input-icon" />
                <input
                  type="search"
                  className="input input-sm"
                  placeholder="Filter windows or processes..."
                  value={procQuery}
                  onChange={(e) => setProcQuery(e.target.value)}
                />
              </div>

              <div className="mc-stack">
                <div className="mc-sub-heading">
                  Open Windows ({filteredWindows.length})
                </div>
                {procLoading && windowsList.length === 0 ? (
                  <div className="mc-loading-row">
                    <Loader2 size={15} className="spin" />
                    <span>Loading windows...</span>
                  </div>
                ) : filteredWindows.length === 0 ? (
                  <div className="drawer-empty">No matching open windows.</div>
                ) : (
                  <div className="mc-list">
                    {filteredWindows.slice(0, 30).map((win, idx) => {
                      const focusKey = `focus-${win.pid ?? ''}-${win.hwnd ?? ''}`;
                      const title =
                        win.windowTitle || win.title || win.name || win.processName || 'Window';
                      return (
                        <div
                          key={`win-${win.hwnd ?? win.pid ?? idx}`}
                          className="mc-proc-row"
                        >
                          <div className="mc-proc-main">
                            <div className="mc-proc-title truncate">{title}</div>
                            <div className="mc-proc-meta">
                              {win.name || win.processName || 'app'} • PID {win.pid ?? '—'}
                            </div>
                          </div>
                          <button
                            type="button"
                            className="btn btn-primary btn-xs"
                            disabled={Boolean(procBusyKey)}
                            onClick={() => handleFocusAndPeek(win)}
                          >
                            {procBusyKey === focusKey ? (
                              <Loader2 size={12} className="spin" />
                            ) : (
                              <Eye size={12} />
                            )}
                            <span>Focus &amp; Peek</span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}

                <div className="mc-sub-heading">
                  Processes ({filteredProcesses.length})
                </div>
                {procLoading && processesList.length === 0 ? (
                  <div className="mc-loading-row">
                    <Loader2 size={15} className="spin" />
                    <span>Loading processes...</span>
                  </div>
                ) : filteredProcesses.length === 0 ? (
                  <div className="drawer-empty">No matching processes.</div>
                ) : (
                  <div className="mc-list">
                    {filteredProcesses.slice(0, 50).map((proc, idx) => {
                      const killKey = `kill-${proc.pid}`;
                      const memMb =
                        proc.memoryMb ??
                        proc.memMb ??
                        proc.ramMb ??
                        (typeof proc.memoryBytes === 'number'
                          ? Math.round(proc.memoryBytes / (1024 * 1024))
                          : typeof proc.memBytes === 'number'
                            ? Math.round(proc.memBytes / (1024 * 1024))
                            : null);
                      const cpuPctVal = proc.cpuPercent ?? proc.cpu;
                      const cpuSecVal = proc.cpuSec;
                      return (
                        <div
                          key={`proc-${proc.pid ?? idx}-${proc.name ?? ''}`}
                          className="mc-proc-row"
                        >
                          <div className="mc-proc-main">
                            <div className="mc-proc-title truncate">
                              {proc.name || proc.processName || `PID ${proc.pid}`}
                            </div>
                            <div className="mc-proc-meta">
                              PID {proc.pid ?? '—'}
                              {cpuPctVal !== undefined && cpuPctVal !== null
                                ? ` • CPU ${Number(cpuPctVal).toFixed(1)}%`
                                : cpuSecVal !== undefined && cpuSecVal !== null
                                  ? ` • CPU ${Number(cpuSecVal).toFixed(1)}s`
                                  : ''}
                              {memMb !== null && memMb !== undefined ? ` • ${Math.round(Number(memMb))} MB` : ''}
                            </div>
                          </div>
                          <button
                            type="button"
                            className="btn btn-danger btn-xs"
                            disabled={Boolean(procBusyKey) || !proc.pid}
                            onClick={() => handleKillProcess(proc)}
                          >
                            {procBusyKey === killKey ? (
                              <Loader2 size={12} className="spin" />
                            ) : (
                              <Trash2 size={12} />
                            )}
                            <span>Kill</span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </section>
          </div>
        )}
      </main>

      {screenFullscreen && (() => {
        const fsAspect = imgNaturalSize.width / Math.max(1, imgNaturalSize.height);
        const availW = Math.max(
          200,
          Math.round(viewportSize.width * (!fsHudVisible && fsZoom === 1 ? 0.95 : 0.96)),
        );
        const availH = Math.max(
          200,
          Math.round(
            !fsHudVisible && fsZoom === 1
              ? viewportSize.height * 0.95
              : viewportSize.height - (fsHudVisible ? 124 : 20),
          ),
        );
        const rotBaseUnrotH = Math.min(availW, availH / fsAspect);
        const rotBaseUnrotW = rotBaseUnrotH * fsAspect;
        const rotBoxW = Math.round(rotBaseUnrotH * fsZoom);
        const rotBoxH = Math.round(rotBaseUnrotW * fsZoom);

        const handleImgLoad = (e) => {
          const nw = e.currentTarget?.naturalWidth;
          const nh = e.currentTarget?.naturalHeight;
          if (nw && nh) {
            setImgNaturalSize((prev) =>
              prev.width === nw && prev.height === nh ? prev : { width: nw, height: nh },
            );
          }
        };

        return (
        <div
          className="mc-fs-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="Full Screen Laptop Peek"
        >
          {fsHudVisible ? (
            <div className="mc-fs-hud">
              <div className="mc-fs-hud-row">
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  onClick={closeFullscreenPeek}
                >
                  <Minimize2 size={13} />
                  <span>Exit</span>
                </button>

                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  disabled={frameLoading}
                  onClick={() => fetchFrame()}
                  aria-label="Refresh screen"
                >
                  <RefreshCw size={13} className={frameLoading ? 'spin' : ''} />
                </button>

                <div className="mc-pill-group" role="group" aria-label="Full screen auto refresh">
                  {REFRESH_MODES.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className={`filter-pill ${refreshMode === m.id ? 'is-active' : ''}`}
                      onClick={() => setRefreshMode(m.id)}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>

                <div className="mc-pill-group" role="group" aria-label="Zoom controls">
                  <button
                    type="button"
                    className="filter-pill"
                    disabled={fsZoom <= 1}
                    onClick={() => stepZoom(-0.5)}
                    aria-label="Zoom out"
                  >
                    <ZoomOut size={12} />
                  </button>
                  <span className="mc-fs-zoom-label">{fsZoom}x</span>
                  <button
                    type="button"
                    className="filter-pill"
                    disabled={fsZoom >= 3.5}
                    onClick={() => stepZoom(0.5)}
                    aria-label="Zoom in"
                  >
                    <ZoomIn size={12} />
                  </button>
                </div>

                <button
                  type="button"
                  className={`filter-pill ${fsRotated ? 'is-active' : ''}`}
                  onClick={() => setFsRotated((r) => !r)}
                  aria-label="Rotate screen 90 degrees"
                  title="Rotate 90°"
                >
                  <RotateCw size={12} />
                  <span>90°</span>
                </button>

                <button
                  type="button"
                  className={`filter-pill ${fsQuickKeysOpen ? 'is-active' : ''}`}
                  onClick={() => setFsQuickKeysOpen((v) => !v)}
                  aria-label="Toggle quick hotkeys"
                  title="Quick Keys"
                >
                  <span>Keys</span>
                </button>

                <button
                  type="button"
                  className={`btn btn-xs ${fsKeyboardOpen ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() => setFsKeyboardOpen((v) => !v)}
                  aria-label="Toggle virtual keyboard"
                >
                  <Keyboard size={13} />
                </button>

                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  onClick={() => setFsHudVisible(false)}
                  aria-label="Hide controls"
                  title="Hide HUD"
                >
                  <EyeOff size={13} />
                </button>
              </div>

              <div className="mc-fs-hud-row">
                <button
                  type="button"
                  className={`btn btn-xs ${touchUnlocked ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={handleToggleTouchControl}
                >
                  {touchUnlocked ? <Unlock size={12} /> : <Lock size={12} />}
                  <span>{touchUnlocked ? 'Touch Unlocked' : 'Unlock Touch (PIN)'}</span>
                </button>

                {touchUnlocked && (
                  <div className="mc-pill-group" role="group" aria-label="Full screen tap mode">
                    {TAP_MODES.map((mode) => (
                      <button
                        key={mode.id}
                        type="button"
                        className={`filter-pill ${tapMode === mode.id ? 'is-active' : ''}`}
                        onClick={() => setTapMode(mode.id)}
                      >
                        <MousePointer size={11} />
                        <span>{mode.label}</span>
                      </button>
                    ))}
                  </div>
                )}

                {monitors.length > 1 && (
                  <div className="mc-pill-group" role="group" aria-label="Full screen monitor switcher">
                    {monitors.map((m, idx) => (
                      <button
                        key={`fs-mon-${m.id}-${idx}`}
                        type="button"
                        className={`filter-pill ${selectedMonitor === m.id ? 'is-active' : ''}`}
                        onClick={() => handleSelectMonitor(m.id)}
                      >
                        <Monitor size={11} />
                        <span>{m.label || `Display ${idx + 1}`}</span>
                      </button>
                    ))}
                  </div>
                )}

                {touchUnlocked && tapMode === 'drag' && dragStart && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    onClick={() => setDragStart(null)}
                  >
                    <X size={12} />
                    <span>Cancel Drag</span>
                  </button>
                )}

                {errorMsg && <span className="mc-fs-err truncate">{errorMsg}</span>}
              </div>

              {fsQuickKeysOpen && (
                <div className="mc-fs-hud-row" role="toolbar" aria-label="Quick hotkeys">
                  {FS_QUICK_KEYS.map((item) => (
                    <button
                      key={item.label}
                      type="button"
                      className="filter-pill"
                      disabled={inputBusy}
                      onClick={() => sendKeyPress(item.key)}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="mc-fs-mini-pill">
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={() => setFsHudVisible(true)}
                aria-label="Show controls"
              >
                <Eye size={13} />
                <span>HUD</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={closeFullscreenPeek}
                aria-label="Exit full screen"
              >
                <Minimize2 size={13} />
              </button>
            </div>
          )}

          <div
            className="mc-fs-stage"
            style={
              fsZoom > 1 || fsRotated
                ? { alignItems: 'flex-start', justifyContent: 'flex-start' }
                : undefined
            }
            onTouchStart={handleStageTouchStart}
            onTouchMove={handleStageTouchMove}
            onTouchEnd={handleStageTouchEnd}
            onTouchCancel={handleStageTouchEnd}
          >
            {frameUrl ? (
              fsRotated ? (
                <div
                  className="mc-fs-rot-wrap"
                  style={{
                    width: `${rotBoxW}px`,
                    height: `${rotBoxH}px`,
                    margin: 'auto',
                    position: 'relative',
                    flexShrink: 0,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <div
                    className="mc-fs-frame-wrap is-rotated"
                    style={{
                      width: `${rotBoxH}px`,
                      height: `${rotBoxW}px`,
                      flexShrink: 0,
                      transform: 'rotate(90deg)',
                      transformOrigin: 'center center',
                    }}
                  >
                    <img
                      src={frameUrl}
                      alt="Full screen laptop desktop peek"
                      className={`mc-fs-img is-rotated ${touchUnlocked ? 'is-interactive' : ''}`}
                      style={{ width: '100%', height: '100%', display: 'block' }}
                      onLoad={handleImgLoad}
                      onClick={(e) => handleScreenTap(e, { rotated: true })}
                    />
                    {dragStart && (
                      <span
                        className="mc-drag-start-marker"
                        style={{ left: `${dragStart.xPct}%`, top: `${dragStart.yPct}%` }}
                        title="Drag start"
                      />
                    )}
                    {tapDot && (
                      <span
                        key={tapDot.key}
                        className="mc-tap-ripple"
                        style={{ left: `${tapDot.xPct}%`, top: `${tapDot.yPct}%` }}
                      />
                    )}
                  </div>
                </div>
              ) : (
                <div
                  className="mc-fs-frame-wrap"
                  style={
                    fsZoom > 1
                      ? { width: `${Math.round(100 * fsZoom)}%`, margin: 'auto' }
                      : { margin: 'auto' }
                  }
                >
                  <img
                    src={frameUrl}
                    alt="Full screen laptop desktop peek"
                    className={`mc-fs-img ${fsZoom === 1 ? 'is-fit' : ''} ${
                      touchUnlocked ? 'is-interactive' : ''
                    }`}
                    style={
                      fsZoom === 1
                        ? {
                            maxWidth: !fsHudVisible ? '95vw' : '96vw',
                            maxHeight: fsHudVisible ? 'calc(100vh - 124px)' : '95vh',
                            width: 'auto',
                            height: 'auto',
                          }
                        : { width: '100%', height: 'auto' }
                    }
                    onLoad={handleImgLoad}
                    onClick={(e) => handleScreenTap(e, { rotated: false })}
                  />
                  {dragStart && (
                    <span
                      className="mc-drag-start-marker"
                      style={{ left: `${dragStart.xPct}%`, top: `${dragStart.yPct}%` }}
                      title="Drag start"
                    />
                  )}
                  {tapDot && (
                    <span
                      key={tapDot.key}
                      className="mc-tap-ripple"
                      style={{ left: `${tapDot.xPct}%`, top: `${tapDot.yPct}%` }}
                    />
                  )}
                </div>
              )
            ) : (
              <div className="mc-loading-row">
                {frameLoading ? (
                  <>
                    <Loader2 size={18} className="spin" />
                    <span>Capturing laptop desktop...</span>
                  </>
                ) : (
                  <span>Tap Refresh to capture desktop.</span>
                )}
              </div>
            )}
          </div>

          {fsKeyboardOpen && (
            <div className="mc-fs-kbd-sheet">
              <div className="mc-fs-kbd-top">
                <form className="paste-row flex-1" onSubmit={handleTypeSubmit}>
                  <input
                    type="text"
                    className="input input-sm"
                    placeholder="Type text onto laptop..."
                    value={typeText}
                    onChange={(e) => setTypeText(e.target.value)}
                  />
                  <button
                    type="submit"
                    className="btn btn-primary btn-xs"
                    disabled={inputBusy || !typeText}
                  >
                    <Send size={13} />
                    <span>Type</span>
                  </button>
                </form>

                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  disabled={inputBusy}
                  onClick={() => sendScreenKeyOrScroll({ action: 'scroll', deltaY: 320 })}
                  aria-label="Scroll up"
                >
                  <ArrowUp size={13} />
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  disabled={inputBusy}
                  onClick={() => sendScreenKeyOrScroll({ action: 'scroll', deltaY: -320 })}
                  aria-label="Scroll down"
                >
                  <ArrowDown size={13} />
                </button>
              </div>

              <div className="mc-quick-chips">
                {QUICK_KEYS.map((k) => (
                  <button
                    key={k}
                    type="button"
                    className="filter-pill"
                    disabled={inputBusy}
                    onClick={() => sendKeyPress(k)}
                  >
                    {k}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
        );
      })()}
    </div>
  );
}
