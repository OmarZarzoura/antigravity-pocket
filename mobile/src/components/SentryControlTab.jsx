import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Menu,
  RefreshCw,
  Shield,
  Send,
  Database,
  Search,
  Sparkles,
  Trash2,
  FileText,
  Bell,
  Bot,
  MessageSquare,
  DollarSign,
  Loader2,
  AlertCircle,
  CheckCircle2,
  Clock,
} from 'lucide-react';
import MarkdownView from './MarkdownView.jsx';

const TOGGLE_ITEMS = [
  { key: 'enabled', label: 'SENTRY Master', desc: 'Global Overwatch protection' },
  { key: 'smart', label: 'Smart Rules', desc: 'Size-first & subagent limits' },
  { key: 'guard', label: 'Delete Guard', desc: 'Require confirmation on destructive ops' },
  { key: 'models', label: 'Model Guard', desc: 'Enforce cost-optimal model routing' },
  { key: 'nudges', label: 'Waste Nudges', desc: 'Flag redundant loops & retries' },
  { key: 'memCache', label: 'Semantic Cache', desc: 'Reuse verified prompt takeaways' },
  { key: 'pings', label: 'Completion Pings', desc: 'Notify when runs finish' },
  { key: 'motion', label: 'Panel Motion', desc: 'Animated status indicators' },
];

const BUDGET_PRESETS = [
  { label: 'Off', value: null },
  { label: '$1', value: 1 },
  { label: '$2', value: 2 },
  { label: '$5', value: 5 },
  { label: '$10', value: 10 },
];

