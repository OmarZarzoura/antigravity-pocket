import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Send,
  Square,
  ChevronDown,
  ChevronRight,
  Brain,
  Sparkles,
  AlertCircle,
  ArrowDown,
  Cpu,
  ShieldAlert,
  Plus,
  Mic,
  MicOff,
  Paperclip,
  Zap,
  FileText,
  X,
  Check,
  Trash2,
  FolderOpen,
} from 'lucide-react';
import StatusBar from './StatusBar.jsx';
import MarkdownView from './MarkdownView.jsx';
import ToolCard from './ToolCard.jsx';
import { nativeVoiceInput } from '../utils/native.js';

const SLASH_COMMANDS = [
  { cmd: '/plan', desc: 'Plan complex tasks step by step' },
  { cmd: '/goal', desc: 'Autonomous goal-driven execution' },
  { cmd: '/boost', desc: 'Deep multi-perspective engineering mode' },
  { cmd: '/sentry', desc: 'Inspect/control SENTRY Overwatch' },
  { cmd: '/social-hub', desc: 'Check Instagram, LinkedIn & GitHub' },
  { cmd: '/browser', desc: 'Enable browser automation' },
  { cmd: '/compact', desc: 'Summarize context to save tokens' },
  { cmd: '/schedule', desc: 'Schedule a timer or recurring task' },
];

function ThinkingBlock({ text, streaming }) {
  const [open, setOpen] = useState(false);
  if (!text) return null;

  return (
    <div className="thinking-box">
      <button
        type="button"
        className="thinking-toggle"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <span className="thinking-toggle-left">
          <Brain size={14} className={streaming ? 'pulse-icon' : ''} />
          <span>{streaming ? 'Thinking...' : 'Thinking'}</span>
        </span>
        {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
      </button>
      {open && <div className="thinking-body">{text}</div>}
    </div>
  );
}

function buildTimelineItems(events) {
  const items = [];
  const toolIndexById = new Map();

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!ev || typeof ev !== 'object') continue;

    const type = ev.type || ev.kind || '';
    const text = ev.text ?? ev.content ?? ev.delta ?? ev.message ?? '';

    if (type === 'user_message' || type === 'user' || ev.role === 'user') {
      items.push({
        id: ev.id || `u-${i}`,
        kind: 'user',
        text: String(text || ''),
        ts: ev.timestamp || ev.ts,
      });
      continue;
    }

    if (type === 'thought' || type === 'thinking' || type === 'thinking_delta') {
      const last = items[items.length - 1];
      if (last && last.kind === 'thinking') {
        last.text += String(text || '');
      } else {
        items.push({
          id: ev.id || `th-${i}`,
          kind: 'thinking',
          text: String(text || ''),
        });
      }
      continue;
    }

    if (type === 'tool_call') {
      const callId = ev.toolCallId || ev.callId || ev.id || `tc-${i}`;
      const item = {
        id: `tool-${callId}-${i}`,
        kind: 'tool',
        call: ev,
        result: null,
      };
      toolIndexById.set(callId, items.length);
      items.push(item);
      continue;
    }

    if (type === 'tool_result') {
      const callId = ev.toolCallId || ev.callId || ev.id;
      if (callId && toolIndexById.has(callId)) {
        const idx = toolIndexById.get(callId);
        items[idx] = { ...items[idx], result: ev };
      } else {
        let attached = false;
        for (let j = items.length - 1; j >= 0; j -= 1) {
          if (
            items[j].kind === 'tool' &&
            !items[j].result &&
            (!ev.toolName || items[j].call?.toolName === ev.toolName)
          ) {
            items[j] = { ...items[j], result: ev };
            attached = true;
            break;
          }
        }
        if (!attached) {
          items.push({
            id: ev.id || `tr-${i}`,
            kind: 'tool',
            call: null,
            result: ev,
          });
        }
      }
      continue;
    }

    if (type === 'text_delta' || type === 'assistant_delta' || type === 'text') {
      const chunk = String(text || '');
      if (!chunk) continue;
      const last = items[items.length - 1];
      if (last && last.kind === 'assistant' && (!ev.runId || last.runId === ev.runId)) {
        last.text += chunk;
      } else {
        items.push({
          id: ev.id || `asst-${i}`,
          kind: 'assistant',
          runId: ev.runId || null,
          text: chunk,
        });
      }
      continue;
    }

    if (type === 'assistant_message' || ev.role === 'assistant') {
      const chunk = String(text || '');
      if (!chunk) continue;
      if (ev.runId) {
        let removed = false;
        for (let j = items.length - 1; j >= 0; j -= 1) {
          if (items[j].kind === 'assistant' && items[j].runId === ev.runId) {
            items.splice(j, 1);
            removed = true;
          }
        }
        if (removed) {
          toolIndexById.clear();
          for (let k = 0; k < items.length; k += 1) {
            if (items[k].kind === 'tool') {
              const cid = items[k].call?.toolCallId || items[k].call?.callId || items[k].call?.id;
              if (cid) toolIndexById.set(cid, k);
            }
          }
        }
      } else {
        const last = items[items.length - 1];
        if (last && last.kind === 'assistant' && !last.runId) {
          items.pop();
        }
      }
      items.push({
        id: ev.id || `asst-${i}`,
        kind: 'assistant',
        runId: ev.runId || null,
        text: chunk,
      });
      continue;
    }

    if (type === 'error') {
      items.push({
        id: ev.id || `err-${i}`,
        kind: 'notice',
        tone: 'error',
        text: String(text || ev.error || 'Execution error.'),
      });
      continue;
    }

    if (type === 'aborted' || (type === 'status' && ev.status === 'aborted')) {
      items.push({
        id: ev.id || `ab-${i}`,
        kind: 'notice',
        tone: 'warn',
        text: text || 'Run stopped by user.',
      });
    }
  }

  return items;
}

