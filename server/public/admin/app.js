const $ = (id) => document.getElementById(id);

let toastTimer = null;
let currentState = null;
let lastQrSvg = null;
let sessions = [];
let activeSessionId = null;
let activeSession = null;
let activeEvents = [];
let eventSource = null;
let renderChatScheduled = false;
let modelsInitialized = false;
let tunnelConfigSynced = false;

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('visible');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('visible'), 2400);
}

async function copyText(text, label) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    showToast(`Copied ${label}`);
  } catch {
    showToast(`Unable to copy ${label}`);
  }
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function renderSvgSafe(container, svgMarkup) {
  if (svgMarkup === lastQrSvg) return;
  lastQrSvg = svgMarkup;
  container.replaceChildren();
  if (!svgMarkup) return;
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgMarkup, 'image/svg+xml');
  const svgEl = doc.documentElement;
  if (svgEl && svgEl.nodeName.toLowerCase() === 'svg') {
    container.appendChild(document.importNode(svgEl, true));
  }
}

function setPill(el, text, level) {
  el.textContent = text;
  el.className = `pill ${level}`;
}

function formatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function workspaceBasename(wsPath) {
  if (!wsPath) return '';
  const parts = String(wsPath).replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || wsPath;
}

function appendInlineFormatted(parent, text) {
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let lastIndex = 0;
  let match;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parent.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const token = match[0];
    if (token.startsWith('`') && token.endsWith('`')) {
      const code = document.createElement('code');
      code.className = 'inline-code';
      code.textContent = token.slice(1, -1);
      parent.appendChild(code);
    } else if (token.startsWith('**') && token.endsWith('**')) {
      const strong = document.createElement('strong');
      strong.textContent = token.slice(2, -2);
      parent.appendChild(strong);
    }
    lastIndex = tokenRe.lastIndex;
  }
  if (lastIndex < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
}

function renderMarkdownSafe(container, rawText) {
  const text = String(rawText ?? '');
  const segments = text.split(/(```[\s\S]*?```)/g);

  for (const segment of segments) {
    if (!segment) continue;

    if (segment.startsWith('```') && segment.endsWith('```')) {
      const inner = segment.slice(3, -3);
      const newlineIdx = inner.indexOf('\n');
      const lang = newlineIdx >= 0 ? inner.slice(0, newlineIdx).trim() : '';
      const codeText = newlineIdx >= 0 ? inner.slice(newlineIdx + 1) : inner;

      const wrap = document.createElement('div');
      wrap.className = 'code-block';

      const head = document.createElement('div');
      head.className = 'code-block-head';
      const label = document.createElement('span');
      label.textContent = lang || 'code';
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn secondary compact-btn';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', () => copyText(codeText, 'code block'));
      head.appendChild(label);
      head.appendChild(copyBtn);

      const pre = document.createElement('pre');
      pre.textContent = codeText;

      wrap.appendChild(head);
      wrap.appendChild(pre);
      container.appendChild(wrap);
      continue;
    }

    const lines = segment.split(/\r?\n/);
    let currentList = null;
    let paragraphLines = [];

    const flushParagraph = () => {
      if (paragraphLines.length === 0) return;
      const p = document.createElement('p');
      paragraphLines.forEach((line, idx) => {
        if (idx > 0) p.appendChild(document.createElement('br'));
        appendInlineFormatted(p, line);
      });
      container.appendChild(p);
      paragraphLines = [];
    };

    const flushList = () => {
      if (currentList) {
        container.appendChild(currentList);
        currentList = null;
      }
    };

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        flushParagraph();
        flushList();
        continue;
      }

      const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
      if (headingMatch) {
        flushParagraph();
        flushList();
        const h = document.createElement(headingMatch[1].length <= 2 ? 'h3' : 'h4');
        appendInlineFormatted(h, headingMatch[2]);
        container.appendChild(h);
        continue;
      }

      const listMatch = trimmed.match(/^[-*]\s+(.+)$/);
      if (listMatch) {
        flushParagraph();
        if (!currentList) currentList = document.createElement('ul');
        const li = document.createElement('li');
        appendInlineFormatted(li, listMatch[1]);
        currentList.appendChild(li);
        continue;
      }

      flushList();
      paragraphLines.push(line);
    }

    flushParagraph();
    flushList();
  }
}

