import React from 'react';
import {
  X,
  Plus,
  Trash2,
  GitBranch,
  Folder,
  Shield,
  Laptop,
  LogOut,
  RefreshCw,
  MessageSquare,
  Loader2,
  Check,
} from 'lucide-react';

function formatRelativeTime(iso) {
  if (!iso) return '';
  const diff = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(diff) || diff < 0) return '';
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}

export default function SidebarDrawer({
  open,
  onClose,
  status,
  sentry,
  workspaces,
  selectedWorkspace,
  onSelectWorkspace,
  sessions,
  activeSessionId,
  onSelectSession,
  onNewSession,
  onDeleteSession,
  onRefresh,
  onLogout,
  creatingSession,
  refreshing,
}) {
  if (!open) return null;

  const sentryData = sentry || status?.sentry || {};
  const activeAgentCount = Array.isArray(sentryData.activeAgents)
    ? sentryData.activeAgents.length
    : Number(sentryData.activeAgents ?? 0);
  const sentryCost =
    typeof sentryData.costUsd === 'number' ? `$${sentryData.costUsd.toFixed(2)}` : '$0.00';
  const sentryCtx =
    typeof sentryData.ctxPercent === 'number'
      ? `${Math.round(sentryData.ctxPercent)}%`
      : '—';

  return (
    <div className="drawer-backdrop" onClick={onClose} role="presentation">
      <aside
        className="drawer-panel"
        onClick={(e) => e.stopPropagation()}
        aria-label="Sessions and workspaces"
      >
        <div className="drawer-header">
          <div className="drawer-brand">
            <Laptop size={18} className="text-cyan" />
            <div>
              <div className="drawer-brand-title">
                {status?.hostname || 'Laptop Bridge'}
              </div>
              <div className="drawer-brand-sub">
                {status?.agy?.mockMode
                  ? 'agy mock mode'
                  : status?.agy?.installed
                    ? `agy ${status.agy.version || 'ready'}`
                    : 'agy status unknown'}
              </div>
            </div>
          </div>

          <div className="drawer-header-actions">
            <button
              type="button"
              className="icon-btn"
              onClick={onRefresh}
              disabled={refreshing}
              aria-label="Refresh workspaces and sessions"
            >
              <RefreshCw size={18} className={refreshing ? 'spin' : ''} />
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={onClose}
              aria-label="Close drawer"
            >
              <X size={20} />
            </button>
          </div>
        </div>

        <div className="drawer-scroll">
          {/* SENTRY Overwatch Live Telemetry Card */}
          <section className="sentry-card">
            <div className="sentry-card-top">
              <span className="sentry-card-title">
                <Shield size={15} />
                SENTRY Overwatch
              </span>
              <span
                className={`sentry-status-chip ${
                  sentryData.available && sentryData.enabled
                    ? 'chip-active'
                    : 'chip-muted'
                }`}
              >
                {!sentryData.available
                  ? 'Unavailable'
                  : sentryData.enabled
                    ? 'Active'
                    : 'Paused'}
              </span>
            </div>
            <div className="sentry-metrics">
              <div className="sentry-metric">
                <span className="sentry-metric-label">Agents</span>
                <span className="sentry-metric-val">
                  {activeAgentCount}
                </span>
              </div>
              <div className="sentry-metric">
                <span className="sentry-metric-label">Spend</span>
                <span className="sentry-metric-val">{sentryCost}</span>
              </div>
              <div className="sentry-metric">
                <span className="sentry-metric-label">Context</span>
                <span className="sentry-metric-val">{sentryCtx}</span>
              </div>
            </div>
          </section>

          {/* Workspaces Picker */}
          <section className="drawer-section">
            <div className="drawer-section-header">
              <span>Workspaces</span>
              <button
                type="button"
                className="btn btn-primary btn-xs"
                onClick={() => onNewSession(selectedWorkspace)}
                disabled={creatingSession || !selectedWorkspace}
              >
                {creatingSession ? (
                  <Loader2 size={14} className="spin" />
                ) : (
                  <Plus size={14} />
                )}
                <span>New Session</span>
              </button>
            </div>

            {workspaces.length === 0 ? (
              <div className="drawer-empty">No workspaces found in allowed roots.</div>
            ) : (
              <div className="workspace-list">
                {workspaces.map((ws) => {
                  const selected = ws.path === selectedWorkspace;
                  return (
                    <button
                      key={ws.path}
                      type="button"
                      className={`workspace-item ${selected ? 'is-selected' : ''}`}
                      onClick={() => onSelectWorkspace(ws.path)}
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
          </section>

          {/* Sessions List */}
          <section className="drawer-section">
            <div className="drawer-section-header">
              <span>Sessions ({sessions.length})</span>
            </div>

            {sessions.length === 0 ? (
              <div className="drawer-empty">
                No sessions yet. Pick a workspace and tap &quot;New Session&quot;.
              </div>
            ) : (
              <div className="session-list">
                {sessions.map((sess) => {
                  const active = sess.id === activeSessionId;
                  const running = sess.status === 'running';
                  const wsShort =
                    sess.workspacePath?.replace(/\\/g, '/').split('/').filter(Boolean).pop() ||
                    '';
                  return (
                    <div
                      key={sess.id}
                      className={`session-row ${active ? 'is-active' : ''}`}
                    >
                      <button
                        type="button"
                        className="session-select-btn"
                        onClick={() => onSelectSession(sess.id)}
                      >
                        <div className="session-row-top">
                          <span className="session-title-wrap">
                            {running ? (
                              <span className="pulse-dot" title="Running" />
                            ) : (
                              <MessageSquare size={14} className="text-muted" />
                            )}
                            <span className="session-title truncate">
                              {sess.title || 'Untitled Session'}
                            </span>
                          </span>
                          <span className="session-time">
                            {formatRelativeTime(sess.updatedAt)}
                          </span>
                        </div>
                        <div className="session-row-meta">
                          {wsShort && <span className="truncate">{wsShort}</span>}
                          {sess.model && <span>• {sess.model}</span>}
                          <span>• {sess.messageCount ?? 0} msgs</span>
                        </div>
                      </button>

                      <button
                        type="button"
                        className="icon-btn icon-btn-danger"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeleteSession(sess.id);
                        }}
                        aria-label={`Delete session ${sess.title || sess.id}`}
                      >
                        <Trash2 size={16} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        <div className="drawer-footer">
          <button type="button" className="btn btn-secondary btn-block" onClick={onLogout}>
            <LogOut size={16} />
            <span>Switch Laptop / Logout</span>
          </button>
        </div>
      </aside>
    </div>
  );
}
