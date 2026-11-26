import crypto from 'node:crypto';
import path, { join } from 'node:path';
import { readJsonSafe, resolveDataDir, writeJsonAtomic } from './config.mjs';

export const MAX_EVENTS_PER_SESSION = 1000;

function compactRunDeltas(events, runId) {
  if (!Array.isArray(events) || !runId) return events || [];
  return events.filter((e) => !(e && e.kind === 'text_delta' && e.runId === runId));
}

export function createSessionStore(overrideDir) {
  const dataDir = resolveDataDir(overrideDir);
  const sessionsPath = join(dataDir, 'sessions.json');
  const activeRuns = new Map();

  function loadStore() {
    const raw = readJsonSafe(sessionsPath, null);
    if (!raw || typeof raw !== 'object' || !raw.sessions || typeof raw.sessions !== 'object') {
      const empty = { sessions: {} };
      writeJsonAtomic(sessionsPath, empty);
      return empty;
    }

    // Any session left marked 'running' from an unclean shutdown has no active process anymore.
    // Also prune stale text_delta events for completed runs and backfill missing event IDs.
    let changed = false;
    for (const entry of Object.values(raw.sessions)) {
      if (entry?.summary?.status === 'running') {
        entry.summary.status = 'idle';
        entry.summary.updatedAt = new Date().toISOString();
        changed = true;
      }
      if (Array.isArray(entry?.events) && entry.events.length > 0) {
        const completedRunIds = new Set(
          entry.events
            .filter((e) => e && e.kind === 'assistant_message' && e.runId)
            .map((e) => e.runId),
        );
        if (completedRunIds.size > 0) {
          const filtered = entry.events.filter(
            (e) => !(e && e.kind === 'text_delta' && e.runId && completedRunIds.has(e.runId)),
          );
          if (filtered.length !== entry.events.length) {
            entry.events = filtered;
            changed = true;
          }
        }
        for (let idx = 0; idx < entry.events.length; idx += 1) {
          const ev = entry.events[idx];
          if (ev && typeof ev === 'object' && !ev.id) {
            ev.id = `evt-legacy-${idx}`;
            changed = true;
          }
        }
      }
    }
    if (changed) {
      writeJsonAtomic(sessionsPath, raw);
    }
    return raw;
  }

  const store = loadStore();

  function persist() {
    writeJsonAtomic(sessionsPath, store);
  }

  function toSummary(summary) {
    return {
      id: summary.id,
      title: summary.title,
      workspacePath: summary.workspacePath,
      agyConversationId: summary.agyConversationId ?? null,
      sourceConversationId: summary.sourceConversationId ?? null,
      model: summary.model ?? null,
      status: summary.status,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
      messageCount: summary.messageCount ?? 0,
      ...(summary.attached ? { attached: true } : {}),
    };
  }

  function list() {
    return Object.values(store.sessions)
      .map((entry) => toSummary(entry.summary))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  function get(id) {
    const entry = store.sessions[id];
    if (!entry) return null;
    return {
      session: toSummary(entry.summary),
      events: entry.events.slice(),
    };
  }

  function getSummary(id) {
    const entry = store.sessions[id];
    return entry ? toSummary(entry.summary) : null;
  }

  function findByConversationId(convId) {
    if (typeof convId !== 'string' || !convId.trim()) return null;
    const target = convId.trim();
    const matches = Object.values(store.sessions)
      .filter(
        (entry) =>
          entry?.summary?.agyConversationId === target ||
          entry?.summary?.sourceConversationId === target,
      )
      .map((entry) => toSummary(entry.summary))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return matches[0] || null;
  }

  function create({
    workspacePath,
    title,
    model = null,
    agyConversationId = null,
    sourceConversationId = null,
    attached = false,
  }) {
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    const cleanTitle =
      typeof title === 'string' && title.trim()
        ? title.trim().slice(0, 120)
        : path.basename(workspacePath) || 'New Session';
    const cleanConvId =
      typeof agyConversationId === 'string' && agyConversationId.trim()
        ? agyConversationId.trim()
        : null;
    const cleanSourceConvId =
      typeof sourceConversationId === 'string' && sourceConversationId.trim()
        ? sourceConversationId.trim()
        : null;
    const summary = {
      id,
      title: cleanTitle,
      workspacePath,
      agyConversationId: cleanConvId,
      sourceConversationId: cleanSourceConvId,
      model: typeof model === 'string' && model.trim() ? model.trim() : null,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
      ...(attached ? { attached: true } : {}),
    };
    store.sessions[id] = { summary, events: [] };
    persist();
    return toSummary(summary);
  }

  function update(id, patch) {
    const entry = store.sessions[id];
    if (!entry) return null;
    const allowedFields = [
      'title',
      'agyConversationId',
      'sourceConversationId',
      'model',
      'status',
      'messageCount',
    ];
    for (const key of allowedFields) {
      if (patch[key] !== undefined) {
        entry.summary[key] = patch[key];
      }
    }
    entry.summary.updatedAt = new Date().toISOString();
    persist();
    return toSummary(entry.summary);
  }

  function appendEvent(id, event, { persistNow = true } = {}) {
    const entry = store.sessions[id];
    if (!entry) return null;

    const normalized = {
      ...event,
      id: event.id || `evt-${crypto.randomUUID().slice(0, 12)}`,
      ts: event.ts || new Date().toISOString(),
    };
    if (normalized.kind === 'assistant_message' && normalized.runId) {
      entry.events = compactRunDeltas(entry.events, normalized.runId);
    }
    entry.events.push(normalized);
    if (entry.events.length > MAX_EVENTS_PER_SESSION) {
      entry.events.splice(0, entry.events.length - MAX_EVENTS_PER_SESSION);
    }

    if (normalized.kind === 'user_message' || normalized.kind === 'assistant_message') {
      entry.summary.messageCount = (entry.summary.messageCount || 0) + 1;
    }
    if (normalized.agyConversationId && !entry.summary.agyConversationId) {
      entry.summary.agyConversationId = normalized.agyConversationId;
    }
    entry.summary.updatedAt = new Date().toISOString();

    if (persistNow) {
      persist();
    }
    return normalized;
  }

  function flush() {
    persist();
  }

  function isRunning(id) {
    return activeRuns.has(id);
  }

  function getActiveRunCount() {
    return activeRuns.size;
  }

  function setActiveRun(id, runHandle) {
    activeRuns.set(id, runHandle);
  }

  function getActiveRun(id) {
    return activeRuns.get(id) || null;
  }

  function clearActiveRun(id, runId) {
    const current = activeRuns.get(id);
    if (current && (!runId || current.runId === runId)) {
      activeRuns.delete(id);
    }
  }

  async function abortRun(id) {
    const handle = activeRuns.get(id);
    if (handle) {
      activeRuns.delete(id);
      try {
        await handle.abort();
      } catch {
        // Ignore abort errors after cleanup.
      }
    }
    const entry = store.sessions[id];
    if (!entry) return null;
    entry.summary.status = 'aborted';
    entry.summary.updatedAt = new Date().toISOString();
    persist();
    return toSummary(entry.summary);
  }

  async function abortAllRuns() {
    const ids = Array.from(activeRuns.keys());
    await Promise.all(ids.map((id) => abortRun(id)));
  }

  async function remove(id) {
    if (!store.sessions[id]) return false;
    if (activeRuns.has(id)) {
      await abortRun(id);
    }
    delete store.sessions[id];
    persist();
    return true;
  }

  return {
    sessionsPath,
    list,
    get,
    getSummary,
    findByConversationId,
    create,
    update,
    appendEvent,
    flush,
    isRunning,
    getActiveRunCount,
    setActiveRun,
    getActiveRun,
    clearActiveRun,
    abortRun,
    abortAllRuns,
    delete: remove,
  };
}