function buildChatItems(events, isRunning) {
  const items = [];
  let currentAssistant = null;

  const ensureAssistant = (ts) => {
    if (!currentAssistant) {
      currentAssistant = {
        type: 'assistant',
        ts,
        thoughts: [],
        tools: [],
        toolMap: new Map(),
        streamText: '',
        finalText: null,
        error: null,
        streaming: false,
      };
      items.push(currentAssistant);
    }
    return currentAssistant;
  };

  for (const evt of events || []) {
    if (!evt || typeof evt !== 'object') continue;

    if (evt.kind === 'user_message') {
      currentAssistant = null;
      items.push({
        type: 'user',
        text: evt.text || '',
        ts: evt.ts,
      });
      continue;
    }

    if (evt.kind === 'thought') {
      const a = ensureAssistant(evt.ts);
      if (evt.text) a.thoughts.push(evt.text);
      continue;
    }

    if (evt.kind === 'tool_call') {
      const a = ensureAssistant(evt.ts);
      const toolEntry = {
        id: evt.toolCallId || String(a.tools.length),
        name: evt.toolName || 'tool',
        args: evt.toolArgs ?? {},
        output: null,
        isError: false,
        durationSeconds: null,
        done: false,
      };
      a.tools.push(toolEntry);
      a.toolMap.set(toolEntry.id, toolEntry);
      continue;
    }

    if (evt.kind === 'tool_result') {
      const a = ensureAssistant(evt.ts);
      const existing = evt.toolCallId ? a.toolMap.get(String(evt.toolCallId)) : null;
      if (existing) {
        existing.output = evt.toolOutput ?? '';
        existing.isError = Boolean(evt.isError);
        existing.durationSeconds = evt.durationSeconds ?? null;
        existing.done = true;
      } else {
        a.tools.push({
          id: evt.toolCallId || String(a.tools.length),
          name: evt.toolName || 'tool',
          args: {},
          output: evt.toolOutput ?? '',
          isError: Boolean(evt.isError),
          durationSeconds: evt.durationSeconds ?? null,
          done: true,
        });
      }
      continue;
    }

    if (evt.kind === 'text_delta') {
      const a = ensureAssistant(evt.ts);
      if (typeof evt.text === 'string') {
        a.streamText += evt.text;
        a.streaming = true;
      }
      continue;
    }

    if (evt.kind === 'assistant_message') {
      const a = ensureAssistant(evt.ts);
      a.finalText = typeof evt.text === 'string' ? evt.text : a.streamText;
      a.ts = evt.ts || a.ts;
      a.streaming = false;
      continue;
    }

    if (evt.kind === 'done') {
      if (currentAssistant) {
        currentAssistant.streaming = false;
      }
      currentAssistant = null;
      continue;
    }

    if (evt.kind === 'error') {
      const a = ensureAssistant(evt.ts);
      a.error = evt.error || 'Run failed';
      a.streaming = false;
      currentAssistant = null;
      continue;
    }

    if (evt.kind === 'status' && evt.text) {
      items.push({
        type: 'status',
        text: evt.text,
        ts: evt.ts,
      });
    }
  }

  if (isRunning && currentAssistant) {
    currentAssistant.streaming = true;
  }

  return items;
}

