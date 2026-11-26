import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { isMockMode, resolveAgyBinary, sanitizeAgyModel } from './config.mjs';

export function buildAgyArgs({ prompt, agyConversationId, model, autoApprove = false }) {
  const args = ['-p', prompt, '--output-format', 'stream-json'];
  if (agyConversationId && typeof agyConversationId === 'string' && agyConversationId.trim()) {
    args.push('--conversation', agyConversationId.trim());
  }
  const validModel = sanitizeAgyModel(model);
  if (validModel) {
    args.push('--model', validModel);
  }
  if (autoApprove === true) {
    args.push('--dangerously-skip-permissions');
  } else {
    args.push('--mode', 'accept-edits');
  }
  return args;
}

export function killProcessTree(child) {
  return new Promise((resolve) => {
    if (!child || child.killed || child.exitCode !== null) {
      resolve();
      return;
    }

    const pid = child.pid;
    if (process.platform === 'win32' && pid) {
      execFile(
        'taskkill',
        ['/PID', String(pid), '/T', '/F'],
        { windowsHide: true },
        (err) => {
          if (err) {
            try {
              child.kill('SIGTERM');
            } catch {
              // Ignore if process already exited.
            }
          }
          resolve();
        },
      );
      return;
    }

    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore if already dead.
    }
    resolve();
  });
}

export function parseAgyStreamLine(rawLine, state) {
  const trimmed = String(rawLine ?? '').trim();
  if (!trimmed) return [];

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [
      {
        kind: 'status',
        text: trimmed,
        ts: new Date().toISOString(),
      },
    ];
  }

  if (!parsed || typeof parsed !== 'object') {
    return [];
  }

  const ts = new Date().toISOString();
  const events = [];

  if (parsed.event === 'init') {
    const convId = parsed.conversation_id || parsed.init?.conversation_id || null;
    if (convId) state.agyConversationId = convId;
    events.push({
      kind: 'init',
      agyConversationId: convId,
      model: parsed.init?.model ?? null,
      cwd: parsed.init?.cwd ?? null,
      ts,
    });
    return events;
  }

  if (parsed.event === 'step_update' && parsed.step_update) {
    const su = parsed.step_update;
    if (su.conversation_id && !state.agyConversationId) {
      state.agyConversationId = su.conversation_id;
    }

    const stepType = su.step_type;
    const stepState = su.state;
    const stepIndex = su.step_index;

    const thoughtText =
      typeof su.thinking_delta === 'string' && su.thinking_delta.length > 0
        ? su.thinking_delta
        : typeof su.thought === 'string' && su.thought.length > 0
          ? su.thought
          : null;

    if (thoughtText) {
      events.push({
        kind: 'thought',
        text: thoughtText,
        stepIndex,
        ts,
      });
    }

    if (stepType === 'agent_response') {
      if (typeof su.text_delta === 'string' && su.text_delta.length > 0) {
        state.accumulatedText += su.text_delta;
        events.push({
          kind: 'text_delta',
          text: su.text_delta,
          stepIndex,
          ts,
        });
      }
      return events;
    }

    if (stepType === 'thought' || stepType === 'thinking') {
      if (!thoughtText && typeof su.text_delta === 'string' && su.text_delta.length > 0) {
        events.push({
          kind: 'thought',
          text: su.text_delta,
          stepIndex,
          ts,
        });
      }
      return events;
    }

    if (stepType === 'tool') {
      const toolName = su.tool_name || su.tool_info?.name || 'tool';
      const toolCallId = String(stepIndex ?? crypto.randomUUID());
      if (stepState === 'ACTIVE') {
        events.push({
          kind: 'tool_call',
          toolCallId,
          toolName,
          toolArgs: su.tool_info?.parameters ?? su.tool_info?.args ?? {},
          ts,
        });
      } else if (stepState === 'DONE' || stepState === 'ERROR') {
        const isError = Boolean(
          stepState === 'ERROR' || su.tool_info?.is_error || su.tool_info?.error,
        );
        const toolOutput =
          su.tool_info?.output ?? su.tool_info?.error ?? '';
        events.push({
          kind: 'tool_result',
          toolCallId,
          toolName,
          toolOutput:
            typeof toolOutput === 'string' ? toolOutput : JSON.stringify(toolOutput),
          isError,
          durationSeconds: su.duration_seconds ?? null,
          ts,
        });
      }
      return events;
    }

    return events;
  }

  if (parsed.event === 'result' && parsed.result) {
    state.receivedResult = true;
    const res = parsed.result;
    const convId = res.conversation_id || parsed.conversation_id || state.agyConversationId || null;
    if (convId) state.agyConversationId = convId;

    if (res.status && res.status !== 'SUCCESS') {
      const errMsg = res.error || res.response || `agy failed with status ${res.status}`;
      state.resultError = errMsg;
      events.push({
        kind: 'error',
        error: errMsg,
        agyConversationId: convId,
        ts,
      });
      return events;
    }

    const finalText =
      typeof res.response === 'string' && res.response.length > 0
        ? res.response
        : state.accumulatedText;

    events.push({
      kind: 'assistant_message',
      text: finalText,
      agyConversationId: convId,
      usage: res.usage ?? null,
      durationSeconds: res.duration_seconds ?? null,
      ts,
    });
    events.push({
      kind: 'done',
      agyConversationId: convId,
      usage: res.usage ?? null,
      durationSeconds: res.duration_seconds ?? null,
      ts,
    });
    return events;
  }

  // Fallback for unrecognized JSON object lines
  if (typeof parsed.message === 'string' || typeof parsed.error === 'string') {
    events.push({
      kind: parsed.error ? 'error' : 'status',
      ...(parsed.error ? { error: parsed.error } : { text: parsed.message }),
      ts,
    });
  }
  return events;
}

