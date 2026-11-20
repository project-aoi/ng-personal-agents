// Unified Thinking + Grouped ToolTraceGroup renderer used identically for BOTH
// live ActiveTurnSnapshot AND persisted MessageDto.trace.

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Loader2,
  Wrench,
} from 'lucide-react';
import type { ToolTraceStep } from '../../shared/protocol';
import { formatDurationMs } from '../utils/format';

export interface TurnTraceProps {
  thinkingText?: string;
  tools: ToolTraceStep[];
  isLive?: boolean;
  /** True once prose text has started streaming; auto-collapses live thinking unless user pinned it open. */
  hasProse?: boolean;
}

function summarizeToolNames(tools: ToolTraceStep[]): string {
  const unique: string[] = [];
  for (const t of tools) {
    if (!unique.includes(t.toolName)) unique.push(t.toolName);
    if (unique.length >= 4) break;
  }
  const extra = new Set(tools.map((t) => t.toolName)).size - unique.length;
  return extra > 0 ? `${unique.join(', ')} +${extra}` : unique.join(', ');
}

function totalToolDurationMs(tools: ToolTraceStep[], nowMs: number): number {
  let sum = 0;
  for (const t of tools) {
    if (typeof t.durationMs === 'number') {
      sum += t.durationMs;
    } else if (typeof t.endedAt === 'number') {
      sum += Math.max(0, t.endedAt - t.startedAt);
    } else {
      sum += Math.max(0, nowMs - t.startedAt);
    }
  }
  return sum;
}

function formatInputPreview(step: ToolTraceStep): string | null {
  if (step.input && Object.keys(step.input).length > 0) {
    try {
      return JSON.stringify(step.input, null, 2);
    } catch {
      return step.inputSummary ?? null;
    }
  }
  return step.inputSummary ?? null;
}

