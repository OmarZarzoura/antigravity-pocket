import React, { useMemo, useState } from 'react';
import {
  Menu,
  RefreshCw,
  Plus,
  Search,
  X,
  MessageSquare,
  GitBranch,
  Folder,
  Check,
  Loader2,
  Cpu,
  Bot,
} from 'lucide-react';

function formatRelativeTime(iso) {
  if (!iso) return '';
  const ts = typeof iso === 'number' ? iso : new Date(iso).getTime();
  const diff = Date.now() - ts;
  if (!Number.isFinite(diff) || diff < 0) return '';
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}

function getSourceMeta(source) {
  switch (String(source || '').toLowerCase()) {
    case 'desktop':
      return { label: 'Desktop', cls: 'src-desktop' };
    case 'ide':
      return { label: 'IDE', cls: 'src-ide' };
    case 'cli':
      return { label: 'CLI', cls: 'src-cli' };
    case 'pocket':
    default:
      return { label: 'Pocket', cls: 'src-pocket' };
  }
}

function getWorkspaceLabel(workspacePath) {
  if (!workspacePath) return '';
  const parts = String(workspacePath).replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || workspacePath;
}

const FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'running', label: 'Running' },
  { id: 'pocket', label: 'Pocket' },
  { id: 'laptop', label: 'Laptop' },
];

