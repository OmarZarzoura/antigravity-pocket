import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path, { join, resolve } from 'node:path';
import { readJsonSafe } from './config.mjs';
import { resolveMukaDataDir } from './sentry-adapter.mjs';

const CONV_ID_RE = /^[0-9a-zA-Z_-]{4,128}$/;
const HEAD_SCAN_BYTES = 128 * 1024;
const TAIL_SCAN_BYTES = 64 * 1024;
const DEFAULT_TRANSCRIPT_MAX_BYTES = 2 * 1024 * 1024;

export function isValidConversationId(id) {
  return typeof id === 'string' && CONV_ID_RE.test(id);
}

export function stripUserTags(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw;
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '');
  text = text.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '');
  text = text.replace(/<\/?USER_REQUEST>/gi, '');
  return text.trim();
}

function collapseSnippet(raw, maxLen) {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1).trimEnd()}…` : clean;
}

function inferSourceFromDir(dirPath, fallback = 'desktop') {
  const norm = String(dirPath || '').replace(/\\/g, '/').toLowerCase();
  if (/(^|[\\/_-])cli([\\/_-]|$)/.test(norm)) return 'cli';
  if (/(^|[\\/_-])ide([\\/_-]|$)/.test(norm)) return 'ide';
  if (/(^|[\\/_-])desktop([\\/_-]|$)|(^|\/)antigravity(\/|$)/.test(norm)) return 'desktop';
  return fallback;
}

function normalizeBrainRootEntry(entry) {
  if (typeof entry === 'string') {
    const trimmed = entry.trim();
    if (!trimmed) return null;
    const dir = resolve(trimmed);
    return { dir, source: inferSourceFromDir(dir) };
  }
  if (entry && typeof entry === 'object' && typeof entry.dir === 'string' && entry.dir.trim()) {
    const dir = resolve(entry.dir.trim());
    return { dir, source: entry.source || inferSourceFromDir(dir) };
  }
  return null;
}

function readRangeUtf8(filePath, offset, length) {
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const n = readSync(fd, buf, totalRead, length - totalRead, offset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    return buf.toString('utf8', 0, totalRead);
  } finally {
    closeSync(fd);
  }
}

function parseJsonLines(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') out.push(parsed);
    } catch {
      // Ignore malformed or partial JSONL lines.
    }
  }
  return out;
}

function extractTitleFromSteps(steps) {
  for (const step of steps) {
    if (step?.type === 'USER_INPUT') {
      const clean = stripUserTags(step.content ?? step.text ?? '');
      const snippet = collapseSnippet(clean, 120);
      if (snippet) return snippet;
    }
  }
  return null;
}

function extractPreviewFromSteps(steps) {
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (step?.type === 'PLANNER_RESPONSE' && typeof step.content === 'string') {
      const snippet = collapseSnippet(step.content, 160);
      if (snippet) return snippet;
    }
    if (step?.type === 'USER_INPUT') {
      const clean = stripUserTags(step.content ?? step.text ?? '');
      const snippet = collapseSnippet(clean, 160);
      if (snippet) return snippet;
    }
  }
  return '';
}

function countMessagesInSteps(steps) {
  let count = 0;
  for (const step of steps) {
    if (step?.type === 'USER_INPUT') {
      if (stripUserTags(step.content ?? step.text ?? '')) count += 1;
    } else if (step?.type === 'PLANNER_RESPONSE') {
      if (typeof step.content === 'string' && step.content.trim()) count += 1;
    }
  }
  return count;
}

function stepsToEvents(steps) {
  const events = [];
  const pendingToolCalls = [];
  let seq = 0;

  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    if (step.type === 'SYSTEM_MESSAGE') continue;

    const ts = step.created_at || null;
    const stepIdx = step.step_index ?? seq;

    if (step.type === 'USER_INPUT') {
      const text = stripUserTags(step.content ?? step.text ?? '');
      if (text) {
        events.push({
          id: `step-${stepIdx}`,
          kind: 'user_message',
          text,
          ts,
        });
      }
      seq += 1;
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE') {
      if (typeof step.thinking === 'string' && step.thinking.trim()) {
        events.push({
          id: `step-${stepIdx}-thought`,
          kind: 'thought',
          text: step.thinking,
          ts,
        });
      }

      if (Array.isArray(step.tool_calls)) {
        for (let i = 0; i < step.tool_calls.length; i += 1) {
          const tc = step.tool_calls[i];
          if (!tc || typeof tc !== 'object') continue;
          const toolCallId = tc.id ? String(tc.id) : `step-${stepIdx}-tc-${i}`;
          const toolName = tc.name || tc.toolName || 'tool';
          const toolArgs = tc.args ?? tc.arguments ?? tc.toolArgs ?? {};
          pendingToolCalls.push({ toolCallId, toolName });
          events.push({
            id: toolCallId,
            kind: 'tool_call',
            toolCallId,
            toolName,
            toolArgs,
            ts,
          });
        }
      }

      if (typeof step.content === 'string' && step.content.trim()) {
        events.push({
          id: `step-${stepIdx}-msg`,
          kind: 'assistant_message',
          text: step.content,
          ts,
        });
      }
      seq += 1;
      continue;
    }

    if (step.type === 'GENERIC' && step.source === 'MODEL') {
      const pending = pendingToolCalls.shift();
      const toolCallId = step.tool_call_id
        ? String(step.tool_call_id)
        : pending?.toolCallId || `step-${stepIdx}`;
      const toolName = step.tool_name || pending?.toolName || 'tool';
      const isError = Boolean(
        step.is_error ||
          step.error ||
          (step.status && step.status !== 'DONE' && step.status !== 'RUNNING'),
      );
      const toolOutput =
        typeof step.content === 'string'
          ? step.content
          : step.error
            ? String(step.error)
            : '';

      events.push({
        id: `step-${stepIdx}-res`,
        kind: 'tool_result',
        toolCallId,
        toolName,
        toolOutput,
        isError,
        ts,
      });
      seq += 1;
    }
  }

  return events;
}

function getLastSessionPreview(sessionStore, sessionId) {
  if (!sessionStore || !sessionId) return '';
  const data = sessionStore.get(sessionId);
  const events = Array.isArray(data?.events) ? data.events : [];
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const evt = events[i];
    if ((evt?.kind === 'assistant_message' || evt?.kind === 'user_message') && evt.text) {
      return collapseSnippet(evt.text, 160);
    }
  }
  return '';
}

function cleanSessionEvents(events) {
  if (!Array.isArray(events)) return [];
  return events.filter(
    (e) =>
      e &&
      typeof e === 'object' &&
      e.kind !== 'init' &&
      e.kind !== 'text_delta' &&
      e.kind !== 'done',
  );
}

function extractInFlightEvents(sessionEvents) {
  if (!Array.isArray(sessionEvents) || sessionEvents.length === 0) return [];
  let latestRunId = null;
  for (let i = sessionEvents.length - 1; i >= 0; i -= 1) {
    if (sessionEvents[i]?.runId) {
      latestRunId = sessionEvents[i].runId;
      break;
    }
  }

  let slice;
  if (latestRunId) {
    slice = sessionEvents.filter((e) => e && e.runId === latestRunId);
  } else {
    let lastUserIdx = 0;
    for (let i = sessionEvents.length - 1; i >= 0; i -= 1) {
      if (sessionEvents[i]?.kind === 'user_message') {
        lastUserIdx = i;
        break;
      }
    }
    slice = sessionEvents.slice(lastUserIdx);
  }

  const hasAssistantMsg = slice.some((e) => e?.kind === 'assistant_message');
  if (hasAssistantMsg) {
    return cleanSessionEvents(slice);
  }
  return slice.filter((e) => e && typeof e === 'object' && e.kind !== 'init' && e.kind !== 'done');
}

export function createBrainChats({ brainDirs, mukaDataDir } = {}) {
  const summaryCache = new Map();

  function getBrainRoots() {
    if (brainDirs !== undefined) {
      const list = Array.isArray(brainDirs)
        ? brainDirs
        : typeof brainDirs === 'string'
          ? brainDirs.split(path.delimiter)
          : [];
      return list.map(normalizeBrainRootEntry).filter(Boolean);
    }

    if (process.env.BRAIN_DIRS) {
      return process.env.BRAIN_DIRS.split(path.delimiter)
        .map(normalizeBrainRootEntry)
        .filter(Boolean);
    }

    return [
      { dir: join(homedir(), '.gemini', 'antigravity', 'brain'), source: 'desktop' },
      { dir: join(homedir(), '.gemini', 'antigravity-cli', 'brain'), source: 'cli' },
      { dir: join(homedir(), '.gemini', 'antigravity-ide', 'brain'), source: 'ide' },
    ];
  }

  function readMukaMetadata() {
    const dataDir = resolveMukaDataDir(mukaDataDir);
    const parentsRaw = existsSync(dataDir)
      ? readJsonSafe(join(dataDir, 'parents.json'), {})
      : {};
    const parentsMap =
      parentsRaw && typeof parentsRaw === 'object' && !Array.isArray(parentsRaw) ? parentsRaw : {};

    const stateMap = new Map();
    const stateDir = join(dataDir, 'state');
    if (existsSync(stateDir)) {
      let files = [];
      try {
        files = readdirSync(stateDir, { withFileTypes: true });
      } catch {
        files = [];
      }
      for (const d of files) {
        if (!d.isFile() || !d.name.endsWith('.json')) continue;
        const fullPath = join(stateDir, d.name);
        const parsed = readJsonSafe(fullPath, null);
        if (!parsed || typeof parsed !== 'object') continue;
        const convId = parsed.conversationId || d.name.replace(/\.json$/, '');
        if (!convId) continue;

        let fileMtimeMs = 0;
        try {
          fileMtimeMs = statSync(fullPath).mtimeMs;
        } catch {
          // Ignore stat errors.
        }
        const main = parsed.main && typeof parsed.main === 'object' ? parsed.main : {};
        stateMap.set(convId, {
          conversationId: convId,
          updatedAt: Number(parsed.updatedAt || fileMtimeMs || 0),
          model: main.model || null,
          isWorking: Boolean(main.isWorking),
          costUsd: Number(Number(main.costUsd || 0).toFixed(4)),
          ctxPercent: typeof main.ctxPercent === 'number' ? main.ctxPercent : null,
          prompt: typeof main.prompt === 'string' ? main.prompt : '',
          stepCount: Number(main.stepCount || 0),
        });
      }
    }

    return { parentsMap, stateMap };
  }

  function getTranscriptSummary(transcriptPath) {
    if (!existsSync(transcriptPath)) {
      return { title: null, preview: '', messageCount: 0, mtimeMs: 0 };
    }

    let st;
    try {
      st = statSync(transcriptPath);
    } catch {
      return { title: null, preview: '', messageCount: 0, mtimeMs: 0 };
    }

    const cached = summaryCache.get(transcriptPath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached;
    }

    if (st.size === 0) {
      const empty = { title: null, preview: '', messageCount: 0, mtimeMs: st.mtimeMs, size: 0 };
      summaryCache.set(transcriptPath, empty);
      return empty;
    }

    let title = null;
    let preview = '';
    let messageCount = 0;

    try {
      if (st.size <= HEAD_SCAN_BYTES) {
        const raw = readRangeUtf8(transcriptPath, 0, st.size);
        const steps = parseJsonLines(raw);
        title = extractTitleFromSteps(steps);
        preview = extractPreviewFromSteps(steps);
        messageCount = countMessagesInSteps(steps);
      } else {
        const headRaw = readRangeUtf8(transcriptPath, 0, HEAD_SCAN_BYTES);
        const headSteps = parseJsonLines(headRaw);
        title = extractTitleFromSteps(headSteps);

        const tailStart = Math.max(HEAD_SCAN_BYTES, st.size - TAIL_SCAN_BYTES);
        const tailLen = st.size - tailStart;
        let tailRaw = tailLen > 0 ? readRangeUtf8(transcriptPath, tailStart, tailLen) : '';
        if (tailStart > HEAD_SCAN_BYTES) {
          const firstNl = tailRaw.indexOf('\n');
          if (firstNl >= 0) tailRaw = tailRaw.slice(firstNl + 1);
        }
        const tailSteps = parseJsonLines(tailRaw);
        preview = extractPreviewFromSteps(tailSteps);
        messageCount = countMessagesInSteps(headSteps) + countMessagesInSteps(tailSteps);
      }
    } catch {
      // Fallback safely on unreadable transcript files.
    }

    const entry = { title, preview, messageCount, mtimeMs: st.mtimeMs, size: st.size };
    summaryCache.set(transcriptPath, entry);
    return entry;
  }

  function scanBrainEntries() {
    const byId = new Map();

    for (const root of getBrainRoots()) {
      if (!existsSync(root.dir)) continue;
      let entries;
      try {
        entries = readdirSync(root.dir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        if (!isValidConversationId(entry.name)) continue;

        const convDir = join(root.dir, entry.name);
        const transcriptPath = join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
        let dirMtimeMs = 0;
        try {
          dirMtimeMs = statSync(convDir).mtimeMs;
        } catch {
          continue;
        }

        const summary = getTranscriptSummary(transcriptPath);
        const updatedAtMs = Math.max(dirMtimeMs, summary.mtimeMs || 0);
        const existing = byId.get(entry.name);
        if (!existing || updatedAtMs > existing.updatedAtMs) {
          byId.set(entry.name, {
            conversationId: entry.name,
            source: root.source,
            convDir,
            transcriptPath,
            updatedAtMs,
            summary,
          });
        }
      }
    }

    return byId;
  }

  function buildChatRecord({
    convId,
    brainEntry,
    linkedSession,
    parentInfo,
    sentryState,
    sessionStore,
  }) {
    const isSubagent = Boolean(parentInfo?.parentId);
    const parentId = parentInfo?.parentId || null;

    let source = 'pocket';
    if (brainEntry) {
      source = linkedSession && !linkedSession.attached ? 'pocket' : brainEntry.source;
    }

    const isWorking =
      Boolean(sentryState?.isWorking) || linkedSession?.status === 'running';
    const status = isWorking ? 'running' : linkedSession?.status || 'idle';

    const brainTitle = brainEntry?.summary?.title || null;
    const sentryTitle = sentryState?.prompt ? collapseSnippet(sentryState.prompt, 120) : '';
    const title =
      (linkedSession && !linkedSession.attached ? linkedSession.title : null) ||
      brainTitle ||
      linkedSession?.title ||
      sentryTitle ||
      convId ||
      linkedSession?.id ||
      'Untitled Conversation';

    const brainPreview = brainEntry?.summary?.preview || '';
    const sessionPreview = linkedSession ? getLastSessionPreview(sessionStore, linkedSession.id) : '';
    const preview = brainPreview || sessionPreview || (sentryState?.prompt ? collapseSnippet(sentryState.prompt, 160) : '');

    const sessionUpdatedMs = linkedSession?.updatedAt ? Date.parse(linkedSession.updatedAt) || 0 : 0;
    const updatedAtMs = Math.max(
      brainEntry?.updatedAtMs || 0,
      sentryState?.updatedAt || 0,
      sessionUpdatedMs,
    );

    const messageCount = Math.max(
      brainEntry?.summary?.messageCount || 0,
      linkedSession?.messageCount || 0,
    );

    return {
      id: convId || linkedSession?.id,
      conversationId: convId || null,
      sessionId: linkedSession?.id || null,
      source,
      title,
      preview,
      workspacePath: linkedSession?.workspacePath || null,
      model: linkedSession?.model || sentryState?.model || parentInfo?.model || null,
      status,
      isWorking,
      isSubagent,
      parentId,
      costUsd: sentryState?.costUsd ?? 0,
      ctxPercent: sentryState?.ctxPercent ?? null,
      messageCount,
      updatedAt: new Date(updatedAtMs || Date.now()).toISOString(),
      _updatedAtMs: updatedAtMs,
    };
  }

  function listAllChats({ sessionStore, includeSubagents = false } = {}) {
    const brainById = scanBrainEntries();
    const { parentsMap, stateMap } = readMukaMetadata();
    const sessions = sessionStore ? sessionStore.list() : [];

    const sessionsByConvId = new Map();
    const hiddenCliConvIds = new Set();
    const unlinkedSessions = [];
    for (const s of sessions) {
      if (s.sourceConversationId) {
        if (!sessionsByConvId.has(s.sourceConversationId)) {
          sessionsByConvId.set(s.sourceConversationId, s);
        }
        if (s.agyConversationId && s.agyConversationId !== s.sourceConversationId) {
          hiddenCliConvIds.add(s.agyConversationId);
        }
      } else if (s.agyConversationId) {
        if (!sessionsByConvId.has(s.agyConversationId)) {
          sessionsByConvId.set(s.agyConversationId, s);
        }
      } else {
        unlinkedSessions.push(s);
      }
    }

    const allChats = [];
    const consumedConvIds = new Set();

    for (const [convId, brainEntry] of brainById.entries()) {
      if (hiddenCliConvIds.has(convId)) continue;
      const linkedSession = sessionsByConvId.get(convId) || null;
      if (linkedSession) consumedConvIds.add(convId);
      allChats.push(
        buildChatRecord({
          convId,
          brainEntry,
          linkedSession,
          parentInfo: parentsMap[convId] || null,
          sentryState: stateMap.get(convId) || null,
          sessionStore,
        }),
      );
    }

    for (const [convId, s] of sessionsByConvId.entries()) {
      if (consumedConvIds.has(convId)) continue;
      allChats.push(
        buildChatRecord({
          convId,
          brainEntry: null,
          linkedSession: s,
          parentInfo: parentsMap[convId] || null,
          sentryState: stateMap.get(convId) || null,
          sessionStore,
        }),
      );
    }

    for (const s of unlinkedSessions) {
      allChats.push(
        buildChatRecord({
          convId: null,
          brainEntry: null,
          linkedSession: s,
          parentInfo: null,
          sentryState: null,
          sessionStore,
        }),
      );
    }

    allChats.sort((a, b) => b._updatedAtMs - a._updatedAtMs);

    const rootCount = allChats.filter((c) => !c.isSubagent).length;
    const subagentsCount = allChats.filter((c) => c.isSubagent).length;
    const visible = includeSubagents ? allChats : allChats.filter((c) => !c.isSubagent);
    const runningCount = visible.filter((c) => c.isWorking).length;
    const pocketCount = visible.filter((c) => c.source === 'pocket').length;

    const chats = visible.map(({ _updatedAtMs, ...rest }) => rest);

    return {
      chats,
      counts: {
        total: allChats.length,
        root: rootCount,
        subagents: subagentsCount,
        running: runningCount,
        pocket: pocketCount,
      },
    };
  }

  function findBrainEntry(conversationId) {
    let best = null;
    for (const root of getBrainRoots()) {
      const convDir = join(root.dir, conversationId);
      if (!existsSync(convDir)) continue;
      const transcriptPath = join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
      let dirMtimeMs = 0;
      try {
        const st = statSync(convDir);
        if (!st.isDirectory()) continue;
        dirMtimeMs = st.mtimeMs;
      } catch {
        continue;
      }
      const summary = getTranscriptSummary(transcriptPath);
      const updatedAtMs = Math.max(dirMtimeMs, summary.mtimeMs || 0);
      if (!best || updatedAtMs > best.updatedAtMs) {
        best = {
          conversationId,
          source: root.source,
          convDir,
          transcriptPath,
          updatedAtMs,
          summary,
        };
      }
    }
    return best;
  }

  function getChatTranscript(
    conversationId,
    { sessionStore, maxEvents = 400, maxBytes = DEFAULT_TRANSCRIPT_MAX_BYTES } = {},
  ) {
    if (!isValidConversationId(conversationId)) {
      const err = new Error('Invalid conversationId');
      err.code = 'INVALID_CONVERSATION_ID';
      throw err;
    }

    const brainEntry = findBrainEntry(conversationId);
    const linkedSummary = sessionStore
      ? sessionStore.findByConversationId?.(conversationId) ||
        sessionStore.list().find((s) => s.agyConversationId === conversationId || s.id === conversationId) ||
        null
      : null;
    const linkedSessionData = linkedSummary && sessionStore ? sessionStore.get(linkedSummary.id) : null;

    if (!brainEntry && !linkedSummary) {
      return null;
    }

    const { parentsMap, stateMap } = readMukaMetadata();
    const chatWithInternal = buildChatRecord({
      convId: linkedSummary?.agyConversationId || (brainEntry ? conversationId : null),
      brainEntry,
      linkedSession: linkedSummary,
      parentInfo: parentsMap[conversationId] || null,
      sentryState: stateMap.get(conversationId) || null,
      sessionStore,
    });
    const { _updatedAtMs, ...chat } = chatWithInternal;

    let allEvents = [];
    let truncatedByBytes = false;

    if (brainEntry && existsSync(brainEntry.transcriptPath)) {
      const st = statSync(brainEntry.transcriptPath);
      if (st.size > 0) {
        if (st.size <= maxBytes) {
          const raw = readRangeUtf8(brainEntry.transcriptPath, 0, st.size);
          allEvents = stepsToEvents(parseJsonLines(raw));
        } else {
          truncatedByBytes = true;
          let tailRaw = readRangeUtf8(brainEntry.transcriptPath, st.size - maxBytes, maxBytes);
          const firstNl = tailRaw.indexOf('\n');
          if (firstNl >= 0) tailRaw = tailRaw.slice(firstNl + 1);
          allEvents = stepsToEvents(parseJsonLines(tailRaw));
        }
      }
    }

    if (allEvents.length === 0 && linkedSessionData?.events?.length) {
      allEvents = cleanSessionEvents(linkedSessionData.events);
    } else if (
      brainEntry &&
      linkedSessionData?.events?.length &&
      brainEntry.source !== 'cli' &&
      (linkedSummary?.sourceConversationId === conversationId ||
        linkedSummary?.agyConversationId !== conversationId)
    ) {
      allEvents = [...allEvents, ...cleanSessionEvents(linkedSessionData.events)];
    } else if (
      brainEntry &&
      brainEntry.source === 'cli' &&
      linkedSessionData?.session?.status === 'running' &&
      linkedSessionData?.events?.length
    ) {
      const inFlight = extractInFlightEvents(linkedSessionData.events);
      if (inFlight.length > 0) {
        const tail = allEvents.slice(-30);
        const existingIds = new Set(tail.map((e) => e?.id).filter(Boolean));
        const existingToolIds = new Set(
          tail
            .filter((e) => e?.kind === 'tool_call' || e?.kind === 'tool_result')
            .map((e) => `${e.kind}:${e.toolCallId || e.id}`),
        );
        let lastTranscriptUserText = '';
        for (let i = tail.length - 1; i >= 0; i -= 1) {
          if (tail[i]?.kind === 'user_message' && tail[i].text) {
            lastTranscriptUserText = String(tail[i].text).trim();
            break;
          }
        }
        const toAppend = inFlight.filter((e) => {
          if (e.id && existingIds.has(e.id)) return false;
          if (
            (e.kind === 'tool_call' || e.kind === 'tool_result') &&
            existingToolIds.has(`${e.kind}:${e.toolCallId || e.id}`)
          ) {
            return false;
          }
          if (
            e.kind === 'user_message' &&
            lastTranscriptUserText &&
            String(e.text || '').trim() === lastTranscriptUserText
          ) {
            return false;
          }
          return true;
        });
        if (toAppend.length > 0) {
          allEvents = [...allEvents, ...toAppend];
        }
      }
    }

    const limit = Math.max(1, Number(maxEvents) || 400);
    const totalEvents = allEvents.length;
    const truncated = truncatedByBytes || totalEvents > limit;
    const events = totalEvents > limit ? allEvents.slice(totalEvents - limit) : allEvents;

    return {
      chat,
      session: linkedSessionData?.session || null,
      events,
      totalEvents,
      truncated,
    };
  }

  function isCliConversation(conversationId) {
    if (!isValidConversationId(conversationId)) return false;
    for (const root of getBrainRoots()) {
      if (root.source === 'cli' && existsSync(join(root.dir, conversationId))) {
        return true;
      }
    }
    return false;
  }

  function getConversationSource(conversationId) {
    if (!isValidConversationId(conversationId)) return null;
    return findBrainEntry(conversationId)?.source || null;
  }

  function buildHandoffContext(conversationId, { maxTurns = 12, maxChars = 6000 } = {}) {
    if (!isValidConversationId(conversationId)) return null;
    const transcript = getChatTranscript(conversationId, { sessionStore: null, maxEvents: 120 });
    if (!transcript || !Array.isArray(transcript.events) || transcript.events.length === 0) {
      return null;
    }

    const turns = [];
    for (const ev of transcript.events) {
      if (!ev || typeof ev !== 'object') continue;
      if (ev.kind === 'user_message' || ev.kind === 'assistant_message') {
        const text = String(ev.text || '').trim();
        if (!text) continue;
        const clipped = text.length > 900 ? `${text.slice(0, 900).trimEnd()}…` : text;
        const speaker = ev.kind === 'user_message' ? 'User' : 'Assistant';
        turns.push(`[${speaker}]: ${clipped}`);
      }
    }

    const recent = turns.slice(-maxTurns);
    if (recent.length === 0) return null;

    let body = recent.join('\n\n');
    if (body.length > maxChars) {
      body = body.slice(body.length - maxChars);
    }

    return [
      `[Continuing Antigravity Desktop/IDE conversation ${conversationId} via Antigravity Pocket. Recent context:]`,
      body,
      `[End of prior context. Respond directly to the user's new message below:]`,
    ].join('\n\n');
  }

  return {
    listAllChats,
    getChatTranscript,
    isCliConversation,
    getConversationSource,
    buildHandoffContext,
  };
}
