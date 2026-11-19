import crypto from 'node:crypto';
import { join } from 'node:path';
import { isMockMode, readJsonSafe, resolveDataDir, writeJsonAtomic } from './config.mjs';

const MIN_INTERVAL_MINUTES = 5;
const MAX_INTERVAL_MINUTES = 10080;
const TICK_INTERVAL_MS = 30_000;

function makeHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function validateIntervalMinutes(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < MIN_INTERVAL_MINUTES || n > MAX_INTERVAL_MINUTES) {
    throw makeHttpError(
      400,
      `intervalMinutes must be between ${MIN_INTERVAL_MINUTES} and ${MAX_INTERVAL_MINUTES}`,
    );
  }
  return Math.round(n);
}

function extractSummary(result) {
  if (typeof result === 'string' && result.trim()) {
    return result.trim().slice(0, 500);
  }
  if (result && typeof result === 'object') {
    const candidate = result.summary || result.message || result.status;
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim().slice(0, 500);
    }
  }
  return 'Completed';
}

export function createScheduler({ dataDir, onTrigger, mockMode } = {}) {
  const effectiveDataDir = resolveDataDir(dataDir);
  const effectiveMockMode = typeof mockMode === 'boolean' ? mockMode : isMockMode();
  const schedulesPath = join(effectiveDataDir, 'schedules.json');

  function loadSchedules() {
    const raw = readJsonSafe(schedulesPath, null);
    if (!Array.isArray(raw)) {
      writeJsonAtomic(schedulesPath, []);
      return [];
    }
    return raw;
  }

  let schedules = loadSchedules();
  const runningIds = new Set();
  let tickTimer = null;

  function persist() {
    writeJsonAtomic(schedulesPath, schedules);
  }

  function toPublic(schedule) {
    return {
      ...schedule,
      running: runningIds.has(schedule.id),
    };
  }

  function list() {
    return schedules.map(toPublic);
  }

  function create(input = {}) {
    if (!input || typeof input !== 'object') {
      throw makeHttpError(400, 'Schedule payload must be an object');
    }
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    if (!name) throw makeHttpError(400, 'Schedule name is required');
    if (!prompt) throw makeHttpError(400, 'Schedule prompt is required');

    const intervalMinutes = validateIntervalMinutes(input.intervalMinutes ?? 60);
    const enabled = input.enabled !== undefined ? Boolean(input.enabled) : true;
    const now = Date.now();

    const item = {
      id: `sched-${crypto.randomUUID().slice(0, 12)}`,
      name,
      prompt,
      workspacePath:
        typeof input.workspacePath === 'string' && input.workspacePath.trim()
          ? input.workspacePath.trim()
          : null,
      model: typeof input.model === 'string' && input.model.trim() ? input.model.trim() : null,
      intervalMinutes,
      enabled,
      lastRunAt: null,
      nextRunAt: enabled ? new Date(now + intervalMinutes * 60_000).toISOString() : null,
      lastStatus: null,
      lastSummary: null,
      createdAt: new Date(now).toISOString(),
    };

    schedules.push(item);
    persist();
    return toPublic(item);
  }

  function update(id, patch = {}) {
    const target = schedules.find((s) => s.id === id);
    if (!target) {
      throw makeHttpError(404, `Schedule '${String(id)}' not found`);
    }
    if (!patch || typeof patch !== 'object') {
      throw makeHttpError(400, 'Schedule update patch must be an object');
    }

    if ('name' in patch) {
      const name = typeof patch.name === 'string' ? patch.name.trim() : '';
      if (!name) throw makeHttpError(400, 'Schedule name cannot be empty');
      target.name = name;
    }
    if ('prompt' in patch) {
      const prompt = typeof patch.prompt === 'string' ? patch.prompt.trim() : '';
      if (!prompt) throw makeHttpError(400, 'Schedule prompt cannot be empty');
      target.prompt = prompt;
    }
    if ('workspacePath' in patch) {
      target.workspacePath =
        typeof patch.workspacePath === 'string' && patch.workspacePath.trim()
          ? patch.workspacePath.trim()
          : null;
    }
    if ('model' in patch) {
      target.model =
        typeof patch.model === 'string' && patch.model.trim() ? patch.model.trim() : null;
    }
    if ('intervalMinutes' in patch) {
      target.intervalMinutes = validateIntervalMinutes(patch.intervalMinutes);
    }
    if ('enabled' in patch) {
      target.enabled = Boolean(patch.enabled);
    }

    if (!target.enabled) {
      target.nextRunAt = null;
    } else if (!target.nextRunAt || 'intervalMinutes' in patch || 'enabled' in patch) {
      target.nextRunAt = new Date(Date.now() + target.intervalMinutes * 60_000).toISOString();
    }

    persist();
    return toPublic(target);
  }

  function remove(id) {
    const idx = schedules.findIndex((s) => s.id === id);
    if (idx === -1) {
      throw makeHttpError(404, `Schedule '${String(id)}' not found`);
    }
    schedules.splice(idx, 1);
    persist();
    return { removed: true, id };
  }

  async function runNow(id) {
    const target = schedules.find((s) => s.id === id);
    if (!target) {
      throw makeHttpError(404, `Schedule '${String(id)}' not found`);
    }
    if (runningIds.has(id)) {
      throw makeHttpError(409, `Schedule '${String(id)}' is already running`);
    }

    runningIds.add(id);
    target.lastRunAt = new Date().toISOString();
    target.lastStatus = 'running';
    persist();

    try {
      const result = await Promise.resolve(onTrigger?.({ ...target }));
      target.lastStatus = 'ok';
      target.lastSummary = extractSummary(result);
    } catch (err) {
      target.lastStatus = 'error';
      target.lastSummary = String(err?.message || 'Scheduled run failed').slice(0, 500);
    } finally {
      runningIds.delete(id);
      target.nextRunAt = target.enabled
        ? new Date(Date.now() + target.intervalMinutes * 60_000).toISOString()
        : null;
      persist();
    }

    return toPublic(target);
  }

  async function tick() {
    const now = Date.now();
    const due = schedules.filter(
      (s) =>
        s.enabled &&
        !runningIds.has(s.id) &&
        s.nextRunAt &&
        Number.isFinite(Date.parse(s.nextRunAt)) &&
        Date.parse(s.nextRunAt) <= now,
    );
    await Promise.allSettled(due.map((s) => runNow(s.id)));
  }

  function start({ forceTick = false } = {}) {
    if (tickTimer) {
      return { started: true, running: true };
    }
    if (effectiveMockMode && !forceTick) {
      return { started: false, mockMode: true };
    }
    tickTimer = setInterval(() => {
      void tick();
    }, TICK_INTERVAL_MS);
    tickTimer.unref?.();
    return { started: true, mockMode: effectiveMockMode };
  }

  function stop() {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }

  return {
    list,
    create,
    update,
    remove,
    runNow,
    start,
    stop,
  };
}