function ToolStepRow({ step, nowMs }: { step: ToolTraceStep; nowMs: number }) {
  const [expanded, setExpanded] = useState(false);
  const running = step.endedAt === undefined && step.durationMs === undefined;
  const durMs =
    typeof step.durationMs === 'number'
      ? step.durationMs
      : typeof step.endedAt === 'number'
        ? Math.max(0, step.endedAt - step.startedAt)
        : Math.max(0, nowMs - step.startedAt);

  const inputPreview = formatInputPreview(step);
  const hasDetail = Boolean(inputPreview || step.outputSummary);

  return (
    <div className="tool-step">
      <button
        type="button"
        className="tool-step-head"
        onClick={() => hasDetail && setExpanded((v) => !v)}
        disabled={!hasDetail}
        aria-expanded={hasDetail ? expanded : undefined}
      >
        {running ? (
          <Loader2 size={13} className="spin" style={{ color: 'var(--emerald)', flexShrink: 0 }} />
        ) : step.isError ? (
          <AlertCircle size={13} style={{ color: 'var(--crimson)', flexShrink: 0 }} />
        ) : (
          <Check size={13} style={{ color: 'var(--emerald)', flexShrink: 0 }} />
        )}
        <span className="tool-step-name">{step.toolName}</span>
        {step.inputSummary && <span className="tool-step-arg">{step.inputSummary}</span>}
        <span className="tool-step-dur tabular">{formatDurationMs(durMs)}</span>
        {hasDetail &&
          (expanded ? (
            <ChevronDown size={13} className="subtle" />
          ) : (
            <ChevronRight size={13} className="subtle" />
          ))}
      </button>

      {expanded && hasDetail && (
        <div className="tool-step-detail">
          {inputPreview && (
            <div>
              <div className="subtle" style={{ fontSize: 10.5, marginBottom: 3 }}>
                输入参数
              </div>
              <pre className="tool-step-pre">{inputPreview}</pre>
            </div>
          )}
          {step.outputSummary && (
            <div>
              <div
                style={{
                  fontSize: 10.5,
                  marginBottom: 3,
                  color: step.isError ? 'var(--crimson)' : 'var(--text-3)',
                }}
              >
                {step.isError ? '错误输出' : '执行结果'}
              </div>
              <pre className="tool-step-pre">{step.outputSummary}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function TurnTrace({ thinkingText, tools, isLive = false, hasProse = false }: TurnTraceProps) {
  const hasThinking = Boolean(thinkingText && thinkingText.trim().length > 0);
  const hasTools = tools.length > 0;

  // Live thinking starts expanded while prose hasn't begun, then auto-collapses once prose starts
  // (unless the user explicitly toggled it).
  const userToggledThinkingRef = useRef(false);
  const [thinkingOpen, setThinkingOpen] = useState(isLive && !hasProse);
  const [toolsOpen, setToolsOpen] = useState(isLive);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const hasRunningTool = useMemo(
    () => tools.some((t) => t.endedAt === undefined && t.durationMs === undefined),
    [tools],
  );

  useEffect(() => {
    if (!isLive || !hasRunningTool) return;
    const id = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(id);
  }, [isLive, hasRunningTool]);

  useEffect(() => {
    if (isLive && hasProse && !userToggledThinkingRef.current) {
      setThinkingOpen(false);
    }
  }, [isLive, hasProse]);

  const thinkingBodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (isLive && thinkingOpen && thinkingBodyRef.current) {
      thinkingBodyRef.current.scrollTop = thinkingBodyRef.current.scrollHeight;
    }
  }, [isLive, thinkingOpen, thinkingText]);

  if (!hasThinking && !hasTools) return null;

  const failedCount = tools.filter((t) => t.isError).length;
  const activeTool = tools.find((t) => t.endedAt === undefined && t.durationMs === undefined);
  const totalDur = hasTools ? totalToolDurationMs(tools, nowMs) : 0;

  return (
    <div className="trace-stack">
      {hasThinking && (
        <div className="trace-drawer">
          <button
            type="button"
            className="trace-head"
            aria-expanded={thinkingOpen}
            onClick={() => {
              userToggledThinkingRef.current = true;
              setThinkingOpen((v) => !v);
            }}
          >
            {isLive && !hasProse ? (
              <Loader2 size={13} className="spin" style={{ color: 'var(--text-2)', flexShrink: 0 }} />
            ) : (
              <Brain size={13} className="subtle" style={{ flexShrink: 0 }} />
            )}
            <span className="trace-summary">
              {isLive && !hasProse ? '正在思考…' : '思考过程'}
            </span>
            {thinkingOpen ? (
              <ChevronDown size={13} className="subtle" />
            ) : (
              <ChevronRight size={13} className="subtle" />
            )}
          </button>
          {thinkingOpen && (
            <div ref={thinkingBodyRef} className="trace-thinking-body">
              {thinkingText}
            </div>
          )}
        </div>
      )}

      {hasTools && (
        <div className="trace-drawer">
          <button
            type="button"
            className="trace-head"
            aria-expanded={toolsOpen}
            onClick={() => setToolsOpen((v) => !v)}
          >
            {activeTool ? (
              <Loader2 size={13} className="spin" style={{ color: 'var(--emerald)', flexShrink: 0 }} />
            ) : (
              <Wrench size={13} className="subtle" style={{ flexShrink: 0 }} />
            )}
            <span className="trace-summary">
              {activeTool
                ? `正在运行 ${activeTool.toolName} · 共 ${tools.length} 步`
                : `${tools.length} 步工具调用 · ${summarizeToolNames(tools)}`}
            </span>
            {failedCount > 0 && <span className="badge err">{failedCount} 失败</span>}
            <span className="tool-step-dur tabular">{formatDurationMs(totalDur)}</span>
            {toolsOpen ? (
              <ChevronDown size={13} className="subtle" />
            ) : (
              <ChevronRight size={13} className="subtle" />
            )}
          </button>
          {toolsOpen && (
            <div className="trace-tools-list">
              {tools.map((step) => (
                <ToolStepRow key={step.toolUseId} step={step} nowMs={nowMs} />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
