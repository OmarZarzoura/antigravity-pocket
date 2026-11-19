import React, { useState } from 'react';
import {
  Wrench,
  CheckCircle2,
  XCircle,
  Loader2,
  ChevronDown,
  ChevronRight,
} from 'lucide-react';

function formatValue(val) {
  if (val === undefined || val === null) return '';
  if (typeof val === 'string') return val;
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

function summarizeArgs(args) {
  if (args === undefined || args === null || args === '') return '';
  if (typeof args === 'string') {
    return args.length > 72 ? `${args.slice(0, 72)}...` : args;
  }
  if (typeof args === 'object') {
    const entries = Object.entries(args);
    if (entries.length === 0) return '';
    const first = entries
      .slice(0, 2)
      .map(([k, v]) => {
        const str = typeof v === 'string' ? v : JSON.stringify(v);
        const clipped = str && str.length > 36 ? `${str.slice(0, 36)}...` : str;
        return `${k}: ${clipped}`;
      })
      .join(', ');
    return entries.length > 2 ? `${first}, +${entries.length - 2}` : first;
  }
  return String(args);
}

export default function ToolCard({ call, result }) {
  const [expanded, setExpanded] = useState(false);

  const toolName =
    call?.toolName || call?.name || result?.toolName || result?.name || 'Tool';
  const args = call?.toolArgs ?? call?.args ?? call?.input ?? call?.arguments;
  const argsPreview = summarizeArgs(args);

  const isError = Boolean(result?.isError || result?.error || call?.isError);
  const isDone = Boolean(result);
  const outputText = formatValue(
    result?.toolOutput ?? result?.output ?? result?.result ?? result?.content ?? result?.error ?? '',
  );
  const argsText = formatValue(args);

  const statusClass = isError
    ? 'tool-error'
    : isDone
      ? 'tool-done'
      : 'tool-running';

  return (
    <div className={`tool-card ${statusClass}`}>
      <button
        type="button"
        className="tool-card-header"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
      >
        <div className="tool-card-left">
          <span className="tool-status-icon">
            {isError ? (
              <XCircle size={16} />
            ) : isDone ? (
              <CheckCircle2 size={16} />
            ) : (
              <Loader2 size={16} className="spin" />
            )}
          </span>
          <Wrench size={14} className="tool-wrench" />
          <div className="tool-title-wrap">
            <span className="tool-name">{toolName}</span>
            {argsPreview && <span className="tool-args-preview">{argsPreview}</span>}
          </div>
        </div>
        <span className="tool-chevron">
          {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        </span>
      </button>

      {expanded && (
        <div className="tool-card-body">
          {argsText && (
            <div className="tool-section">
              <div className="tool-section-label">Arguments</div>
              <pre className="tool-pre">{argsText}</pre>
            </div>
          )}
          {outputText ? (
            <div className="tool-section">
              <div className="tool-section-label">
                {isError ? 'Error Output' : 'Result'}
              </div>
              <pre className="tool-pre">{outputText}</pre>
            </div>
          ) : (
            !isDone && <div className="tool-pending-note">Waiting for tool output...</div>
          )}
        </div>
      )}
    </div>
  );
}
