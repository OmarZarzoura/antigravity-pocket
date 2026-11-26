import { normalizeServerUrl } from './client.js';

export function buildWsUrl(serverUrl) {
  const clean = normalizeServerUrl(serverUrl);
  if (!clean) return '';
  if (clean.startsWith('https://')) {
    return `wss://${clean.slice(8)}/ws`;
  }
  if (clean.startsWith('http://')) {
    return `ws://${clean.slice(7)}/ws`;
  }
  if (clean.startsWith('wss://') || clean.startsWith('ws://')) {
    return `${clean}/ws`;
  }
  return `wss://${clean}/ws`;
}

const PONG_TIMEOUT_MS = 8000;

/**
 * WebSocket client for Antigravity Pocket Bridge (`<ws/wss>/ws`).
 * States: 'disconnected' | 'connecting' | 'authenticating' | 'connected' | 'error'
 */
export function createWsClient({
  serverUrl,
  token,
  onStateChange,
  onAuthOk,
  onAuthError,
  onSessionUpdated,
  onEvent,
  onNotification,
  onApprovalUpdated,
  onTermOutput,
  onTermExit,
  onPong,
} = {}) {
  let ws = null;
  let closedIntentionally = false;
  let reconnectTimer = null;
  let pingTimer = null;
  let pongTimer = null;
  let attempt = 0;
  let activeSessionId = null;
  let state = 'disconnected';
  let authErrorFired = false;

  function fireAuthError(payload) {
    if (authErrorFired) return;
    authErrorFired = true;
    onAuthError?.(payload);
  }

  function setState(nextState, detail) {
    state = nextState;
    onStateChange?.(nextState, detail);
  }

  function clearPongTimer() {
    if (pongTimer) {
      clearTimeout(pongTimer);
      pongTimer = null;
    }
  }

  function clearTimers() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    clearPongTimer();
  }

  function sendJson(payload) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  function handlePongTimeout() {
    pongTimer = null;
    if (closedIntentionally) return;
    if (ws) {
      try {
        ws.onclose = null;
        ws.onerror = null;
        ws.onmessage = null;
        ws.onopen = null;
        ws.close();
      } catch {
        // Ignore close error
      }
      ws = null;
    }
    clearTimers();
    attempt = 0;
    setState('disconnected');
    connect();
  }

  function sendPingWithWatchdog() {
    if (state !== 'connected' || !ws || ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    const sent = sendJson({ type: 'ping' });
    if (sent && !pongTimer) {
      pongTimer = setTimeout(handlePongTimeout, PONG_TIMEOUT_MS);
    }
    return sent;
  }

  function startHeartbeat() {
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = setInterval(() => {
      sendPingWithWatchdog();
    }, 25000);
  }

  function scheduleReconnect() {
    if (closedIntentionally) return;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    const delay = Math.min(20000, 1000 * Math.pow(2, attempt)) + Math.floor(Math.random() * 400);
    attempt += 1;
    reconnectTimer = setTimeout(() => {
      connect();
    }, delay);
  }

  function connect() {
    const wsUrl = buildWsUrl(serverUrl);
    if (!wsUrl || !token) {
      setState('disconnected');
      return;
    }

    closedIntentionally = false;
    authErrorFired = false;
    clearTimers();

    if (ws) {
      try {
        ws.onclose = null;
        ws.onerror = null;
        ws.onmessage = null;
        ws.onopen = null;
        ws.close();
      } catch {
        // Ignore close error
      }
      ws = null;
    }

    setState('connecting');
    try {
      ws = new WebSocket(wsUrl);
    } catch (err) {
      setState('error', err?.message || 'WebSocket connection failed');
      scheduleReconnect();
      return;
    }

    ws.onopen = () => {
      setState('authenticating');
      sendJson({ type: 'auth', token });
    };

    ws.onmessage = (msgEvent) => {
      clearPongTimer();
      let msg;
      try {
        msg = JSON.parse(msgEvent.data);
      } catch {
        return;
      }

      if (!msg || typeof msg !== 'object') return;

      switch (msg.type) {
        case 'auth_ok':
          attempt = 0;
          setState('connected');
          startHeartbeat();
          if (activeSessionId) {
            sendJson({ type: 'subscribe', sessionId: activeSessionId });
          }
          onAuthOk?.(msg);
          break;
        case 'auth_error':
          closedIntentionally = true;
          clearTimers();
          setState('error', msg.error || 'Authentication rejected');
          fireAuthError(msg);
          try {
            ws?.close();
          } catch {
            // Ignore
          }
          break;
        case 'pong':
          onPong?.(msg);
          break;
        case 'session_updated':
          onSessionUpdated?.(msg);
          break;
        case 'event':
          onEvent?.(msg);
          break;
        case 'notification':
          onNotification?.(msg.notification || msg);
          break;
        case 'approval_updated':
          onApprovalUpdated?.(msg.approvals || []);
          break;
        case 'term_output':
          onTermOutput?.(msg);
          break;
        case 'term_exit':
          onTermExit?.(msg);
          break;
        default:
          break;
      }
    };

    ws.onerror = () => {
      // onclose will handle state transition & reconnect
    };

    ws.onclose = (closeEvent) => {
      clearTimers();
      ws = null;
      if (closeEvent?.code === 4001) {
        closedIntentionally = true;
        setState('error', 'Unauthorized WebSocket session');
        fireAuthError({ error: 'Unauthorized (4001)' });
        return;
      }
      if (!closedIntentionally) {
        setState('disconnected');
        scheduleReconnect();
      } else {
        setState('disconnected');
      }
    };
  }

  function disconnect() {
    closedIntentionally = true;
    clearTimers();
    if (ws) {
      try {
        ws.close(1000, 'Client disconnect');
      } catch {
        // Ignore
      }
      ws = null;
    }
    setState('disconnected');
  }

  function subscribe(sessionId) {
    if (!sessionId) return;
    if (activeSessionId && activeSessionId !== sessionId && state === 'connected') {
      sendJson({ type: 'unsubscribe', sessionId: activeSessionId });
    }
    activeSessionId = sessionId;
    if (state === 'connected') {
      sendJson({ type: 'subscribe', sessionId });
    }
  }

  function unsubscribe(sessionId) {
    const target = sessionId || activeSessionId;
    if (!target) return;
    if (activeSessionId === target) {
      activeSessionId = null;
    }
    if (state === 'connected') {
      sendJson({ type: 'unsubscribe', sessionId: target });
    }
  }

  function ping() {
    return sendPingWithWatchdog();
  }

  function ensureConnected({ resetBackoff = false } = {}) {
    if (closedIntentionally) return false;
    if (
      !ws ||
      ws.readyState === WebSocket.CLOSED ||
      ws.readyState === WebSocket.CLOSING ||
      state === 'disconnected' ||
      state === 'error'
    ) {
      if (resetBackoff === true) {
        attempt = 0;
      }
      connect();
      return true;
    }
    if (state === 'connected' && ws.readyState === WebSocket.OPEN) {
      return sendPingWithWatchdog();
    }
    return false;
  }

  function startTerminal({ termId, workspacePath, elevatedToken }) {
    return sendJson({ type: 'term_start', termId, workspacePath, elevatedToken });
  }

  function sendTerminalInput(termId, data) {
    return sendJson({ type: 'term_input', termId, data });
  }

  function killTerminal(termId) {
    return sendJson({ type: 'term_kill', termId });
  }

  return {
    connect,
    disconnect,
    ensureConnected,
    subscribe,
    unsubscribe,
    ping,
    startTerminal,
    sendTerminalInput,
    killTerminal,
    getState: () => state,
  };
}