const QUICK_PROMPTS = [
  'Summarize this repository structure',
  'Check git status and recent changes',
  'Run tests and report failures',
];

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const str = String(reader.result || '');
      const comma = str.indexOf(',');
      resolve(comma >= 0 ? str.slice(comma + 1) : str);
    };
    reader.onerror = () => reject(new Error('Failed to read selected file'));
    reader.readAsDataURL(file);
  });
}

export default function ChatView({
  api,
  session,
  activeChat,
  events,
  loadingSession,
  refreshingChat = false,
  wsState,
  sentry,
  selectedWorkspace,
  workspaces = [],
  availableModels = [],
  macros = [],
  approvals = [],
  onRefreshMacros,
  onDecideApproval,
  onOpenMenu,
  onRefreshChat,
  onSelectWorkspace,
  onOpenCodeFile,
  onSendPrompt,
  onStopSession,
  onCreateSession,
}) {
  const [prompt, setPrompt] = useState('');
  const [modelOverride, setModelOverride] = useState('');
  const [showModelInput, setShowModelInput] = useState(false);
  const [showMacros, setShowMacros] = useState(false);
  const [newMacroLabel, setNewMacroLabel] = useState('');
  const [newMacroPrompt, setNewMacroPrompt] = useState('');
  const [autoApprove, setAutoApprove] = useState(true);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState('');
  const [nearBottom, setNearBottom] = useState(true);
  const nearBottomRef = useRef(true);
  const skipDraftSaveRef = useRef(false);

  function updateNearBottom(val) {
    nearBottomRef.current = val;
    setNearBottom(val);
  }

  // Voice dictation
  const [listening, setListening] = useState(false);
  const recognitionRef = useRef(null);

  // File / image attachments
  const [attachments, setAttachments] = useState([]);
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef(null);

  // @file & /slash autocomplete
  const [atFiles, setAtFiles] = useState([]);
  const [atQuery, setAtQuery] = useState(null);
  const [slashQuery, setSlashQuery] = useState(null);

  // Artifacts modal
  const [artifactsOpen, setArtifactsOpen] = useState(false);
  const [artifactsList, setArtifactsList] = useState([]);
  const [artifactsLoading, setArtifactsLoading] = useState(false);
  const [activeArtifact, setActiveArtifact] = useState(null);
  const [artifactImageUrl, setArtifactImageUrl] = useState('');

  const scrollRef = useRef(null);
  const textareaRef = useRef(null);

  const currentChat = activeChat || session || null;
  const chatKey =
    currentChat?.sessionId || currentChat?.conversationId || currentChat?.id || '';
  const activeWorkspace = currentChat?.workspacePath || selectedWorkspace || '';
  const conversationId =
    currentChat?.agyConversationId ||
    currentChat?.sourceConversationId ||
    currentChat?.conversationId ||
    '';
  const isLaptopOnly = Boolean(activeChat && !activeChat.sessionId);
  const isLaptopChat = Boolean(
    currentChat?.source && String(currentChat.source).toLowerCase() !== 'pocket',
  );
  const isRunning = currentChat?.status === 'running';
  const timeline = useMemo(() => buildTimelineItems(events || []), [events]);

  const pendingApprovals = useMemo(
    () => (Array.isArray(approvals) ? approvals.filter((a) => a.status === 'pending') : []),
    [approvals],
  );

  const filteredSlashCommands = useMemo(() => {
    if (slashQuery === null) return [];
    const q = slashQuery.toLowerCase();
    return SLASH_COMMANDS.filter(
      (c) => c.cmd.toLowerCase().includes(q) || c.desc.toLowerCase().includes(q),
    );
  }, [slashQuery]);

  function scrollToBottom(behavior = 'smooth') {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
  }

  function handleScroll() {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    updateNearBottom(distance < 96);
  }

  const lastTimelineItem = timeline[timeline.length - 1];
  const scrollSig = `${timeline.length}:${events?.length || 0}:${lastTimelineItem?.id || ''}:${lastTimelineItem?.text?.length || 0}:${lastTimelineItem?.result ? 1 : 0}:${isRunning ? 1 : 0}`;

  useEffect(() => {
    if (nearBottomRef.current) {
      scrollToBottom('auto');
    }
  }, [scrollSig, chatKey]);

  useEffect(() => {
    setSendError('');
    setAttachments([]);
    setModelOverride('');
    setSlashQuery(null);
    setAtQuery(null);
    updateNearBottom(true);
    skipDraftSaveRef.current = true;
    if (!chatKey) {
      setPrompt('');
      return;
    }
    try {
      const saved = localStorage.getItem(`agp_draft_${chatKey}`) || '';
      setPrompt(saved);
      requestAnimationFrame(() => {
        if (textareaRef.current) {
          autoResizeTextarea(textareaRef.current);
        }
      });
    } catch {
      setPrompt('');
    }
  }, [chatKey]);

  useEffect(() => {
    if (skipDraftSaveRef.current) {
      skipDraftSaveRef.current = false;
      return;
    }
    if (!chatKey) return;
    try {
      if (prompt.trim()) {
        localStorage.setItem(`agp_draft_${chatKey}`, prompt);
      } else {
        localStorage.removeItem(`agp_draft_${chatKey}`);
      }
    } catch {
      // Ignore storage errors
    }
  }, [prompt, chatKey]);

  useEffect(() => {
    return () => {
      try {
        recognitionRef.current?.stop?.();
      } catch {
        // Ignore cleanup errors.
      }
    };
  }, []);

  useEffect(() => {
    return () => {
      if (artifactImageUrl) {
        URL.revokeObjectURL(artifactImageUrl);
      }
    };
  }, [artifactImageUrl]);

  // Debounced @file lookup
  useEffect(() => {
    if (atQuery === null || !api || !activeWorkspace) {
      setAtFiles([]);
      return undefined;
    }
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await api.searchWorkspaceFiles(activeWorkspace, atQuery, controller.signal);
        setAtFiles(Array.isArray(res?.files) ? res.files.slice(0, 12) : []);
      } catch {
        setAtFiles([]);
      }
    }, 180);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [atQuery, api, activeWorkspace]);

  function autoResizeTextarea(el) {
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(140, Math.max(44, el.scrollHeight))}px`;
  }

  function updateAutocomplete(val) {
    const slashMatch = val.match(/(?:^|\s)(\/[a-z0-9-]*)$/i);
    if (slashMatch) {
      setSlashQuery(slashMatch[1]);
      setAtQuery(null);
      return;
    }
    setSlashQuery(null);

    const atMatch = val.match(/(?:^|\s)@([^\s@]*)$/);
    if (atMatch) {
      setAtQuery(atMatch[1]);
      return;
    }
    setAtQuery(null);
  }

  function handlePromptChange(val) {
    setPrompt(val);
    updateAutocomplete(val);
    if (textareaRef.current) {
      autoResizeTextarea(textareaRef.current);
    }
  }

  function insertAutocomplete(replacement, pattern) {
    const next = prompt.replace(pattern, (match, prefix = '') => `${prefix}${replacement} `);
    setPrompt(next);
    setSlashQuery(null);
    setAtQuery(null);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      autoResizeTextarea(textareaRef.current);
    });
  }

  async function toggleVoice() {
    setSendError('');
    if (listening) {
      try {
        recognitionRef.current?.stop();
      } catch {
        // Ignore
      }
      setListening(false);
      return;
    }

    try {
      const res = await nativeVoiceInput({
        prompt: 'Speak prompt for Antigravity',
        language: 'en-US',
      });
      if (res?.ok && res?.text) {
        const spoken = String(res.text).trim();
        if (spoken) {
          setPrompt((prev) => {
            const next = prev ? `${prev.trimEnd()} ${spoken}` : spoken;
            updateAutocomplete(next);
            requestAnimationFrame(() => {
              if (textareaRef.current) autoResizeTextarea(textareaRef.current);
            });
            return next;
          });
        }
        return;
      }
      if (res && res.unsupported !== true) {
        if (!res.canceled && res.error) {
          setSendError(res.error);
        }
        return;
      }
    } catch {
      // Fall back to Web Speech API
    }

    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      setSendError('Voice dictation is not supported in this WebView/browser.');
      return;
    }
    try {
      const rec = new SpeechRec();
      rec.lang = 'en-US';
      rec.interimResults = false;
      rec.continuous = false;
      rec.onresult = (ev) => {
        const transcript = Array.from(ev.results || [])
          .map((r) => r[0]?.transcript || '')
          .join(' ')
          .trim();
        if (transcript) {
          setPrompt((prev) => {
            const next = prev ? `${prev.trimEnd()} ${transcript}` : transcript;
            updateAutocomplete(next);
            requestAnimationFrame(() => {
              if (textareaRef.current) autoResizeTextarea(textareaRef.current);
            });
            return next;
          });
        }
      };
      rec.onerror = (ev) => {
        setListening(false);
        if (ev?.error && ev.error !== 'no-speech' && ev.error !== 'aborted') {
          setSendError(`Voice error: ${ev.error}`);
        }
      };
      rec.onend = () => setListening(false);
      recognitionRef.current = rec;
      rec.start();
      setListening(true);
    } catch (err) {
      setListening(false);
      setSendError(err?.message || 'Unable to start voice recognition.');
    }
  }

  async function handleFileSelected(e) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !api || !activeWorkspace) return;
    if (file.size > 10 * 1024 * 1024) {
      setSendError('Attachment exceeds 10 MB limit.');
      return;
    }
    setUploading(true);
    setSendError('');
    try {
      const base64 = await fileToBase64(file);
      const uploaded = await api.uploadWorkspaceFile({
        workspacePath: activeWorkspace,
        filename: file.name || 'attachment.bin',
        mimeType: file.type || 'application/octet-stream',
        base64,
      });
      setAttachments((prev) => [
        ...prev,
        {
          name: file.name,
          relativePath: uploaded.relativePath,
          absolutePath: uploaded.absolutePath,
          size: uploaded.size,
        },
      ]);
    } catch (err) {
      setSendError(err?.message || 'Failed to upload attachment.');
    } finally {
      setUploading(false);
    }
  }

  async function openArtifacts() {
    if (!api || !conversationId) return;
    setArtifactsOpen(true);
    setArtifactsLoading(true);
    setActiveArtifact(null);
    try {
      const res = await api.listArtifacts(conversationId);
      setArtifactsList(Array.isArray(res?.artifacts) ? res.artifacts : []);
    } catch {
      setArtifactsList([]);
    } finally {
      setArtifactsLoading(false);
    }
  }

  async function viewArtifact(item) {
    if (!api || !conversationId || !item?.filename) return;
    if (artifactImageUrl) {
      URL.revokeObjectURL(artifactImageUrl);
      setArtifactImageUrl('');
    }
    setArtifactsLoading(true);
    try {
      if (item.isBinary) {
        const blobRes = await api.fetchArtifactBlobUrl(conversationId, item.filename);
        setArtifactImageUrl(blobRes.url);
        setActiveArtifact({ ...item, content: '' });
      } else {
        const res = await api.readArtifact(conversationId, item.filename);
        setActiveArtifact({ ...item, content: res?.content || '' });
      }
    } catch (err) {
      setActiveArtifact({ ...item, content: `Failed to load artifact: ${err?.message}` });
    } finally {
      setArtifactsLoading(false);
    }
  }

  async function handleSaveMacro(e) {
    e.preventDefault();
    if (!api || !newMacroLabel.trim() || !newMacroPrompt.trim()) return;
    try {
      await api.createMacro({ label: newMacroLabel.trim(), prompt: newMacroPrompt.trim() });
      setNewMacroLabel('');
      setNewMacroPrompt('');
      onRefreshMacros?.();
    } catch (err) {
      setSendError(err?.message || 'Failed to save macro.');
    }
  }

  async function handleDeleteMacro(id) {
    if (!api || !id) return;
    try {
      await api.deleteMacro(id);
      onRefreshMacros?.();
    } catch {
      // Ignore
    }
  }

  async function handleSubmit(event, overrideText = null) {
    event?.preventDefault();
    if (!currentChat || isRunning || sending) return;
    const rawText = overrideText !== null ? String(overrideText) : prompt;
    const trimmed = rawText.trim();
    if (!trimmed && attachments.length === 0) return;

    const attachmentPrefix =
      attachments.length > 0
        ? `${attachments.map((a) => `[Attached file: ${a.absolutePath || a.relativePath}]`).join('\n')}\n\n`
        : '';
    const finalPrompt = `${attachmentPrefix}${trimmed || 'Please inspect the attached file(s).'}`;

    setSending(true);
    setSendError('');
    updateNearBottom(true);
    requestAnimationFrame(() => scrollToBottom('auto'));
    try {
      await onSendPrompt(currentChat, {
        prompt: finalPrompt,
        model: modelOverride.trim() || undefined,
        autoApprove,
      });
      setPrompt('');
      if (chatKey) {
        try {
          localStorage.removeItem(`agp_draft_${chatKey}`);
        } catch {
          // Ignore
        }
      }
      setAttachments([]);
      setSlashQuery(null);
      setAtQuery(null);
      setShowMacros(false);
      if (textareaRef.current) {
        textareaRef.current.style.height = '44px';
      }
      updateNearBottom(true);
      requestAnimationFrame(() => scrollToBottom('smooth'));
    } catch (err) {
      setSendError(err?.message || 'Failed to send prompt.');
    } finally {
      setSending(false);
    }
  }

  async function handleStop() {
    const sid = currentChat?.sessionId;
    if (!sid) return;
    setSendError('');
    try {
      await onStopSession(sid);
    } catch (err) {
      setSendError(err?.message || 'Failed to stop run.');
    }
  }

  function handleKeyDown(e) {
    if (e.key === 'Enter' && !e.shiftKey && window.innerWidth >= 768) {
      e.preventDefault();
      handleSubmit();
    }
  }

  return (
    <div className="chat-shell">
      <StatusBar
        title={currentChat?.title || 'Antigravity Pocket'}
        workspacePath={activeWorkspace}
        wsState={wsState}
        sessionStatus={currentChat?.status}
        sentry={sentry}
        source={currentChat?.source}
        costUsd={currentChat?.costUsd ?? sentry?.costUsd}
        ctxPercent={currentChat?.ctxPercent ?? sentry?.ctxPercent}
        onRefreshChat={currentChat ? onRefreshChat : undefined}
        refreshingChat={refreshingChat}
        onOpenMenu={onOpenMenu}
      />

      {pendingApprovals.length > 0 && (
        <div className="mc-approval-strip">
          <div className="mc-approval-strip-info">
            <ShieldAlert size={15} />
            <span>
              <strong>{pendingApprovals[0].title}</strong>
              {pendingApprovals.length > 1 ? ` (+${pendingApprovals.length - 1} more)` : ''}
            </span>
          </div>
          <div className="mc-approval-strip-actions">
            <button
              type="button"
              className="mc-mini-btn mc-mini-approve"
              onClick={() => onDecideApproval?.(pendingApprovals[0].id, 'approve')}
            >
              <Check size={13} /> Approve
            </button>
            <button
              type="button"
              className="mc-mini-btn mc-mini-deny"
              onClick={() => onDecideApproval?.(pendingApprovals[0].id, 'deny')}
            >
              <X size={13} /> Deny
            </button>
          </div>
        </div>
      )}

      <main
        ref={scrollRef}
        className="chat-stream"
        onScroll={handleScroll}
        aria-live="polite"
      >
        {!currentChat ? (
          <div className="empty-state">
            <div className="empty-icon">
              <Sparkles size={28} />
            </div>
            <h2>Ready on your laptop</h2>
            <p>
              Start a new Antigravity session in{' '}
              <code>{selectedWorkspace || 'your workspace'}</code> or open Chats to
              pick an existing conversation.
            </p>
            <div className="empty-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => onCreateSession(selectedWorkspace)}
                disabled={!selectedWorkspace}
              >
                <Plus size={18} />
                <span>Start New Session</span>
              </button>
              <button type="button" className="btn btn-secondary" onClick={onOpenMenu}>
                <span>Browse Workspaces</span>
              </button>
            </div>
          </div>
        ) : loadingSession ? (
          <div className="empty-state">
            <p className="text-muted">Loading session history...</p>
          </div>
        ) : timeline.length === 0 ? (
          <div className="empty-state">
            <div className="empty-icon">
              <Sparkles size={26} />
            </div>
            <h2>{currentChat.title || 'New Session'}</h2>
            <p>Send a prompt, dictate by voice, attach a screenshot, or tap a macro.</p>
            <div className="quick-chips">
              {(macros.length > 0 ? macros.slice(0, 4) : QUICK_PROMPTS.map((q) => ({ id: q, label: q, prompt: q }))).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  className="quick-chip"
                  onClick={() => {
                    handlePromptChange(m.prompt);
                    textareaRef.current?.focus();
                  }}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="timeline">
            {timeline.map((item, idx) => {
              const isLast = idx === timeline.length - 1;
              if (item.kind === 'user') {
                return (
                  <div key={item.id} className="msg-row msg-user-row">
                    <div className="user-bubble">{item.text}</div>
                  </div>
                );
              }
              if (item.kind === 'thinking') {
                return (
                  <ThinkingBlock
                    key={item.id}
                    text={item.text}
                    streaming={isRunning && isLast}
                  />
                );
              }
              if (item.kind === 'tool') {
                return (
                  <ToolCard
                    key={item.id}
                    call={item.call}
                    result={item.result}
                    onOpenFile={
                      onOpenCodeFile && activeWorkspace
                        ? (filePath) => onOpenCodeFile(filePath, activeWorkspace)
                        : undefined
                    }
                  />
                );
              }
              if (item.kind === 'assistant') {
                return (
                  <div key={item.id} className="assistant-block">
                    <MarkdownView content={item.text} />
                  </div>
                );
              }
              if (item.kind === 'notice') {
                return (
                  <div
                    key={item.id}
                    className={`banner ${
                      item.tone === 'error' ? 'banner-error' : 'banner-warn'
                    }`}
                  >
                    <AlertCircle size={16} />
                    <span>{item.text}</span>
                  </div>
                );
              }
              return null;
            })}
            {isRunning && (
              <div className="typing-indicator">
                <span className="dot" />
                <span className="dot" />
                <span className="dot" />
                <span>Antigravity running on laptop...</span>
              </div>
            )}
          </div>
        )}
      </main>

      {!nearBottom && timeline.length > 0 && (
        <button
          type="button"
          className="scroll-bottom-fab"
          onClick={() => {
            updateNearBottom(true);
            scrollToBottom('smooth');
          }}
          aria-label="Scroll to latest message"
        >
          <ArrowDown size={18} />
        </button>
      )}

      {currentChat && (
        <footer className="composer-wrap">
          {isLaptopOnly && (
            <div className="banner banner-info laptop-attach-banner">
              <span>
                Laptop chat — replying attaches &amp; resumes via{' '}
                <code>agy --conversation</code>
              </span>
              {!currentChat.workspacePath && workspaces.length > 0 && (
                <select
                  className="input input-xs laptop-ws-select"
                  value={selectedWorkspace || ''}
                  onChange={(e) => onSelectWorkspace?.(e.target.value)}
                  aria-label="Workspace to attach laptop chat into"
                >
                  <option value="">Select workspace...</option>
                  {workspaces.map((ws) => {
                    const wsPath = typeof ws === 'string' ? ws : ws?.path;
                    const wsLabel =
                      typeof ws === 'string'
                        ? ws.split(/[/\\]/).filter(Boolean).pop() || ws
                        : ws?.name || ws?.path;
                    return (
                      <option key={wsPath} value={wsPath}>
                        {wsLabel}
                      </option>
                    );
                  })}
                </select>
              )}
            </div>
          )}

          {sendError && (
            <div className="banner banner-error composer-err">
              <AlertCircle size={15} />
              <span>{sendError}</span>
            </div>
          )}

          {/* Slash command autocomplete */}
          {filteredSlashCommands.length > 0 && (
            <div className="mc-autocomplete">
              {filteredSlashCommands.map((item) => (
                <button
                  key={item.cmd}
                  type="button"
                  className="mc-autocomplete-item"
                  onClick={() => insertAutocomplete(item.cmd, /(^|\s)\/[a-z0-9-]*$/i)}
                >
                  <code>{item.cmd}</code>
                  <span>{item.desc}</span>
                </button>
              ))}
            </div>
          )}

          {/* @file autocomplete */}
          {atQuery !== null && atFiles.length > 0 && (
            <div className="mc-autocomplete">
              {atFiles.map((filePath) => (
                <button
                  key={filePath}
                  type="button"
                  className="mc-autocomplete-item"
                  onClick={() => insertAutocomplete(`@${filePath}`, /(^|\s)@[^\s@]*$/)}
                >
                  <FolderOpen size={13} />
                  <code>{filePath}</code>
                </button>
              ))}
            </div>
          )}

          {/* Uploaded attachment chips */}
          {attachments.length > 0 && (
            <div className="mc-attachments-row">
              {attachments.map((att, idx) => (
                <span key={`${att.relativePath}-${idx}`} className="mc-attachment-chip">
                  <Paperclip size={12} />
                  <span>{att.name}</span>
                  <button
                    type="button"
                    aria-label="Remove attachment"
                    onClick={() =>
                      setAttachments((prev) => prev.filter((_, i) => i !== idx))
                    }
                  >
                    <X size={12} />
                  </button>
                </span>
              ))}
            </div>
          )}

          <div className="composer-options">
            <button
              type="button"
              className={`option-chip ${showModelInput || modelOverride ? 'is-on' : ''}`}
              onClick={() => setShowModelInput((v) => !v)}
            >
              <Cpu size={13} />
              <span>{modelOverride.trim() || currentChat.model || 'Default Model'}</span>
            </button>

            <button
              type="button"
              className={`option-chip ${autoApprove ? 'is-on' : ''}`}
              onClick={() => setAutoApprove((v) => !v)}
              aria-pressed={autoApprove}
            >
              <ShieldAlert size={13} />
              <span>Auto: {autoApprove ? 'ON' : 'OFF'}</span>
            </button>

            <button
              type="button"
              className={`option-chip ${showMacros ? 'is-on' : ''}`}
              onClick={() => setShowMacros((v) => !v)}
            >
              <Zap size={13} />
              <span>Macros</span>
            </button>

            {conversationId && (
              <button
                type="button"
                className="option-chip"
                onClick={openArtifacts}
              >
                <FileText size={13} />
                <span>Artifacts</span>
              </button>
            )}
          </div>

          {showModelInput && (
            <div className="model-override-row">
              {availableModels.length > 0 ? (
                <select
                  className="input input-sm"
                  value={modelOverride}
                  onChange={(e) => setModelOverride(e.target.value)}
                >
                  <option value="">Default session model</option>
                  {availableModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label} ({m.id})
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  className="input input-sm"
                  placeholder="Optional model override (e.g. gemini-4-neon-high)"
                  value={modelOverride}
                  onChange={(e) => setModelOverride(e.target.value)}
                  autoCapitalize="none"
                  autoCorrect="off"
                />
              )}
            </div>
          )}

          {showMacros && (
            <div className="mc-macros-panel">
              <div className="mc-macros-list">
                {macros.map((m) => (
                  <div key={m.id} className="mc-macro-row">
                    <button
                      type="button"
                      className="mc-macro-btn"
                      onClick={() => handlePromptChange(m.prompt)}
                    >
                      <Zap size={13} />
                      <span>{m.label}</span>
                    </button>
                    <button
                      type="button"
                      className="mc-mini-btn mc-mini-approve"
                      disabled={isRunning || sending}
                      onClick={() => handleSubmit(null, m.prompt)}
                      title="Run immediately"
                    >
                      <Send size={12} />
                    </button>
                    <button
                      type="button"
                      className="mc-mini-btn mc-mini-deny"
                      onClick={() => handleDeleteMacro(m.id)}
                      title="Delete macro"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
              </div>
              <form className="mc-macro-add" onSubmit={handleSaveMacro}>
                <input
                  type="text"
                  className="input input-sm"
                  placeholder="Macro name"
                  value={newMacroLabel}
                  onChange={(e) => setNewMacroLabel(e.target.value)}
                />
                <input
                  type="text"
                  className="input input-sm"
                  placeholder="Prompt text"
                  value={newMacroPrompt}
                  onChange={(e) => setNewMacroPrompt(e.target.value)}
                />
                <button
                  type="submit"
                  className="mc-mini-btn mc-mini-approve"
                  disabled={!newMacroLabel.trim() || !newMacroPrompt.trim()}
                >
                  <Plus size={13} /> Add
                </button>
              </form>
            </div>
          )}

          <input
            ref={fileInputRef}
            type="file"
            style={{ display: 'none' }}
            onChange={handleFileSelected}
          />

          <form className="composer-bar" onSubmit={handleSubmit}>
            <button
              type="button"
              className="composer-tool-btn"
              onClick={() => fileInputRef.current?.click()}
              disabled={isRunning || uploading || !activeWorkspace}
              aria-label="Attach image or file"
              title={
                !activeWorkspace
                  ? 'Select a workspace to attach files'
                  : 'Attach image or file'
              }
            >
              <Paperclip size={18} />
            </button>

            <button
              type="button"
              className={`composer-tool-btn ${listening ? 'is-recording' : ''}`}
              onClick={toggleVoice}
              disabled={isRunning}
              aria-label={listening ? 'Stop voice dictation' : 'Voice dictation'}
              title="Voice dictation"
            >
              {listening ? <MicOff size={18} /> : <Mic size={18} />}
            </button>

            <textarea
              ref={textareaRef}
              rows={1}
              className="composer-input"
              placeholder={
                isRunning
                  ? currentChat?.sessionId
                    ? 'Agent is running... tap Stop to abort'
                    : 'Running on laptop...'
                  : 'Ask Antigravity (/cmd, @file, voice, attach)...'
              }
              value={prompt}
              onChange={(e) => handlePromptChange(e.target.value)}
              onKeyDown={handleKeyDown}
              disabled={isRunning}
            />

            {isRunning ? (
              currentChat?.sessionId ? (
                <button
                  type="button"
                  className="send-btn send-btn-stop"
                  onClick={handleStop}
                  aria-label="Stop running prompt"
                >
                  <Square size={18} fill="currentColor" />
                </button>
              ) : (
                <span className="running-pill on-laptop-badge" title="Running on laptop">
                  On laptop
                </span>
              )
            ) : (
              <button
                type="submit"
                className="send-btn"
                disabled={sending || uploading || (!prompt.trim() && attachments.length === 0)}
                aria-label="Send prompt"
              >
                <Send size={18} />
              </button>
            )}
          </form>
        </footer>
      )}

      {artifactsOpen && (
        <div className="mc-modal-backdrop" onClick={() => setArtifactsOpen(false)}>
          <div className="mc-modal-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="mc-modal-header">
              <h3>
                <FileText size={16} /> Conversation Artifacts
              </h3>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setArtifactsOpen(false)}
                aria-label="Close artifacts"
              >
                <X size={18} />
              </button>
            </div>
            <div className="mc-modal-body">
              {artifactsLoading ? (
                <p className="text-muted">Loading artifacts...</p>
              ) : activeArtifact ? (
                <div>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setActiveArtifact(null)}
                    style={{ marginBottom: 10 }}
                  >
                    ← Back to list
                  </button>
                  <h4 style={{ margin: '0 0 8px' }}>{activeArtifact.filename}</h4>
                  {activeArtifact.isBinary && artifactImageUrl ? (
                    <img
                      src={artifactImageUrl}
                      alt={activeArtifact.filename}
                      className="mc-artifact-img"
                    />
                  ) : (
                    <MarkdownView content={activeArtifact.content || ''} />
                  )}
                </div>
              ) : artifactsList.length === 0 ? (
                <p className="text-muted">No artifacts found for this conversation yet.</p>
              ) : (
                <div className="mc-list">
                  {artifactsList.map((art) => (
                    <button
                      key={art.filename}
                      type="button"
                      className="mc-list-row"
                      onClick={() => viewArtifact(art)}
                    >
                      <FileText size={15} />
                      <span className="mc-list-main">{art.filename}</span>
                      <span className="mc-list-meta">
                        {Math.max(1, Math.round((art.size || 0) / 1024))} KB
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
