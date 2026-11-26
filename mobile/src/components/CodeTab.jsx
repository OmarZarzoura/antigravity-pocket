import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArrowUp,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FileCode,
  FileText,
  Folder,
  GitBranch,
  Globe,
  Loader2,
  Lock,
  Menu,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  Square,
  Terminal,
  Trash2,
  Unlock,
} from 'lucide-react';
import { openExternalUrl, nativeDownloadFile, copyToClipboard } from '../utils/native.js';
import { normalizeServerUrl } from '../api/client.js';

const SUB_TABS = [
  { id: 'git', label: 'Git', Icon: GitBranch },
  { id: 'files', label: 'Files', Icon: FileCode },
  { id: 'terminal', label: 'Terminal', Icon: Terminal },
  { id: 'preview', label: 'Preview', Icon: Globe },
];

const QUICK_COMMANDS = ['git status', 'npm test', 'ls', 'node -v'];

function normalizeWorkspaceOption(ws) {
  if (typeof ws === 'string') {
    const parts = ws.split(/[\\/]/).filter(Boolean);
    return { path: ws, name: parts[parts.length - 1] || ws, isGit: false };
  }
  return {
    path: ws?.path || '',
    name: ws?.name || ws?.path || 'Workspace',
    isGit: Boolean(ws?.isGit),
  };
}

function getFilePath(item) {
  if (typeof item === 'string') return item;
  return item?.path || item?.file || item?.name || '';
}

function getFileStatusCode(item) {
  if (typeof item === 'string') return 'M';
  return item?.status || item?.code || item?.index || item?.workingDir || 'M';
}

function renderDiffLines(diffText) {
  if (!diffText) return null;
  const lines = String(diffText).split('\n');
  return lines.map((line, idx) => {
    let cls = 'mc-diff-line';
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ')) {
      cls += ' is-meta';
    } else if (line.startsWith('@@')) {
      cls += ' is-hunk';
    } else if (line.startsWith('+')) {
      cls += ' is-add';
    } else if (line.startsWith('-')) {
      cls += ' is-del';
    }
    return (
      <div key={idx} className={cls}>
        {line || ' '}
      </div>
    );
  });
}

