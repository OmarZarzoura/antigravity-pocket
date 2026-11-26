import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createApiClient } from './api/client.js';
import { createWsClient } from './api/ws.js';
import {
  clearCredentials,
  loadCredentials,
  saveCredentials,
  setLastSessionId,
} from './storage/credentials.js';
import { useCapacitorStatusBar } from './components/StatusBar.jsx';
import PairScreen from './components/PairScreen.jsx';
import SidebarDrawer from './components/SidebarDrawer.jsx';
import ChatView from './components/ChatView.jsx';
import ChatsScreen from './components/ChatsScreen.jsx';
import CodeTab from './components/CodeTab.jsx';
import HubTab from './components/HubTab.jsx';
import HostTab from './components/HostTab.jsx';
import PinConfirmModal from './components/PinConfirmModal.jsx';
import BottomTabs from './components/BottomTabs.jsx';
import {
  authenticateBiometric,
  clearBiometricQuickUnlock,
  getBiometricPinHelper,
  isBiometricAvailable,
  isBiometricEnabled,
} from './utils/biometric.js';
import { nativeShowNotification } from './utils/native.js';
import { Bell, Loader2, X } from 'lucide-react';

function mergeFetchedEvents(prevEvents, fetchedEvents) {
  const next = Array.isArray(fetchedEvents) ? fetchedEvents : [];
  if (!Array.isArray(prevEvents) || prevEvents.length === 0) return next;
  const recentFetchedUserTexts = new Set(
    next
      .filter((ev) => {
        const k = ev?.kind || ev?.type;
        return k === 'user_message' || k === 'user' || ev?.role === 'user';
      })
      .slice(-6)
      .map((ev) => String(ev?.text ?? ev?.content ?? '').trim())
      .filter(Boolean),
  );
  const pendingOptimistic = prevEvents.filter((ev) => {
    if (!ev?._optimistic) return false;
    const txt = String(ev?.text ?? ev?.content ?? '').trim();
    return Boolean(txt) && !recentFetchedUserTexts.has(txt);
  });
  return pendingOptimistic.length > 0 ? [...next, ...pendingOptimistic] : next;
}

