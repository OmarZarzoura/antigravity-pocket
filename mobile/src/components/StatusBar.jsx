import React, { useEffect } from 'react';
import { Capacitor } from '@capacitor/core';
import { StatusBar as CapStatusBar, Style } from '@capacitor/status-bar';
import { Menu, Wifi, WifiOff, Loader2, FolderGit2, Shield, RefreshCw } from 'lucide-react';

export function useCapacitorStatusBar() {
  useEffect(() => {
    let active = true;
    async function init() {
      try {
        if (!Capacitor.isNativePlatform()) return;
        await CapStatusBar.setStyle({ style: Style.Dark });
        await CapStatusBar.setBackgroundColor({ color: '#090b10' });
        if (active) {
          await CapStatusBar.setOverlaysWebView({ overlay: false });
        }
      } catch {
        // Ignore on web or unsupported platform
      }
    }
    init();
    return () => {
      active = false;
    };
  }, []);
}

function getWorkspaceLabel(workspacePath) {
  if (!workspacePath) return '';
  const parts = workspacePath.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || workspacePath;
}

function getSourceChip(source) {
  const s = String(source || '').toLowerCase();
  if (!s) return null;
  if (s === 'desktop') return { label: 'Desktop', cls: 'src-desktop' };
  if (s === 'ide') return { label: 'IDE', cls: 'src-ide' };
  if (s === 'cli') return { label: 'CLI', cls: 'src-cli' };
  return { label: 'Pocket', cls: 'src-pocket' };
}

export default function StatusBar({
  title,
  workspacePath,
  wsState,
  sessionStatus,
  sentry,
  source,
  costUsd = null,
  ctxPercent = null,
  onRefreshChat,
  refreshingChat = false,
  onOpenMenu,
}) {
  const wsConnected = wsState === 'connected';
  const wsBusy = wsState === 'connecting' || wsState === 'authenticating';
  const wsLabel = wsConnected
    ? 'Live'
    : wsBusy
      ? 'Syncing'
      : wsState === 'error'
        ? 'Auth Err'
        : 'Offline';

  const wsClass = wsConnected
    ? 'badge-live'
    : wsBusy
      ? 'badge-warn'
      : 'badge-off';

  const workspaceName = getWorkspaceLabel(workspacePath);
  const srcChip = getSourceChip(source);
  const resolvedCost = typeof costUsd === 'number' ? costUsd : sentry?.costUsd;
  const resolvedCtx = typeof ctxPercent === 'number' ? ctxPercent : sentry?.ctxPercent;
  const costParts = [];
  if (typeof resolvedCost === 'number' && resolvedCost > 0) {
    costParts.push(
      resolvedCost < 0.01 ? `$${resolvedCost.toFixed(3)}` : `$${resolvedCost.toFixed(2)}`,
    );
  }
  if (typeof resolvedCtx === 'number') {
    costParts.push(`${Math.round(resolvedCtx)}%`);
  }
  const showCostPill = costParts.length > 0;

  return (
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
          <h1 className="top-bar-title">{title || 'Antigravity Pocket'}</h1>
          {sessionStatus === 'running' && (
            <span className="running-pill" title="Run in progress">
              <Loader2 size={12} className="spin" />
              Running
            </span>
          )}
        </div>
        <div className="top-bar-meta">
          {srcChip && (
            <span className={`source-badge source-badge-sm ${srcChip.cls}`}>
              {srcChip.label}
            </span>
          )}
          {workspaceName && (
            <span className="workspace-pill" title={workspacePath}>
              <FolderGit2 size={12} />
              <span className="truncate">{workspaceName}</span>
            </span>
          )}
          {sentry?.available && (
            <span
              className="sentry-mini-pill"
              title={`SENTRY ${sentry.enabled ? 'active' : 'off'}`}
            >
              <Shield size={11} />
              {sentry.activeAgents ?? 0}
            </span>
          )}
          {showCostPill && (
            <span className="chat-cost-pill" title="Session cost and context usage">
              {costParts.join(' · ')}
            </span>
          )}
        </div>
      </div>

      {onRefreshChat && (
        <button
          type="button"
          className="icon-btn icon-btn-sm"
          onClick={onRefreshChat}
          disabled={refreshingChat}
          aria-label="Refresh chat"
        >
          <RefreshCw size={16} className={refreshingChat ? 'spin' : ''} />
        </button>
      )}

      <div className={`ws-badge ${wsClass}`} aria-label={`WebSocket ${wsLabel}`}>
        {wsConnected ? (
          <Wifi size={13} />
        ) : wsBusy ? (
          <Loader2 size={13} className="spin" />
        ) : (
          <WifiOff size={13} />
        )}
        <span>{wsLabel}</span>
      </div>
    </header>
  );
}