function renderChatFeed(forceScroll = false) {
  const feed = $('chat-feed');
  const nearBottom =
    forceScroll || feed.scrollHeight - feed.scrollTop - feed.clientHeight < 72;

  feed.replaceChildren();

  if (!activeSession) {
    const empty = document.createElement('div');
    empty.className = 'chat-empty';
    empty.textContent =
      sessions.length > 0
        ? 'Select a session on the left to watch and continue it live.'
        : 'No Pocket sessions yet. Start one on your phone or click "+ New Session".';
    feed.appendChild(empty);
    return;
  }

  const isRunning = activeSession.status === 'running';
  const items = buildChatItems(activeEvents, isRunning);

  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'chat-empty';
    empty.textContent = 'Session is ready. Send a prompt below or from your phone.';
    feed.appendChild(empty);
    return;
  }

  for (const item of items) {
    if (item.type === 'status') {
      const chip = document.createElement('div');
      chip.className = 'msg-status';
      chip.textContent = item.text;
      feed.appendChild(chip);
      continue;
    }

    if (item.type === 'user') {
      const row = document.createElement('div');
      row.className = 'msg-row user';

      const meta = document.createElement('div');
      meta.className = 'msg-meta';
      meta.textContent = `You${item.ts ? ` · ${formatTime(item.ts)}` : ''}`;

      const bubble = document.createElement('div');
      bubble.className = 'msg-bubble';
      bubble.textContent = item.text;

      row.appendChild(meta);
      row.appendChild(bubble);
      feed.appendChild(row);
      continue;
    }

    if (item.type === 'assistant') {
      const row = document.createElement('div');
      row.className = 'msg-row assistant';

      const meta = document.createElement('div');
      meta.className = 'msg-meta';
      meta.textContent = `Antigravity${item.streaming ? ' · streaming...' : ''}${item.ts ? ` · ${formatTime(item.ts)}` : ''}`;
      row.appendChild(meta);

      if (item.thoughts.length > 0) {
        const thoughtText = item.thoughts.join('');
        const details = document.createElement('details');
        details.className = 'trace-card';
        const summary = document.createElement('summary');
        const left = document.createElement('span');
        left.textContent = `Thinking (${thoughtText.length} chars)`;
        const right = document.createElement('span');
        right.textContent = 'expand';
        summary.appendChild(left);
        summary.appendChild(right);

        const body = document.createElement('div');
        body.className = 'trace-body';
        body.textContent = thoughtText;

        details.appendChild(summary);
        details.appendChild(body);
        row.appendChild(details);
      }

      for (const tool of item.tools) {
        const details = document.createElement('details');
        details.className = `trace-card${tool.isError ? ' tool-error' : ''}`;
        const summary = document.createElement('summary');

        const left = document.createElement('span');
        left.textContent = `Tool: ${tool.name}`;
        const right = document.createElement('span');
        if (!tool.done) {
          right.textContent = 'running...';
        } else if (tool.isError) {
          right.textContent = 'error';
        } else if (typeof tool.durationSeconds === 'number') {
          right.textContent = `${tool.durationSeconds.toFixed(1)}s`;
        } else {
          right.textContent = 'done';
        }
        summary.appendChild(left);
        summary.appendChild(right);

        const body = document.createElement('div');
        body.className = 'trace-body';
        const parts = [];
        if (tool.args && Object.keys(tool.args).length > 0) {
          parts.push(`Args:\n${JSON.stringify(tool.args, null, 2)}`);
        }
        if (tool.output !== null && tool.output !== '') {
          parts.push(`Output:\n${tool.output}`);
        }
        body.textContent = parts.join('\n\n') || '(no output)';

        details.appendChild(summary);
        details.appendChild(body);
        row.appendChild(details);
      }

      const displayText = item.finalText !== null ? item.finalText : item.streamText;
      if (displayText || item.streaming) {
        const bubble = document.createElement('div');
        bubble.className = 'msg-bubble';
        if (displayText) {
          renderMarkdownSafe(bubble, displayText);
        }
        if (item.streaming) {
          const cursor = document.createElement('span');
          cursor.className = 'streaming-cursor';
          bubble.appendChild(cursor);
        }
        row.appendChild(bubble);
      }

      if (item.error) {
        const errBox = document.createElement('div');
        errBox.className = 'msg-error';
        errBox.textContent = item.error;
        row.appendChild(errBox);
      }

      feed.appendChild(row);
    }
  }

  if (nearBottom) {
    feed.scrollTop = feed.scrollHeight;
  }
}

