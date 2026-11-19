import crypto from 'node:crypto';
import { join } from 'node:path';
import { readJsonSafe, resolveDataDir, writeJsonAtomic } from './config.mjs';

const MAX_APPROVALS = 200;
const VALID_DECISIONS = new Set(['approve', 'deny', 'allow_session']);

function makeHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

export function createApprovalQueue({ dataDir, onUpdate, onNotify } = {}) {
  const effectiveDataDir = resolveDataDir(dataDir);
  const approvalsPath = join(effectiveDataDir, 'approvals.json');

  function loadApprovals() {
    const raw = readJsonSafe(approvalsPath, null);
    if (!Array.isArray(raw)) {
      writeJsonAtomic(approvalsPath, []);
      return [];
    }
    return raw.slice(0, MAX_APPROVALS);
  }

  let items = loadApprovals();

  function persist() {
    writeJsonAtomic(approvalsPath, items);
  }

  function list({ status } = {}) {
    if (status) {
      return items.filter((item) => item.status === status).map((item) => ({ ...item }));
    }
    return items.map((item) => ({ ...item }));
  }

  function requestApproval({
    sessionId = null,
    kind = 'command',
    title,
    detail = '',
    command = null,
    workspacePath = null,
    meta = null,
  } = {}) {
    const item = {
      id: `appr-${crypto.randomUUID().slice(0, 12)}`,
      sessionId: sessionId ? String(sessionId) : null,
      kind: String(kind || 'command'),
      title: String(title || command || 'Approval Required'),
      detail: String(detail ?? ''),
      command: command ? String(command) : null,
      workspacePath: workspacePath ? String(workspacePath) : null,
      meta: meta ?? null,
      status: 'pending',
      decision: null,
      decidedBy: null,
      createdAt: new Date().toISOString(),
      resolvedAt: null,
    };

    items.unshift(item);
    if (items.length > MAX_APPROVALS) {
      items.length = MAX_APPROVALS;
    }
    persist();

    try {
      onUpdate?.({ action: 'created', item: { ...item } });
    } catch {
      // Ignore listener errors.
    }
    try {
      onNotify?.({ ...item });
    } catch {
      // Ignore notify errors.
    }

    return { ...item };
  }

  function decide(id, { decision, decidedBy = 'mobile' } = {}) {
    if (!VALID_DECISIONS.has(decision)) {
      throw makeHttpError(400, `Invalid decision '${String(decision)}'. Expected approve, deny, or allow_session.`);
    }
    const target = items.find((item) => item.id === id);
    if (!target) {
      throw makeHttpError(404, `Approval '${String(id)}' not found`);
    }
    if (target.status !== 'pending') {
      throw makeHttpError(400, `Approval '${String(id)}' is already ${target.status}`);
    }

    target.status = decision === 'deny' ? 'denied' : 'approved';
    target.decision = decision;
    target.decidedBy = decidedBy ? String(decidedBy) : 'mobile';
    target.resolvedAt = new Date().toISOString();
    persist();

    try {
      onUpdate?.({ action: 'resolved', item: { ...target } });
    } catch {
      // Ignore listener errors.
    }

    return { ...target };
  }

  function clearResolved() {
    const before = items.length;
    items = items.filter((item) => item.status === 'pending');
    const cleared = before - items.length;
    if (cleared > 0) {
      persist();
      try {
        onUpdate?.({ action: 'cleared', cleared });
      } catch {
        // Ignore listener errors.
      }
    }
    return { cleared, remaining: items.length };
  }

  return {
    list,
    requestApproval,
    decide,
    clearResolved,
  };
}