function formatCompactTokens(num) {
  const n = Number(num || 0);
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function normalizeSteerList(steer) {
  if (Array.isArray(steer)) return steer;
  if (steer && Array.isArray(steer.queue)) return steer.queue;
  if (steer && Array.isArray(steer.notes)) return steer.notes;
  if (steer && Array.isArray(steer.items)) return steer.items;
  return [];
}

export default function SentryControlTab({
  controlData,
  loading = false,
  onRefresh,
  onUpdateConfig,
  onSendSteer,
  onClearNotices,
  onCacheAction,
  onLoadReport,
  onLoadRecap,
  onOpenChat,
  onOpenMenu,
  embedded = false,
}) {
  const config = controlData?.config || {};
  const semanticCache = controlData?.semanticCache || {};
  const recentConversations = useMemo(
    () => (Array.isArray(controlData?.recentConversations) ? controlData.recentConversations : []),
    [controlData?.recentConversations],
  );
  const activeAgentList = useMemo(
    () => (Array.isArray(controlData?.activeAgentList) ? controlData.activeAgentList : []),
    [controlData?.activeAgentList],
  );
  const notices = useMemo(
    () => (Array.isArray(controlData?.notices) ? controlData.notices : []),
    [controlData?.notices],
  );
  const steerList = useMemo(() => normalizeSteerList(controlData?.steer), [controlData?.steer]);

  const [targetConvId, setTargetConvId] = useState('');
  const [steerText, setSteerText] = useState('');
  const [steerTo, setSteerTo] = useState('');
  const [sendingSteer, setSendingSteer] = useState(false);

  const [customBudget, setCustomBudget] = useState('');
  const [busyKey, setBusyKey] = useState('');

  const [cacheQuery, setCacheQuery] = useState('');
  const [cacheBusy, setCacheBusy] = useState(false);
  const [cacheOutput, setCacheOutput] = useState('');

  const [reportLoading, setReportLoading] = useState('');
  const [reportTitle, setReportTitle] = useState('');
  const [reportMarkdown, setReportMarkdown] = useState('');

  const [actionError, setActionError] = useState('');
  const userSelectedConvRef = useRef(false);
  const lastAutoConvIdRef = useRef('');

  // Keep target conversation synced with activeConversationId unless user manually selected one
  useEffect(() => {
    const activeId = controlData?.activeConversationId || '';
    if (userSelectedConvRef.current) return;
    if (activeId && activeId !== lastAutoConvIdRef.current) {
      lastAutoConvIdRef.current = activeId;
      setTargetConvId(activeId);
      return;
    }
    if (!targetConvId) {
      if (activeId) {
        lastAutoConvIdRef.current = activeId;
        setTargetConvId(activeId);
      } else if (recentConversations[0]) {
        setTargetConvId(
          recentConversations[0].conversationId || recentConversations[0].id || '',
        );
      }
    }
  }, [controlData?.activeConversationId, recentConversations, targetConvId]);

  useEffect(() => {
    if (typeof config.budget === 'number' && config.budget > 0) {
      setCustomBudget(String(config.budget));
    } else {
      setCustomBudget('');
    }
  }, [config.budget]);

  const activeAgentsCount =
    typeof controlData?.activeAgents === 'number'
      ? controlData.activeAgents
      : activeAgentList.length;
  const ctxVal =
    typeof controlData?.ctxPercent === 'number'
      ? `${Math.round(controlData.ctxPercent)}%`
      : '—';
  const costVal =
    typeof controlData?.costUsd === 'number' ? `$${controlData.costUsd.toFixed(2)}` : '$0.00';
  const cacheHits = Number(semanticCache?.totalHits ?? 0);
  const savedTokens = formatCompactTokens(semanticCache?.totalSavedTokens ?? 0);

  async function handleToggle(key) {
    if (!onUpdateConfig) return;
    setActionError('');
    setBusyKey(key);
    try {
      await onUpdateConfig({ [key]: !config[key] });
    } catch (err) {
      setActionError(err?.message || `Failed to update ${key}.`);
    } finally {
      setBusyKey('');
    }
  }

  async function handleBudgetSelect(val) {
    if (!onUpdateConfig) return;
    setActionError('');
    setBusyKey('budget');
    const normalized = val === 0 || val === '' || val === null ? null : Number(val);
    try {
      await onUpdateConfig({ budget: normalized });
    } catch (err) {
      setActionError(err?.message || 'Failed to update budget cap.');
    } finally {
      setBusyKey('');
    }
  }

  async function handleCustomBudgetSubmit(e) {
    e.preventDefault();
    const trimmed = customBudget.trim();
    if (!trimmed) {
      await handleBudgetSelect(null);
      return;
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0 || num > 500) {
      setActionError('Enter a valid budget between $0 (Off) and $500.');
      return;
    }
    await handleBudgetSelect(num === 0 ? null : num);
  }

  async function handleSteerSubmit(e) {
    e.preventDefault();
    const text = steerText.trim();
    if (!text || sendingSteer || !onSendSteer) return;
    setActionError('');
    setSendingSteer(true);
    try {
      await onSendSteer({
        conversationId: targetConvId || controlData?.activeConversationId || undefined,
        text,
        to: steerTo.trim() || undefined,
      });
      setSteerText('');
    } catch (err) {
      setActionError(err?.message || 'Failed to send steer note.');
    } finally {
      setSendingSteer(false);
    }
  }

  async function handleCache(action) {
    if (!onCacheAction || cacheBusy) return;
    setActionError('');
    setCacheBusy(true);
    try {
      const res = await onCacheAction({
        action,
        query: action === 'search' ? cacheQuery.trim() : undefined,
      });
      if (res?.output) {
        setCacheOutput(
          typeof res.output === 'string' ? res.output : JSON.stringify(res.output, null, 2),
        );
      } else if (action === 'clear') {
        setCacheOutput('Semantic cache cleared.');
      } else if (action === 'seed') {
        setCacheOutput('Semantic cache seeded from history.');
      }
    } catch (err) {
      setActionError(err?.message || `Cache ${action} failed.`);
    } finally {
      setCacheBusy(false);
    }
  }

  async function handleFetchRecap(day) {
    if (!onLoadRecap || reportLoading) return;
    setActionError('');
    setReportLoading(day);
    try {
      const res = await onLoadRecap(day);
      setReportTitle(day === 'yesterday' ? 'Yesterday Recap' : 'Today Recap');
      setReportMarkdown(res?.markdown || 'No recap data available.');
    } catch (err) {
      setActionError(err?.message || 'Failed to load recap.');
    } finally {
      setReportLoading('');
    }
  }

  async function handleFetchReport() {
    if (!onLoadReport || reportLoading) return;
    setActionError('');
    setReportLoading('report');
    try {
      const res = await onLoadReport(7);
      setReportTitle('7-Day Efficiency Report');
      setReportMarkdown(res?.markdown || 'No report data available.');
    } catch (err) {
      setActionError(err?.message || 'Failed to load 7-day report.');
    } finally {
      setReportLoading('');
    }
  }

  async function handleClearAlerts() {
    if (!onClearNotices) return;
    setActionError('');
    try {
      await onClearNotices({
        conversationId: targetConvId || controlData?.activeConversationId || undefined,
      });
    } catch (err) {
      setActionError(err?.message || 'Failed to clear alerts.');
    }
  }

  const convOptions = useMemo(() => {
    const map = new Map();
    if (controlData?.activeConversationId) {
      map.set(controlData.activeConversationId, {
        id: controlData.activeConversationId,
        label: `Active (${controlData.activeConversationId.slice(0, 8)})`,
      });
    }
    for (const c of recentConversations) {
      const cid = c.conversationId || c.id;
      if (!cid) continue;
      const displayTitle = c.title || c.prompt || cid.slice(0, 10);
      if (!map.has(cid)) {
        map.set(cid, {
          id: cid,
          label: displayTitle,
        });
      } else if (c.title || c.prompt) {
        map.set(cid, {
          id: cid,
          label: `Active: ${displayTitle}`,
        });
      }
    }
    return Array.from(map.values());
  }, [controlData?.activeConversationId, recentConversations]);

  return (
    <div className={embedded ? 'mc-embedded-sentry' : 'tab-screen'}>
      {!embedded && (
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
              <Shield size={16} className="text-indigo" />
              <h1 className="top-bar-title">SENTRY Overwatch</h1>
              <span
                className={`sentry-status-chip ${
                  controlData?.available && (config.enabled ?? controlData?.enabled)
                    ? 'chip-active'
                    : 'chip-muted'
                }`}
              >
                {!controlData?.available
                  ? 'Offline'
                  : (config.enabled ?? controlData?.enabled)
                    ? 'Active'
                    : 'Paused'}
              </span>
            </div>
            <div className="top-bar-meta">
              <span className="text-muted meta-sub-text">
                Live steering, guards, cache &amp; efficiency
              </span>
            </div>
          </div>

          <button
            type="button"
            className="icon-btn"
            onClick={onRefresh}
            disabled={loading}
            aria-label="Refresh SENTRY control center"
          >
            <RefreshCw size={18} className={loading ? 'spin' : ''} />
          </button>
        </header>
      )}

      <main className="tab-scroll sentry-tab-scroll">
        {embedded && (
          <section className="card sentry-section-card">
            <div className="card-header-row">
              <span className="card-title">
                <Shield size={15} className="text-indigo" />
                <span>SENTRY Overwatch</span>
                <span
                  className={`sentry-status-chip ${
                    controlData?.available && (config.enabled ?? controlData?.enabled)
                      ? 'chip-active'
                      : 'chip-muted'
                  }`}
                >
                  {!controlData?.available
                    ? 'Offline'
                    : (config.enabled ?? controlData?.enabled)
                      ? 'Active'
                      : 'Paused'}
                </span>
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={onRefresh}
                disabled={loading}
                aria-label="Refresh SENTRY control center"
              >
                <RefreshCw size={13} className={loading ? 'spin' : ''} />
                <span>Refresh</span>
              </button>
            </div>
          </section>
        )}
        {actionError && (
          <div className="banner banner-error">
            <AlertCircle size={15} />
            <span>{actionError}</span>
          </div>
        )}

        {/* Live Metrics Strip */}
        <section className="sentry-strip">
          <div className="sentry-strip-tile">
            <span className="sentry-metric-label">Agents</span>
            <span className="sentry-metric-val">{activeAgentsCount}</span>
          </div>
          <div className="sentry-strip-tile">
            <span className="sentry-metric-label">Context</span>
            <span className="sentry-metric-val">{ctxVal}</span>
          </div>
          <div className="sentry-strip-tile">
            <span className="sentry-metric-label">Cost</span>
            <span className="sentry-metric-val">{costVal}</span>
          </div>
          <div className="sentry-strip-tile">
            <span className="sentry-metric-label">Cache Saved</span>
            <span className="sentry-metric-val">
              {cacheHits} ({savedTokens})
            </span>
          </div>
        </section>

        {/* Live Steering Panel */}
        <section className="card sentry-section-card">
          <div className="card-header-row">
            <span className="card-title">
              <Send size={15} className="text-cyan" />
              Live Steering
            </span>
            {steerList.length > 0 && (
              <span className="count-pill">{steerList.length}</span>
            )}
          </div>

          <form className="steer-form" onSubmit={handleSteerSubmit}>
            <div className="steer-targets-row">
              <select
                className="input input-sm steer-select"
                value={targetConvId}
                onChange={(e) => {
                  userSelectedConvRef.current = true;
                  setTargetConvId(e.target.value);
                }}
                aria-label="Target conversation"
              >
                <option value="">Active conversation</option>
                {convOptions.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>

              <input
                type="text"
                className="input input-sm steer-to-input"
                placeholder="To (optional agent)"
                value={steerTo}
                onChange={(e) => setSteerTo(e.target.value)}
              />
            </div>

            <div className="paste-row">
              <input
                type="text"
                className="input input-sm"
                placeholder="Send live steering note to agent..."
                value={steerText}
                onChange={(e) => setSteerText(e.target.value)}
              />
              <button
                type="submit"
                className="btn btn-primary btn-xs"
                disabled={sendingSteer || !steerText.trim()}
              >
                {sendingSteer ? (
                  <Loader2 size={14} className="spin" />
                ) : (
                  <Send size={14} />
                )}
                <span>Send Steer</span>
              </button>
            </div>
          </form>

          {steerList.length > 0 && (
            <div className="steer-pills">
              {steerList.slice(0, 8).map((item, idx) => {
                const text = typeof item === 'string' ? item : item?.text || item?.note || '';
                const delivered =
                  typeof item === 'object' &&
                  (item?.delivered === true || item?.status === 'delivered');
                return (
                  <div
                    key={item?.id || `steer-${idx}`}
                    className={`steer-pill ${delivered ? 'is-delivered' : 'is-queued'}`}
                  >
                    {delivered ? <CheckCircle2 size={12} /> : <Clock size={12} />}
                    <span className="truncate">{text}</span>
                    <span className="steer-pill-status">
                      {delivered ? 'delivered' : item?.status || 'queued'}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Guards & Rules Toggles */}
        <section className="card sentry-section-card">
          <div className="card-header-row">
            <span className="card-title">
              <Shield size={15} className="text-indigo" />
              Guards &amp; Rules
            </span>
          </div>

          <div className="toggle-grid">
            {TOGGLE_ITEMS.map(({ key, label, desc }) => {
              const on = Boolean(config[key]);
              const isBusy = busyKey === key;
              return (
                <button
                  key={key}
                  type="button"
                  role="switch"
                  aria-checked={on}
                  disabled={isBusy}
                  className={`toggle-tile ${on ? 'is-on' : ''}`}
                  onClick={() => handleToggle(key)}
                >
                  <div className="toggle-tile-text">
                    <span className="toggle-tile-label">{label}</span>
                    <span className="toggle-tile-desc">{desc}</span>
                  </div>
                  <span className={`mini-switch ${on ? 'is-on' : ''}`}>
                    <span className="mini-switch-thumb" />
                  </span>
                </button>
              );
            })}
          </div>
        </section>

        {/* Per-Prompt Budget Cap */}
        <section className="card sentry-section-card">
          <div className="card-header-row">
            <span className="card-title">
              <DollarSign size={15} className="text-cyan" />
              Per-Prompt Budget Cap
            </span>
            <span className="text-muted meta-sub-text">
              {config.budget > 0 ? `$${Number(config.budget).toFixed(2)} cap` : 'No cap'}
            </span>
          </div>

          <div className="budget-presets">
            {BUDGET_PRESETS.map((preset) => {
              const active =
                preset.value === null
                  ? !config.budget || Number(config.budget) <= 0
                  : Number(config.budget) === preset.value;
              return (
                <button
                  key={preset.label}
                  type="button"
                  disabled={busyKey === 'budget'}
                  className={`filter-pill ${active ? 'is-active' : ''}`}
                  onClick={() => handleBudgetSelect(preset.value)}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>

          <form className="paste-row" onSubmit={handleCustomBudgetSubmit}>
            <input
              type="number"
              min="0"
              step="0.25"
              className="input input-sm"
              placeholder="Custom $ amount (0 = Off)"
              value={customBudget}
              onChange={(e) => setCustomBudget(e.target.value)}
            />
            <button
              type="submit"
              className="btn btn-secondary btn-xs"
              disabled={busyKey === 'budget'}
            >
              Set Cap
            </button>
          </form>
        </section>

        {/* Running Subagents & Recent Chats */}
        <section className="card sentry-section-card">
          <div className="card-header-row">
            <span className="card-title">
              <Bot size={15} className="text-cyan" />
              Active Agents &amp; Recent Chats
            </span>
          </div>

          {activeAgentList.length > 0 && (
            <div className="sentry-sublist">
              {activeAgentList.map((agent, idx) => {
                const name =
                  typeof agent === 'string'
                    ? agent
                    : agent.name || agent.role || agent.type || agent.description || agent.id || `Agent ${idx + 1}`;
                const meta =
                  typeof agent === 'object'
                    ? [agent.model, agent.description && agent.description !== name ? agent.description : '', agent.status].filter(Boolean).join(' • ')
                    : 'Running';
                return (
                  <div key={agent?.id || `ag-${idx}`} className="agent-row">
                    <span className="pulse-dot" />
                    <div className="agent-row-text">
                      <span className="agent-row-name">{name}</span>
                      {meta && <span className="agent-row-meta">{meta}</span>}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {recentConversations.length === 0 ? (
            <div className="drawer-empty">No recent SENTRY conversations recorded.</div>
          ) : (
            <div className="sentry-sublist">
              {recentConversations.map((conv) => {
                const cid = conv.conversationId || conv.id;
                const convTitle = conv.title || conv.prompt || cid;
                const convStatus = conv.status || (conv.isWorking ? 'running' : 'idle');
                return (
                  <button
                    key={cid}
                    type="button"
                    className="recent-conv-btn"
                    onClick={() => onOpenChat?.(conv)}
                  >
                    <MessageSquare size={14} className="text-cyan" />
                    <div className="recent-conv-text">
                      <span className="truncate recent-conv-title">
                        {convTitle}
                      </span>
                      <span className="recent-conv-meta">
                        {[conv.source, conv.model, convStatus].filter(Boolean).join(' • ') || 'Open chat'}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* Semantic Cache */}
        <section className="card sentry-section-card">
          <div className="card-header-row">
            <span className="card-title">
              <Database size={15} className="text-indigo" />
              Semantic Cache
            </span>
            <span className="text-muted meta-sub-text">
              {semanticCache?.entriesCount ?? 0} entries
            </span>
          </div>

          <div className="paste-row">
            <div className="input-with-icon flex-1">
              <Search size={15} className="input-icon" />
              <input
                type="search"
                className="input input-sm"
                placeholder="Search cached takeaways..."
                value={cacheQuery}
                onChange={(e) => setCacheQuery(e.target.value)}
              />
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              disabled={cacheBusy}
              onClick={() => handleCache('search')}
            >
              Search
            </button>
          </div>

          <div className="cache-actions-row">
            <button
              type="button"
              className="btn btn-secondary btn-xs flex-1"
              disabled={cacheBusy}
              onClick={() => handleCache('seed')}
            >
              <Sparkles size={14} />
              <span>Seed from History</span>
            </button>
            <button
              type="button"
              className="btn btn-danger btn-xs"
              disabled={cacheBusy}
              onClick={() => handleCache('clear')}
            >
              <Trash2 size={14} />
              <span>Clear Cache</span>
            </button>
          </div>

          {cacheOutput && <pre className="tool-pre">{cacheOutput}</pre>}

          {Array.isArray(semanticCache?.entries) && semanticCache.entries.length > 0 && (
            <div className="cache-entries-list">
              {semanticCache.entries.slice(0, 5).map((entry, idx) => (
                <div key={entry.id || `ce-${idx}`} className="cache-entry-item">
                  <div className="cache-entry-title truncate">
                    {entry.prompt || entry.query || entry.key || `Entry #${idx + 1}`}
                  </div>
                  {(entry.answerSummary || entry.takeaway || entry.summary) && (
                    <div className="cache-entry-body">
                      {entry.answerSummary || entry.takeaway || entry.summary}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Reports & Recap */}
        <section className="card sentry-section-card">
          <div className="card-header-row">
            <span className="card-title">
              <FileText size={15} className="text-cyan" />
              Reports &amp; Recap
            </span>
          </div>

          <div className="report-buttons-row">
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              disabled={Boolean(reportLoading)}
              onClick={() => handleFetchRecap('today')}
            >
              {reportLoading === 'today' ? <Loader2 size={13} className="spin" /> : null}
              <span>Today Recap</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              disabled={Boolean(reportLoading)}
              onClick={() => handleFetchRecap('yesterday')}
            >
              {reportLoading === 'yesterday' ? <Loader2 size={13} className="spin" /> : null}
              <span>Yesterday Recap</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              disabled={Boolean(reportLoading)}
              onClick={handleFetchReport}
            >
              {reportLoading === 'report' ? <Loader2 size={13} className="spin" /> : null}
              <span>7-Day Report</span>
            </button>
          </div>

          {reportMarkdown && (
            <div className="report-markdown-box">
              {reportTitle && <div className="report-markdown-title">{reportTitle}</div>}
              <MarkdownView content={reportMarkdown} />
            </div>
          )}
        </section>

        {/* Alerts / Notices */}
        <section className="card sentry-section-card">
          <div className="card-header-row">
            <span className="card-title">
              <Bell size={15} className="text-amber" />
              Alerts &amp; Notices ({notices.length})
            </span>
            {notices.length > 0 && (
              <button
                type="button"
                className="btn-link"
                onClick={handleClearAlerts}
              >
                Clear Alerts
              </button>
            )}
          </div>

          {notices.length === 0 ? (
            <div className="drawer-empty">No active SENTRY alerts.</div>
          ) : (
            <div className="notices-list">
              {notices.map((notice, idx) => {
                const msg =
                  typeof notice === 'string'
                    ? notice
                    : notice.message || notice.text || notice.title || JSON.stringify(notice);
                const level = typeof notice === 'object' ? notice.level || notice.tone : 'warn';
                const bannerCls =
                  level === 'error'
                    ? 'banner-error'
                    : level === 'info'
                      ? 'banner-info'
                      : 'banner-warn';
                return (
                  <div key={notice?.id || `notice-${idx}`} className={`banner ${bannerCls}`}>
                    <AlertCircle size={15} />
                    <span>{msg}</span>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