function scheduleRenderChat(forceScroll = false) {
  if (forceScroll) {
    renderChatScheduled = false;
    renderChatFeed(true);
    return;
  }
  if (renderChatScheduled) return;
  renderChatScheduled = true;
  requestAnimationFrame(() => {
    renderChatScheduled = false;
    renderChatFeed(false);
  });
}

function updateActiveSessionHeader() {
  const titleEl = $('active-session-title');
  const wsEl = $('active-session-workspace');
  const statusEl = $('active-session-status');
  const cliBtn = $('btn-copy-cli');
  const delBtn = $('btn-delete-session');
  const stopBtn = $('btn-stop-run');
  const input = $('chat-input');
  const sendBtn = $('btn-send-prompt');

  if (!activeSession) {
    titleEl.textContent = 'Select a session';
    wsEl.textContent = 'Pick a phone or laptop session on the left to mirror it live.';
    statusEl.textContent = 'idle';
    statusEl.className = 'status-tag';
    cliBtn.classList.add('hidden');
    delBtn.classList.add('hidden');
    stopBtn.classList.add('hidden');
    input.disabled = true;
    sendBtn.disabled = true;
    return;
  }

  const isRunning = activeSession.status === 'running';
  titleEl.textContent = activeSession.title || 'Untitled Session';
  wsEl.textContent = activeSession.workspacePath || '';
  statusEl.textContent = activeSession.status || 'idle';
  statusEl.className = `status-tag ${activeSession.status || 'idle'}`;

  if (activeSession.agyConversationId) {
    cliBtn.classList.remove('hidden');
  } else {
    cliBtn.classList.add('hidden');
  }
  delBtn.classList.remove('hidden');

  if (isRunning) {
    stopBtn.classList.remove('hidden');
  } else {
    stopBtn.classList.add('hidden');
  }

  input.disabled = isRunning;
  sendBtn.disabled = isRunning;
}

function renderSessionList() {
  const list = $('session-list');
  $('sidebar-session-count').textContent = String(sessions.length);
  $('session-count').textContent = String(sessions.length);
  list.replaceChildren();

  if (sessions.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'hint';
    empty.style.padding = '10px';
    empty.textContent = 'No sessions yet.';
    list.appendChild(empty);
    return;
  }

  for (const s of sessions) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `session-item${s.id === activeSessionId ? ' active' : ''}`;

    const top = document.createElement('div');
    top.className = 'session-item-top';

    const title = document.createElement('span');
    title.className = 'session-item-title';
    title.textContent = s.title || workspaceBasename(s.workspacePath) || 'Session';

    const dot = document.createElement('span');
    dot.className = `status-dot ${s.status || 'idle'}`;
    dot.title = s.status || 'idle';

    top.appendChild(title);
    top.appendChild(dot);

    const sub = document.createElement('div');
    sub.className = 'session-item-sub';

    const ws = document.createElement('span');
    ws.className = 'session-item-ws';
    ws.textContent = workspaceBasename(s.workspacePath);

    const meta = document.createElement('span');
    meta.textContent = `${s.messageCount || 0} msg · ${formatTime(s.updatedAt)}`;

    sub.appendChild(ws);
    sub.appendChild(meta);

    btn.appendChild(top);
    btn.appendChild(sub);
    btn.addEventListener('click', () => selectSession(s.id));

    li.appendChild(btn);
    list.appendChild(li);
  }
}