export default function App() {
  useCapacitorStatusBar();

  const [booting, setBooting] = useState(true);
  const [creds, setCreds] = useState({
    serverUrl: '',
    pairingSecret: '',
    token: '',
    lastSessionId: '',
  });
  const [pairError, setPairError] = useState('');

  const [activeTab, setActiveTab] = useState('chats');
  const [status, setStatus] = useState(null);
  const [sentry, setSentry] = useState(null);
  const [sentryControlData, setSentryControlData] = useState(null);
  const [loadingSentry, setLoadingSentry] = useState(false);

  const [workspaces, setWorkspaces] = useState([]);
  const [selectedWorkspace, setSelectedWorkspace] = useState('');
  const [sessions, setSessions] = useState([]);
  const [activeSessionId, setActiveSessionId] = useState('');

  const [chats, setChats] = useState([]);
  const [chatsCounts, setChatsCounts] = useState({
    total: 0,
    root: 0,
    subagents: 0,
    running: 0,
    pocket: 0,
  });
  const [includeSubagents, setIncludeSubagents] = useState(false);
  const [loadingChats, setLoadingChats] = useState(false);

  const [activeChat, setActiveChat] = useState(null);
  const [eventsBySession, setEventsBySession] = useState({});
  const [loadingSession, setLoadingSession] = useState(false);
  const [refreshingChat, setRefreshingChat] = useState(false);

  const [wsState, setWsState] = useState('disconnected');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [creatingSession, setCreatingSession] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  // Master Control state
  const [macros, setMacros] = useState([]);
  const [approvals, setApprovals] = useState([]);
  const [notifications, setNotifications] = useState([]);
  const [terminalLogs, setTerminalLogs] = useState([]);
  const [lastTermExit, setLastTermExit] = useState(null);
  const [requestedFileOpen, setRequestedFileOpen] = useState(null);
  const [toast, setToast] = useState(null);
  const [elevatedToken, setElevatedToken] = useState('');
  const [elevatedExpiresAt, setElevatedExpiresAt] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [biometricReady, setBiometricReady] = useState(false);
  const [hostSubTabRequest, setHostSubTabRequest] = useState(null);
  const [pinModal, setPinModal] = useState({
    open: false,
    title: 'Confirm with PIN',
    description: 'Enter your 6-digit Pocket PIN to continue.',
    danger: false,
    busy: false,
    error: '',
  });
  const pinResolverRef = useRef(null);
  const toastTimerRef = useRef(null);
  const lastLaunchKeyRef = useRef('');

  const activeSessionIdRef = useRef('');
  const activeChatRef = useRef(null);
  const activeTabRef = useRef('chats');
  const apiRef = useRef(null);
  const lastWsEventAtRef = useRef(0);
  const lastSendStartedAtRef = useRef(0);
  const chatFetchSeqRef = useRef(0);
  const skipNextTabSyncRef = useRef(false);
  const syncInFlightRef = useRef(false);
  const syncActiveChatRef = useRef(null);
  const includeSubagentsRef = useRef(false);
  const wsClientRef = useRef(null);

  const clearElevated = useCallback(() => {
    setElevatedToken('');
    setElevatedExpiresAt(0);
  }, []);

  const isElevatedValid = Boolean(elevatedToken && nowMs + 10_000 < elevatedExpiresAt);

  useEffect(() => {
    if (!elevatedToken || !elevatedExpiresAt) return undefined;
    setNowMs(Date.now());
    const timer = setInterval(() => {
      const currentNow = Date.now();
      setNowMs(currentNow);
      if (currentNow + 10_000 >= elevatedExpiresAt) {
        setElevatedToken('');
        setElevatedExpiresAt(0);
      }
    }, 15_000);
    return () => clearInterval(timer);
  }, [elevatedToken, elevatedExpiresAt]);

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);

  useEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);

  useEffect(() => {
    includeSubagentsRef.current = includeSubagents;
  }, [includeSubagents]);

  const handleUnauthorized = useCallback(
    async (message = 'Session expired. Re-enter PIN to reconnect.') => {
      wsClientRef.current?.disconnect();
      wsClientRef.current = null;
      activeSessionIdRef.current = '';
      activeChatRef.current = null;
      setElevatedToken('');
      setElevatedExpiresAt(0);
      setStatus(null);
      setSentry(null);
      setSentryControlData(null);
      setSessions([]);
      setChats([]);
      setActiveChat(null);
      setActiveSessionId('');
      setEventsBySession({});
      setTerminalLogs([]);
      setLastTermExit(null);
      await clearCredentials({ keepServer: true });
      setCreds((prev) => ({ ...prev, token: '', lastSessionId: '' }));
      setPairError(message);
      setDrawerOpen(false);
    },
    [],
  );

  const api = useMemo(() => {
    if (!creds.serverUrl || !creds.token) return null;
    return createApiClient({
      serverUrl: creds.serverUrl,
      token: creds.token,
      onUnauthorized: () => handleUnauthorized(),
    });
  }, [creds.serverUrl, creds.token, handleUnauthorized]);

  useEffect(() => {
    apiRef.current = api;
  }, [api]);

  const loadChats = useCallback(async (client, includeSubs = includeSubagentsRef.current) => {
    if (!client) return;
    setLoadingChats(true);
    try {
      const res = await client.listChats(includeSubs);
      if (Array.isArray(res?.chats)) {
        setChats(res.chats);
      }
      if (res?.counts) {
        setChatsCounts(res.counts);
      }
    } catch {
      // Ignore transient fetch errors
    } finally {
      setLoadingChats(false);
    }
  }, []);

  const loadSentryControl = useCallback(async (client) => {
    if (!client) return;
    setLoadingSentry(true);
    try {
      const res = await client.sentryControl();
      if (res) {
        setSentryControlData(res);
        setSentry({
          available: res.available,
          enabled: res.enabled ?? res.config?.enabled,
          activeAgents: res.activeAgents ?? 0,
          costUsd: res.costUsd ?? 0,
          ctxPercent: res.ctxPercent ?? 0,
        });
      }
    } catch {
      // Ignore transient fetch errors
    } finally {
      setLoadingSentry(false);
    }
  }, []);

  const loadSessionDetail = useCallback(
    async (client, sessionId, { silent = false, seqId = null } = {}) => {
      if (!client || !sessionId) return;
      const reqId = seqId ?? ++chatFetchSeqRef.current;
      if (silent) {
        setRefreshingChat(true);
      } else {
        setLoadingSession(true);
      }
      try {
        const res = await client.getSession(sessionId);
        if (reqId !== chatFetchSeqRef.current) return;
        if (res?.session) {
          const protectRunning =
            res.session.status !== 'running' &&
            Date.now() - lastSendStartedAtRef.current < 4000 &&
            activeSessionIdRef.current === res.session.id;
          setSessions((prev) => {
            const exists = prev.some((s) => s.id === res.session.id);
            return exists
              ? prev.map((s) =>
                  s.id === res.session.id
                    ? {
                        ...res.session,
                        status:
                          protectRunning && s.status === 'running'
                            ? 'running'
                            : res.session.status,
                      }
                    : s,
                )
              : [res.session, ...prev];
          });
          setActiveChat((prev) => {
            if (!prev || (prev.sessionId !== res.session.id && prev.id !== res.session.id)) {
              return prev;
            }
            const nextStatus =
              protectRunning && prev.status === 'running' ? 'running' : res.session.status;
            return { ...prev, ...res.session, sessionId: res.session.id, status: nextStatus };
          });
        }
        setEventsBySession((prev) => ({
          ...prev,
          [sessionId]: mergeFetchedEvents(prev[sessionId], res?.events),
        }));
      } catch {
        // Ignore transient fetch errors
      } finally {
        if (reqId === chatFetchSeqRef.current) {
          if (silent) {
            setRefreshingChat(false);
          } else {
            setLoadingSession(false);
          }
        }
      }
    },
    [],
  );

  const fetchChatDetail = useCallback(
    async (client, chatOrId, { silent = false } = {}) => {
      if (!client || !chatOrId) return;
      const isObj = typeof chatOrId === 'object';
      const convId = isObj
        ? chatOrId.conversationId || chatOrId.id || chatOrId.sessionId
        : chatOrId;
      const fallbackSid = isObj ? chatOrId.sessionId || '' : '';
      if (!convId && !fallbackSid) return;

      const reqId = ++chatFetchSeqRef.current;
      if (silent) {
        setRefreshingChat(true);
      } else {
        setLoadingSession(true);
      }

      try {
        let res = null;
        try {
          res = await client.getChat(convId);
        } catch (err) {
          if (fallbackSid && err?.status === 404) {
            await loadSessionDetail(client, fallbackSid, { silent, seqId: reqId });
            return;
          }
          throw err;
        }
        if (reqId !== chatFetchSeqRef.current) return;

        const remoteChat = res?.chat || null;
        const remoteSession = res?.session || null;
        const merged = {
          ...(isObj ? chatOrId : {}),
          ...(remoteChat || {}),
          ...(remoteSession
            ? {
                sessionId: remoteSession.id,
                status: remoteSession.status || remoteChat?.status,
                title: remoteSession.title || remoteChat?.title,
                workspacePath: remoteSession.workspacePath || remoteChat?.workspacePath,
                model: remoteSession.model || remoteChat?.model,
              }
            : {}),
        };

        const storageKey =
          merged.sessionId || merged.conversationId || merged.id || convId;

        if (remoteSession?.id) {
          setSessions((prev) => {
            const exists = prev.some((s) => s.id === remoteSession.id);
            return exists
              ? prev.map((s) => (s.id === remoteSession.id ? remoteSession : s))
              : [remoteSession, ...prev];
          });
          setActiveSessionId(remoteSession.id);
          activeSessionIdRef.current = remoteSession.id;
          setLastSessionId(remoteSession.id).catch(() => {});
          wsClientRef.current?.subscribe(remoteSession.id);
        } else {
          setActiveSessionId('');
          activeSessionIdRef.current = '';
        }

        setActiveChat(merged);
        setEventsBySession((prev) => ({
          ...prev,
          [storageKey]: mergeFetchedEvents(prev[storageKey] || prev[convId], res?.events),
        }));

        if (remoteChat) {
          setChats((prev) =>
            prev.map((c) =>
              (c.conversationId && c.conversationId === remoteChat.conversationId) ||
              (c.id && c.id === remoteChat.id)
                ? { ...c, ...remoteChat }
                : c,
            ),
          );
        }
      } catch {
        // Ignore transient fetch errors
      } finally {
        if (reqId === chatFetchSeqRef.current) {
          if (silent) {
            setRefreshingChat(false);
          } else {
            setLoadingSession(false);
          }
        }
      }
    },
    [loadSessionDetail],
  );

  const syncActiveChat = useCallback(
    async (client, { silent = true } = {}) => {
      if (!client || syncInFlightRef.current) return;
      const sid = activeSessionIdRef.current || activeChatRef.current?.sessionId;
      const chat = activeChatRef.current;
      if (!sid && !chat) return;

      syncInFlightRef.current = true;
      try {
        if (sid) {
          await loadSessionDetail(client, sid, { silent });
        } else if (chat) {
          await fetchChatDetail(client, chat, { silent });
        }
      } finally {
        syncInFlightRef.current = false;
      }
    },
    [loadSessionDetail, fetchChatDetail],
  );

  useEffect(() => {
    syncActiveChatRef.current = syncActiveChat;
  }, [syncActiveChat]);

  const loadMasterControl = useCallback(async (client) => {
    if (!client) return;
    try {
      const [macrosRes, appRes, notifRes] = await Promise.all([
        client.listMacros().catch(() => null),
        client.listApprovals().catch(() => null),
        client.listNotifications(50).catch(() => null),
      ]);
      if (Array.isArray(macrosRes?.macros)) setMacros(macrosRes.macros);
      if (Array.isArray(appRes?.approvals)) setApprovals(appRes.approvals);
      if (Array.isArray(notifRes?.notifications)) setNotifications(notifRes.notifications);
    } catch {
      // Ignore transient errors
    }
  }, []);

  const showToast = useCallback((notif) => {
    if (!notif) return;
    setToast(notif);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 5000);
    try {
      navigator.vibrate?.(100);
    } catch {
      // Ignore
    }
    const tabTarget = notif.kind === 'approval' ? 'hub' : notif.sessionId ? 'chat' : 'hub';
    nativeShowNotification({
      title: notif.title || 'Antigravity Pocket',
      body: notif.body || '',
      tab: tabTarget,
    }).catch(() => {});
    try {
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        new Notification(notif.title || 'Antigravity Pocket', { body: notif.body || '' });
      }
    } catch {
      // Ignore WebView notification restriction
    }
  }, []);

  const requestPin = useCallback(
    ({
      title = 'Confirm with PIN',
      description = 'Enter your 6-digit Pocket PIN to authorize this action.',
      danger = false,
    } = {}) =>
      new Promise((resolve) => {
        if (pinResolverRef.current) {
          pinResolverRef.current(null);
        }
        pinResolverRef.current = resolve;
        setPinModal({
          open: true,
          title,
          description,
          danger,
          busy: false,
          error: '',
        });
      }),
    [],
  );

  const handlePinCancel = useCallback(() => {
    setPinModal((prev) => ({ ...prev, open: false, busy: false, error: '' }));
    if (pinResolverRef.current) {
      const fn = pinResolverRef.current;
      pinResolverRef.current = null;
      fn(null);
    }
  }, []);

  const handlePinConfirm = useCallback((pinValue) => {
    setPinModal((prev) => ({ ...prev, open: false, busy: false, error: '' }));
    if (pinResolverRef.current) {
      const fn = pinResolverRef.current;
      pinResolverRef.current = null;
      fn(pinValue);
    }
  }, []);

  const refreshBiometricState = useCallback(async () => {
    try {
      const avail = await isBiometricAvailable();
      const ready = Boolean(
        avail?.available && isBiometricEnabled() && getBiometricPinHelper(),
      );
      setBiometricReady(ready);
      return ready;
    } catch {
      setBiometricReady(false);
      return false;
    }
  }, []);

  const handleBiometricUnlock = useCallback(async () => {
    const ok = await authenticateBiometric({
      title: pinModal.title || 'Biometric Unlock',
      subtitle: pinModal.description || 'Verify your fingerprint to continue.',
    });
    if (!ok) {
      return { error: 'Fingerprint verification canceled. Enter PIN below.' };
    }
    const savedPin = getBiometricPinHelper();
    if (!savedPin) {
      setBiometricReady(false);
      return { error: 'Saved PIN unavailable. Enter your 6-digit PIN below.' };
    }
    let nextToken = '';
    if (api?.elevate) {
      try {
        const res = await api.elevate({ pin: savedPin });
        if (res?.elevatedToken) {
          nextToken = res.elevatedToken;
          setElevatedToken(res.elevatedToken);
          setElevatedExpiresAt(
            res.expiresAt ? new Date(res.expiresAt).getTime() : Date.now() + 14 * 60_000,
          );
        }
      } catch (err) {
        return { error: err?.message || 'PIN verification failed. Enter your 6-digit PIN.' };
      }
    }
    handlePinConfirm({ pin: savedPin, elevatedToken: nextToken });
    return { ok: true };
  }, [api, pinModal.title, pinModal.description, handlePinConfirm]);

  const ensureElevated = useCallback(
    async ({
      title = 'Unlock Elevated Control',
      description = 'Enter your 6-digit PIN to unlock terminal, remote screen touch, and protected git actions for 15 minutes.',
    } = {}) => {
      if (elevatedToken && Date.now() + 10_000 < elevatedExpiresAt) {
        return elevatedToken;
      }
      if (elevatedToken) {
        clearElevated();
      }
      if (!api) return null;
      const authResult = await requestPin({ title, description, danger: false });
      if (!authResult) return null;
      if (typeof authResult === 'object' && authResult.elevatedToken) {
        setElevatedToken(authResult.elevatedToken);
        setElevatedExpiresAt(Date.now() + 14 * 60_000);
        return authResult.elevatedToken;
      }
      const pin = typeof authResult === 'string' ? authResult : authResult?.pin || '';
      if (!pin) return null;
      try {
        const res = await api.elevate({ pin });
        if (res?.elevatedToken) {
          const exp = res.expiresAt ? new Date(res.expiresAt).getTime() : Date.now() + 14 * 60_000;
          setElevatedToken(res.elevatedToken);
          setElevatedExpiresAt(exp);
          setNowMs(Date.now());
          return res.elevatedToken;
        }
        return null;
      } catch (err) {
        clearElevated();
        showToast({
          kind: 'error',
          severity: 'error',
          title: 'PIN Verification Failed',
          body: err?.message || 'Invalid PIN.',
        });
        throw err;
      }
    },
    [api, elevatedToken, elevatedExpiresAt, clearElevated, requestPin, showToast],
  );

  const handleDecideApproval = useCallback(
    async (id, decision) => {
      if (!api || !id) return;
      const res = await api.decideApproval(id, decision);
      if (res?.approval) {
        setApprovals((prev) => prev.map((a) => (a.id === id ? res.approval : a)));
      }
    },
    [api],
  );

  const handleMarkNotificationsRead = useCallback(
    async (opts = { all: true }) => {
      if (!api) return;
      await api.markNotificationsRead(opts);
      if (opts?.all) {
        setNotifications((prev) => prev.map((n) => ({ ...n, read: true })));
      } else if (opts?.id) {
        setNotifications((prev) => prev.map((n) => (n.id === opts.id ? { ...n, read: true } : n)));
      }
    },
    [api],
  );

  const refreshAll = useCallback(
    async (client, preferredSessionId = '') => {
      if (!client) return;
      setRefreshing(true);
      try {
        const [statusRes, wsRes, sessRes, sentryRes, chatsRes] = await Promise.all([
          client.status(),
          client.workspaces(),
          client.listSessions(),
          client.sentryControl().catch(() => client.sentryStatus().catch(() => null)),
          client.listChats(includeSubagentsRef.current).catch(() => null),
        ]);
        loadMasterControl(client);

        setStatus(statusRes);
        if (sentryRes) {
          if (sentryRes.config) {
            setSentryControlData(sentryRes);
          }
          setSentry({
            available: sentryRes.available,
            enabled: sentryRes.enabled ?? sentryRes.config?.enabled,
            activeAgents: sentryRes.activeAgents ?? 0,
            costUsd: sentryRes.costUsd ?? 0,
            ctxPercent: sentryRes.ctxPercent ?? 0,
          });
        } else if (statusRes?.sentry) {
          setSentry(statusRes.sentry);
        }

        const wsList = Array.isArray(wsRes?.workspaces) ? wsRes.workspaces : [];
        setWorkspaces(wsList);
        setSelectedWorkspace((prev) => {
          if (prev && wsList.some((w) => w.path === prev)) return prev;
          return wsList[0]?.path || '';
        });

        const sessList = Array.isArray(sessRes?.sessions) ? sessRes.sessions : [];
        setSessions(sessList);

        if (chatsRes) {
          if (Array.isArray(chatsRes.chats)) setChats(chatsRes.chats);
          if (chatsRes.counts) setChatsCounts(chatsRes.counts);
        }

        const currentLaptopChat = !preferredSessionId && !activeSessionIdRef.current ? activeChatRef.current : null;
        const targetId =
          preferredSessionId && sessList.some((s) => s.id === preferredSessionId)
            ? preferredSessionId
            : activeSessionIdRef.current &&
                sessList.some((s) => s.id === activeSessionIdRef.current)
              ? activeSessionIdRef.current
              : currentLaptopChat?.conversationId
                ? ''
                : sessList[0]?.id || '';

        if (targetId) {
          const matchedSess = sessList.find((s) => s.id === targetId);
          setActiveSessionId(targetId);
          activeSessionIdRef.current = targetId;
          setLastSessionId(targetId).catch(() => {});
          if (matchedSess) {
            setActiveChat((prev) =>
              prev && prev.sessionId === targetId
                ? prev
                : { ...matchedSess, sessionId: matchedSess.id, source: 'pocket' },
            );
          }
          if (preferredSessionId) {
            setActiveTab('chat');
          }
          await loadSessionDetail(client, targetId);
        } else if (currentLaptopChat?.conversationId) {
          setActiveSessionId('');
          activeSessionIdRef.current = '';
          await fetchChatDetail(client, currentLaptopChat, { silent: true });
        } else {
          setActiveSessionId('');
          activeSessionIdRef.current = '';
        }
      } finally {
        setRefreshing(false);
      }
    },
    [loadSessionDetail, fetchChatDetail],
  );

  // Initial credential restore
  useEffect(() => {
    let mounted = true;
    async function init() {
      const saved = await loadCredentials();
      if (!mounted) return;
      setCreds(saved);
      if (saved.serverUrl && saved.token) {
        const client = createApiClient({
          serverUrl: saved.serverUrl,
          token: saved.token,
          onUnauthorized: () => handleUnauthorized(),
        });
        try {
          await refreshAll(client, saved.lastSessionId);
        } catch (err) {
          if (err?.status !== 401 && mounted) {
            showToast({
              kind: 'error',
              severity: 'error',
              title: 'Bridge Unreachable',
              body: err?.message || 'Unable to connect to laptop host. Tap Host or Refresh to retry.',
            });
          }
        }
      }
      if (mounted) setBooting(false);
    }
    init();
    refreshBiometricState();
    return () => {
      mounted = false;
    };
  }, [handleUnauthorized, refreshAll, refreshBiometricState, showToast]);

  // Listen for Android home-screen widget launch targets
  const applyLaunchTarget = useCallback((rawTarget) => {
    if (!rawTarget) return;
    const detail = typeof rawTarget === 'string' ? { tab: rawTarget } : rawTarget;
    const key = `${detail?.tab || ''}:${detail?.subTab || ''}:${detail?.ts || ''}`;
    if (detail?.ts && lastLaunchKeyRef.current === key) return;
    if (key === '::') return;
    lastLaunchKeyRef.current = key;

    const targetTab = detail?.tab || (detail?.subTab ? 'host' : '');
    if (
      targetTab === 'chats' ||
      targetTab === 'chat' ||
      targetTab === 'code' ||
      targetTab === 'hub' ||
      targetTab === 'host'
    ) {
      setActiveTab(targetTab);
    }
    if (detail?.subTab) {
      setHostSubTabRequest({
        subTab: detail.subTab,
        ts: detail.ts || Date.now(),
      });
    }
  }, []);

  useEffect(() => {
    if (!booting && creds.token && creds.serverUrl && window.__POCKET_LAUNCH_TARGET__) {
      applyLaunchTarget(window.__POCKET_LAUNCH_TARGET__);
    }
  }, [booting, creds.token, creds.serverUrl, applyLaunchTarget]);

  useEffect(() => {
    function onLaunchTarget(ev) {
      applyLaunchTarget(ev?.detail || window.__POCKET_LAUNCH_TARGET__);
    }
    window.addEventListener('pocketLaunchTarget', onLaunchTarget);
    return () => window.removeEventListener('pocketLaunchTarget', onLaunchTarget);
  }, [applyLaunchTarget]);

  // WebSocket lifecycle when authenticated
  useEffect(() => {
    if (!creds.serverUrl || !creds.token) {
      wsClientRef.current?.disconnect();
      wsClientRef.current = null;
      setWsState('disconnected');
      return undefined;
    }

    const ws = createWsClient({
      serverUrl: creds.serverUrl,
      token: creds.token,
      onStateChange: (nextState) => setWsState(nextState),
      onAuthOk: () => {
        if (activeSessionIdRef.current) {
          ws.subscribe(activeSessionIdRef.current);
        }
        if (api) {
          syncActiveChatRef.current?.(api, { silent: true });
        }
      },
      onAuthError: (msg) => {
        handleUnauthorized(msg?.error || 'WebSocket authentication rejected.');
      },
      onSessionUpdated: (msg) => {
        const updated = msg?.session || msg;
        if (!updated?.id) return;
        setSessions((prev) => {
          const exists = prev.some((s) => s.id === updated.id);
          return exists
            ? prev.map((s) => (s.id === updated.id ? { ...s, ...updated } : s))
            : [updated, ...prev];
        });
        setChats((prev) =>
          prev.map((c) =>
            c.sessionId === updated.id
              ? {
                  ...c,
                  status: updated.status || c.status,
                  title: updated.title || c.title,
                  updatedAt: updated.updatedAt || c.updatedAt,
                }
              : c,
          ),
        );
        if (
          activeChatRef.current &&
          (activeChatRef.current.sessionId === updated.id ||
            activeChatRef.current.id === updated.id)
        ) {
          setActiveChat((prev) =>
            prev && (prev.sessionId === updated.id || prev.id === updated.id)
              ? { ...prev, ...updated, sessionId: updated.id }
              : prev,
          );
        }
        if (updated.id === activeSessionIdRef.current && updated.status !== 'running' && api) {
          syncActiveChatRef.current?.(api, { silent: true });
        }
        if (api && updated.status !== 'running') {
          api.sentryStatus().then(setSentry).catch(() => {});
        }
      },
      onEvent: (msg) => {
        const sessionId = msg?.sessionId;
        const ev = msg?.event;
        if (!sessionId || !ev) return;

        if (sessionId === activeSessionIdRef.current) {
          lastWsEventAtRef.current = Date.now();
        }

        setEventsBySession((prev) => {
          const current = prev[sessionId] || [];
          if (ev.id && current.some((item) => item.id === ev.id)) {
            return prev;
          }
          const evKind = ev.kind || ev.type;
          if ((evKind === 'user_message' || evKind === 'user') && current.length > 0) {
            const evText = String(ev.text ?? ev.content ?? '').trim();
            const searchFloor = Math.max(0, current.length - 5);
            for (let i = current.length - 1; i >= searchFloor; i -= 1) {
              const candidate = current[i];
              if (
                candidate?._optimistic &&
                String(candidate.text ?? '').trim() === evText
              ) {
                const updatedList = current.slice();
                updatedList[i] = ev;
                return {
                  ...prev,
                  [sessionId]: updatedList,
                };
              }
            }
          }
          return {
            ...prev,
            [sessionId]: [...current, ev],
          };
        });

        const evKind = ev.kind || ev.type;
        if (evKind === 'done' || evKind === 'aborted' || evKind === 'error') {
          const nextStatus =
            evKind === 'aborted' ? 'aborted' : evKind === 'error' ? 'error' : 'idle';
          setSessions((prev) =>
            prev.map((s) => (s.id === sessionId ? { ...s, status: nextStatus } : s)),
          );
          setActiveChat((prev) =>
            prev && (prev.sessionId === sessionId || prev.id === sessionId)
              ? { ...prev, status: nextStatus }
              : prev,
          );
        }
      },
      onNotification: (notif) => {
        if (!notif) return;
        setNotifications((prev) => [notif, ...prev.filter((n) => n.id !== notif.id)].slice(0, 100));
        showToast(notif);
      },
      onApprovalUpdated: (list) => {
        if (Array.isArray(list)) setApprovals(list);
      },
      onTermOutput: (msg) => {
        setTerminalLogs((prev) => [
          ...prev.slice(-399),
          {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            termId: msg.termId,
            stream: msg.stream || 'stdout',
            text: String(msg.text ?? ''),
            ts: Date.now(),
          },
        ]);
      },
      onTermExit: (msg) => {
        setLastTermExit({ termId: msg.termId, code: msg.code ?? 0, ts: Date.now() });
        setTerminalLogs((prev) => [
          ...prev.slice(-399),
          {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            termId: msg.termId,
            stream: 'system',
            text: `\n[Process exited with code ${msg.code ?? 0}]\n`,
            ts: Date.now(),
          },
        ]);
      },
    });

    wsClientRef.current = ws;
    ws.connect();

    return () => {
      ws.disconnect();
      if (wsClientRef.current === ws) {
        wsClientRef.current = null;
      }
    };
  }, [creds.serverUrl, creds.token, api, handleUnauthorized]);

  // Subscribe WS whenever activeSessionId changes
  useEffect(() => {
    if (activeSessionId && wsClientRef.current) {
      wsClientRef.current.subscribe(activeSessionId);
    }
  }, [activeSessionId]);

  // Refresh SENTRY telemetry periodically when drawer is open or Hub tab is active
  useEffect(() => {
    if (!api) return undefined;
    if (activeTab === 'hub') {
      loadSentryControl(api);
      const timer = setInterval(() => {
        loadSentryControl(api);
      }, 6000);
      return () => clearInterval(timer);
    }
    if (drawerOpen) {
      api.sentryStatus().then(setSentry).catch(() => {});
      const timer = setInterval(() => {
        api.sentryStatus().then(setSentry).catch(() => {});
      }, 8000);
      return () => clearInterval(timer);
    }
    return undefined;
  }, [activeTab, drawerOpen, api, loadSentryControl]);

  // Refresh chats when entering Chats tab or toggling subagents
  useEffect(() => {
    if (!api || activeTab !== 'chats') return;
    loadChats(api, includeSubagents);
  }, [api, activeTab, includeSubagents, loadChats]);

  const resolvedActiveChat = useMemo(() => {
    if (!activeChat) {
      const sess = sessions.find((s) => s.id === activeSessionId);
      return sess ? { ...sess, sessionId: sess.id, source: 'pocket' } : null;
    }
    const sid = activeChat.sessionId;
    const liveSession = sid ? sessions.find((s) => s.id === sid) : null;
    const cid = activeChat.conversationId || activeChat.id;
    const liveChat = cid
      ? chats.find((c) => c.conversationId === cid || c.id === cid)
      : null;

    return {
      ...activeChat,
      ...(liveChat || {}),
      ...(liveSession
        ? {
            sessionId: liveSession.id,
            status: liveSession.status,
            title: liveSession.title || activeChat.title,
            workspacePath: liveSession.workspacePath || activeChat.workspacePath,
            model: liveSession.model || activeChat.model,
          }
        : {}),
      sessionId: liveSession?.id || activeChat.sessionId || liveChat?.sessionId || null,
      conversationId:
        activeChat.conversationId ||
        liveChat?.conversationId ||
        liveSession?.sourceConversationId ||
        liveSession?.agyConversationId ||
        null,
      status:
        liveSession?.status ||
        (activeChat.status === 'running'
          ? 'running'
          : liveChat?.status || activeChat.status || 'idle'),
    };
  }, [activeChat, activeSessionId, sessions, chats]);

  useEffect(() => {
    activeChatRef.current = resolvedActiveChat;
  }, [resolvedActiveChat]);

  const isChatRunning = resolvedActiveChat?.status === 'running';
  const activeRunSid = resolvedActiveChat?.sessionId || '';
  const activeRunCid = resolvedActiveChat?.conversationId || resolvedActiveChat?.id || '';

  // Fallback HTTP polling during active runs (for Pocket runs when WS is disconnected or silent, and for laptop runs)
  useEffect(() => {
    if (!api || activeTab !== 'chat' || !isChatRunning) return undefined;

    if (activeRunSid) {
      const timer = setInterval(() => {
        if (wsState !== 'connected') {
          wsClientRef.current?.ensureConnected();
        }
        if (wsState !== 'connected' || Date.now() - lastWsEventAtRef.current > 3500) {
          syncActiveChat(api, { silent: true });
        }
      }, 2000);
      return () => clearInterval(timer);
    }

    if (!activeRunCid) return undefined;

    const timer = setInterval(() => {
      if (activeChatRef.current) {
        fetchChatDetail(api, activeChatRef.current, { silent: true });
      }
    }, 3500);
    return () => clearInterval(timer);
  }, [api, activeTab, isChatRunning, activeRunSid, activeRunCid, wsState, syncActiveChat, fetchChatDetail]);

  // Reconnect WS and resync active chat when returning to app or network comes back
  useEffect(() => {
    function handleRecover() {
      if (document.visibilityState && document.visibilityState !== 'visible') return;
      wsClientRef.current?.ensureConnected({ resetBackoff: true });
      if (apiRef.current && activeTabRef.current === 'chat') {
        syncActiveChatRef.current?.(apiRef.current, { silent: true });
      }
    }
    document.addEventListener('visibilitychange', handleRecover);
    window.addEventListener('online', handleRecover);
    return () => {
      document.removeEventListener('visibilitychange', handleRecover);
      window.removeEventListener('online', handleRecover);
    };
  }, []);

  // Silent resync when switching to the Chat tab
  useEffect(() => {
    if (skipNextTabSyncRef.current) {
      skipNextTabSyncRef.current = false;
      return;
    }
    if (api && activeTab === 'chat' && (activeSessionIdRef.current || activeChatRef.current)) {
      syncActiveChat(api, { silent: true });
    }
  }, [api, activeTab, syncActiveChat]);

  async function handlePaired({ serverUrl, pairingSecret, token }) {
    setPairError('');
    await saveCredentials({ serverUrl, pairingSecret, token });
    setCreds((prev) => ({ ...prev, serverUrl, pairingSecret, token }));

    const client = createApiClient({
      serverUrl,
      token,
      onUnauthorized: () => handleUnauthorized(),
    });
    await refreshAll(client);
  }

  async function handleOpenChat(chatOrConv) {
    setDrawerOpen(false);
    if (chatOrConv && typeof chatOrConv === 'object') {
      const nextSid = chatOrConv.sessionId || '';
      setActiveSessionId(nextSid);
      activeSessionIdRef.current = nextSid;
      setActiveChat(chatOrConv);
      activeChatRef.current = chatOrConv;
    }
    skipNextTabSyncRef.current = true;
    setActiveTab('chat');
    if (!chatOrConv) return;
    if (api) {
      await fetchChatDetail(api, chatOrConv);
    }
  }

  async function handleSelectSession(sessionId) {
    setDrawerOpen(false);
    skipNextTabSyncRef.current = true;
    setActiveTab('chat');
    if (!sessionId) return;
    const sess = sessions.find((s) => s.id === sessionId);
    const convId = sess?.sourceConversationId || sess?.agyConversationId || sess?.conversationId || null;
    const nextChat = sess
      ? { ...sess, sessionId: sess.id, conversationId: convId, source: 'pocket' }
      : { id: sessionId, sessionId, source: 'pocket' };
    setActiveSessionId(sessionId);
    activeSessionIdRef.current = sessionId;
    setActiveChat(nextChat);
    activeChatRef.current = nextChat;
    await setLastSessionId(sessionId);
    if (api) {
      if (convId) {
        await fetchChatDetail(api, nextChat);
      } else {
        await loadSessionDetail(api, sessionId);
      }
    }
  }

  async function handleNewSession(workspacePath) {
    if (!api || !workspacePath || creatingSession) return;
    setCreatingSession(true);
    try {
      const res = await api.createSession({ workspacePath });
      const created = res?.session;
      if (created?.id) {
        const nextChat = { ...created, sessionId: created.id, source: 'pocket' };
        setSessions((prev) => [created, ...prev.filter((s) => s.id !== created.id)]);
        setEventsBySession((prev) => ({ ...prev, [created.id]: [] }));
        setActiveSessionId(created.id);
        activeSessionIdRef.current = created.id;
        setActiveChat(nextChat);
        activeChatRef.current = nextChat;
        skipNextTabSyncRef.current = true;
        setActiveTab('chat');
        await setLastSessionId(created.id);
        setDrawerOpen(false);
        loadChats(api, includeSubagents);
      }
    } finally {
      setCreatingSession(false);
    }
  }

  async function handleDeleteSession(sessionId) {
    if (!api || !sessionId) return;
    await api.deleteSession(sessionId);
    wsClientRef.current?.unsubscribe(sessionId);

    const remaining = sessions.filter((s) => s.id !== sessionId);
    setSessions(remaining);

    if (activeSessionIdRef.current === sessionId) {
      const nextSess = remaining[0] || null;
      const nextId = nextSess?.id || '';
      const nextChat = nextSess ? { ...nextSess, sessionId: nextId, source: 'pocket' } : null;
      setActiveSessionId(nextId);
      activeSessionIdRef.current = nextId;
      setActiveChat(nextChat);
      activeChatRef.current = nextChat;
      setLastSessionId(nextId).catch(() => {});
      if (nextId) {
        loadSessionDetail(api, nextId);
      }
    }
    setEventsBySession((prev) => {
      const copy = { ...prev };
      delete copy[sessionId];
      return copy;
    });
    loadChats(api, includeSubagents);
  }

  async function handleSendPrompt(chatOrId, { prompt, model, autoApprove }) {
    if (!api || !chatOrId) return;
    wsClientRef.current?.ensureConnected({ resetBackoff: true });
    chatFetchSeqRef.current += 1;

    const chatObj =
      typeof chatOrId === 'object' ? chatOrId : resolvedActiveChat || { id: chatOrId };
    let sessionId = chatObj?.sessionId || '';
    if (!sessionId && typeof chatOrId === 'string' && sessions.some((s) => s.id === chatOrId)) {
      sessionId = chatOrId;
    }

    const convId = chatObj?.conversationId || chatObj?.id || '';
    const initialKey = sessionId || convId;
    if (!initialKey) return;

    const optimisticId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const optimisticEvent = {
      id: optimisticId,
      type: 'user_message',
      text: prompt,
      _optimistic: true,
    };

    // Show user message immediately before attach/prompt network requests
    setEventsBySession((prev) => ({
      ...prev,
      [initialKey]: [...(prev[initialKey] || []), optimisticEvent],
    }));

    try {
      // Seamlessly attach laptop-only chat before sending prompt
      if (!sessionId && convId) {
        const attachRes = await api.attachChat(convId, {
          workspacePath: chatObj?.workspacePath || selectedWorkspace || undefined,
        });
        const attachedSession = attachRes?.session;
        if (!attachedSession?.id) {
          throw new Error('Failed to attach laptop conversation.');
        }
        sessionId = attachedSession.id;

        setSessions((prev) => [
          attachedSession,
          ...prev.filter((s) => s.id !== attachedSession.id),
        ]);
        setChats((prev) =>
          prev.map((c) =>
            (c.conversationId && c.conversationId === convId) || (c.id && c.id === convId)
              ? { ...c, sessionId }
              : c,
          ),
        );
        setActiveSessionId(sessionId);
        activeSessionIdRef.current = sessionId;
        setLastSessionId(sessionId).catch(() => {});
        setActiveChat((prev) => ({
          ...(prev || chatObj),
          ...attachedSession,
          conversationId: convId,
          sessionId,
          status: 'running',
        }));
        setEventsBySession((prev) => {
          const existingConv = prev[convId] || [];
          const existingSess = prev[sessionId] || [];
          if (existingSess.length === 0) {
            return { ...prev, [sessionId]: existingConv };
          }
          const hasOpt = existingSess.some((ev) => ev?.id === optimisticId);
          return hasOpt
            ? prev
            : { ...prev, [sessionId]: [...existingSess, optimisticEvent] };
        });
        wsClientRef.current?.subscribe(sessionId);
      }

      if (!sessionId) return;

      const sendStartedAt = Date.now();
      lastSendStartedAtRef.current = sendStartedAt;
      chatFetchSeqRef.current += 1;

      setSessions((prev) =>
        prev.map((s) => (s.id === sessionId ? { ...s, status: 'running' } : s)),
      );
      setActiveChat((prev) =>
        prev && (prev.sessionId === sessionId || prev.id === sessionId)
          ? { ...prev, sessionId, status: 'running' }
          : prev,
      );

      await api.sendPrompt(sessionId, { prompt, model, autoApprove });
      loadChats(api, includeSubagents);

      setTimeout(() => {
        if (lastWsEventAtRef.current < sendStartedAt && apiRef.current) {
          syncActiveChatRef.current?.(apiRef.current, { silent: true });
        }
      }, 2500);
    } catch (err) {
      setEventsBySession((prev) => {
        const targetKey = sessionId || initialKey;
        const next = { ...prev };
        for (const k of new Set([initialKey, targetKey])) {
          if (Array.isArray(next[k])) {
            next[k] = next[k].filter((ev) => ev?.id !== optimisticId);
          }
        }
        return next;
      });
      if (sessionId) {
        setSessions((prev) =>
          prev.map((s) => (s.id === sessionId ? { ...s, status: 'error' } : s)),
        );
        setActiveChat((prev) =>
          prev && (prev.sessionId === sessionId || prev.id === sessionId)
            ? { ...prev, status: 'error' }
            : prev,
        );
      }
      throw err;
    }
  }

  async function handleStopSession(sessionId) {
    if (!api || !sessionId) return;
    await api.stopSession(sessionId);
    setSessions((prev) =>
      prev.map((s) => (s.id === sessionId ? { ...s, status: 'aborted' } : s)),
    );
    setActiveChat((prev) =>
      prev && (prev.sessionId === sessionId || prev.id === sessionId)
        ? { ...prev, status: 'aborted' }
        : prev,
    );
  }

  async function handleUpdateSentryConfig(patch) {
    if (!api) return;
    const res = await api.updateSentryConfig(patch);
    if (res?.config) {
      setSentryControlData((prev) => ({
        ...(prev || {}),
        enabled: res.config.enabled,
        config: res.config,
      }));
      setSentry((prev) => ({
        ...(prev || {}),
        enabled: res.config.enabled,
      }));
    }
  }

  async function handleSendSentrySteer(payload) {
    if (!api) return;
    const res = await api.sendSentrySteer(payload);
    if (res?.steer !== undefined) {
      setSentryControlData((prev) => ({
        ...(prev || {}),
        steer: res.steer,
      }));
    } else {
      await loadSentryControl(api);
    }
  }

  async function handleClearSentryNotices(payload) {
    if (!api) return;
    await api.clearSentryNotices(payload);
    setSentryControlData((prev) => ({
      ...(prev || {}),
      notices: [],
    }));
  }

  async function handleSentryCacheAction(payload) {
    if (!api) return null;
    const res = await api.sentryCacheAction(payload);
    if (res?.semanticCache) {
      setSentryControlData((prev) => ({
        ...(prev || {}),
        semanticCache: res.semanticCache,
      }));
    }
    return res;
  }

  async function handleLogout() {
    wsClientRef.current?.disconnect();
    wsClientRef.current = null;
    clearBiometricQuickUnlock();
    setBiometricReady(false);
    setElevatedToken('');
    setElevatedExpiresAt(0);
    await clearCredentials({ keepServer: false });
    setCreds({ serverUrl: '', pairingSecret: '', token: '', lastSessionId: '' });
    setStatus(null);
    setSentry(null);
    setSentryControlData(null);
    setWorkspaces([]);
    setSessions([]);
    setChats([]);
    setActiveChat(null);
    setActiveSessionId('');
    setEventsBySession({});
    setDrawerOpen(false);
    setPairError('');
  }

  if (booting) {
    return (
      <div className="boot-screen">
        <Loader2 size={28} className="spin text-cyan" />
        <span>Restoring Antigravity Pocket...</span>
      </div>
    );
  }

  if (!creds.token || !creds.serverUrl) {
    return (
      <PairScreen
        initialServerUrl={creds.serverUrl}
        initialPairingSecret={creds.pairingSecret}
        initialError={pairError}
        onPaired={handlePaired}
      />
    );
  }

  const activeSid = resolvedActiveChat?.sessionId || '';
  const activeCid = resolvedActiveChat?.conversationId || resolvedActiveChat?.id || '';
  const activeEvents =
    activeSid && Array.isArray(eventsBySession[activeSid])
      ? eventsBySession[activeSid]
      : activeCid && Array.isArray(eventsBySession[activeCid])
        ? eventsBySession[activeCid]
        : [];
  const activeAgentsCount = Number(
    sentryControlData?.activeAgents ?? sentry?.activeAgents ?? 0,
  );
  const pendingApprovalsCount = approvals.filter((a) => a.status === 'pending').length;
  const unreadNotificationsCount = notifications.filter((n) => !n.read).length;
  const hubBadgeCount = activeAgentsCount + pendingApprovalsCount + unreadNotificationsCount;
  const runningChatsCount = Number(chatsCounts?.running ?? 0);
  const availableModels = Array.isArray(status?.models) ? status.models : [];

  return (
    <div className="app-root">
      {toast && (
        <div
          className={`mc-toast mc-toast-${toast.severity || 'info'}`}
          role="status"
          onClick={() => {
            if (toast.sessionId) {
              const target = sessions.find((s) => s.id === toast.sessionId);
              if (target) {
                setActiveSessionId(target.id);
                setActiveChat({ ...target, sessionId: target.id, source: 'pocket' });
                setActiveTab('chat');
              }
            } else if (toast.kind === 'approval') {
              setActiveTab('hub');
            }
            setToast(null);
          }}
        >
          <Bell size={15} />
          <div className="mc-toast-body">
            <strong>{toast.title}</strong>
            {toast.body && <span>{toast.body}</span>}
          </div>
          <button
            type="button"
            className="mc-toast-close"
            onClick={(e) => {
              e.stopPropagation();
              setToast(null);
            }}
            aria-label="Dismiss notification"
          >
            <X size={14} />
          </button>
        </div>
      )}

      <div className="app-main">
        {activeTab === 'chats' && (
          <ChatsScreen
            chats={chats}
            counts={chatsCounts}
            includeSubagents={includeSubagents}
            onToggleSubagents={(nextVal) => setIncludeSubagents(nextVal)}
            loading={loadingChats}
            workspaces={workspaces}
            selectedWorkspace={selectedWorkspace}
            onSelectWorkspace={setSelectedWorkspace}
            activeConversationId={
              resolvedActiveChat?.conversationId ||
              resolvedActiveChat?.sessionId ||
              resolvedActiveChat?.id ||
              ''
            }
            onOpenMenu={() => setDrawerOpen(true)}
            onRefresh={() => loadChats(api, includeSubagents)}
            onOpenChat={handleOpenChat}
            onCreateSession={handleNewSession}
            creatingSession={creatingSession}
          />
        )}

        {activeTab === 'chat' && (
          <ChatView
            api={api}
            session={sessions.find((s) => s.id === activeSessionId) || null}
            activeChat={resolvedActiveChat}
            events={activeEvents}
            loadingSession={loadingSession}
            refreshingChat={refreshingChat}
            wsState={wsState}
            sentry={sentry}
            workspaces={workspaces}
            selectedWorkspace={selectedWorkspace}
            onSelectWorkspace={setSelectedWorkspace}
            availableModels={availableModels}
            macros={macros}
            approvals={approvals}
            onRefreshMacros={() => loadMasterControl(api)}
            onDecideApproval={handleDecideApproval}
            onOpenMenu={() => setDrawerOpen(true)}
            onRefreshChat={() => syncActiveChat(api, { silent: true })}
            onSendPrompt={handleSendPrompt}
            onStopSession={handleStopSession}
            onCreateSession={handleNewSession}
            onOpenCodeFile={(filePath, workspacePath) => {
              setRequestedFileOpen({
                filePath,
                workspacePath: workspacePath || selectedWorkspace || '',
                ts: Date.now(),
              });
              setActiveTab('code');
            }}
          />
        )}

        {activeTab === 'code' && (
          <CodeTab
            api={api}
            token={creds.token}
            wsClient={wsClientRef.current}
            wsState={wsState}
            workspaces={workspaces}
            selectedWorkspace={selectedWorkspace}
            onSelectWorkspace={setSelectedWorkspace}
            elevatedToken={elevatedToken}
            isElevatedValid={isElevatedValid}
            onClearElevated={clearElevated}
            onRequestPin={requestPin}
            onEnsureElevated={ensureElevated}
            onOpenMenu={() => setDrawerOpen(true)}
            serverUrl={creds.serverUrl}
            terminalLogs={terminalLogs}
            lastTermExit={lastTermExit}
            onClearTerminalLogs={() => setTerminalLogs([])}
            requestedFileOpen={requestedFileOpen}
          />
        )}

        {activeTab === 'hub' && (
          <HubTab
            api={api}
            workspaces={workspaces}
            selectedWorkspace={selectedWorkspace}
            sentryControlData={sentryControlData}
            loadingSentry={loadingSentry}
            onRefreshSentry={() => loadSentryControl(api)}
            onUpdateSentryConfig={handleUpdateSentryConfig}
            onSendSentrySteer={handleSendSentrySteer}
            onClearSentryNotices={handleClearSentryNotices}
            onCacheAction={handleSentryCacheAction}
            onLoadSentryReport={(days) => api.sentryReport(days)}
            onLoadSentryRecap={(day) => api.sentryRecap(day)}
            onOpenChat={handleOpenChat}
            onOpenMenu={() => setDrawerOpen(true)}
            approvals={approvals}
            notifications={notifications}
            onDecideApproval={handleDecideApproval}
            onMarkNotificationsRead={handleMarkNotificationsRead}
            onRefreshHub={() => loadMasterControl(api)}
          />
        )}

        {activeTab === 'host' && (
          <HostTab
            api={api}
            token={creds.token}
            serverUrl={creds.serverUrl}
            elevatedToken={elevatedToken}
            isElevatedValid={isElevatedValid}
            onClearElevated={clearElevated}
            requestedSubTab={hostSubTabRequest}
            onRequestPin={requestPin}
            onEnsureElevated={ensureElevated}
            onElevatedToken={(token, expiresAt) => {
              setElevatedToken(token || '');
              setElevatedExpiresAt(
                expiresAt ? new Date(expiresAt).getTime() : Date.now() + 14 * 60_000,
              );
            }}
            onBiometricChanged={refreshBiometricState}
            onOpenMenu={() => setDrawerOpen(true)}
            onPanicDone={(res) => {
              setElevatedToken('');
              setElevatedExpiresAt(0);
              if (res?.rotatedSecret) {
                handleUnauthorized('Emergency panic rotated pairing secret. Re-pair to reconnect.');
              } else {
                refreshAll(api);
              }
            }}
          />
        )}
      </div>

      <BottomTabs
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        runningCount={runningChatsCount}
        hubBadgeCount={hubBadgeCount}
        hostAlert={wsState !== 'connected'}
      />

      <PinConfirmModal
        open={pinModal.open}
        title={pinModal.title}
        description={pinModal.description}
        danger={pinModal.danger}
        busy={pinModal.busy}
        error={pinModal.error}
        biometricReady={biometricReady}
        onBiometricUnlock={handleBiometricUnlock}
        onCancel={handlePinCancel}
        onConfirm={handlePinConfirm}
      />

      <SidebarDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        status={status}
        sentry={sentry}
        workspaces={workspaces}
        selectedWorkspace={selectedWorkspace}
        onSelectWorkspace={setSelectedWorkspace}
        sessions={sessions}
        activeSessionId={resolvedActiveChat?.sessionId || activeSessionId}
        onSelectSession={handleSelectSession}
        onNewSession={handleNewSession}
        onDeleteSession={handleDeleteSession}
        onRefresh={() => refreshAll(api)}
        onLogout={handleLogout}
        creatingSession={creatingSession}
        refreshing={refreshing}
      />
    </div>
  );
}
