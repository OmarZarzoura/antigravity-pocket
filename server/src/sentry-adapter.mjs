import { execFile } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { readJsonSafe, writeJsonAtomic } from './config.mjs';

const execFileAsync = promisify(execFile);

const ACTIVE_AGENT_WINDOW_MS = 2 * 60 * 60 * 1000;
const CONV_ID_RE = /^[0-9a-zA-Z_-]{4,128}$/;

export const DEFAULT_SENTRY_CONFIG = Object.freeze({
  enabled: true,
  smart: true,
  guard: false,
  pings: true,
  motion: true,
  nudges: true,
  models: true,
  memCache: true,
  budget: null,
});

const CONFIG_BOOLEAN_KEYS = new Set([
  'enabled',
  'smart',
  'guard',
  'pings',
  'motion',
  'nudges',
  'models',
  'memCache',
]);

function makeCodedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function resolveMukaDataDir(overrideDir) {
  if (overrideDir) return resolve(overrideDir);
  if (process.env.MUKA_DATA_DIR) return resolve(process.env.MUKA_DATA_DIR);

  const canonical = join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'muka');
  const pointerPath = join(canonical, 'pointer.json');

  if (existsSync(pointerPath)) {
    const pointer = readJsonSafe(pointerPath, null);
    if (pointer?.dataDir && typeof pointer.dataDir === 'string') {
      const pointed = resolve(pointer.dataDir);
      if (existsSync(pointed)) return pointed;
    }
  }
  return canonical;
}

export function resolveMukaCliPath(overrideCliPath) {
  if (overrideCliPath) return resolve(overrideCliPath);
  if (process.env.MUKA_CLI_PATH) return resolve(process.env.MUKA_CLI_PATH);
  return join(homedir(), '.gemini', 'config', 'plugins', 'muka', 'lib', 'cli.mjs');
}

function emptyStatus() {
  return {
    available: false,
    enabled: false,
    activeAgents: [],
    costUsd: 0,
    ctxPercent: null,
    recentConversations: [],
  };
}

function emptySemanticCache() {
  return {
    entriesCount: 0,
    totalHits: 0,
    totalSavedTokens: 0,
    entries: [],
  };
}

function readSemanticCacheSummary(dataDir) {
  const sc = readJsonSafe(join(dataDir, 'semantic-cache.json'), null);
  if (!sc || typeof sc !== 'object') return emptySemanticCache();
  const rawEntries = Array.isArray(sc.entries) ? sc.entries : [];
  const entries = rawEntries
    .slice(-20)
    .reverse()
    .map((e) => ({
      id: e?.id || null,
      prompt: typeof e?.prompt === 'string' ? e.prompt : '',
      summary: typeof e?.answerSummary === 'string'
        ? e.answerSummary
        : typeof e?.summary === 'string'
          ? e.summary
          : '',
      takeaway: typeof e?.answerSummary === 'string'
        ? e.answerSummary
        : typeof e?.takeaway === 'string'
          ? e.takeaway
          : '',
      hits: Number(e?.hits || 0),
      savedTokens: Number(e?.savedTokens || 0),
      files: Array.isArray(e?.files) ? e.files.slice(0, 6) : [],
      updatedAt: e?.updatedAt || null,
      conversationId: e?.conversationId || null,
    }));

  return {
    entriesCount: rawEntries.length,
    totalHits: Number(sc?.stats?.totalHits || 0),
    totalSavedTokens: Number(sc?.stats?.totalSavedTokens || 0),
    entries,
  };
}