function upsertSessionSummary(summary) {
  if (!summary || !summary.id) return;
  const idx = sessions.findIndex((s) => s.id === summary.id);
  if (idx >= 0) {
    sessions[idx] = summary;
  } else {
    sessions.unshift(summary);
  }
  sessions.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));

  if (activeSessionId === summary.id) {
    activeSession = summary;
    updateActiveSessionHeader();
  }
  renderSessionList();
}

async function selectSession(id) {
  if (!id) return;
  activeSessionId = id;
  renderSessionList();
  try {
    const data = await apiJson(`/admin/api/sessions/${encodeURIComponent(id)}`);
    if (activeSessionId !== id) return;
    activeSession = data.session;
    activeEvents = Array.isArray(data.events) ? data.events : [];
    upsertSessionSummary(data.session);
    updateActiveSessionHeader();
    scheduleRenderChat(true);
  } catch (err) {
    showToast(err.message);
  }
}

function populateModels(models) {
  if (modelsInitialized || !Array.isArray(models) || models.length === 0) return;
  modelsInitialized = true;
  const select = $('chat-model-select');
  select.replaceChildren();

  const defaultOpt = document.createElement('option');
  defaultOpt.value = '';
  defaultOpt.textContent = 'Default model';
  select.appendChild(defaultOpt);

  for (const m of models) {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.label || m.id;
    select.appendChild(opt);
  }
}

function connectLiveStream() {
  if (eventSource) {
    try {
      eventSource.close();
    } catch {
      // Ignore.
    }
  }

  setPill($('pill-stream'), 'Live Sync: Connecting...', 'warn');
  eventSource = new EventSource('/admin/api/stream');

  eventSource.onopen = () => {
    setPill($('pill-stream'), 'Live Sync: Connected', 'ok');
    $('chat-sync-badge').textContent = 'Live mirror active';
  };

  eventSource.onerror = () => {
    setPill($('pill-stream'), 'Live Sync: Reconnecting...', 'warn');
    $('chat-sync-badge').textContent = 'Reconnecting...';
  };

  eventSource.onmessage = (msgEvt) => {
    let payload;
    try {
      payload = JSON.parse(msgEvt.data);
    } catch {
      return;
    }
    if (!payload || typeof payload !== 'object') return;

    if (payload.type === 'connected') {
      setPill($('pill-stream'), 'Live Sync: Connected', 'ok');
      return;
    }

    if (payload.type === 'session_updated' && payload.session) {
      upsertSessionSummary(payload.session);
      if (!activeSessionId) {
        selectSession(payload.session.id);
      }
      return;
    }

    if (payload.type === 'session_deleted' && payload.sessionId) {
      sessions = sessions.filter((s) => s.id !== payload.sessionId);
      if (activeSessionId === payload.sessionId) {
        activeSessionId = null;
        activeSession = null;
        activeEvents = [];
        updateActiveSessionHeader();
        if (sessions.length > 0) {
          selectSession(sessions[0].id);
        } else {
          renderChatFeed(true);
        }
      }
      renderSessionList();
      return;
    }

    if (payload.type === 'event' && payload.sessionId && payload.event) {
      if (payload.sessionId === activeSessionId) {
        activeEvents.push(payload.event);
        if (activeEvents.length > 1000) {
          activeEvents.splice(0, activeEvents.length - 1000);
        }
        scheduleRenderChat(false);
      } else if (!activeSessionId) {
        selectSession(payload.sessionId);
      }
    }
  };
}

function renderRoots(roots) {
  const list = $('roots-list');
  list.replaceChildren();
  if (!roots || roots.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'hint';
    empty.textContent = 'No workspace roots configured.';
    list.appendChild(empty);
    return;
  }

  for (const root of roots) {
    const li = document.createElement('li');
    li.className = 'root-item';

    const code = document.createElement('code');
    code.textContent = root;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn danger';
    btn.textContent = 'Remove';
    btn.addEventListener('click', async () => {
      try {
        $('roots-feedback').textContent = '';
        await apiJson('/admin/api/roots', {
          method: 'POST',
          body: JSON.stringify({ remove: root }),
        });
        showToast('Removed workspace root');
        await loadState();
      } catch (err) {
        $('roots-feedback').textContent = err.message;
      }
    });

    li.appendChild(code);
    li.appendChild(btn);
    list.appendChild(li);
  }
}