function runMockAgy({ prompt, workspacePath, agyConversationId, model, onEvent }) {
  const runId = crypto.randomUUID();
  const isSlow = prompt.includes('[SLOW]');
  const stepDelay = isSlow ? 350 : 35;
  const resolvedConvId =
    agyConversationId && typeof agyConversationId === 'string' && agyConversationId.trim()
      ? agyConversationId.trim()
      : `mock-${crypto.randomUUID()}`;
  const isResumed = Boolean(agyConversationId);
  const chosenModel = model || 'gemini-3.8-flash-medium';

  let aborted = false;
  let settled = false;
  const timers = new Set();

  let resolveDone;
  const done = new Promise((res) => {
    resolveDone = res;
  });

  function safeEmit(evt) {
    if (aborted || settled) return;
    try {
      onEvent?.(evt);
    } catch {
      // Do not crash runner if observer throws.
    }
  }

  function finish(result) {
    if (settled) return;
    settled = true;
    for (const t of timers) clearTimeout(t);
    timers.clear();
    resolveDone(result);
  }

  const replyChunks = isSlow
    ? [
        'Running ',
        'slow ',
        'diagnostic ',
        'pass ',
        'across ',
        'the ',
        'workspace ',
        'files... ',
        `Done for: "${prompt.slice(0, 60)}".`,
      ]
    : [
        `Mock response from **${chosenModel}** `,
        isResumed ? `(resumed \`${resolvedConvId}\`) ` : '(new session) ',
        `in \`${workspacePath}\`.\n\n`,
        `Processed prompt: "${prompt.slice(0, 120)}"`,
      ];

  const fullText = replyChunks.join('');
  const steps = [
    () =>
      safeEmit({
        kind: 'init',
        agyConversationId: resolvedConvId,
        model: chosenModel,
        cwd: workspacePath,
        ts: new Date().toISOString(),
      }),
    () =>
      safeEmit({
        kind: 'thought',
        text: isResumed
          ? `Continuing conversation ${resolvedConvId} in ${workspacePath}.`
          : `Inspecting workspace ${workspacePath} before responding.`,
        stepIndex: 1,
        ts: new Date().toISOString(),
      }),
    () =>
      safeEmit({
        kind: 'tool_call',
        toolCallId: '2',
        toolName: 'list_dir',
        toolArgs: { DirectoryPath: workspacePath },
        ts: new Date().toISOString(),
      }),
    () =>
      safeEmit({
        kind: 'tool_result',
        toolCallId: '2',
        toolName: 'list_dir',
        toolOutput: `Listed ${workspacePath} (mock)`,
        isError: false,
        durationSeconds: 0.04,
        ts: new Date().toISOString(),
      }),
    ...replyChunks.map((chunk, idx) => () =>
      safeEmit({
        kind: 'text_delta',
        text: chunk,
        stepIndex: 3,
        chunkIndex: idx,
        ts: new Date().toISOString(),
      }),
    ),
    () => {
      safeEmit({
        kind: 'assistant_message',
        text: fullText,
        agyConversationId: resolvedConvId,
        durationSeconds: Number(((steps.length * stepDelay) / 1000).toFixed(2)),
        ts: new Date().toISOString(),
      });
      safeEmit({
        kind: 'done',
        agyConversationId: resolvedConvId,
        durationSeconds: Number(((steps.length * stepDelay) / 1000).toFixed(2)),
        ts: new Date().toISOString(),
      });
      finish({ status: 'idle', agyConversationId: resolvedConvId });
    },
  ];

  steps.forEach((fn, index) => {
    const t = setTimeout(() => {
      timers.delete(t);
      if (!aborted && !settled) {
        fn();
      }
    }, index * stepDelay);
    timers.add(t);
  });

  async function abort() {
    if (aborted || settled) return;
    aborted = true;
    for (const t of timers) clearTimeout(t);
    timers.clear();
    try {
      onEvent?.({
        kind: 'aborted',
        text: 'Run aborted by user',
        agyConversationId: resolvedConvId,
        ts: new Date().toISOString(),
      });
    } catch {
      // Ignore.
    }
    finish({ status: 'aborted', agyConversationId: resolvedConvId });
  }

  return { runId, abort, done };
}