function scanStateFiles(dataDir) {
  const stateDir = join(dataDir, 'state');
  const recentConversations = [];
  const activeAgents = [];
  const states = [];
  const now = Date.now();

  if (!existsSync(stateDir)) {
    return { recentConversations, activeAgents, states };
  }

  const files = readdirSync(stateDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith('.json'))
    .map((d) => {
      const fullPath = join(stateDir, d.name);
      try {
        return { name: d.name, fullPath, mtimeMs: statSync(fullPath).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, 20);

  for (const file of files) {
    const parsed = readJsonSafe(file.fullPath, null);
    if (!parsed || typeof parsed !== 'object') continue;

    const main = parsed.main && typeof parsed.main === 'object' ? parsed.main : {};
    const agents = Array.isArray(parsed.agents) ? parsed.agents : [];
    const updatedAt = Number(parsed.updatedAt || file.mtimeMs || 0);
    const convId = parsed.conversationId || file.name.replace(/\.json$/, '') || null;

    states.push({
      conversationId: convId,
      updatedAt,
      filePath: file.fullPath,
      parsed,
      isWorking: Boolean(main.isWorking),
    });

    recentConversations.push({
      conversationId: convId,
      updatedAt,
      model: main.model || null,
      isWorking: Boolean(main.isWorking),
      costUsd: Number(Number(main.costUsd || 0).toFixed(4)),
      ctxPercent: typeof main.ctxPercent === 'number' ? main.ctxPercent : null,
      prompt: typeof main.prompt === 'string' ? main.prompt.slice(0, 120) : '',
      agentCount: agents.length,
    });

    if (now - updatedAt < ACTIVE_AGENT_WINDOW_MS) {
      for (const agent of agents) {
        if (agent && agent.status === 'running') {
          activeAgents.push({
            id: agent.id || null,
            conversationId: convId,
            type: agent.type || 'subagent',
            model: agent.model || null,
            description: agent.description || '',
            status: agent.status,
            startedAt: agent.startedAt || updatedAt,
          });
        }
      }
    }
  }

  recentConversations.sort((a, b) => b.updatedAt - a.updatedAt);
  states.sort((a, b) => b.updatedAt - a.updatedAt);
  return { recentConversations, activeAgents, states };
}

function selectActiveState(states) {
  if (!states || states.length === 0) return null;
  const now = Date.now();
  const working = states.find(
    (s) => s.isWorking && now - s.updatedAt < ACTIVE_AGENT_WINDOW_MS,
  );
  return working || states[0];
}

export function createSentryAdapter(overrideOrOptions, extraOptions = {}) {
  const opts =
    typeof overrideOrOptions === 'string'
      ? { dataDir: overrideOrOptions, ...extraOptions }
      : { ...(overrideOrOptions || {}), ...extraOptions };

  const getDataDir = () => resolveMukaDataDir(opts.dataDir);
  const getCliPath = () => resolveMukaCliPath(opts.cliPath);

  function readMergedConfig(dataDir) {
    const raw = readJsonSafe(join(dataDir, 'config.json'), {});
    return {
      ...DEFAULT_SENTRY_CONFIG,
      ...(raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}),
    };
  }

  function getStatus() {
    try {
      const dataDir = getDataDir();
      if (!existsSync(dataDir)) {
        return emptyStatus();
      }

      const config = readMergedConfig(dataDir);
      const enabled = config.enabled !== false;
      const { recentConversations, activeAgents } = scanStateFiles(dataDir);
      const latest = recentConversations[0] || null;

      return {
        available: true,
        enabled,
        activeAgents,
        costUsd: latest ? latest.costUsd : 0,
        ctxPercent: latest ? latest.ctxPercent : null,
        recentConversations: recentConversations.slice(0, 10),
      };
    } catch {
      return emptyStatus();
    }
  }

  function getFullControlState() {
    const dataDir = getDataDir();
    if (!existsSync(dataDir)) {
      return {
        available: false,
        enabled: false,
        config: { ...DEFAULT_SENTRY_CONFIG },
        semanticCache: emptySemanticCache(),
        activeConversationId: null,
        notices: [],
        steer: [],
        activeAgents: 0,
        activeAgentList: [],
        costUsd: 0,
        ctxPercent: null,
        recentConversations: [],
      };
    }

    const config = readMergedConfig(dataDir);
    const enabled = config.enabled !== false;
    const semanticCache = readSemanticCacheSummary(dataDir);
    const { recentConversations, activeAgents, states } = scanStateFiles(dataDir);
    const active = selectActiveState(states);
    const latest = recentConversations[0] || null;

    return {
      available: true,
      enabled,
      config,
      semanticCache,
      activeConversationId: active?.conversationId || null,
      notices: Array.isArray(active?.parsed?.notices) ? active.parsed.notices : [],
      steer: Array.isArray(active?.parsed?.steer) ? active.parsed.steer : [],
      activeAgents: activeAgents.length,
      activeAgentList: activeAgents,
      costUsd: latest ? latest.costUsd : 0,
      ctxPercent: latest ? latest.ctxPercent : null,
      recentConversations: recentConversations.slice(0, 10),
    };
  }

  function updateConfig(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw makeCodedError('INVALID_CONFIG', 'Config patch must be a JSON object');
    }
    const entries = Object.entries(patch);
    if (entries.length === 0) {
      throw makeCodedError('INVALID_CONFIG', 'Config patch must not be empty');
    }

    const validatedPatch = {};
    for (const [key, value] of entries) {
      if (CONFIG_BOOLEAN_KEYS.has(key)) {
        if (typeof value !== 'boolean') {
          throw makeCodedError('INVALID_CONFIG', `Field "${key}" must be a boolean`);
        }
        validatedPatch[key] = value;
      } else if (key === 'budget') {
        if (
          value !== null &&
          (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 500)
        ) {
          throw makeCodedError(
            'INVALID_CONFIG',
            'Field "budget" must be null or a finite number > 0 and <= 500',
          );
        }
        validatedPatch.budget = value;
      } else {
        throw makeCodedError('INVALID_CONFIG', `Unknown config field "${key}"`);
      }
    }

    const dataDir = getDataDir();
    const nextConfig = { ...readMergedConfig(dataDir), ...validatedPatch };
    writeJsonAtomic(join(dataDir, 'config.json'), nextConfig);
    return nextConfig;
  }

  function resolveTargetConversationId(dataDir, requestedConvId) {
    if (requestedConvId !== undefined && requestedConvId !== null && requestedConvId !== '') {
      if (typeof requestedConvId !== 'string' || !CONV_ID_RE.test(requestedConvId)) {
        throw makeCodedError('INVALID_CONVERSATION_ID', 'Invalid conversationId');
      }
      return requestedConvId;
    }
    const { states } = scanStateFiles(dataDir);
    const active = selectActiveState(states);
    return active?.conversationId || null;
  }

  function sendSteer({ conversationId, text, to = 'main' } = {}) {
    const dataDir = getDataDir();
    const targetConvId = resolveTargetConversationId(dataDir, conversationId);
    if (!targetConvId) {
      throw makeCodedError('INVALID_STEER', 'No active conversation found to steer');
    }

    if (typeof text !== 'string') {
      throw makeCodedError('INVALID_STEER', 'Steer text must be a non-empty string');
    }
    const cleanText = text.trim();
    if (!cleanText || cleanText.length > 1000) {
      throw makeCodedError('INVALID_STEER', 'Steer text must be 1 to 1000 characters');
    }

    const cleanTo = typeof to === 'string' && to.trim() ? to.trim().slice(0, 40) : 'main';
    const toLabel = cleanTo === 'main' ? 'Main' : cleanTo;
    const now = Date.now();
    const note = {
      id: `steer-${now}`,
      text: cleanText,
      to: cleanTo,
      toLabel,
      at: now,
    };

    const statePath = join(dataDir, 'state', `${targetConvId}.json`);
    const existing = readJsonSafe(statePath, null);
    const state =
      existing && typeof existing === 'object' && !Array.isArray(existing)
        ? existing
        : {
            conversationId: targetConvId,
            updatedAt: now,
            main: {},
            agents: [],
            notices: [],
            steer: [],
          };

    const currentSteer = Array.isArray(state.steer) ? state.steer : [];
    state.conversationId = state.conversationId || targetConvId;
    state.steer = [...currentSteer, note].slice(-20);
    state.updatedAt = now;

    writeJsonAtomic(statePath, state);
    return {
      ok: true,
      conversationId: targetConvId,
      note,
      steer: state.steer,
    };
  }

  function clearNotices(conversationId) {
    const dataDir = getDataDir();
    const targetConvId = resolveTargetConversationId(dataDir, conversationId);
    if (!targetConvId) {
      return { ok: true, conversationId: null, notices: [] };
    }

    const statePath = join(dataDir, 'state', `${targetConvId}.json`);
    const existing = readJsonSafe(statePath, null);
    if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
      existing.notices = [];
      existing.updatedAt = Date.now();
      writeJsonAtomic(statePath, existing);
    }

    return {
      ok: true,
      conversationId: targetConvId,
      notices: [],
    };
  }

  async function execSentryCli(args) {
    const cliPath = getCliPath();
    if (!existsSync(cliPath)) {
      throw makeCodedError('CLI_UNAVAILABLE', `SENTRY CLI script not found at ${cliPath}`);
    }
    const dataDir = getDataDir();
    const { stdout } = await execFileAsync(process.execPath, [cliPath, ...args], {
      shell: false,
      timeout: 15000,
      windowsHide: true,
      encoding: 'utf8',
      env: {
        ...process.env,
        MUKA_DATA_DIR: dataDir,
      },
    });
    return String(stdout || '').trim();
  }

  async function runCacheAction({ action, query } = {}) {
    if (action !== 'seed' && action !== 'clear' && action !== 'search') {
      throw makeCodedError('INVALID_CACHE_ACTION', 'action must be seed, clear, or search');
    }
    let cleanQuery = '';
    if (action === 'search') {
      if (typeof query !== 'string' || !query.trim()) {
        throw makeCodedError('INVALID_CACHE_ACTION', 'query is required for search action');
      }
      cleanQuery = query.trim();
    }

    const cliArgs = ['cache', action, ...(action === 'search' ? [cleanQuery] : [])];
    const output = await execSentryCli(cliArgs);
    const semanticCache = readSemanticCacheSummary(getDataDir());
    return {
      ok: true,
      output,
      semanticCache,
    };
  }

  async function getReport(days = 7) {
    const parsed = Number(days);
    const clamped = Number.isFinite(parsed) ? Math.min(14, Math.max(1, Math.round(parsed))) : 7;
    const markdown = await execSentryCli(['report', String(clamped)]);
    return { ok: true, markdown };
  }

  async function getRecap(day = 'today') {
    if (day !== undefined && day !== null && day !== '' && day !== 'today' && day !== 'yesterday') {
      throw makeCodedError('INVALID_RECAP_DAY', 'day must be today or yesterday');
    }
    const target = day === 'yesterday' ? 'yesterday' : 'today';
    const cliArgs = target === 'yesterday' ? ['recap', 'yesterday'] : ['recap'];
    const markdown = await execSentryCli(cliArgs);
    return { ok: true, markdown };
  }

  return {
    getStatus,
    getFullControlState,
    updateConfig,
    sendSteer,
    clearNotices,
    runCacheAction,
    getReport,
    getRecap,
  };
}