function renderState(state) {
  currentState = state;

  $('token-version').textContent = String(state.tokenVersion ?? 1);
  $('pin-display').textContent = state.pin || '------';
  $('pairing-link').value = state.pairingLink || '';
  $('pairing-secret').value = state.pairingSecret || '';
  renderSvgSafe($('qr-container'), state.qrSvg);

  const tunnel = state.tunnel || {};
  const tunnelConfig = state.tunnelConfig || { mode: 'quick', publicUrl: null, hasToken: false };
  $('tunnel-status').textContent = tunnel.status || 'unknown';
  $('tunnel-mode-badge').textContent = tunnelConfig.mode === 'named' ? 'Permanent Named' : 'Quick';
  $('tunnel-url').value = tunnel.url || '';
  $('bridge-port-label').textContent = `http://127.0.0.1:${state.bridgePort || 4789}`;

  if (!tunnelConfigSynced) {
    $('tunnel-mode-named').checked = tunnelConfig.mode === 'named';
    $('tunnel-mode-quick').checked = tunnelConfig.mode !== 'named';
    $('tunnel-public-url-input').value = tunnelConfig.publicUrl || '';
    $('tunnel-token-input').placeholder = tunnelConfig.hasToken
      ? 'Token saved (paste new token to replace)'
      : 'CLOUDFLARED_TUNNEL_TOKEN';
    syncTunnelConfigVisibility();
    tunnelConfigSynced = true;
  }
  $('tunnel-logs').textContent =
    Array.isArray(tunnel.logs) && tunnel.logs.length > 0
      ? tunnel.logs.join('\n')
      : tunnel.error || 'No tunnel log output yet.';

  if (tunnel.status === 'connected' && tunnel.url) {
    setPill($('pill-tunnel'), 'Tunnel: Connected', 'ok');
  } else if (tunnel.status === 'disabled') {
    setPill($('pill-tunnel'), 'Tunnel: Disabled', 'warn');
  } else if (tunnel.status === 'connecting') {
    setPill($('pill-tunnel'), 'Tunnel: Connecting...', 'warn');
  } else {
    setPill($('pill-tunnel'), `Tunnel: ${tunnel.status || 'Offline'}`, 'bad');
  }

  const agy = state.agy || {};
  $('agy-path').textContent = agy.path || 'Not found';
  $('agy-mode').textContent = agy.mockMode ? 'Mock (AGY_MOCK=1)' : 'Live CLI';
  if (agy.mockMode) {
    setPill($('pill-agy'), 'agy: Mock Mode', 'warn');
  } else if (agy.installed) {
    setPill($('pill-agy'), 'agy: Ready', 'ok');
  } else {
    setPill($('pill-agy'), 'agy: Missing', 'bad');
  }

  const sentry = state.sentry || {};
  $('sentry-cost').textContent = `$${Number(sentry.costUsd || 0).toFixed(4)}`;
  $('sentry-ctx').textContent =
    typeof sentry.ctxPercent === 'number' ? `${sentry.ctxPercent}%` : '-';
  $('sentry-agents').textContent = String((sentry.activeAgents || []).length);
  if (sentry.available && sentry.enabled) {
    setPill($('pill-sentry'), 'SENTRY: Active', 'ok');
  } else if (sentry.available) {
    setPill($('pill-sentry'), 'SENTRY: Paused', 'warn');
  } else {
    setPill($('pill-sentry'), 'SENTRY: Unavailable', 'warn');
  }

  populateModels(state.models || []);
  renderRoots(state.allowedRoots || []);

  sessions = Array.isArray(state.sessions) ? state.sessions.slice() : [];
  renderSessionList();

  if (activeSessionId) {
    const updatedActive = sessions.find((s) => s.id === activeSessionId);
    if (updatedActive) {
      activeSession = updatedActive;
      updateActiveSessionHeader();
    }
  } else if (sessions.length > 0) {
    selectSession(sessions[0].id);
  } else {
    updateActiveSessionHeader();
    renderChatFeed(false);
  }
}