export default function ChatsScreen({
  chats = [],
  counts = {},
  includeSubagents = false,
  onToggleSubagents,
  loading = false,
  workspaces = [],
  selectedWorkspace = '',
  onSelectWorkspace,
  activeConversationId = '',
  onOpenMenu,
  onRefresh,
  onOpenChat,
  onCreateSession,
  creatingSession = false,
}) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const [newSheetOpen, setNewSheetOpen] = useState(false);

  const filteredChats = useMemo(() => {
    const q = search.trim().toLowerCase();
    return chats.filter((chat) => {
      if (!chat) return false;
      const src = String(chat.source || 'pocket').toLowerCase();
      if (filter === 'running' && chat.status !== 'running') return false;
      if (filter === 'pocket' && src !== 'pocket') return false;
      if (filter === 'laptop' && src === 'pocket') return false;

      if (!q) return true;
      const haystack = [
        chat.title,
        chat.preview,
        chat.workspacePath,
        chat.model,
        chat.source,
        chat.conversationId,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [chats, filter, search]);

  async function handleStartNew() {
    if (!selectedWorkspace || creatingSession) return;
    await onCreateSession(selectedWorkspace);
    setNewSheetOpen(false);
  }

  return (
    <div className="tab-screen">
      <header className="top-bar">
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
            <h1 className="top-bar-title">All Chats</h1>
            {typeof counts?.total === 'number' && (
              <span className="count-pill">{counts.total}</span>
            )}
          </div>
          <div className="top-bar-meta">
            <span className="text-muted meta-sub-text">
              {counts?.running ? `${counts.running} running` : 'Desktop, CLI, IDE & Pocket'}
            </span>
          </div>
        </div>

        <button
          type="button"
          className="icon-btn"
          onClick={onRefresh}
          disabled={loading}
          aria-label="Refresh chats"
        >
          <RefreshCw size={18} className={loading ? 'spin' : ''} />
        </button>

        <button
          type="button"
          className="btn btn-primary btn-xs"
          onClick={() => setNewSheetOpen(true)}
        >
          <Plus size={15} />
          <span>New</span>
        </button>
      </header>

      <div className="chats-toolbar">
        <div className="input-with-icon chats-search-wrap">
          <Search size={16} className="input-icon" />
          <input
            type="search"
            className="input input-sm"
            placeholder="Search titles, previews, workspaces, models..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="Search chats"
          />
          {search && (
            <button
              type="button"
              className="search-clear-btn"
              onClick={() => setSearch('')}
              aria-label="Clear search"
            >
              <X size={14} />
            </button>
          )}
        </div>

        <div className="chats-filter-row">
          <div className="filter-pills" role="group" aria-label="Filter chats">
            {FILTERS.map((f) => {
              const active = filter === f.id;
              let suffix = '';
              if (f.id === 'running' && counts?.running > 0) suffix = ` (${counts.running})`;
              if (f.id === 'pocket' && typeof counts?.pocket === 'number')
                suffix = ` (${counts.pocket})`;
              return (
                <button
                  key={f.id}
                  type="button"
                  className={`filter-pill ${active ? 'is-active' : ''}`}
                  onClick={() => setFilter(f.id)}
                >
                  {f.label}
                  {suffix}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={includeSubagents}
            className={`switch-pill ${includeSubagents ? 'is-on' : ''}`}
            onClick={() => onToggleSubagents?.(!includeSubagents)}
          >
            <Bot size={13} />
            <span>Subagents</span>
            <span className={`mini-switch ${includeSubagents ? 'is-on' : ''}`}>
              <span className="mini-switch-thumb" />
            </span>
          </button>
        </div>
      </div>

      <main className="tab-scroll">
        {loading && chats.length === 0 ? (
          <div className="empty-state">
            <Loader2 size={24} className="spin text-cyan" />
            <p className="text-muted">Loading all laptop and Pocket chats...</p>
          </div>
        ) : filteredChats.length === 0 ? (
          <div className="empty-state">
            <div className="empty-icon">
              <MessageSquare size={26} />
            </div>
            <h2>No matching chats</h2>
            <p>
              {search || filter !== 'all'
                ? 'Try clearing your search or switching filters.'
                : 'Start a new Pocket chat or open a conversation on your laptop.'}
            </p>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setNewSheetOpen(true)}
            >
              <Plus size={16} />
              <span>Start New Chat</span>
            </button>
          </div>
        ) : (
          <div className="chat-cards-list">
            {filteredChats.map((chat) => {
              const key = chat.id || chat.conversationId || chat.sessionId;
              const srcMeta = getSourceMeta(chat.source);
              const isRunning = chat.status === 'running';
              const isSelected =
                activeConversationId &&
                (chat.conversationId === activeConversationId ||
                  chat.sessionId === activeConversationId ||
                  chat.id === activeConversationId);
              const wsLabel = getWorkspaceLabel(chat.workspacePath);
              const hasCost = typeof chat.costUsd === 'number' && chat.costUsd > 0;
              const hasCtx = typeof chat.ctxPercent === 'number' && chat.ctxPercent > 0;

              return (
                <button
                  key={key}
                  type="button"
                  className={`chat-card ${isSelected ? 'is-selected' : ''} ${
                    isRunning ? 'is-running' : ''
                  }`}
                  onClick={() => onOpenChat(chat)}
                >
                  <div className="chat-card-top">
                    <div className="chat-card-badges">
                      <span className={`source-badge ${srcMeta.cls}`}>
                        {srcMeta.label}
                      </span>
                      {chat.isSubagent && (
                        <span className="subagent-badge">Subagent</span>
                      )}
                      {isRunning && (
                        <span className="running-inline">
                          <span className="pulse-dot" />
                          <span>Running</span>
                        </span>
                      )}
                    </div>
                    <span className="chat-card-time">
                      {formatRelativeTime(chat.updatedAt)}
                    </span>
                  </div>

                  <div className="chat-card-title">
                    {chat.title || 'Untitled Conversation'}
                  </div>

                  {chat.preview && (
                    <div className="chat-card-preview">{chat.preview}</div>
                  )}

                  <div className="chat-card-footer">
                    {wsLabel && <span className="chat-meta-pill">{wsLabel}</span>}
                    {chat.model && (
                      <span className="chat-meta-pill chat-meta-model">
                        <Cpu size={11} />
                        <span className="truncate">{chat.model}</span>
                      </span>
                    )}
                    {(hasCost || hasCtx) && (
                      <span className="chat-meta-pill chat-meta-cost">
                        {hasCost ? `$${chat.costUsd.toFixed(2)}` : ''}
                        {hasCost && hasCtx ? ' • ' : ''}
                        {hasCtx ? `${Math.round(chat.ctxPercent)}% ctx` : ''}
                      </span>
                    )}
                    <span className="chat-meta-count">
                      {chat.messageCount ?? 0} msgs
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </main>

      {newSheetOpen && (
        <div
          className="sheet-backdrop"
          onClick={() => setNewSheetOpen(false)}
          role="presentation"
        >
          <div
            className="sheet-panel"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Start new Pocket session"
          >
            <div className="sheet-header">
              <h2>New Pocket Chat</h2>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setNewSheetOpen(false)}
                aria-label="Close workspace picker"
              >
                <X size={20} />
              </button>
            </div>

            <div className="sheet-body">
              <div className="field-label">Select Workspace</div>
              {workspaces.length === 0 ? (
                <div className="drawer-empty">
                  No workspaces found in allowed roots.
                </div>
              ) : (
                <div className="workspace-list">
                  {workspaces.map((ws) => {
                    const selected = ws.path === selectedWorkspace;
                    return (
                      <button
                        key={ws.path}
                        type="button"
                        className={`workspace-item ${selected ? 'is-selected' : ''}`}
                        onClick={() => onSelectWorkspace?.(ws.path)}
                      >
                        <div className="workspace-item-left">
                          {ws.isGit ? (
                            <GitBranch size={15} className="text-cyan" />
                          ) : (
                            <Folder size={15} className="text-muted" />
                          )}
                          <div className="workspace-item-text">
                            <span className="workspace-item-name">{ws.name}</span>
                            <span className="workspace-item-path">{ws.path}</span>
                          </div>
                        </div>
                        <div className="workspace-item-right">
                          {ws.isGit && <span className="git-badge">git</span>}
                          {selected && <Check size={15} className="text-cyan" />}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="sheet-footer">
              <button
                type="button"
                className="btn btn-primary btn-block"
                disabled={!selectedWorkspace || creatingSession}
                onClick={handleStartNew}
              >
                {creatingSession ? (
                  <Loader2 size={16} className="spin" />
                ) : (
                  <Plus size={16} />
                )}
                <span>Start Session</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