function resolveFullUrl(serverUrl, previewUrl, path) {
  const candidate = previewUrl || path || '';
  if (!candidate) return '';
  if (/^https?:\/\//i.test(candidate)) return candidate;
  const base = normalizeServerUrl(serverUrl);
  if (!base) return candidate;
  return `${base}${candidate.startsWith('/') ? '' : '/'}${candidate}`;
}

function toRelativePosixPath(workspacePath, filePath) {
  const rawFile = String(filePath || '').trim().replace(/\\/g, '/');
  if (!rawFile) return '';
  const normWs = String(workspacePath || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (normWs && rawFile.toLowerCase().startsWith(`${normWs.toLowerCase()}/`)) {
    return rawFile.slice(normWs.length + 1).replace(/^\/+/, '');
  }
  return rawFile.replace(/^\.\//, '').replace(/^\/+/, '');
}

const TERM_QUICK_KEYS = [
  { label: 'Ctrl+C', seq: '\u0003' },
  { label: 'Tab', seq: '\t' },
  { label: '↑', seq: '\u001b[A' },
  { label: '↓', seq: '\u001b[B' },
  { label: 'cls', seq: 'cls\r' },
  { label: 'git status', seq: 'git status\r' },
  { label: 'Enter', seq: '\r' },
];

function normalizePackageScripts(data) {
  const raw = data?.scripts ?? data;
  if (Array.isArray(raw)) {
    return raw
      .map((item) => {
        if (typeof item === 'string') return { name: item, command: '' };
        return {
          name: item?.name || item?.script || '',
          command: item?.command || item?.cmd || '',
        };
      })
      .filter((s) => s.name);
  }
  if (raw && typeof raw === 'object') {
    return Object.entries(raw)
      .filter(([name]) => typeof name === 'string' && name.trim())
      .map(([name, command]) => ({ name, command: String(command ?? '') }));
  }
  return [];
}

/**
 * Code Master Control tab: Git diff/stage/commit/push, File browser/editor,
 * elevated Pocket Terminal, and Dev Server Preview.
 */
export default function CodeTab({
  api,
  wsClient,
  workspaces = [],
  selectedWorkspace = '',
  onSelectWorkspace,
  token = '',
  elevatedToken = '',
  isElevatedValid = false,
  onClearElevated,
  onRequestPin,
  onEnsureElevated,
  onOpenMenu,
  serverUrl = '',
  terminalLogs = [],
  wsState = 'disconnected',
  lastTermExit = null,
  onClearTerminalLogs,
  requestedFileOpen = null,
}) {
  const [subTab, setSubTab] = useState('git');
  const [errorMsg, setErrorMsg] = useState('');
  const [statusBanner, setStatusBanner] = useState('');

  // Git state
  const [gitLoading, setGitLoading] = useState(false);
  const [gitBusy, setGitBusy] = useState(false);
  const [gitData, setGitData] = useState(null);
  const [commitMsg, setCommitMsg] = useState('');
  const [activeDiff, setActiveDiff] = useState(null); // { file, staged, content, loading }

  // Files state
  const [relPath, setRelPath] = useState('');
  const [fsLoading, setFsLoading] = useState(false);
  const [fsEntries, setFsEntries] = useState([]);
  const [openFile, setOpenFile] = useState(null); // { path, content, originalContent, saving }
  const [exportBusy, setExportBusy] = useState(''); // '' | 'changed' | 'folder' | 'file'
  const relPathRef = useRef('');
  const fsListSeqRef = useRef(0);
  const skipNextFsAutoLoadRef = useRef(false);
  const lastFileOpenTsRef = useRef(0);
  const pendingFileOpenRef = useRef(null);

  // Terminal state
  const [cmdInput, setCmdInput] = useState('');
  const [termBusy, setTermBusy] = useState(false);
  const [liveTermActive, setLiveTermActive] = useState(false);
  const [liveTermId, setLiveTermId] = useState('');
  const [consoleLines, setConsoleLines] = useState([]);
  const [copiedTerm, setCopiedTerm] = useState(false);
  const [packageScripts, setPackageScripts] = useState([]);
  const [scriptsLoading, setScriptsLoading] = useState(false);
  const consoleEndRef = useRef(null);
  const termIdRef = useRef('');
  const termInputRef = useRef(null);

  // Preview state
  const [portsLoading, setPortsLoading] = useState(false);
  const [detectedPorts, setDetectedPorts] = useState([]);
  const [customPort, setCustomPort] = useState('5173');
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewSession, setPreviewSession] = useState(null); // { port, fullUrl }
  const [showIframe, setShowIframe] = useState(true);

  const workspaceOptions = useMemo(
    () => (Array.isArray(workspaces) ? workspaces.map(normalizeWorkspaceOption).filter((w) => w.path) : []),
    [workspaces],
  );

  const loadGitStatus = useCallback(async () => {
    if (!api?.gitStatus || !selectedWorkspace) return;
    setGitLoading(true);
    setErrorMsg('');
    try {
      const data = await api.gitStatus(selectedWorkspace);
      setGitData(data || null);
    } catch (err) {
      setErrorMsg(err?.message || 'Failed to load git status.');
    } finally {
      setGitLoading(false);
    }
  }, [api, selectedWorkspace]);

  const loadFsList = useCallback(
    async (targetRelPath = '') => {
      if (!api?.fsList || !selectedWorkspace) return;
      const seq = ++fsListSeqRef.current;
      setFsLoading(true);
      setErrorMsg('');
      try {
        const data = await api.fsList(selectedWorkspace, targetRelPath);
        if (seq !== fsListSeqRef.current) return;
        const entries = Array.isArray(data)
          ? data
          : Array.isArray(data?.entries)
            ? data.entries
            : Array.isArray(data?.items)
              ? data.items
              : [];
        const sorted = [...entries].sort((a, b) => {
          const aDir = a?.type === 'dir' || a?.type === 'directory' || Boolean(a?.isDirectory);
          const bDir = b?.type === 'dir' || b?.type === 'directory' || Boolean(b?.isDirectory);
          if (aDir !== bDir) return aDir ? -1 : 1;
          return String(a?.name || '').localeCompare(String(b?.name || ''));
        });
        const resolvedRel = typeof data?.relPath === 'string' ? data.relPath : targetRelPath;
        setFsEntries(sorted);
        relPathRef.current = resolvedRel;
        setRelPath(resolvedRel);
      } catch (err) {
        if (seq === fsListSeqRef.current) {
          setErrorMsg(err?.message || 'Failed to list directory.');
        }
      } finally {
        if (seq === fsListSeqRef.current) {
          setFsLoading(false);
        }
      }
    },
    [api, selectedWorkspace],
  );

  const openRelativeFile = useCallback(
    async (wsPath, relFilePath) => {
      if (!api?.fsRead || !wsPath || !relFilePath) return;
      const cleanRel = toRelativePosixPath(wsPath, relFilePath);
      if (!cleanRel) return;
      const parts = cleanRel.split('/').filter(Boolean);
      const fileName = parts[parts.length - 1] || cleanRel;
      const parentDir = parts.slice(0, -1).join('/');
      const seq = ++fsListSeqRef.current;
      skipNextFsAutoLoadRef.current = true;
      relPathRef.current = parentDir;
      setRelPath(parentDir);
      setFsLoading(true);
      setErrorMsg('');
      setStatusBanner('');
      try {
        if (api?.fsList) {
          api
            .fsList(wsPath, parentDir)
            .then((data) => {
              if (seq !== fsListSeqRef.current) return;
              const entries = Array.isArray(data)
                ? data
                : Array.isArray(data?.entries)
                  ? data.entries
                  : Array.isArray(data?.items)
                    ? data.items
                    : [];
              const sorted = [...entries].sort((a, b) => {
                const aDir = a?.type === 'dir' || a?.type === 'directory' || Boolean(a?.isDirectory);
                const bDir = b?.type === 'dir' || b?.type === 'directory' || Boolean(b?.isDirectory);
                if (aDir !== bDir) return aDir ? -1 : 1;
                return String(a?.name || '').localeCompare(String(b?.name || ''));
              });
              const resolvedRel = typeof data?.relPath === 'string' ? data.relPath : parentDir;
              relPathRef.current = resolvedRel;
              setRelPath(resolvedRel);
              setFsEntries(sorted);
            })
            .catch(() => {});
        }
        const res = await api.fsRead(wsPath, cleanRel);
        const content = typeof res === 'string' ? res : res?.content ?? '';
        setOpenFile({
          path: cleanRel,
          name: fileName,
          content,
          originalContent: content,
          saving: false,
        });
      } catch (err) {
        setErrorMsg(err?.message || `Unable to open ${fileName}.`);
      } finally {
        setFsLoading(false);
      }
    },
    [api],
  );

  const loadPreviewPorts = useCallback(async () => {
    if (!api?.previewPorts) return;
    setPortsLoading(true);
    setErrorMsg('');
    try {
      const data = await api.previewPorts();
      const ports = Array.isArray(data)
        ? data
        : Array.isArray(data?.ports)
          ? data.ports
          : [];
      setDetectedPorts(ports);
    } catch (err) {
      setErrorMsg(err?.message || 'Failed to scan listening ports.');
    } finally {
      setPortsLoading(false);
    }
  }, [api]);

  const loadPackageScripts = useCallback(async () => {
    if (!api?.getPackageScripts || !selectedWorkspace) {
      setPackageScripts([]);
      return;
    }
    setScriptsLoading(true);
    try {
      const data = await api.getPackageScripts(selectedWorkspace);
      setPackageScripts(normalizePackageScripts(data));
    } catch {
      setPackageScripts([]);
    } finally {
      setScriptsLoading(false);
    }
  }, [api, selectedWorkspace]);

  // Deep-jump to a specific file requested from chat tool call
  useEffect(() => {
    if (!requestedFileOpen?.ts || requestedFileOpen.ts === lastFileOpenTsRef.current) return;
    if (!requestedFileOpen.filePath) return;
    lastFileOpenTsRef.current = requestedFileOpen.ts;

    const normReqWs = String(requestedFileOpen.workspacePath || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/\/+$/, '');
    const matchedWs = workspaceOptions.find((w) => {
      const normW = w.path.trim().replace(/\\/g, '/').replace(/\/+$/, '');
      return normReqWs && normW.toLowerCase() === normReqWs.toLowerCase();
    });
    const targetWs = matchedWs?.path || requestedFileOpen.workspacePath || selectedWorkspace;
    if (!targetWs) return;
    const relFilePath = toRelativePosixPath(targetWs, requestedFileOpen.filePath);

    setSubTab('files');
    const normSelected = String(selectedWorkspace || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/\/+$/, '');
    const normTarget = targetWs.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (normTarget.toLowerCase() !== normSelected.toLowerCase() && onSelectWorkspace) {
      pendingFileOpenRef.current = { workspacePath: targetWs, relFilePath };
      onSelectWorkspace(targetWs);
    } else {
      pendingFileOpenRef.current = null;
      openRelativeFile(targetWs, relFilePath);
    }
  }, [requestedFileOpen, workspaceOptions, selectedWorkspace, onSelectWorkspace, openRelativeFile]);

  // Reset workspace-scoped views when selectedWorkspace changes
  useEffect(() => {
    setActiveDiff(null);
    setPackageScripts([]);
    setStatusBanner('');
    setErrorMsg('');
    const pending = pendingFileOpenRef.current;
    if (
      pending &&
      pending.workspacePath.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() ===
        String(selectedWorkspace || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    ) {
      pendingFileOpenRef.current = null;
      openRelativeFile(selectedWorkspace, pending.relFilePath);
      return;
    }
    setOpenFile(null);
    relPathRef.current = '';
    setRelPath('');
  }, [selectedWorkspace, openRelativeFile]);

  // Auto-load current sub-tab data
  useEffect(() => {
    if (subTab === 'git') {
      loadGitStatus();
    } else if (subTab === 'files') {
      if (skipNextFsAutoLoadRef.current) {
        skipNextFsAutoLoadRef.current = false;
      } else if (!pendingFileOpenRef.current) {
        loadFsList(relPathRef.current);
      }
    } else if (subTab === 'terminal') {
      loadPackageScripts();
    } else if (subTab === 'preview') {
      loadPreviewPorts();
    }
  }, [subTab, selectedWorkspace, loadGitStatus, loadFsList, loadPackageScripts, loadPreviewPorts]);

  // Monitor live shell exit from WebSocket
  useEffect(() => {
    if (lastTermExit?.termId && lastTermExit.termId === termIdRef.current) {
      setLiveTermActive(false);
    }
  }, [lastTermExit]);

  // Auto-scroll terminal output
  useEffect(() => {
    consoleEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [consoleLines, terminalLogs]);

  // Git handlers
  async function handleViewDiff(file, staged) {
    if (!api?.gitDiff || !selectedWorkspace || !file) return;
    setActiveDiff({ file, staged, content: '', loading: true });
    setErrorMsg('');
    try {
      const res = await api.gitDiff(selectedWorkspace, { file, staged });
      const text =
        typeof res === 'string'
          ? res
          : res?.diff || res?.patch || res?.content || '(No diff output)';
      setActiveDiff({ file, staged, content: text, loading: false });
    } catch (err) {
      setActiveDiff(null);
      setErrorMsg(err?.message || `Failed to load diff for ${file}.`);
    }
  }

  async function handleStageToggle(files, stage) {
    const fn = stage ? api?.gitStage : api?.gitUnstage;
    if (!fn || !selectedWorkspace || gitBusy) return;
    setGitBusy(true);
    setErrorMsg('');
    setStatusBanner('');
    try {
      await fn(selectedWorkspace, files);
      if (activeDiff && files.includes(activeDiff.file)) {
        setActiveDiff(null);
      }
      await loadGitStatus();
    } catch (err) {
      setErrorMsg(err?.message || `Failed to ${stage ? 'stage' : 'unstage'} files.`);
    } finally {
      setGitBusy(false);
    }
  }

  async function handleCommit(e) {
    e.preventDefault();
    const message = commitMsg.trim();
    if (!message || !api?.gitCommit || !selectedWorkspace || gitBusy) return;
    setGitBusy(true);
    setErrorMsg('');
    setStatusBanner('');
    try {
      await api.gitCommit(selectedWorkspace, { message });
      setCommitMsg('');
      setActiveDiff(null);
      setStatusBanner('Committed staged changes.');
      await loadGitStatus();
    } catch (err) {
      setErrorMsg(err?.message || 'Git commit failed.');
    } finally {
      setGitBusy(false);
    }
  }

  async function handlePush() {
    if (!api?.gitPush || !selectedWorkspace || gitBusy) return;
    setErrorMsg('');
    setStatusBanner('');
    let pinRes = null;
    try {
      pinRes = await onRequestPin?.({
        title: 'Confirm Git Push',
        description: `Push commits on "${gitData?.branch || 'current branch'}" to remote?`,
        danger: false,
      });
    } catch (err) {
      setErrorMsg(err?.message || 'PIN confirmation canceled.');
      return;
    }
    const pin = typeof pinRes === 'string' ? pinRes : pinRes?.pin || '';
    const authElev = typeof pinRes === 'object' && pinRes?.elevatedToken ? pinRes.elevatedToken : '';
    if (!pin && !authElev) return;
    setGitBusy(true);
    try {
      await api.gitPush(selectedWorkspace, { pin, elevatedToken: authElev || undefined });
      setStatusBanner('Pushed to remote successfully.');
      await loadGitStatus();
    } catch (err) {
      if (err?.status === 403) onClearElevated?.();
      setErrorMsg(err?.message || 'Git push failed.');
    } finally {
      setGitBusy(false);
    }
  }

  async function handleDiscardFile(file) {
    if (!api?.gitDiscard || !selectedWorkspace || gitBusy) return;
    setErrorMsg('');
    setStatusBanner('');
    let pinRes = null;
    try {
      pinRes = await onRequestPin?.({
        title: 'Discard File Changes',
        description: `Permanently discard uncommitted changes in "${file}"?`,
        danger: true,
      });
    } catch (err) {
      setErrorMsg(err?.message || 'PIN confirmation canceled.');
      return;
    }
    const pin = typeof pinRes === 'string' ? pinRes : pinRes?.pin || '';
    const authElev = typeof pinRes === 'object' && pinRes?.elevatedToken ? pinRes.elevatedToken : '';
    if (!pin && !authElev) return;
    setGitBusy(true);
    try {
      await api.gitDiscard(selectedWorkspace, {
        file,
        pin,
        elevatedToken: authElev || undefined,
      });
      if (activeDiff?.file === file) setActiveDiff(null);
      setStatusBanner(`Discarded changes in ${file}.`);
      await loadGitStatus();
    } catch (err) {
      if (err?.status === 403) onClearElevated?.();
      setErrorMsg(err?.message || `Failed to discard ${file}.`);
    } finally {
      setGitBusy(false);
    }
  }

  async function handleExportZip(mode = 'changed', subPath = '') {
    if (!api?.exportWorkspaceZip || !selectedWorkspace || exportBusy) return;
    setExportBusy(mode);
    setErrorMsg('');
    setStatusBanner('');
    try {
      const baseUrl = normalizeServerUrl(serverUrl);
      const url = `${baseUrl}/api/fs/export-zip?workspacePath=${encodeURIComponent(selectedWorkspace)}&mode=${encodeURIComponent(mode)}&subPath=${encodeURIComponent(subPath)}`;
      const defaultName = `workspace-${mode || 'export'}.zip`;
      const res = await nativeDownloadFile({
        url,
        token,
        filename: defaultName,
        mimeType: 'application/zip',
        share: true,
        fallbackBlobFn: () =>
          api.exportWorkspaceZip({
            workspacePath: selectedWorkspace,
            mode,
            subPath,
          }),
      });
      setStatusBanner(`Downloaded ${res?.filename || defaultName}`);
    } catch (err) {
      setErrorMsg(err?.message || `Failed to export ${mode} ZIP.`);
    } finally {
      setExportBusy('');
    }
  }

  // Files handlers
  async function handleOpenEntry(entry) {
    const name = entry?.name || '';
    const isDir = entry?.type === 'dir' || entry?.type === 'directory' || Boolean(entry?.isDirectory);
    const nextPath = entry?.relPath || entry?.path || (relPath ? `${relPath}/${name}` : name);
    if (isDir) {
      setOpenFile(null);
      await loadFsList(nextPath);
      return;
    }
    if (!api?.fsRead || !selectedWorkspace) return;
    setFsLoading(true);
    setErrorMsg('');
    setStatusBanner('');
    try {
      const res = await api.fsRead(selectedWorkspace, nextPath);
      const content = typeof res === 'string' ? res : res?.content ?? '';
      setOpenFile({
        path: nextPath,
        name: name || nextPath.split('/').pop(),
        content,
        originalContent: content,
        saving: false,
      });
    } catch (err) {
      setErrorMsg(err?.message || `Unable to open ${name}.`);
    } finally {
      setFsLoading(false);
    }
  }

  function handleNavigateUp() {
    if (!relPath) return;
    const parts = relPath.split('/').filter(Boolean);
    parts.pop();
    setOpenFile(null);
    loadFsList(parts.join('/'));
  }

  async function handleSaveFile() {
    if (!openFile || !api?.fsWrite || !selectedWorkspace || openFile.saving) return;
    setOpenFile((prev) => (prev ? { ...prev, saving: true } : prev));
    setErrorMsg('');
    setStatusBanner('');
    try {
      await api.fsWrite(selectedWorkspace, openFile.path, openFile.content);
      setOpenFile((prev) =>
        prev ? { ...prev, originalContent: prev.content, saving: false } : prev,
      );
      setStatusBanner(`Saved ${openFile.path}`);
    } catch (err) {
      if (err?.status === 403) onClearElevated?.();
      setOpenFile((prev) => (prev ? { ...prev, saving: false } : prev));
      setErrorMsg(err?.message || `Failed to save ${openFile.path}.`);
    }
  }

  async function handleDownloadOpenFile() {
    if (!openFile || !api?.downloadWorkspaceFile || !selectedWorkspace || exportBusy) return;
    setExportBusy('file');
    setErrorMsg('');
    setStatusBanner('');
    try {
      const baseUrl = normalizeServerUrl(serverUrl);
      const url = `${baseUrl}/api/fs/download?workspacePath=${encodeURIComponent(selectedWorkspace)}&filePath=${encodeURIComponent(openFile.path)}`;
      const defaultName = openFile.name || 'download';
      const res = await nativeDownloadFile({
        url,
        token,
        filename: defaultName,
        mimeType: 'application/octet-stream',
        share: true,
        fallbackBlobFn: () =>
          api.downloadWorkspaceFile({
            workspacePath: selectedWorkspace,
            filePath: openFile.path,
          }),
      });
      setStatusBanner(`Downloaded ${res?.filename || defaultName}`);
    } catch (err) {
      setErrorMsg(err?.message || `Failed to download ${openFile.path}.`);
    } finally {
      setExportBusy('');
    }
  }

  // Terminal handlers
  function appendConsole(text, tone = 'stdout') {
    const now = Date.now();
    setConsoleLines((prev) => [
      ...prev.slice(-250),
      { id: `${now}-${Math.random()}`, text, tone, ts: now },
    ]);
  }

  async function ensureActiveElevated(opts) {
    if (isElevatedValid && elevatedToken) return elevatedToken;
    try {
      return (await onEnsureElevated?.(opts)) || '';
    } catch (err) {
      if (err?.status === 403) onClearElevated?.();
      setErrorMsg(err?.message || 'PIN verification canceled or failed.');
      return '';
    }
  }

  async function handleUnlockTerminal() {
    setErrorMsg('');
    await ensureActiveElevated();
  }

  async function handleStartLiveShell() {
    if (!wsClient?.startTerminal || !selectedWorkspace) return;
    const activeElevToken = await ensureActiveElevated();
    if (!activeElevToken) return;
    const termId = `term-${Date.now()}`;
    const ok = wsClient.startTerminal({
      termId,
      workspacePath: selectedWorkspace,
      elevatedToken: activeElevToken,
    });
    if (ok !== false) {
      termIdRef.current = termId;
      setLiveTermId(termId);
      setLiveTermActive(true);
      appendConsole(`[live shell started in ${selectedWorkspace}]`, 'meta');
    } else {
      setErrorMsg('WebSocket is reconnecting — using one-shot command runner.');
    }
  }

  function handleKillLiveShell() {
    const activeId = termIdRef.current || liveTermId;
    if (wsClient?.killTerminal && activeId) {
      wsClient.killTerminal(activeId);
    }
    setLiveTermActive(false);
    appendConsole('[live shell stopped]', 'meta');
  }

  function handleSendCtrlC() {
    const isWsOpen = wsState === 'connected' || wsClient?.getState?.() === 'connected';
    if (liveTermActive && wsClient?.sendTerminalInput && isWsOpen) {
      wsClient.sendTerminalInput(termIdRef.current || liveTermId || undefined, '\u0003');
      appendConsole('^C', 'system');
    } else {
      setErrorMsg('Start Live Shell to send Ctrl+C interrupt.');
      termInputRef.current?.focus();
    }
  }

  function handleSendQuickKey(seq, label) {
    const isWsOpen = wsState === 'connected' || wsClient?.getState?.() === 'connected';
    if (liveTermActive && wsClient?.sendTerminalInput && isWsOpen) {
      wsClient.sendTerminalInput(termIdRef.current || liveTermId || undefined, seq);
      if (label === 'Ctrl+C') appendConsole('^C', 'system');
      return;
    }
    setErrorMsg('Start Live Shell to send quick terminal keys.');
    termInputRef.current?.focus();
  }

  function handleRestartLiveShell() {
    const activeId = termIdRef.current || liveTermId;
    if (wsClient?.killTerminal && activeId) {
      wsClient.killTerminal(activeId);
    }
    setLiveTermActive(false);
    termIdRef.current = '';
    setLiveTermId('');
    appendConsole('[restarting live shell...]', 'system');
    setTimeout(() => {
      handleStartLiveShell();
    }, 120);
  }

  async function handleRunPackageScript(scriptName) {
    if (!scriptName || termBusy) return;
    const activeElevToken = await ensureActiveElevated();
    if (!activeElevToken) return;
    const command = `npm.cmd run ${scriptName}`;
    const isWsOpen = wsState === 'connected' || wsClient?.getState?.() === 'connected';
    if (liveTermActive && wsClient?.sendTerminalInput && isWsOpen) {
      appendConsole(`$ ${command}`, 'cmd');
      const sent = wsClient.sendTerminalInput(
        termIdRef.current || liveTermId || undefined,
        `${command}\r`,
      );
      if (sent !== false) return;
    }
    await runTerminalCommand(command, activeElevToken);
  }

  async function runTerminalCommand(rawCmd, providedElevToken = '') {
    const command = String(rawCmd ?? cmdInput).trim();
    if (!command || termBusy) return;
    const activeElevToken = providedElevToken || (await ensureActiveElevated());
    if (!activeElevToken) return;

    setErrorMsg('');
    setCmdInput('');
    appendConsole(`$ ${command}`, 'cmd');

    const isWsOpen = wsState === 'connected' || wsClient?.getState?.() === 'connected';
    if (liveTermActive && wsClient?.sendTerminalInput && isWsOpen) {
      const sent = wsClient.sendTerminalInput(
        termIdRef.current || liveTermId || undefined,
        `${command}\n`,
      );
      if (sent !== false) return;
    }

    if (!api?.terminalExec) {
      setErrorMsg('Terminal API unavailable.');
      return;
    }

    setTermBusy(true);
    try {
      const res = await api.terminalExec({
        workspacePath: selectedWorkspace,
        command,
        elevatedToken: activeElevToken,
      });
      if (res?.stdout) appendConsole(res.stdout, 'stdout');
      if (res?.stderr) appendConsole(res.stderr, 'stderr');
      if (typeof res?.exitCode === 'number' && res.exitCode !== 0) {
        appendConsole(`[exit code ${res.exitCode}]`, 'stderr');
      }
      if (!res?.stdout && !res?.stderr && res?.output) {
        appendConsole(res.output, 'stdout');
      }
    } catch (err) {
      if (err?.status === 403) onClearElevated?.();
      appendConsole(err?.message || 'Command failed.', 'stderr');
    } finally {
      setTermBusy(false);
    }
  }

  const mergedTerminalEntries = useMemo(() => {
    const currentTermId = termIdRef.current || liveTermId;
    const localEntries = consoleLines.map((l, idx) => ({
      id: l.id || `local-${idx}`,
      text: l.text || '',
      tone: l.tone || 'stdout',
      ts: l.ts || 0,
      order: idx,
    }));
    const wsEntries = Array.isArray(terminalLogs)
      ? terminalLogs
          .filter((entry) => !entry?.termId || entry.termId === currentTermId)
          .map((entry, idx) => ({
            id: entry?.id || `ws-${idx}`,
            text: typeof entry === 'string' ? entry : entry?.text || entry?.data || '',
            tone:
              entry?.stream === 'stderr'
                ? 'stderr'
                : entry?.stream === 'system'
                  ? 'system'
                  : 'stdout',
            ts: entry?.ts || 0,
            order: 10000 + idx,
          }))
      : [];
    return [...localEntries, ...wsEntries].sort((a, b) => {
      if (a.ts !== b.ts) return a.ts - b.ts;
      return a.order - b.order;
    });
  }, [consoleLines, terminalLogs, liveTermId]);

  async function handleCopyConsole() {
    const mergedText = mergedTerminalEntries.map((l) => l.text).filter(Boolean).join('\n');
    const ok = await copyToClipboard(mergedText);
    if (ok) {
      setCopiedTerm(true);
      setTimeout(() => setCopiedTerm(false), 1500);
    } else {
      setErrorMsg('Failed to copy terminal output.');
    }
  }

  function handleClearConsole() {
    setConsoleLines([]);
    onClearTerminalLogs?.();
  }

  // Preview handlers
  async function handleOpenPreview(portValue) {
    const portNum = Number(portValue);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      setErrorMsg('Enter a valid port number (1-65535).');
      return;
    }
    if (!api?.createPreviewSession || previewBusy) return;
    setPreviewBusy(true);
    setErrorMsg('');
    try {
      const res = await api.createPreviewSession(portNum);
      const fullUrl = resolveFullUrl(serverUrl, res?.previewUrl, res?.path);
      if (!fullUrl) {
        throw new Error('Bridge did not return a preview URL.');
      }
      setPreviewSession({ port: portNum, fullUrl });
      setShowIframe(true);
    } catch (err) {
      setErrorMsg(err?.message || `Failed to create preview for port ${portNum}.`);
    } finally {
      setPreviewBusy(false);
    }
  }

  const stagedFiles = Array.isArray(gitData?.staged) ? gitData.staged : [];
  const unstagedFiles = Array.isArray(gitData?.unstaged)
    ? gitData.unstaged
    : Array.isArray(gitData?.modified)
      ? gitData.modified
      : [];
  const untrackedFiles = Array.isArray(gitData?.untracked) ? gitData.untracked : [];
  const breadcrumbs = relPath ? relPath.split('/').filter(Boolean) : [];
  const hasUnsavedChanges = Boolean(openFile && openFile.content !== openFile.originalContent);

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

        <div className="top-bar-center mc-header-center">
          <div className="top-bar-title-row">
            <FileCode size={16} className="text-cyan" />
            <h1 className="top-bar-title">Code Control</h1>
          </div>
          <select
            className="input input-sm mc-ws-select"
            value={selectedWorkspace}
            onChange={(e) => onSelectWorkspace?.(e.target.value)}
            aria-label="Select workspace"
          >
            {workspaceOptions.length === 0 ? (
              <option value="">No workspace selected</option>
            ) : (
              workspaceOptions.map((ws) => (
                <option key={ws.path} value={ws.path}>
                  {ws.name} {ws.isGit ? '(git)' : ''}
                </option>
              ))
            )}
          </select>
        </div>

        <button
          type="button"
          className="icon-btn"
          onClick={() => {
            if (subTab === 'git') loadGitStatus();
            else if (subTab === 'files') loadFsList(relPath);
            else if (subTab === 'terminal') loadPackageScripts();
            else if (subTab === 'preview') loadPreviewPorts();
          }}
          disabled={gitLoading || fsLoading || portsLoading || scriptsLoading}
          aria-label="Refresh code view"
        >
          <RefreshCw
            size={18}
            className={gitLoading || fsLoading || portsLoading || scriptsLoading ? 'spin' : ''}
          />
        </button>
      </header>

      <nav className="mc-subtabs" aria-label="Code Control sections">
        {SUB_TABS.map(({ id, label, Icon }) => (
          <button
            key={id}
            type="button"
            className={`filter-pill mc-subtab-btn ${subTab === id ? 'is-active' : ''}`}
            onClick={() => setSubTab(id)}
          >
            <Icon size={14} />
            <span>{label}</span>
          </button>
        ))}
      </nav>

      <main className="tab-scroll sentry-tab-scroll mc-scroll">
        {errorMsg && (
          <div className="banner banner-error">
            <AlertTriangle size={15} />
            <span>{errorMsg}</span>
          </div>
        )}
        {statusBanner && (
          <div className="banner banner-success">
            <Check size={15} />
            <span>{statusBanner}</span>
          </div>
        )}

        {!selectedWorkspace && subTab !== 'preview' ? (
          <div className="card mc-empty-card">
            Select a workspace above or in the drawer to inspect code.
          </div>
        ) : null}

        {/* GIT SUB-TAB */}
        {subTab === 'git' && selectedWorkspace && (
          <div className="mc-stack">
            <section className="card sentry-section-card mc-card">
              <div className="card-header-row">
                <span className="card-title">
                  <GitBranch size={15} className="text-cyan" />
                  <span className="mc-branch-badge">
                    {gitData?.branch || gitData?.current || 'No branch'}
                  </span>
                </span>
                <div className="mc-row-actions">
                  <span className="sentry-status-chip chip-muted">
                    ↑{Number(gitData?.ahead ?? 0)} ↓{Number(gitData?.behind ?? 0)}
                  </span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    disabled={Boolean(exportBusy)}
                    onClick={() => handleExportZip('changed')}
                  >
                    {exportBusy === 'changed' ? (
                      <Loader2 size={13} className="spin" />
                    ) : (
                      <Archive size={13} />
                    )}
                    <span>Export Changed ZIP</span>
                  </button>
                </div>
              </div>

              <form className="mc-commit-form" onSubmit={handleCommit}>
                <input
                  type="text"
                  className="input input-sm"
                  placeholder="Commit message..."
                  value={commitMsg}
                  onChange={(e) => setCommitMsg(e.target.value)}
                />
                <div className="mc-row-actions">
                  <button
                    type="submit"
                    className="btn btn-primary btn-xs flex-1"
                    disabled={gitBusy || !commitMsg.trim() || stagedFiles.length === 0}
                  >
                    {gitBusy ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
                    <span>Commit ({stagedFiles.length})</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    disabled={gitBusy}
                    onClick={handlePush}
                  >
                    <Lock size={13} />
                    <span>Push</span>
                  </button>
                </div>
              </form>
            </section>

            {/* Staged Files */}
            <section className="card sentry-section-card mc-card">
              <div className="card-header-row">
                <span className="card-title">Staged ({stagedFiles.length})</span>
                {stagedFiles.length > 0 && (
                  <button
                    type="button"
                    className="btn-link"
                    disabled={gitBusy}
                    onClick={() =>
                      handleStageToggle(stagedFiles.map(getFilePath).filter(Boolean), false)
                    }
                  >
                    Unstage all
                  </button>
                )}
              </div>
              {stagedFiles.length === 0 ? (
                <div className="drawer-empty">No staged files.</div>
              ) : (
                <div className="mc-file-list">
                  {stagedFiles.map((item, idx) => {
                    const file = getFilePath(item);
                    const code = getFileStatusCode(item);
                    return (
                      <div key={`staged-${file}-${idx}`} className="mc-file-row">
                        <button
                          type="button"
                          className="mc-file-main"
                          onClick={() => handleViewDiff(file, true)}
                        >
                          <span className="mc-git-code is-staged">{code}</span>
                          <span className="truncate">{file}</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs"
                          disabled={gitBusy}
                          onClick={() => handleStageToggle([file], false)}
                        >
                          Unstage
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Unstaged Files */}
            <section className="card sentry-section-card mc-card">
              <div className="card-header-row">
                <span className="card-title">Unstaged ({unstagedFiles.length})</span>
                {unstagedFiles.length > 0 && (
                  <button
                    type="button"
                    className="btn-link"
                    disabled={gitBusy}
                    onClick={() =>
                      handleStageToggle(unstagedFiles.map(getFilePath).filter(Boolean), true)
                    }
                  >
                    Stage all
                  </button>
                )}
              </div>
              {unstagedFiles.length === 0 ? (
                <div className="drawer-empty">Working tree clean.</div>
              ) : (
                <div className="mc-file-list">
                  {unstagedFiles.map((item, idx) => {
                    const file = getFilePath(item);
                    const code = getFileStatusCode(item);
                    return (
                      <div key={`unstaged-${file}-${idx}`} className="mc-file-row">
                        <button
                          type="button"
                          className="mc-file-main"
                          onClick={() => handleViewDiff(file, false)}
                        >
                          <span className="mc-git-code is-unstaged">{code}</span>
                          <span className="truncate">{file}</span>
                        </button>
                        <div className="mc-file-actions">
                          <button
                            type="button"
                            className="btn btn-primary btn-xs"
                            disabled={gitBusy}
                            onClick={() => handleStageToggle([file], true)}
                          >
                            Stage
                          </button>
                          <button
                            type="button"
                            className="icon-btn icon-btn-sm icon-btn-danger"
                            disabled={gitBusy}
                            onClick={() => handleDiscardFile(file)}
                            aria-label={`Discard ${file}`}
                            title="Discard changes (PIN)"
                          >
                            <RotateCcw size={13} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Untracked Files */}
            {untrackedFiles.length > 0 && (
              <section className="card sentry-section-card mc-card">
                <div className="card-header-row">
                  <span className="card-title">Untracked ({untrackedFiles.length})</span>
                  <button
                    type="button"
                    className="btn-link"
                    disabled={gitBusy}
                    onClick={() =>
                      handleStageToggle(untrackedFiles.map(getFilePath).filter(Boolean), true)
                    }
                  >
                    Stage all
                  </button>
                </div>
                <div className="mc-file-list">
                  {untrackedFiles.map((item, idx) => {
                    const file = getFilePath(item);
                    return (
                      <div key={`untracked-${file}-${idx}`} className="mc-file-row">
                        <button
                          type="button"
                          className="mc-file-main"
                          onClick={() => handleViewDiff(file, false)}
                        >
                          <span className="mc-git-code is-untracked">?</span>
                          <span className="truncate">{file}</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary btn-xs"
                          disabled={gitBusy}
                          onClick={() => handleStageToggle([file], true)}
                        >
                          Stage
                        </button>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {/* Diff Viewer */}
            {activeDiff && (
              <section className="card sentry-section-card mc-card">
                <div className="card-header-row">
                  <span className="card-title truncate">
                    Diff: {activeDiff.file} ({activeDiff.staged ? 'staged' : 'unstaged'})
                  </span>
                  <button
                    type="button"
                    className="btn-link"
                    onClick={() => setActiveDiff(null)}
                  >
                    Close
                  </button>
                </div>
                {activeDiff.loading ? (
                  <div className="mc-loading-row">
                    <Loader2 size={16} className="spin" />
                    <span>Loading diff...</span>
                  </div>
                ) : (
                  <pre className="mc-diff-pre">{renderDiffLines(activeDiff.content)}</pre>
                )}
              </section>
            )}
          </div>
        )}

        {/* FILES SUB-TAB */}
        {subTab === 'files' && selectedWorkspace && (
          <div className="mc-stack">
            <section className="card sentry-section-card mc-card">
              <div className="mc-breadcrumbs">
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  disabled={!relPath && !openFile}
                  onClick={() => {
                    if (openFile) setOpenFile(null);
                    else handleNavigateUp();
                  }}
                >
                  <ChevronLeft size={14} />
                  <span>{openFile ? 'Back' : '..'}</span>
                </button>
                <div className="mc-breadcrumb-path truncate">
                  <button
                    type="button"
                    className="btn-link"
                    onClick={() => {
                      setOpenFile(null);
                      loadFsList('');
                    }}
                  >
                    root
                  </button>
                  {breadcrumbs.map((seg, idx) => {
                    const pathUpToHere = breadcrumbs.slice(0, idx + 1).join('/');
                    return (
                      <React.Fragment key={pathUpToHere}>
                        <ChevronRight size={12} className="text-muted" />
                        <button
                          type="button"
                          className="btn-link"
                          onClick={() => {
                            setOpenFile(null);
                            loadFsList(pathUpToHere);
                          }}
                        >
                          {seg}
                        </button>
                      </React.Fragment>
                    );
                  })}
                </div>
                {!openFile && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    disabled={Boolean(exportBusy)}
                    onClick={() => handleExportZip('folder', relPath)}
                    title="Export current folder as ZIP"
                  >
                    {exportBusy === 'folder' ? (
                      <Loader2 size={13} className="spin" />
                    ) : (
                      <Archive size={13} />
                    )}
                    <span>Export Folder ZIP</span>
                  </button>
                )}
              </div>

              {openFile ? (
                <div className="mc-editor-wrap">
                  <div className="card-header-row">
                    <span className="card-title truncate">
                      <FileText size={14} className="text-cyan" />
                      {openFile.path}
                    </span>
                    <div className="mc-row-actions">
                      {hasUnsavedChanges && (
                        <span className="sentry-status-chip chip-warn">Unsaved</span>
                      )}
                      <button
                        type="button"
                        className="btn btn-secondary btn-xs"
                        disabled={Boolean(exportBusy)}
                        onClick={handleDownloadOpenFile}
                      >
                        {exportBusy === 'file' ? (
                          <Loader2 size={13} className="spin" />
                        ) : (
                          <Download size={13} />
                        )}
                        <span>Download File</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-primary btn-xs"
                        disabled={openFile.saving || !hasUnsavedChanges}
                        onClick={handleSaveFile}
                      >
                        {openFile.saving ? (
                          <Loader2 size={13} className="spin" />
                        ) : (
                          <Save size={13} />
                        )}
                        <span>Save</span>
                      </button>
                    </div>
                  </div>
                  <textarea
                    className="mc-code-editor"
                    value={openFile.content}
                    onChange={(e) =>
                      setOpenFile((prev) => (prev ? { ...prev, content: e.target.value } : prev))
                    }
                    spellCheck={false}
                    aria-label={`Edit ${openFile.path}`}
                  />
                </div>
              ) : fsLoading ? (
                <div className="mc-loading-row">
                  <Loader2 size={16} className="spin" />
                  <span>Loading files...</span>
                </div>
              ) : fsEntries.length === 0 ? (
                <div className="drawer-empty">Directory is empty.</div>
              ) : (
                <div className="mc-file-list">
                  {fsEntries.map((entry, idx) => {
                    const isDir =
                      entry?.type === 'dir' ||
                      entry?.type === 'directory' ||
                      Boolean(entry?.isDirectory);
                    return (
                      <button
                        key={`${entry?.name}-${idx}`}
                        type="button"
                        className="mc-file-row mc-file-btn"
                        onClick={() => handleOpenEntry(entry)}
                      >
                        <span className="mc-file-main">
                          {isDir ? (
                            <Folder size={15} className="text-cyan" />
                          ) : (
                            <FileText size={15} className="text-muted" />
                          )}
                          <span className="truncate">{entry?.name}</span>
                        </span>
                        <span className="text-muted mc-file-meta">
                          {isDir ? (
                            <ChevronRight size={14} />
                          ) : typeof entry?.size === 'number' ? (
                            `${Math.max(1, Math.round(entry.size / 1024))} KB`
                          ) : (
                            ''
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        )}

        {/* TERMINAL SUB-TAB */}
        {subTab === 'terminal' && (
          <div className="mc-stack">
            <section className="card sentry-section-card mc-card">
              <div className="card-header-row">
                <span className="card-title">
                  <Terminal size={15} className="text-cyan" />
                  Pocket Terminal
                </span>
                <div className="mc-row-actions">
                  {isElevatedValid ? (
                    <span className="sentry-status-chip chip-active">
                      <Unlock size={11} /> Unlocked
                    </span>
                  ) : (
                    <span className="sentry-status-chip chip-muted">
                      <Lock size={11} /> Locked
                    </span>
                  )}
                </div>
              </div>

              {!isElevatedValid ? (
                <div className="mc-lock-box">
                  <p className="text-muted">
                    Terminal execution requires an elevated PIN session.
                  </p>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={handleUnlockTerminal}
                  >
                    <Lock size={15} />
                    <span>Unlock Terminal with PIN</span>
                  </button>
                </div>
              ) : (
                <>
                  {wsState !== 'connected' && (
                    <div className="banner banner-warn">
                      <AlertTriangle size={14} />
                      <span>
                        WebSocket {wsState} — live shell unavailable; commands run via HTTP.
                      </span>
                    </div>
                  )}

                  <div className="mc-term-toolbar">
                    {wsClient?.startTerminal && (
                      <>
                        <button
                          type="button"
                          className={`btn btn-xs ${liveTermActive ? 'btn-danger' : 'btn-secondary'}`}
                          onClick={liveTermActive ? handleKillLiveShell : handleStartLiveShell}
                        >
                          {liveTermActive ? <Square size={12} /> : <Play size={12} />}
                          <span>{liveTermActive ? 'Kill Live Shell' : 'Start Live Shell'}</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs"
                          onClick={handleRestartLiveShell}
                        >
                          <RotateCcw size={12} />
                          <span>Restart Shell</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs"
                          disabled={!liveTermActive}
                          onClick={handleSendCtrlC}
                        >
                          <span>Ctrl+C</span>
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      onClick={handleCopyConsole}
                    >
                      <Copy size={12} />
                      <span>{copiedTerm ? 'Copied' : 'Copy'}</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      onClick={handleClearConsole}
                    >
                      <Trash2 size={12} />
                      <span>Clear</span>
                    </button>
                  </div>

                  {packageScripts.length > 0 && (
                    <div className="mc-scripts-wrap">
                      <span className="mc-scripts-label">package.json scripts:</span>
                      <div className="mc-quick-chips">
                        {packageScripts.map((s) => (
                          <button
                            key={s.name}
                            type="button"
                            className="filter-pill mc-script-chip"
                            disabled={termBusy}
                            title={s.command || `npm.cmd run ${s.name}`}
                            onClick={() => handleRunPackageScript(s.name)}
                          >
                            <Play size={10} />
                            <span>{s.name}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="mc-quick-chips">
                    {QUICK_COMMANDS.map((cmd) => (
                      <button
                        key={cmd}
                        type="button"
                        className="filter-pill"
                        disabled={termBusy}
                        onClick={() => runTerminalCommand(cmd)}
                      >
                        {cmd}
                      </button>
                    ))}
                  </div>

                  <div className="mc-console-box" role="log" aria-live="polite">
                    {mergedTerminalEntries.length === 0 ? (
                      <div className="text-muted">
                        Ready in {selectedWorkspace || 'default workspace'}. Run a command below.
                      </div>
                    ) : (
                      mergedTerminalEntries.map((line) => (
                        <div key={line.id} className={`mc-console-line is-${line.tone}`}>
                          {line.text}
                        </div>
                      ))
                    )}
                    <div ref={consoleEndRef} />
                  </div>

                  <div
                    className="mc-term-keys mc-quick-chips"
                    role="toolbar"
                    aria-label="Live terminal quick keys"
                  >
                    {TERM_QUICK_KEYS.map((item) => (
                      <button
                        key={item.label}
                        type="button"
                        className="filter-pill"
                        onClick={() => handleSendQuickKey(item.seq, item.label)}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>

                  <form
                    className="paste-row"
                    onSubmit={(e) => {
                      e.preventDefault();
                      runTerminalCommand();
                    }}
                  >
                    <input
                      ref={termInputRef}
                      type="text"
                      className="input input-sm mc-mono-input"
                      placeholder="Enter shell command..."
                      value={cmdInput}
                      onChange={(e) => setCmdInput(e.target.value)}
                    />
                    <button
                      type="submit"
                      className="btn btn-primary btn-xs"
                      disabled={termBusy || !cmdInput.trim()}
                    >
                      {termBusy ? <Loader2 size={13} className="spin" /> : <Send size={13} />}
                      <span>Run</span>
                    </button>
                  </form>
                </>
              )}
            </section>
          </div>
        )}

        {/* PREVIEW SUB-TAB */}
        {subTab === 'preview' && (
          <div className="mc-stack">
            <section className="card sentry-section-card mc-card">
              <div className="card-header-row">
                <span className="card-title">
                  <Globe size={15} className="text-cyan" />
                  Listening Dev Ports
                </span>
                <button
                  type="button"
                  className="btn-link"
                  disabled={portsLoading}
                  onClick={loadPreviewPorts}
                >
                  {portsLoading ? 'Scanning...' : 'Rescan'}
                </button>
              </div>

              {detectedPorts.length === 0 ? (
                <div className="drawer-empty">
                  No active dev ports detected. Enter a port below.
                </div>
              ) : (
                <div className="mc-port-chips">
                  {detectedPorts.map((item, idx) => {
                    const port = typeof item === 'object' ? item.port : item;
                    const procName =
                      typeof item === 'object' ? item.name || item.process || '' : '';
                    const label = procName ? `:${port} (${procName})` : `:${port}`;
                    return (
                      <button
                        key={`port-${port}-${idx}`}
                        type="button"
                        className="btn btn-secondary btn-xs"
                        disabled={previewBusy}
                        onClick={() => handleOpenPreview(port)}
                      >
                        <ArrowUp size={12} style={{ transform: 'rotate(45deg)' }} />
                        <span>{label}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              <form
                className="paste-row"
                onSubmit={(e) => {
                  e.preventDefault();
                  handleOpenPreview(customPort);
                }}
              >
                <input
                  type="number"
                  min="1"
                  max="65535"
                  className="input input-sm"
                  placeholder="Port (e.g. 3000, 5173)"
                  value={customPort}
                  onChange={(e) => setCustomPort(e.target.value)}
                />
                <button
                  type="submit"
                  className="btn btn-primary btn-xs"
                  disabled={previewBusy || !customPort}
                >
                  {previewBusy ? <Loader2 size={13} className="spin" /> : <Globe size={13} />}
                  <span>Open Preview</span>
                </button>
              </form>
            </section>

            {previewSession && (
              <section className="card sentry-section-card mc-card">
                <div className="card-header-row">
                  <span className="card-title">Preview :{previewSession.port}</span>
                  <div className="mc-row-actions">
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      onClick={() => setShowIframe((v) => !v)}
                    >
                      {showIframe ? 'Hide Embed' : 'Show Embed'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      onClick={async () => {
                        const ok = await copyToClipboard(previewSession.fullUrl);
                        if (ok) {
                          setErrorMsg('');
                          setStatusBanner('Preview URL copied.');
                        } else {
                          setErrorMsg('Failed to copy preview URL.');
                        }
                      }}
                    >
                      <Copy size={12} />
                      <span>Copy URL</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-xs"
                      onClick={() => {
                        void openExternalUrl(previewSession.fullUrl);
                      }}
                    >
                      <ExternalLink size={12} />
                      <span>Open in Browser</span>
                    </button>
                  </div>
                </div>

                {showIframe && (
                  <div className="mc-iframe-wrap">
                    <iframe
                      title={`Laptop preview port ${previewSession.port}`}
                      src={previewSession.fullUrl}
                      className="mc-preview-iframe"
                    />
                  </div>
                )}
              </section>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