async function loadState() {
  try {
    const state = await apiJson('/admin/api/state');
    renderState(state);
  } catch (err) {
    showToast(err.message);
  }
}

async function openNewSessionForm() {
  const form = $('new-session-form');
  const select = $('new-session-workspace');
  try {
    const data = await apiJson('/admin/api/workspaces');
    const workspaces = Array.isArray(data.workspaces) ? data.workspaces : [];
    select.replaceChildren();
    if (workspaces.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No workspaces found in allowed roots';
      select.appendChild(opt);
    } else {
      for (const ws of workspaces) {
        const opt = document.createElement('option');
        opt.value = ws.path;
        opt.textContent = `${ws.name} — ${ws.path}`;
        select.appendChild(opt);
      }
    }
    form.classList.remove('hidden');
  } catch (err) {
    showToast(err.message);
  }
}

$('btn-toggle-new-session').addEventListener('click', () => {
  const form = $('new-session-form');
  if (form.classList.contains('hidden')) {
    openNewSessionForm();
  } else {
    form.classList.add('hidden');
  }
});

$('btn-cancel-new-session').addEventListener('click', () => {
  $('new-session-form').classList.add('hidden');
});

$('new-session-form').addEventListener('submit', async (evt) => {
  evt.preventDefault();
  const workspacePath = $('new-session-workspace').value;
  const title = $('new-session-title').value.trim();
  if (!workspacePath) {
    showToast('Select a workspace first');
    return;
  }
  try {
    const data = await apiJson('/admin/api/sessions', {
      method: 'POST',
      body: JSON.stringify({
        workspacePath,
        ...(title ? { title } : {}),
      }),
    });
    $('new-session-title').value = '';
    $('new-session-form').classList.add('hidden');
    showToast('Session created');
    if (data.session?.id) {
      upsertSessionSummary(data.session);
      await selectSession(data.session.id);
    }
  } catch (err) {
    showToast(err.message);
  }
});

async function submitChatPrompt() {
  if (!activeSessionId || !activeSession) return;
  if (activeSession.status === 'running') return;
  const input = $('chat-input');
  const prompt = input.value.trim();
  if (!prompt) return;

  const model = $('chat-model-select').value || undefined;
  const autoApprove = $('chat-auto-approve').checked;

  input.disabled = true;
  $('btn-send-prompt').disabled = true;

  try {
    await apiJson(`/admin/api/sessions/${encodeURIComponent(activeSessionId)}/prompt`, {
      method: 'POST',
      body: JSON.stringify({ prompt, model, autoApprove }),
    });
    input.value = '';
  } catch (err) {
    showToast(err.message);
    updateActiveSessionHeader();
  }
}

$('chat-composer').addEventListener('submit', (evt) => {
  evt.preventDefault();
  submitChatPrompt();
});

$('chat-input').addEventListener('keydown', (evt) => {
  if (evt.key === 'Enter' && !evt.shiftKey) {
    evt.preventDefault();
    submitChatPrompt();
  }
});

$('btn-stop-run').addEventListener('click', async () => {
  if (!activeSessionId) return;
  try {
    await apiJson(`/admin/api/sessions/${encodeURIComponent(activeSessionId)}/stop`, {
      method: 'POST',
      body: '{}',
    });
    showToast('Stopped active run');
  } catch (err) {
    showToast(err.message);
  }
});