export function startAgyRun({
  prompt,
  workspacePath,
  agyConversationId = null,
  model = null,
  autoApprove = false,
  agyBinary = resolveAgyBinary(),
  mockMode = isMockMode(),
  onEvent,
}) {
  if (mockMode) {
    return runMockAgy({ prompt, workspacePath, agyConversationId, model, onEvent });
  }

  const runId = crypto.randomUUID();
  if (!agyBinary) {
    const errMsg = 'agy.exe binary not found in PATH or %LOCALAPPDATA%\\agy\\bin\\agy.exe';
    try {
      onEvent?.({ kind: 'error', error: errMsg, ts: new Date().toISOString() });
    } catch {
      // Ignore.
    }
    return {
      runId,
      abort: async () => {},
      done: Promise.resolve({ status: 'error', agyConversationId, error: errMsg }),
    };
  }

  const args = buildAgyArgs({ prompt, agyConversationId, model, autoApprove });
  const state = {
    agyConversationId,
    accumulatedText: '',
    receivedResult: false,
    resultError: null,
  };

  let aborted = false;
  let settled = false;
  let child = null;
  const stderrLines = [];

  let resolveDone;
  const done = new Promise((res) => {
    resolveDone = res;
  });

  function emit(evt) {
    try {
      onEvent?.(evt);
    } catch {
      // Keep stream alive even if subscriber fails.
    }
  }

  function finish(result) {
    if (settled) return;
    settled = true;
    resolveDone(result);
  }

  try {
    child = spawn(agyBinary, args, {
      cwd: workspacePath,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const errMsg = err?.message || 'Failed to spawn agy process';
    emit({ kind: 'error', error: errMsg, ts: new Date().toISOString() });
    finish({ status: 'error', agyConversationId: state.agyConversationId, error: errMsg });
    return { runId, abort: async () => {}, done };
  }

  const stdoutDecoder = new StringDecoder('utf8');
  const stderrDecoder = new StringDecoder('utf8');
  let stdoutBuf = '';
  let stderrBuf = '';

  function handleStdoutLine(line) {
    if (aborted) return;
    const events = parseAgyStreamLine(line, state);
    for (const evt of events) {
      emit(evt);
    }
  }

  function handleStderrLine(line) {
    const trimmed = line.trim();
    if (!trimmed || aborted) return;
    stderrLines.push(trimmed);
    if (stderrLines.length > 20) stderrLines.shift();
    emit({
      kind: 'status',
      text: trimmed,
      stream: 'stderr',
      ts: new Date().toISOString(),
    });
  }

  child.stdout?.on('data', (chunk) => {
    stdoutBuf += typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk);
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() ?? '';
    for (const line of lines) {
      handleStdoutLine(line);
    }
  });

  child.stderr?.on('data', (chunk) => {
    stderrBuf += typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
    const lines = stderrBuf.split(/\r?\n/);
    stderrBuf = lines.pop() ?? '';
    for (const line of lines) {
      handleStderrLine(line);
    }
  });

  child.on('error', (err) => {
    if (aborted) {
      finish({ status: 'aborted', agyConversationId: state.agyConversationId });
      return;
    }
    const errMsg = err?.message || 'agy process error';
    emit({ kind: 'error', error: errMsg, ts: new Date().toISOString() });
    finish({ status: 'error', agyConversationId: state.agyConversationId, error: errMsg });
  });

  child.on('close', (code) => {
    stdoutBuf += stdoutDecoder.end();
    stderrBuf += stderrDecoder.end();
    if (stdoutBuf.trim()) handleStdoutLine(stdoutBuf);
    if (stderrBuf.trim()) handleStderrLine(stderrBuf);

    if (aborted) {
      finish({ status: 'aborted', agyConversationId: state.agyConversationId });
      return;
    }

    if (state.receivedResult) {
      if (state.resultError) {
        finish({
          status: 'error',
          agyConversationId: state.agyConversationId,
          error: state.resultError,
        });
      } else {
        finish({ status: 'idle', agyConversationId: state.agyConversationId });
      }
      return;
    }

    if (code !== 0) {
      const tail = stderrLines.slice(-3).join(' | ');
      const errMsg = `agy exited with code ${code}${tail ? `: ${tail}` : ''}`;
      emit({ kind: 'error', error: errMsg, ts: new Date().toISOString() });
      finish({ status: 'error', agyConversationId: state.agyConversationId, error: errMsg });
      return;
    }

    if (state.accumulatedText) {
      emit({
        kind: 'assistant_message',
        text: state.accumulatedText,
        agyConversationId: state.agyConversationId,
        ts: new Date().toISOString(),
      });
    }
    emit({
      kind: 'done',
      agyConversationId: state.agyConversationId,
      ts: new Date().toISOString(),
    });
    finish({ status: 'idle', agyConversationId: state.agyConversationId });
  });

  async function abort() {
    if (aborted || settled) return;
    aborted = true;
    emit({
      kind: 'aborted',
      text: 'Run aborted by user',
      agyConversationId: state.agyConversationId,
      ts: new Date().toISOString(),
    });
    await killProcessTree(child);
    finish({ status: 'aborted', agyConversationId: state.agyConversationId });
  }

  return { runId, abort, done };
}
