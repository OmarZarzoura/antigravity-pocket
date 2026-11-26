import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  Calendar,
  Check,
  CheckCircle2,
  Clock,
  Loader2,
  Lock,
  Menu,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Send,
  Shield,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import SentryControlTab from './SentryControlTab.jsx';

const INTERVAL_OPTIONS = [
  { value: 15, label: 'Every 15m' },
  { value: 30, label: 'Every 30m' },
  { value: 60, label: 'Every 1h' },
  { value: 360, label: 'Every 6h' },
  { value: 1440, label: 'Daily (24h)' },
];

function formatTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return String(iso);
  }
}

function normalizeAccounts(socialData) {
  if (!socialData) return [];
  if (Array.isArray(socialData.accounts)) return socialData.accounts;
  if (socialData.accounts && typeof socialData.accounts === 'object') {
    return Object.entries(socialData.accounts).map(([key, val]) => ({
      id: val?.id || key,
      platform: val?.platform || key,
      ...val,
    }));
  }
  return [];
}

/**
 * Hub Master Control tab: SENTRY Overwatch, Social Hub (read-only safe),
 * Automated Schedules, and Approvals + Notifications Alerts.
 */
export default function HubTab({
  api,
  workspaces = [],
  selectedWorkspace = '',
  sentryControlData,
  loadingSentry = false,
  onRefreshSentry,
  onUpdateSentryConfig,
  onSendSentrySteer,
  onClearSentryNotices,
  onCacheAction,
  onLoadSentryReport,
  onLoadSentryRecap,
  onOpenChat,
  onOpenMenu,
  approvals = [],
  notifications = [],
  onDecideApproval,
  onMarkNotificationsRead,
  onRefreshHub,
}) {
  const [subTab, setSubTab] = useState('sentry');
  const [errorMsg, setErrorMsg] = useState('');
  const [statusMsg, setStatusMsg] = useState('');

  // Social state
  const [socialLoading, setSocialLoading] = useState(false);
  const [socialData, setSocialData] = useState(null);
  const [queuingAccountId, setQueuingAccountId] = useState('');

  // Schedules state
  const [schedulesLoading, setSchedulesLoading] = useState(false);
  const [schedules, setSchedules] = useState([]);
  const [scheduleBusyId, setScheduleBusyId] = useState('');
  const [showNewSchedule, setShowNewSchedule] = useState(false);
  const [newName, setNewName] = useState('');
  const [newPrompt, setNewPrompt] = useState('');
  const [newWorkspace, setNewWorkspace] = useState(selectedWorkspace || '');
  const [newInterval, setNewInterval] = useState(60);
  const [creatingSchedule, setCreatingSchedule] = useState(false);

  // Alerts state
  const [approvalBusyId, setApprovalBusyId] = useState('');
  const [testingPush, setTestingPush] = useState(false);

  useEffect(() => {
    if (!newWorkspace && selectedWorkspace) {
      setNewWorkspace(selectedWorkspace);
    }
  }, [selectedWorkspace, newWorkspace]);

  const loadSocial = useCallback(async () => {
    if (!api?.hubSocial) return;
    setSocialLoading(true);
    setErrorMsg('');
    try {
      const data = await api.hubSocial();
      setSocialData(data || null);
    } catch (err) {
      setErrorMsg(err?.message || 'Failed to load Social Hub status.');
    } finally {
      setSocialLoading(false);
    }
  }, [api]);

  const loadSchedules = useCallback(async () => {
    if (!api?.hubListSchedules) return;
    setSchedulesLoading(true);
    setErrorMsg('');
    try {
      const data = await api.hubListSchedules();
      const list = Array.isArray(data)
        ? data
        : Array.isArray(data?.schedules)
          ? data.schedules
          : [];
      setSchedules(list);
    } catch (err) {
      setErrorMsg(err?.message || 'Failed to load schedules.');
    } finally {
      setSchedulesLoading(false);
    }
  }, [api]);

  useEffect(() => {
    if (subTab === 'social') {
      loadSocial();
    } else if (subTab === 'schedules') {
      loadSchedules();
    } else if (subTab === 'alerts') {
      onRefreshHub?.();
    }
  }, [subTab, loadSocial, loadSchedules, onRefreshHub]);

  async function handleQueueSync(account) {
    if (!api?.hubSocialQueue || queuingAccountId) return;
    const accountId = account?.id || account?.accountId || account?.platform;
    const label = `Audience Sync (${account?.platform || account?.handle || accountId})`;
    setQueuingAccountId(accountId);
    setErrorMsg('');
    setStatusMsg('');
    try {
      await api.hubSocialQueue({
        accountId,
        action: 'sync_audience',
        label,
      });
      setStatusMsg(`Queued read-only sync for ${account?.platform || accountId}.`);
      await loadSocial();
    } catch (err) {
      setErrorMsg(err?.message || 'Failed to queue audience sync.');
    } finally {
      setQueuingAccountId('');
    }
  }

  async function handleToggleSchedule(job) {
    if (!api?.hubUpdateSchedule || scheduleBusyId) return;
    const id = job.id;
    setScheduleBusyId(id);
    setErrorMsg('');
    try {
      await api.hubUpdateSchedule(id, { enabled: !job.enabled });
      await loadSchedules();
    } catch (err) {
      setErrorMsg(err?.message || 'Failed to update schedule.');
    } finally {
      setScheduleBusyId('');
    }
  }

  async function handleRunSchedule(job) {
    if (!api?.hubRunSchedule || scheduleBusyId) return;
    const id = job.id;
    setScheduleBusyId(id);
    setErrorMsg('');
    setStatusMsg('');
    try {
      await api.hubRunSchedule(id);
      setStatusMsg(`Triggered "${job.name || id}" now.`);
      await loadSchedules();
    } catch (err) {
      setErrorMsg(err?.message || 'Failed to run schedule.');
    } finally {
      setScheduleBusyId('');
    }
  }

  async function handleDeleteSchedule(job) {
    if (!api?.hubDeleteSchedule || scheduleBusyId) return;
    const id = job.id;
    setScheduleBusyId(id);
    setErrorMsg('');
    try {
      await api.hubDeleteSchedule(id);
      setSchedules((prev) => prev.filter((item) => item.id !== id));
    } catch (err) {
      setErrorMsg(err?.message || 'Failed to delete schedule.');
    } finally {
      setScheduleBusyId('');
    }
  }

  async function handleCreateSchedule(e) {
    e.preventDefault();
    if (!api?.hubCreateSchedule || creatingSchedule) return;
    if (!newName.trim() || !newPrompt.trim()) {
      setErrorMsg('Schedule name and prompt are required.');
      return;
    }
    setCreatingSchedule(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      await api.hubCreateSchedule({
        name: newName.trim(),
        prompt: newPrompt.trim(),
        workspacePath: newWorkspace || selectedWorkspace || '',
        intervalMinutes: Number(newInterval) || 60,
      });
      setNewName('');
      setNewPrompt('');
      setShowNewSchedule(false);
      setStatusMsg('Schedule created.');
      await loadSchedules();
    } catch (err) {
      setErrorMsg(err?.message || 'Failed to create schedule.');
    } finally {
      setCreatingSchedule(false);
    }
  }

  async function handleApprovalDecision(approvalId, decision) {
    if (!onDecideApproval || approvalBusyId) return;
    setApprovalBusyId(approvalId);
    setErrorMsg('');
    try {
      await onDecideApproval(approvalId, decision);
    } catch (err) {
      setErrorMsg(err?.message || 'Failed to submit approval decision.');
    } finally {
      setApprovalBusyId('');
    }
  }

  async function handleTestNotification() {
    if (!api?.testNotification || testingPush) return;
    setTestingPush(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      await api.testNotification();
      setStatusMsg('Test notification dispatched.');
      onRefreshHub?.();
    } catch (err) {
      setErrorMsg(err?.message || 'Failed to send test notification.');
    } finally {
      setTestingPush(false);
    }
  }

  const pendingApprovals = useMemo(
    () =>
      Array.isArray(approvals)
        ? approvals.filter((a) => !a?.status || a.status === 'pending')
        : [],
    [approvals],
  );
  const unreadNotifsCount = useMemo(
    () => (Array.isArray(notifications) ? notifications.filter((n) => !n?.read).length : 0),
    [notifications],
  );
  const alertsBadgeCount = pendingApprovals.length + unreadNotifsCount;

  const socialAccounts = useMemo(() => normalizeAccounts(socialData), [socialData]);
  const socialActivity = useMemo(
    () =>
      Array.isArray(socialData?.activities)
        ? socialData.activities
        : Array.isArray(socialData?.activity)
          ? socialData.activity
          : Array.isArray(socialData?.feed)
            ? socialData.feed
            : [],
    [socialData],
  );

  const safetyLocks = socialData?.safetyLocks || socialData?.locks || {};
  const noPostLock = Boolean(
    safetyLocks.noPostLock ?? socialData?.noPostLock ?? true,
  );
  const silentEdits = Boolean(
    safetyLocks.silentEdits ?? socialData?.silentEdits ?? true,
  );
  const backupsCount =
    typeof socialData?.backupsCount === 'number'
      ? socialData.backupsCount
      : Array.isArray(socialData?.backups)
        ? socialData.backups.length
        : socialData?.backups && typeof socialData.backups === 'object'
          ? Object.values(socialData.backups).reduce(
              (sum, v) => sum + (Array.isArray(v) ? v.length : typeof v === 'number' ? v : 1),
              0,
            )
          : 0;

  function handleHeaderRefresh() {
    if (subTab === 'sentry') onRefreshSentry?.();
    else if (subTab === 'social') loadSocial();
    else if (subTab === 'schedules') loadSchedules();
    else onRefreshHub?.();
  }

  const isRefreshing =
    (subTab === 'sentry' && loadingSentry) ||
    (subTab === 'social' && socialLoading) ||
    (subTab === 'schedules' && schedulesLoading);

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
            <Shield size={16} className="text-indigo" />
            <h1 className="top-bar-title">Command Hub</h1>
          </div>
          <div className="top-bar-meta">
            <span className="text-muted meta-sub-text">
              SENTRY, Social, Schedules &amp; Alerts
            </span>
          </div>
        </div>

        <button
          type="button"
          className="icon-btn"
          onClick={handleHeaderRefresh}
          disabled={isRefreshing}
          aria-label="Refresh hub"
        >
          <RefreshCw size={18} className={isRefreshing ? 'spin' : ''} />
        </button>
      </header>

      <nav className="mc-subtabs" aria-label="Hub sections">
        <button
          type="button"
          className={`filter-pill mc-subtab-btn ${subTab === 'sentry' ? 'is-active' : ''}`}
          onClick={() => setSubTab('sentry')}
        >
          <Shield size={14} />
          <span>SENTRY</span>
        </button>
        <button
          type="button"
          className={`filter-pill mc-subtab-btn ${subTab === 'social' ? 'is-active' : ''}`}
          onClick={() => setSubTab('social')}
        >
          <Users size={14} />
          <span>Social</span>
        </button>
        <button
          type="button"
          className={`filter-pill mc-subtab-btn ${subTab === 'schedules' ? 'is-active' : ''}`}
          onClick={() => setSubTab('schedules')}
        >
          <Calendar size={14} />
          <span>Schedules</span>
        </button>
        <button
          type="button"
          className={`filter-pill mc-subtab-btn ${subTab === 'alerts' ? 'is-active' : ''}`}
          onClick={() => setSubTab('alerts')}
        >
          <Bell size={14} />
          <span>Alerts</span>
          {alertsBadgeCount > 0 && <span className="count-pill">{alertsBadgeCount}</span>}
        </button>
      </nav>

      {subTab === 'sentry' ? (
        <div className="mc-embedded-sentry">
          <SentryControlTab
            embedded={true}
            controlData={sentryControlData}
            loading={loadingSentry}
            onRefresh={onRefreshSentry}
            onUpdateConfig={onUpdateSentryConfig}
            onSendSteer={onSendSentrySteer}
            onClearNotices={onClearSentryNotices}
            onCacheAction={onCacheAction}
            onLoadReport={onLoadSentryReport}
            onLoadRecap={onLoadSentryRecap}
            onOpenChat={onOpenChat}
            onOpenMenu={onOpenMenu}
          />
        </div>
      ) : (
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

          {/* SOCIAL SUB-TAB */}
          {subTab === 'social' && (
            <div className="mc-stack">
              <section className="card sentry-section-card mc-card">
                <div className="card-header-row">
                  <span className="card-title">
                    <Lock size={15} className="text-cyan" />
                    Safety Locks &amp; Backups
                  </span>
                  <span className="sentry-status-chip chip-muted">{backupsCount} backups</span>
                </div>
                <div className="mc-badge-row">
                  <span
                    className={`sentry-status-chip ${noPostLock ? 'chip-active' : 'chip-muted'}`}
                  >
                    noPostLock: {noPostLock ? 'ON' : 'OFF'}
                  </span>
                  <span
                    className={`sentry-status-chip ${silentEdits ? 'chip-active' : 'chip-muted'}`}
                  >
                    silentEdits: {silentEdits ? 'ON' : 'OFF'}
                  </span>
                </div>
              </section>

              {socialLoading && socialAccounts.length === 0 ? (
                <div className="card mc-loading-row">
                  <Loader2 size={16} className="spin" />
                  <span>Loading Social Hub...</span>
                </div>
              ) : socialAccounts.length === 0 ? (
                <div className="card drawer-empty">
                  No connected social accounts found.
                </div>
              ) : (
                socialAccounts.map((acc) => {
                  const accId = acc.id || acc.accountId || acc.platform;
                  const diffCounts =
                    socialData?.diffsSummary?.[accId]?.counts ||
                    socialData?.diffsSummary?.[acc.platform]?.counts ||
                    {};
                  const followers = Number(
                    acc.metrics?.followers ?? acc.followers ?? acc.followerCount ?? 0,
                  );
                  const following = Number(
                    acc.metrics?.following ?? acc.following ?? acc.followingCount ?? 0,
                  );
                  const gained = Number(
                    diffCounts.gained ?? diffCounts.newFollowers ?? acc.gained ?? 0,
                  );
                  const lost = Number(
                    diffCounts.lost ?? diffCounts.unfollowers ?? acc.lost ?? 0,
                  );
                  const notBack = Number(
                    diffCounts.notFollowingBack ??
                      diffCounts.nonMutuals ??
                      acc.notFollowingBack ??
                      0,
                  );
                  return (
                    <section key={accId} className="card sentry-section-card mc-card">
                      <div className="card-header-row">
                        <span className="card-title">
                          <Users size={15} className="text-indigo" />
                          <span className="mc-capitalize">{acc.platform || accId}</span>
                          {acc.handle && (
                            <span className="text-muted meta-sub-text">@{acc.handle}</span>
                          )}
                        </span>
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs"
                          disabled={queuingAccountId === accId}
                          onClick={() => handleQueueSync(acc)}
                        >
                          {queuingAccountId === accId ? (
                            <Loader2 size={12} className="spin" />
                          ) : (
                            <RefreshCw size={12} />
                          )}
                          <span>Queue Audience Sync</span>
                        </button>
                      </div>

                      <div className="sentry-strip mc-social-metrics">
                        <div className="sentry-strip-tile">
                          <span className="sentry-metric-label">Followers</span>
                          <span className="sentry-metric-val">{followers}</span>
                        </div>
                        <div className="sentry-strip-tile">
                          <span className="sentry-metric-label">Following</span>
                          <span className="sentry-metric-val">{following}</span>
                        </div>
                        <div className="sentry-strip-tile">
                          <span className="sentry-metric-label">Gained / Lost</span>
                          <span className="sentry-metric-val">
                            +{gained} / -{lost}
                          </span>
                        </div>
                        <div className="sentry-strip-tile">
                          <span className="sentry-metric-label">Not Back</span>
                          <span className="sentry-metric-val">{notBack}</span>
                        </div>
                      </div>
                    </section>
                  );
                })
              )}

              <section className="card sentry-section-card mc-card">
                <div className="card-header-row">
                  <span className="card-title">
                    <Clock size={15} className="text-cyan" />
                    Latest Activity Feed
                  </span>
                </div>
                {socialActivity.length === 0 ? (
                  <div className="drawer-empty">No recent social activity recorded.</div>
                ) : (
                  <div className="mc-list-gap">
                    {socialActivity.slice(0, 12).map((item, idx) => (
                      <div key={item?.id || `soc-act-${idx}`} className="mc-feed-item">
                        <div className="mc-feed-title">
                          {typeof item === 'string'
                            ? item
                            : item?.title || item?.label || item?.action || item?.message || 'Activity'}
                        </div>
                        {item?.detail && (
                          <div className="text-muted meta-sub-text">{item.detail}</div>
                        )}
                        {(item?.platform || item?.at || item?.timestamp || item?.createdAt) && (
                          <div className="text-muted meta-sub-text">
                            {[
                              item.platform,
                              formatTime(item.at || item.timestamp || item.createdAt),
                            ]
                              .filter(Boolean)
                              .join(' • ')}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          )}

          {/* SCHEDULES SUB-TAB */}
          {subTab === 'schedules' && (
            <div className="mc-stack">
              <div className="mc-row-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-xs"
                  onClick={() => setShowNewSchedule((v) => !v)}
                >
                  <Plus size={14} />
                  <span>{showNewSchedule ? 'Close Form' : '+ New Schedule'}</span>
                </button>
              </div>

              {showNewSchedule && (
                <form className="card sentry-section-card mc-card mc-stack" onSubmit={handleCreateSchedule}>
                  <div className="card-header-row">
                    <span className="card-title">New Recurring Prompt Job</span>
                  </div>
                  <input
                    type="text"
                    className="input input-sm"
                    placeholder="Schedule name (e.g. Daily Repo Check)"
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    required
                  />
                  <textarea
                    className="input mc-textarea"
                    rows={3}
                    placeholder="Prompt to execute automatically..."
                    value={newPrompt}
                    onChange={(e) => setNewPrompt(e.target.value)}
                    required
                  />
                  <div className="mc-form-grid">
                    <select
                      className="input input-sm"
                      value={newWorkspace}
                      onChange={(e) => setNewWorkspace(e.target.value)}
                      aria-label="Schedule workspace"
                    >
                      <option value="">Default workspace</option>
                      {workspaces.map((ws) => {
                        const path = typeof ws === 'string' ? ws : ws.path;
                        const name = typeof ws === 'string' ? ws : ws.name || ws.path;
                        return (
                          <option key={path} value={path}>
                            {name}
                          </option>
                        );
                      })}
                    </select>
                    <select
                      className="input input-sm"
                      value={newInterval}
                      onChange={(e) => setNewInterval(Number(e.target.value))}
                      aria-label="Interval minutes"
                    >
                      {INTERVAL_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <button
                    type="submit"
                    className="btn btn-primary btn-xs"
                    disabled={creatingSchedule}
                  >
                    {creatingSchedule ? (
                      <Loader2 size={13} className="spin" />
                    ) : (
                      <Check size={13} />
                    )}
                    <span>Create Schedule</span>
                  </button>
                </form>
              )}

              {schedulesLoading && schedules.length === 0 ? (
                <div className="card mc-loading-row">
                  <Loader2 size={16} className="spin" />
                  <span>Loading schedules...</span>
                </div>
              ) : schedules.length === 0 ? (
                <div className="card drawer-empty">
                  No automated schedules configured yet.
                </div>
              ) : (
                schedules.map((job) => {
                  const busy = scheduleBusyId === job.id;
                  return (
                    <section key={job.id} className="card sentry-section-card mc-card">
                      <div className="card-header-row">
                        <span className="card-title truncate">
                          <Calendar size={14} className="text-cyan" />
                          {job.name || 'Unnamed job'}
                        </span>
                        <span
                          className={`sentry-status-chip ${
                            job.enabled ? 'chip-active' : 'chip-muted'
                          }`}
                        >
                          {job.enabled ? 'ON' : 'OFF'}
                        </span>
                      </div>

                      <div className="mc-schedule-prompt">{job.prompt}</div>

                      <div className="text-muted meta-sub-text">
                        {[
                          `Every ${job.intervalMinutes || 60}m`,
                          job.workspacePath ? job.workspacePath.split(/[\\/]/).pop() : '',
                          job.lastRunAt ? `Last: ${formatTime(job.lastRunAt)}` : '',
                        ]
                          .filter(Boolean)
                          .join(' • ')}
                      </div>

                      <div className="mc-row-actions">
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs"
                          disabled={busy}
                          onClick={() => handleToggleSchedule(job)}
                        >
                          {job.enabled ? <Pause size={12} /> : <Play size={12} />}
                          <span>{job.enabled ? 'Pause' : 'Enable'}</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary btn-xs"
                          disabled={busy}
                          onClick={() => handleRunSchedule(job)}
                        >
                          <Play size={12} />
                          <span>Run Now</span>
                        </button>
                        <button
                          type="button"
                          className="icon-btn icon-btn-sm icon-btn-danger"
                          disabled={busy}
                          onClick={() => handleDeleteSchedule(job)}
                          aria-label={`Delete ${job.name}`}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </section>
                  );
                })
              )}
            </div>
          )}

          {/* ALERTS SUB-TAB */}
          {subTab === 'alerts' && (
            <div className="mc-stack">
              <section className="card sentry-section-card mc-card">
                <div className="card-header-row">
                  <span className="card-title">
                    <Shield size={15} className="text-amber" />
                    Pending Approvals ({pendingApprovals.length})
                  </span>
                </div>

                {pendingApprovals.length === 0 ? (
                  <div className="drawer-empty">No pending approvals.</div>
                ) : (
                  <div className="mc-list-gap">
                    {pendingApprovals.map((item) => {
                      const id = item.id || item.approvalId;
                      const busy = approvalBusyId === id;
                      return (
                        <div key={id} className="mc-approval-card">
                          <div className="mc-feed-title">
                            {item.title || item.tool || item.action || 'Action Approval Required'}
                          </div>
                          {(item.detail || item.description) && (
                            <div className="text-muted meta-sub-text">
                              {item.detail || item.description}
                            </div>
                          )}
                          {item.command && <pre className="tool-pre">{item.command}</pre>}
                          <div className="mc-row-actions">
                            <button
                              type="button"
                              className="btn btn-primary btn-xs"
                              disabled={busy}
                              onClick={() => handleApprovalDecision(id, 'approve')}
                            >
                              <Check size={12} />
                              <span>Approve</span>
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary btn-xs"
                              disabled={busy}
                              onClick={() => handleApprovalDecision(id, 'allow_session')}
                            >
                              <CheckCircle2 size={12} />
                              <span>Allow Session</span>
                            </button>
                            <button
                              type="button"
                              className="btn btn-danger btn-xs"
                              disabled={busy}
                              onClick={() => handleApprovalDecision(id, 'deny')}
                            >
                              <X size={12} />
                              <span>Deny</span>
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              <section className="card sentry-section-card mc-card">
                <div className="card-header-row">
                  <span className="card-title">
                    <Bell size={15} className="text-cyan" />
                    Notifications ({notifications.length})
                  </span>
                  <div className="mc-row-actions">
                    {notifications.length > 0 && (
                      <button
                        type="button"
                        className="btn-link"
                        onClick={() => onMarkNotificationsRead?.()}
                      >
                        Mark all read
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      disabled={testingPush}
                      onClick={handleTestNotification}
                    >
                      {testingPush ? (
                        <Loader2 size={12} className="spin" />
                      ) : (
                        <Send size={12} />
                      )}
                      <span>Send Test Notification</span>
                    </button>
                  </div>
                </div>

                {notifications.length === 0 ? (
                  <div className="drawer-empty">No recent notifications.</div>
                ) : (
                  <div className="mc-list-gap">
                    {notifications.map((notif, idx) => (
                      <div
                        key={notif.id || `notif-${idx}`}
                        className={`mc-feed-item ${notif.read ? 'is-read' : 'is-unread'}`}
                      >
                        <div className="mc-feed-title">
                          {notif.title || notif.message || notif.body || 'Notification'}
                        </div>
                        {notif.title && (notif.body || notif.message) && (
                          <div className="text-muted meta-sub-text">
                            {notif.body || notif.message}
                          </div>
                        )}
                        {(notif.createdAt || notif.timestamp) && (
                          <div className="text-muted meta-sub-text">
                            {formatTime(notif.createdAt || notif.timestamp)}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          )}
        </main>
      )}
    </div>
  );
}