$('btn-copy-cli').addEventListener('click', () => {
  if (!activeSession?.agyConversationId) return;
  copyText(`agy --conversation ${activeSession.agyConversationId}`, 'agy CLI command');
});

$('btn-delete-session').addEventListener('click', async () => {
  if (!activeSessionId || !activeSession) return;
  const confirmed = window.confirm(
    `Delete session "${activeSession.title}"? This removes it from both laptop and phone.`,
  );
  if (!confirmed) return;
  try {
    await apiJson(`/admin/api/sessions/${encodeURIComponent(activeSessionId)}`, {
      method: 'DELETE',
    });
    showToast('Session deleted');
  } catch (err) {
    showToast(err.message);
  }
});

$('btn-copy-pin').addEventListener('click', () =>
  copyText(currentState?.pin, 'PIN'),
);
$('btn-copy-link').addEventListener('click', () =>
  copyText(currentState?.pairingLink, 'pairing link'),
);
$('btn-copy-tunnel').addEventListener('click', () =>
  copyText(currentState?.tunnel?.url, 'tunnel URL'),
);
$('btn-refresh').addEventListener('click', () => loadState());

$('btn-rotate-pin').addEventListener('click', async () => {
  try {
    await apiJson('/admin/api/pin', { method: 'POST', body: '{}' });
    showToast('PIN rotated');
    await loadState();
  } catch (err) {
    showToast(err.message);
  }
});

$('btn-rotate-secret').addEventListener('click', async () => {
  const confirmed = window.confirm(
    'Rotate pairing secret? All currently paired phones will be logged out immediately.',
  );
  if (!confirmed) return;
  try {
    await apiJson('/admin/api/rotate-secret', { method: 'POST', body: '{}' });
    showToast('Secret rotated — all devices revoked');
    await loadState();
  } catch (err) {
    showToast(err.message);
  }
});

$('btn-restart-tunnel').addEventListener('click', async () => {
  try {
    showToast('Restarting tunnel...');
    await apiJson('/admin/api/tunnel/restart', { method: 'POST', body: '{}' });
    await loadState();
    showToast('Tunnel updated');
  } catch (err) {
    showToast(err.message);
  }
});

function syncTunnelConfigVisibility() {
  const isNamed = $('tunnel-mode-named').checked;
  $('tunnel-named-fields').classList.toggle('hidden', !isNamed);
}

$('tunnel-mode-quick').addEventListener('change', syncTunnelConfigVisibility);
$('tunnel-mode-named').addEventListener('change', syncTunnelConfigVisibility);

$('tunnel-config-form').addEventListener('submit', async (evt) => {
  evt.preventDefault();
  const feedback = $('tunnel-config-feedback');
  feedback.textContent = '';
  const mode = $('tunnel-mode-named').checked ? 'named' : 'quick';
  const token = $('tunnel-token-input').value.trim();
  const publicUrl = $('tunnel-public-url-input').value.trim();

  try {
    showToast('Applying tunnel config...');
    await apiJson('/admin/api/tunnel/config', {
      method: 'POST',
      body: JSON.stringify(mode === 'named' ? { mode, token, publicUrl } : { mode }),
    });
    $('tunnel-token-input').value = '';
    tunnelConfigSynced = false;
    await loadState();
    showToast('Tunnel config saved & applied');
  } catch (err) {
    feedback.textContent = err.message;
  }
});

$('add-root-form').addEventListener('submit', async (evt) => {
  evt.preventDefault();
  const input = $('new-root-input');
  const feedback = $('roots-feedback');
  const val = input.value.trim();
  if (!val) return;
  feedback.textContent = '';
  try {
    await apiJson('/admin/api/roots', {
      method: 'POST',
      body: JSON.stringify({ add: val }),
    });
    input.value = '';
    showToast('Added workspace root');
    await loadState();
  } catch (err) {
    feedback.textContent = err.message;
  }
});

connectLiveStream();
loadState();
setInterval(loadState, 5000);
