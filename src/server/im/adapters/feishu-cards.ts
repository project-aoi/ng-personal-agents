import { randomUUID } from 'node:crypto';
import type {
  LiveProgressHandle,
  LiveStreamFinishResult,
  LiveStreamHandle,
  OutboundTarget,
  TurnProgressSnapshot,
} from '../types.js';

export const STREAMING_CONTENT_ELEMENT_ID = 'ngpa_reply_content';
export const STREAMING_PRINT_FREQUENCY_MS = 40;
export const STREAMING_PRINT_STEP = 10;
export const MODEL_CARD_ACTION = 'model_config';
export const MODEL_CARD_DEFAULT_VALUE = '__default__';
export const MODEL_CARD_MAX_OPTIONS = 40;

const MAX_PANEL_CHARS = 24_000;
const MAX_ERROR_CHARS = 8_000;
const DEFAULT_PROGRESS_THROTTLE_MS = 2_000;
const DEFAULT_PROGRESS_DELETE_DELAY_MS = 15_000;
const DEFAULT_STREAM_COALESCE_MS = 400;
const DEFAULT_STREAM_RENEW_MS = 100_000; // Renew before CardKit's ~120s lease
const STOP_ACTION_TTL_MS = 6 * 60 * 60 * 1000;

export type ReplyCardState = 'streaming' | 'completed' | 'aborted';
export type ProgressDisplayState = 'active' | 'completed' | 'aborted' | 'failed';

export interface FeishuCardApiResponse {
  code?: number;
  msg?: string;
  message_id?: string;
  data?: {
    card_id?: string;
    message_id?: string;
  };
}

/**
 * Narrow Feishu API client surface required by card controllers.
 * Both `@larksuiteoapi/node-sdk`'s `lark.Client` and lightweight mocks satisfy this interface.
 */
export interface FeishuCardClient {
  im: {
    v1: {
      message: {
        create(args: {
          params: { receive_id_type: string };
          data: {
            receive_id: string;
            msg_type: string;
            content: string;
            uuid?: string;
          };
        }): Promise<unknown>;
        reply(args: {
          path: { message_id: string };
          data: {
            content: string;
            msg_type: string;
            reply_in_thread?: boolean;
            uuid?: string;
          };
        }): Promise<unknown>;
        patch(args: {
          path: { message_id: string };
          data: { content: string };
        }): Promise<unknown>;
        delete(args: {
          path: { message_id: string };
        }): Promise<unknown>;
      };
    };
  };
  cardkit?: {
    v1: {
      card: {
        create(args: {
          data: { type: 'card_json'; data: string };
        }): Promise<unknown>;
        settings(args: {
          path: { card_id: string };
          data: { settings: string; sequence: number; uuid?: string };
        }): Promise<unknown>;
        update(args: {
          path: { card_id: string };
          data: {
            card: { type: 'card_json'; data: string };
            sequence: number;
            uuid?: string;
          };
        }): Promise<unknown>;
      };
      cardElement: {
        content(args: {
          path: { card_id: string; element_id: string };
          data: { content: string; sequence: number; uuid?: string };
        }): Promise<unknown>;
      };
    };
  };
}

// ─── Feishu Audit 230028 Helpers ───────────────────────────────

/**
 * Feishu content audit error `230028` flags email-like `user@domain.tld` patterns as sensitive data.
 */
export function isFeishuAudit230028(err: unknown): boolean {
  const candidate = err as {
    code?: number;
    response?: { data?: { code?: number } };
    message?: string;
  } | null;
  if (candidate?.response?.data?.code === 230028) return true;
  if (candidate?.code === 230028) return true;
  const text = err instanceof Error ? err.message : String(err ?? '');
  return text.includes('230028');
}

export function sanitizeEmailsForFeishuAudit(text: string): string {
  const sanitized = text.replace(
    /([a-zA-Z0-9._%+-]+)@([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g,
    '$1\uFF20$2',
  );
  if (sanitized === text) return text;
  return (
    sanitized +
    '\n\n> ⚠️ 消息中的 @ 已替换为全角＠以通过飞书安全审计，复制时请替换回半角 @'
  );
}

export function isMissingFeishuMessageError(err: unknown): boolean {
  const text = (
    err instanceof Error
      ? `${err.message} ${err.stack ?? ''}`
      : (() => {
          try {
            return JSON.stringify(err);
          } catch {
            return String(err);
          }
        })()
  ).toLowerCase();
  return (
    text.includes('message not found') ||
    text.includes('message has been deleted') ||
    text.includes('230001') ||
    text.includes('230011')
  );
}

function assertLarkOk(res: unknown, op: string): FeishuCardApiResponse {
  const parsed = (res ?? {}) as FeishuCardApiResponse;
  if (typeof parsed.code === 'number' && parsed.code !== 0) {
    const err = new Error(
      `${op} failed (${parsed.code}): ${parsed.msg ?? 'unknown error'}`,
    ) as Error & { code: number };
    err.code = parsed.code;
    throw err;
  }
  return parsed;
}

function extractMessageId(res: unknown): string | null {
  const parsed = (res ?? {}) as FeishuCardApiResponse;
  return parsed.data?.message_id ?? parsed.message_id ?? null;
}

function shouldReplyInThread(target: OutboundTarget): boolean {
  return target.replyInThread === true || Boolean(target.threadId?.trim());
}

// ─── Card JSON 2.0 Builders ────────────────────────────────────

function plain(content: string): Record<string, unknown> {
  return { tag: 'plain_text', content };
}

function markdown(
  content: string,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  return { tag: 'markdown', content, ...extra };
}

function metaLine(content: string): Record<string, unknown> {
  return markdown(`<font color='grey'>${content}</font>`, {
    text_size: 'notation',
  });
}

function compactLine(value: string, max = 80): string {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m${seconds % 60}s`;
}

function cleanErrorText(value: string): string {
  return value
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n?/g, '\n')
    .trim();
}

function escapeInlineMarkdown(value: string): string {
  return value.replace(/([\\`*_[\]<>])/g, '\\$1');
}

function fitPanelLines(lines: string[]): string {
  const full = lines.join('\n');
  if (full.length <= MAX_PANEL_CHARS) return full;

  const kept: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const next = lines[i] ?? '';
    if (used + next.length + 1 > MAX_PANEL_CHARS - 80) break;
    kept.unshift(next);
    used += next.length + 1;
  }
  const omitted = lines.length - kept.length;
  return `*内容过长，已省略最早 ${omitted} 条记录。*\n${kept.join('\n')}`;
}

function collapsiblePanel(
  title: string,
  content: string,
  iconToken?: string,
): Record<string, unknown> {
  return {
    tag: 'collapsible_panel',
    expanded: false,
    header: {
      title: plain(title),
      ...(iconToken
        ? {
            icon: { tag: 'standard_icon', token: iconToken },
            icon_position: 'left',
          }
        : {}),
      padding: '4px 0px 4px 0px',
    },
    padding: '4px 0px 6px 0px',
    elements: [markdown(content || '暂无记录', { text_size: 'notation' })],
  };
}

export function buildStaticReplyCard(
  text: string,
  state: ReplyCardState = 'completed',
  extraElements?: Array<Record<string, unknown>>,
): Record<string, unknown> {
  const body = text.trim() || '...';
  const elements: Array<Record<string, unknown>> = [
    markdown(body, { element_id: STREAMING_CONTENT_ELEMENT_ID }),
  ];
  if (state === 'streaming') {
    elements.push(metaLine('生成中…'));
  } else if (state === 'aborted') {
    elements.push(
      markdown("<font color='orange'>已中断</font>", { text_size: 'notation' }),
    );
  }
  if (extraElements?.length) elements.push(...extraElements);

  return {
    schema: '2.0',
    config: {
      width_mode: 'fill',
      update_multi: true,
      enable_forward: true,
      streaming_mode: false,
      summary: { content: compactLine(body, 80) || '回复' },
    },
    body: {
      direction: 'vertical',
      padding: '12px 16px 12px 16px',
      vertical_spacing: '8px',
      elements,
    },
  };
}

export function buildCardKitStreamingCard(text: string): Record<string, unknown> {
  return {
    schema: '2.0',
    config: {
      streaming_mode: true,
      streaming_config: {
        print_frequency_ms: { default: STREAMING_PRINT_FREQUENCY_MS },
        print_step: { default: STREAMING_PRINT_STEP },
        print_strategy: 'fast',
      },
      width_mode: 'fill',
      update_multi: true,
      summary: { content: '回复生成中' },
    },
    body: {
      padding: '12px 16px 14px 16px',
      elements: [
        markdown(text.trim() || '...', {
          element_id: STREAMING_CONTENT_ELEMENT_ID,
        }),
      ],
    },
  };
}

export interface ProgressCardBuildInput {
  title?: string;
  modelLabel?: string;
  snapshot: TurnProgressSnapshot;
  displayState: ProgressDisplayState;
  detail?: string;
  stopActionId?: string;
  now?: number;
}

export function buildProgressCard(
  input: ProgressCardBuildInput,
): Record<string, unknown> {
  const now = input.now ?? Date.now();
  const { snapshot, displayState } = input;
  const elapsedMs = Math.max(0, now - snapshot.startedAt);
  const errorDetail =
    displayState === 'failed'
      ? cleanErrorText(input.detail || snapshot.error || '执行失败')
      : undefined;

  const statusLabel =
    displayState === 'active'
      ? snapshot.status || '执行中'
      : displayState === 'completed'
        ? '已完成'
        : displayState === 'failed'
          ? '执行失败'
          : input.detail || '已中断';

  const template = displayState === 'failed' ? 'red' : 'grey';
  const title = compactLine(input.title || 'Agent 执行', 48) || 'Agent 执行';

  const metaParts = [statusLabel, formatElapsed(elapsedMs)];
  if (input.modelLabel || snapshot.model) {
    metaParts.push(compactLine(input.modelLabel || snapshot.model || '', 24));
  } else {
    metaParts.push(snapshot.runner);
  }

  const elements: Array<Record<string, unknown>> = [
    metaLine(metaParts.join(' · ')),
  ];

  if (errorDetail) {
    const firstLine =
      errorDetail
        .split('\n')
        .map((l) => l.trim())
        .find(Boolean) ?? '执行失败';
    const fitted =
      errorDetail.length <= MAX_ERROR_CHARS
        ? errorDetail
        : `${errorDetail.slice(0, MAX_ERROR_CHARS)}\n\n[错误详情过长，已截断]`;
    elements.push(
      markdown(
        `<font color='red'>**执行失败**</font>\n${escapeInlineMarkdown(compactLine(firstLine, 110))}`,
      ),
      collapsiblePanel(
        '错误详情',
        `\`\`\`text\n${fitted.replace(/```/g, '``\u200b`')}\n\`\`\``,
        'warning_outlined',
      ),
    );
  }

  const activeTools = snapshot.tools.filter((t) => t.endedAt === undefined);
  const completedTools = snapshot.tools.filter((t) => t.endedAt !== undefined);

  if (displayState === 'active') {
    for (const tool of activeTools) {
      const toolElapsed = formatElapsed(now - tool.startedAt);
      elements.push(
        markdown(
          `**${tool.toolName}**${tool.inputSummary ? ` \`${compactLine(tool.inputSummary, 70)}\`` : ''} <font color='grey'>· ${toolElapsed}</font>`,
        ),
      );
    }
    if (activeTools.length === 0 && snapshot.thinkingText.trim()) {
      elements.push(metaLine('正在思考…'));
    }
  }

  if (snapshot.thinkingText.trim()) {
    const thinking = snapshot.thinkingText.trim().replace(/\n{3,}/g, '\n\n');
    elements.push(
      collapsiblePanel(
        '思考过程',
        thinking.length <= MAX_PANEL_CHARS
          ? thinking
          : `${thinking.slice(0, MAX_PANEL_CHARS)}\n\n*后续内容过长，已截断。*`,
      ),
    );
  }

  if (snapshot.tools.length > 0) {
    const lines = [
      ...completedTools.map((tool) => {
        const icon = tool.isError ? '❌' : '✅';
        const summary = tool.inputSummary
          ? ` — \`${compactLine(tool.inputSummary, 100)}\``
          : '';
        const dur =
          tool.durationMs !== undefined ? ` · ${formatElapsed(tool.durationMs)}` : '';
        return `${icon} **${tool.toolName}**${summary}${dur}`;
      }),
      ...activeTools.map((tool) => {
        const summary = tool.inputSummary
          ? ` — \`${compactLine(tool.inputSummary, 100)}\``
          : '';
        return `⏳ **${tool.toolName}**${summary} · ${formatElapsed(now - tool.startedAt)}`;
      }),
    ];
    elements.push(
      collapsiblePanel(`工具调用 (${snapshot.tools.length})`, fitPanelLines(lines)),
    );
  }

  if (displayState === 'active' && input.stopActionId) {
    elements.push({
      tag: 'button',
      text: plain('停止'),
      type: 'default',
      size: 'small',
      width: 'default',
      behaviors: [
        {
          type: 'callback',
          value: {
            action: 'stop_turn',
            action_id: input.stopActionId,
          },
        },
      ],
      confirm: {
        title: plain('停止当前执行？'),
        text: plain('已完成的工作会保留，当前运行中的步骤将被中断。'),
      },
    });
  }

  return {
    schema: '2.0',
    config: {
      width_mode: 'fill',
      update_multi: true,
      enable_forward_interaction: false,
      summary: { content: `${title} · ${statusLabel}` },
    },
    header: {
      title: plain(title),
      template,
      icon: {
        tag: 'standard_icon',
        token:
          displayState === 'active'
            ? 'loading_outlined'
            : displayState === 'completed'
              ? 'yes_outlined'
              : 'warning_outlined',
      },
      padding: '10px 16px 10px 16px',
    },
    body: {
      direction: 'vertical',
      padding: '10px 16px 12px 16px',
      vertical_spacing: '8px',
      elements,
    },
  };
}

// ─── Interactive `/model` Card Builder ─────────────────────────

export interface ModelCardOption {
  value: string;
  label: string;
}

export interface ModelCardField {
  field: 'runner' | 'model' | 'effort' | 'variant';
  label: string;
  placeholder: string;
  selected: string | null;
  options: ModelCardOption[];
  confirm?: { title: string; text: string };
}

export interface ModelCardData {
  locationLine: string;
  summaryLines: string[];
  fields: ModelCardField[];
  sessionId: string;
  bindingKey: string;
  note?: string;
  warning?: string;
}

function buildModelSelectElement(
  field: ModelCardField,
  baseActionValue: Record<string, unknown>,
): { element: Record<string, unknown>; truncated: number } {
  let visible = field.options.slice(0, MODEL_CARD_MAX_OPTIONS);
  const truncated = Math.max(0, field.options.length - MODEL_CARD_MAX_OPTIONS);

  // Never drop the active selection during truncation
  if (
    field.selected &&
    !visible.some((opt) => opt.value === field.selected) &&
    field.options.some((opt) => opt.value === field.selected)
  ) {
    const current = field.options.find((opt) => opt.value === field.selected)!;
    visible = [current, ...visible.slice(0, MODEL_CARD_MAX_OPTIONS - 1)];
  }

  const options = visible.map((opt) => ({
    text: plain(compactLine(opt.label, 60)),
    value: opt.value,
  }));
  const selected =
    field.selected && options.some((opt) => opt.value === field.selected)
      ? field.selected
      : undefined;

  return {
    truncated,
    element: {
      tag: 'select_static',
      name: `ngpa_model_${field.field}`,
      placeholder: plain(field.placeholder),
      width: 'fill',
      ...(selected ? { initial_option: selected } : {}),
      options,
      ...(field.confirm
        ? {
            confirm: {
              title: plain(field.confirm.title),
              text: plain(field.confirm.text),
            },
          }
        : {}),
      behaviors: [
        {
          type: 'callback',
          value: { ...baseActionValue, field: field.field },
        },
      ],
    },
  };
}

export function buildModelConfigCard(
  data: ModelCardData,
): Record<string, unknown> {
  const baseActionValue = {
    action: MODEL_CARD_ACTION,
    sessionId: data.sessionId,
    bindingKey: data.bindingKey,
  };

  const elements: Array<Record<string, unknown>> = [
    markdown(`**${data.locationLine}**`),
  ];
  if (data.summaryLines.length > 0) {
    elements.push(markdown(data.summaryLines.join('\n')));
  }
  elements.push({ tag: 'hr' });

  for (const field of data.fields) {
    if (field.options.length === 0) continue;
    elements.push(metaLine(field.label));
    const { element, truncated } = buildModelSelectElement(field, baseActionValue);
    elements.push(element);
    if (truncated > 0) {
      elements.push(
        metaLine(`还有 ${truncated} 个选项未列出，可用 /model 命令指定`),
      );
    }
  }

  if (data.warning) {
    elements.push(
      markdown(`<font color='orange'>${data.warning}</font>`, {
        text_size: 'notation',
      }),
    );
  }
  if (data.note) {
    elements.push(metaLine(data.note));
  }

  elements.push({
    tag: 'button',
    text: plain('重置为默认'),
    type: 'text',
    size: 'small',
    width: 'default',
    behaviors: [
      {
        type: 'callback',
        value: { ...baseActionValue, field: 'reset' },
      },
    ],
    confirm: {
      title: plain('重置模型配置？'),
      text: plain('将清除 model / effort / variant 覆盖，runner 保持不变。'),
    },
  });

  return {
    schema: '2.0',
    config: {
      width_mode: 'fill',
      update_multi: true,
      enable_forward_interaction: false,
      summary: { content: `模型配置 · ${compactLine(data.locationLine, 40)}` },
    },
    header: {
      title: plain('⚙️ 模型配置'),
      template: 'blue',
      padding: '10px 16px 10px 16px',
    },
    body: {
      direction: 'vertical',
      padding: '10px 16px 12px 16px',
      vertical_spacing: '8px',
      elements,
    },
  };
}

// ─── One-Time Stop Action Capability Registry ──────────────────

export type StopActionOutcome = 'stopped' | 'already_finished' | 'invalid';

interface StopActionEntry {
  expiresAt: number;
  run: () => Promise<boolean>;
}

export class FeishuStopRegistry {
  private readonly entries = new Map<string, StopActionEntry>();

  register(onStop: () => Promise<boolean>, ttlMs = STOP_ACTION_TTL_MS): string {
    const now = Date.now();
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(id);
    }
    const actionId = randomUUID();
    this.entries.set(actionId, { expiresAt: now + ttlMs, run: onStop });
    return actionId;
  }

  clear(actionId: string | undefined): void {
    if (actionId) this.entries.delete(actionId);
  }

  async consume(value: unknown): Promise<StopActionOutcome> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return 'invalid';
    }
    const record = value as Record<string, unknown>;
    if (record.action !== 'stop_turn' || typeof record.action_id !== 'string') {
      return 'invalid';
    }
    const entry = this.entries.get(record.action_id);
    if (!entry || entry.expiresAt <= Date.now()) {
      this.entries.delete(record.action_id);
      return 'already_finished';
    }
    // Delete BEFORE invoking so retries/double-clicks cannot stop a later turn
    this.entries.delete(record.action_id);
    return (await entry.run()) ? 'stopped' : 'already_finished';
  }
}

export const defaultFeishuStopRegistry = new FeishuStopRegistry();

// ─── Progress Card Live Handle ─────────────────────────────────

export interface FeishuProgressHandleOptions {
  client: FeishuCardClient;
  target: OutboundTarget;
  title?: string;
  modelLabel?: string;
  onStop?: () => Promise<boolean>;
  stopRegistry?: FeishuStopRegistry;
  flushIntervalMs?: number;
  completionDeleteDelayMs?: number;
  onCardTracked?: (messageId: string) => void;
  onCardUntracked?: (messageId: string) => void;
}

export class FeishuProgressCardHandle implements LiveProgressHandle {
  private readonly client: FeishuCardClient;
  private readonly target: OutboundTarget;
  private readonly title?: string;
  private readonly modelLabel?: string;
  private readonly stopRegistry: FeishuStopRegistry;
  private readonly flushIntervalMs: number;
  private readonly completionDeleteDelayMs: number;
  private readonly onCardTracked?: (messageId: string) => void;
  private readonly onCardUntracked?: (messageId: string) => void;

  private state: 'idle' | 'creating' | 'active' | 'completed' | 'aborted' | 'failed' = 'idle';
  private messageId: string | null = null;
  private latestSnapshot: TurnProgressSnapshot | null = null;
  private dirty = false;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private deleteTimer: ReturnType<typeof setTimeout> | null = null;
  private lastFlushAt = 0;
  private patchFailures = 0;
  private readonly maxPatchFailures = 3;
  private stopActionId?: string;
  private operationQueue: Promise<void> = Promise.resolve();

  constructor(opts: FeishuProgressHandleOptions) {
    this.client = opts.client;
    this.target = opts.target;
    this.title = opts.title;
    this.modelLabel = opts.modelLabel;
    this.stopRegistry = opts.stopRegistry ?? defaultFeishuStopRegistry;
    this.flushIntervalMs = opts.flushIntervalMs ?? DEFAULT_PROGRESS_THROTTLE_MS;
    this.completionDeleteDelayMs =
      opts.completionDeleteDelayMs ?? DEFAULT_PROGRESS_DELETE_DELAY_MS;
    this.onCardTracked = opts.onCardTracked;
    this.onCardUntracked = opts.onCardUntracked;
    if (opts.onStop) {
      this.stopActionId = this.stopRegistry.register(opts.onStop);
    }
  }

  get currentMessageId(): string | null {
    return this.messageId;
  }

  update(snapshot: TurnProgressSnapshot): void {
    if (
      this.state === 'completed' ||
      this.state === 'aborted' ||
      this.state === 'failed'
    ) {
      return;
    }

    this.latestSnapshot = snapshot;
    const meaningful =
      snapshot.tools.length > 0 ||
      snapshot.thinkingText.trim().length > 0 ||
      Boolean(snapshot.error);
    if (!meaningful && this.state === 'idle') return;

    this.dirty = true;
    if (this.state === 'idle') {
      this.state = 'creating';
      void this.enqueue(async () => {
        if (this.state !== 'creating' || !this.latestSnapshot) return;
        try {
          await this.createCard('active');
          if (this.state === 'creating') {
            this.state = 'active';
            this.lastFlushAt = Date.now();
            if (this.dirty) this.scheduleFlush();
          }
        } catch {
          this.state = 'idle';
        }
      });
      return;
    }

    if (this.state === 'active') {
      this.scheduleFlush();
    }
  }

  async finish(
    status: 'completed' | 'aborted' | 'failed',
    detail?: string,
  ): Promise<void> {
    if (
      this.state === 'completed' ||
      this.state === 'aborted' ||
      this.state === 'failed'
    ) {
      return;
    }
    const prevState = this.state;
    this.state = status;
    this.clearFlushTimer();
    this.stopRegistry.clear(this.stopActionId);
    this.stopActionId = undefined;

    await this.enqueue(async () => {
      if (!this.latestSnapshot && status !== 'failed') return;

      if (this.messageId) {
        try {
          await this.patchCard(status, detail);
        } catch {
          // Best-effort final patch
        }
        if (status === 'completed') {
          this.scheduleDelete(this.messageId);
        } else {
          // Keep aborted/failed diagnostics visible; remove from stale cleanup tracker
          this.onCardUntracked?.(this.messageId);
        }
        return;
      }

      if (status === 'failed' && prevState === 'idle') {
        try {
          await this.createCard('failed', detail);
          if (this.messageId) {
            this.onCardUntracked?.(this.messageId);
          }
        } catch {
          // Best-effort failure diagnostic card
        }
      }
    });
  }

  async forceCleanup(): Promise<void> {
    this.clearFlushTimer();
    this.clearDeleteTimer();
    this.stopRegistry.clear(this.stopActionId);
    this.stopActionId = undefined;
    if (!this.messageId) return;
    const id = this.messageId;
    this.messageId = null;
    try {
      await this.client.im.v1.message.delete({ path: { message_id: id } });
    } catch {
      // Ignore delete failures on shutdown
    }
    this.onCardUntracked?.(id);
  }

  private enqueue(op: () => Promise<void>): Promise<void> {
    const next = this.operationQueue.then(op, op);
    this.operationQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private renderCardJson(
    displayState: ProgressDisplayState,
    detail?: string,
  ): string {
    const snapshot: TurnProgressSnapshot = this.latestSnapshot ?? {
      turnId: '',
      sessionId: '',
      runner: 'claude',
      startedAt: Date.now(),
      status: displayState,
      thinkingText: '',
      tools: [],
    };
    return JSON.stringify(
      buildProgressCard({
        title: this.title,
        modelLabel: this.modelLabel,
        snapshot,
        displayState,
        detail,
        stopActionId: displayState === 'active' ? this.stopActionId : undefined,
      }),
    );
  }

  private async sendInteractive(content: string): Promise<string> {
    let resp: unknown;
    if (this.target.replyToMessageId) {
      resp = await this.client.im.v1.message.reply({
        path: { message_id: this.target.replyToMessageId },
        data: {
          content,
          msg_type: 'interactive',
          reply_in_thread: shouldReplyInThread(this.target),
        },
      });
    } else {
      const receiveIdType = this.target.chatId.startsWith('ou_')
        ? 'open_id'
        : 'chat_id';
      resp = await this.client.im.v1.message.create({
        params: { receive_id_type: receiveIdType },
        data: {
          receive_id: this.target.chatId,
          msg_type: 'interactive',
          content,
        },
      });
    }
    const id = extractMessageId(assertLarkOk(resp, 'progress_card.send'));
    if (!id) throw new Error('Feishu progress card send returned no message_id');
    return id;
  }

  private async createCard(
    displayState: ProgressDisplayState,
    detail?: string,
  ): Promise<void> {
    const content = this.renderCardJson(displayState, detail);
    this.messageId = await this.sendInteractive(content);
    this.dirty = false;
    this.onCardTracked?.(this.messageId);
  }

  private async patchCard(
    displayState: ProgressDisplayState,
    detail?: string,
  ): Promise<void> {
    if (!this.messageId) return;
    const content = this.renderCardJson(displayState, detail);
    try {
      const resp = await this.client.im.v1.message.patch({
        path: { message_id: this.messageId },
        data: { content },
      });
      assertLarkOk(resp, 'progress_card.patch');
    } catch (err) {
      if (isMissingFeishuMessageError(err)) {
        const missingId = this.messageId;
        this.messageId = null;
        this.onCardUntracked?.(missingId);
        await this.createCard(displayState, detail);
        return;
      }
      throw err;
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer || this.patchFailures >= this.maxPatchFailures) return;
    const elapsed = Date.now() - this.lastFlushAt;
    const delay = Math.max(0, this.flushIntervalMs - elapsed);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      if (this.state !== 'active' || !this.dirty) return;
      this.dirty = false;
      void this.enqueue(async () => {
        if (this.state !== 'active' || !this.messageId) return;
        try {
          await this.patchCard('active');
          this.lastFlushAt = Date.now();
          this.patchFailures = 0;
        } catch {
          this.patchFailures += 1;
        }
        if (this.dirty && this.state === 'active') {
          this.scheduleFlush();
        }
      });
    }, delay);
    this.flushTimer.unref?.();
  }

  private scheduleDelete(messageId: string): void {
    this.clearDeleteTimer();
    this.deleteTimer = setTimeout(() => {
      this.deleteTimer = null;
      void this.deleteById(messageId);
    }, this.completionDeleteDelayMs);
    this.deleteTimer.unref?.();
  }

  private async deleteById(messageId: string): Promise<void> {
    try {
      await this.client.im.v1.message.delete({ path: { message_id: messageId } });
    } catch {
      // Best-effort cleanup
    }
    this.onCardUntracked?.(messageId);
    if (this.messageId === messageId) this.messageId = null;
  }

  private clearFlushTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private clearDeleteTimer(): void {
    if (this.deleteTimer) {
      clearTimeout(this.deleteTimer);
      this.deleteTimer = null;
    }
  }
}

// ─── CardKit Live Streaming Handle (Non-Blocking) ──────────────

export interface FeishuCardKitStreamOptions {
  client: FeishuCardClient;
  target: OutboundTarget;
  /** Coalescing interval for `cardElement.content` updates (default 400ms). */
  coalesceIntervalMs?: number;
  /** Renewal interval for CardKit's 120s streaming lease (default 100s). */
  leaseRenewMs?: number;
  /** Force legacy whole-card patch transport instead of CardKit. */
  useCardKit?: boolean;
}

/**
 * Non-blocking CardKit live streamer for Feishu.
 *
 * Invariants:
 * - Coalesces `pushText` at ~400ms to respect Feishu rate limits.
 * - Serializes EVERY CardKit mutation through `operationQueue` with a single strictly
 *   increasing `sequence` counter.
 * - Always sends full cumulative Markdown (CardKit computes its own delta).
 * - Renews streaming lease at 100s before 120s expiry while active.
 * - Finalizes with `settings({ streaming_mode: false })` -> `card.update` (static Card 2.0),
 *   degrading in-place to `im.v1.message.patch` on failure so `finish()` NEVER triggers
 *   a duplicate outbox send once a message exists on the platform!
 * - Handles Feishu content audit error `230028` (`@` -> fullwidth `＠`).
 */
export class FeishuCardKitStreamHandle implements LiveStreamHandle {
  private readonly client: FeishuCardClient;
  private readonly target: OutboundTarget;
  private readonly coalesceIntervalMs: number;
  private readonly leaseRenewMs: number;

  private state: 'idle' | 'streaming' | 'completed' | 'aborted' = 'idle';
  private legacyPatch: boolean;
  private cardId: string | null = null;
  private messageId: string | null = null;
  private latestText = '';
  private lastPushedText = '';
  private sequence = 0;
  private operationQueue: Promise<void> = Promise.resolve();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private renewalTimer: ReturnType<typeof setTimeout> | null = null;
  private lastFlushAt = 0;

  constructor(opts: FeishuCardKitStreamOptions) {
    this.client = opts.client;
    this.target = opts.target;
    this.coalesceIntervalMs =
      opts.coalesceIntervalMs ?? DEFAULT_STREAM_COALESCE_MS;
    this.leaseRenewMs = opts.leaseRenewMs ?? DEFAULT_STREAM_RENEW_MS;
    this.legacyPatch = opts.useCardKit === false || !opts.client.cardkit;
  }

  get currentSequence(): number {
    return this.sequence;
  }

  get externalMessageId(): string | undefined {
    return this.messageId ?? undefined;
  }

  pushText(cumulativeMarkdown: string): void {
    if (this.state === 'completed' || this.state === 'aborted') return;
    if (!cumulativeMarkdown.trim()) return;

    this.latestText = cumulativeMarkdown;
    if (this.state === 'idle') {
      this.state = 'streaming';
      // Create promptly on first chunk
      void this.enqueue(async () => {
        if (this.state !== 'streaming') return;
        await this.ensureCreated(this.latestText);
        this.lastPushedText = this.latestText;
        this.lastFlushAt = Date.now();
      }).catch(() => {
        // Defer error recovery to finish() — if messageId is still null, finish() returns delivered: false
      });
      return;
    }

    this.scheduleFlush();
  }

  async finish(finalMarkdown: string): Promise<LiveStreamFinishResult> {
    if (this.state === 'completed') {
      return {
        delivered: Boolean(this.messageId),
        externalMessageId: this.messageId ?? undefined,
      };
    }
    this.clearFlushTimer();
    this.clearRenewalTimer();

    const text = finalMarkdown.trim() || this.latestText.trim();
    if (!text) {
      this.state = 'completed';
      return {
        delivered: Boolean(this.messageId),
        externalMessageId: this.messageId ?? undefined,
      };
    }
    this.latestText = text;

    let delivered = false;
    await this.enqueue(async () => {
      try {
        if (!this.messageId) {
          // Never created during streaming (e.g. instant response or create failed earlier).
          // Send final static Card 2.0 directly without wasting a CardKit streaming roundtrip!
          const id = await this.sendStaticWithAuditFallback(text, 'completed');
          this.messageId = id;
          delivered = true;
          this.state = 'completed';
          return;
        }

        // Message ALREADY exists on Feishu — finalize IN-PLACE (never return delivered=false!).
        if (this.legacyPatch) {
          await this.patchStaticInPlace(text, 'completed');
        } else {
          if (text !== this.lastPushedText) {
            try {
              await this.pushCardKitContent(text);
              this.lastPushedText = text;
            } catch {
              // Proceed to final static card update which carries the full text
            }
          }
          await this.finalizeCardKitInPlace(text, 'completed');
        }
        delivered = true;
        this.state = 'completed';
      } catch {
        // If a message was already created on Feishu, mark delivered=true to avoid duplicates!
        delivered = Boolean(this.messageId);
        this.state = 'completed';
      }
    });

    return {
      delivered,
      externalMessageId: this.messageId ?? undefined,
    };
  }

  async abort(reason?: string): Promise<void> {
    if (this.state === 'completed' || this.state === 'aborted') return;
    this.state = 'aborted';
    this.clearFlushTimer();
    this.clearRenewalTimer();

    await this.enqueue(async () => {
      if (!this.messageId) return;
      const body = reason
        ? `${this.latestText}${this.latestText ? '\n\n' : ''}*${reason}*`
        : this.latestText || '...';
      try {
        if (this.legacyPatch) {
          await this.patchStaticInPlace(body, 'aborted');
        } else {
          await this.finalizeCardKitInPlace(body, 'aborted');
        }
      } catch {
        // Best-effort abort update
      }
    });
  }

  private nextSequence(): number {
    this.sequence += 1;
    return this.sequence;
  }

  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const run = this.operationQueue.then(op, op);
    this.operationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    const elapsed = Date.now() - this.lastFlushAt;
    const delay = Math.max(0, this.coalesceIntervalMs - elapsed);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      if (this.state !== 'streaming') return;
      const snapshot = this.latestText;
      if (!snapshot || snapshot === this.lastPushedText) return;

      void this.enqueue(async () => {
        if (this.state !== 'streaming') return;
        const current = this.latestText;
        if (!current || current === this.lastPushedText) return;
        try {
          if (!this.messageId) {
            await this.ensureCreated(current);
          } else if (this.legacyPatch) {
            await this.patchStaticInPlace(current, 'streaming');
          } else {
            await this.pushCardKitContent(current);
          }
          this.lastPushedText = current;
          this.lastFlushAt = Date.now();
        } catch {
          // Swallow transient mid-stream errors; finish() will reconcile final text
        }
        if (this.state === 'streaming' && this.latestText !== this.lastPushedText) {
          this.scheduleFlush();
        }
      });
    }, delay);
    this.flushTimer.unref?.();
  }

  private async ensureCreated(initialText: string): Promise<void> {
    if (this.messageId) return;

    if (!this.legacyPatch && this.client.cardkit) {
      try {
        await this.createCardKitEntity(initialText);
        this.scheduleRenewal();
        return;
      } catch {
        // Fall back to whole-card JSON 2.0 patch transport
        this.legacyPatch = true;
      }
    }

    this.messageId = await this.sendStaticWithAuditFallback(
      initialText,
      'streaming',
    );
  }

  private async createCardKitEntity(initialText: string): Promise<void> {
    const createWithText = async (text: string): Promise<string> => {
      const card = buildCardKitStreamingCard(text);
      const created = assertLarkOk(
        await this.client.cardkit!.v1.card.create({
          data: { type: 'card_json', data: JSON.stringify(card) },
        }),
        'cardkit.card.create',
      );
      const cardId = created.data?.card_id;
      if (!cardId) throw new Error('cardkit.card.create returned no card_id');
      return cardId;
    };

    try {
      this.cardId = await createWithText(initialText);
    } catch (err) {
      if (!isFeishuAudit230028(err)) throw err;
      this.cardId = await createWithText(sanitizeEmailsForFeishuAudit(initialText));
    }

    const content = JSON.stringify({
      type: 'card',
      data: { card_id: this.cardId },
    });
    const sent = await this.sendInteractiveRaw(content);
    const id = extractMessageId(assertLarkOk(sent, 'cardkit.message.send'));
    if (!id) throw new Error('Sending CardKit entity returned no message_id');
    this.messageId = id;
  }

  private async sendInteractiveRaw(content: string): Promise<unknown> {
    if (this.target.replyToMessageId) {
      return this.client.im.v1.message.reply({
        path: { message_id: this.target.replyToMessageId },
        data: {
          content,
          msg_type: 'interactive',
          uuid: this.target.idempotencyKey,
          reply_in_thread: shouldReplyInThread(this.target),
        },
      });
    }
    const receiveIdType = this.target.chatId.startsWith('ou_')
      ? 'open_id'
      : 'chat_id';
    return this.client.im.v1.message.create({
      params: { receive_id_type: receiveIdType },
      data: {
        receive_id: this.target.chatId,
        msg_type: 'interactive',
        content,
        uuid: this.target.idempotencyKey,
      },
    });
  }

  private async sendStaticWithAuditFallback(
    text: string,
    state: ReplyCardState,
  ): Promise<string> {
    const attempt = async (msgText: string): Promise<string> => {
      const content = JSON.stringify(buildStaticReplyCard(msgText, state));
      const res = await this.sendInteractiveRaw(content);
      const id = extractMessageId(assertLarkOk(res, 'static_card.send'));
      if (!id) throw new Error('Feishu static card send returned no message_id');
      return id;
    };
    try {
      return await attempt(text);
    } catch (err) {
      if (!isFeishuAudit230028(err)) throw err;
      return attempt(sanitizeEmailsForFeishuAudit(text));
    }
  }

  private async pushCardKitContent(text: string): Promise<void> {
    if (!this.cardId || !this.client.cardkit) return;
    const send = async (content: string): Promise<void> => {
      const seq = this.nextSequence();
      const resp = await this.client.cardkit!.v1.cardElement.content({
        path: {
          card_id: this.cardId!,
          element_id: STREAMING_CONTENT_ELEMENT_ID,
        },
        data: {
          content: content || '...',
          sequence: seq,
          uuid: randomUUID(),
        },
      });
      assertLarkOk(resp, 'cardkit.cardElement.content');
    };
    try {
      await send(text);
    } catch (err) {
      if (!isFeishuAudit230028(err)) throw err;
      await send(sanitizeEmailsForFeishuAudit(text));
    }
  }

  private async setStreamingMode(enabled: boolean): Promise<void> {
    if (!this.cardId || !this.client.cardkit) return;
    const seq = this.nextSequence();
    const resp = await this.client.cardkit.v1.card.settings({
      path: { card_id: this.cardId },
      data: {
        settings: JSON.stringify({ streaming_mode: enabled }),
        sequence: seq,
        uuid: randomUUID(),
      },
    });
    assertLarkOk(resp, 'cardkit.card.settings');
  }

  private async finalizeCardKitInPlace(
    text: string,
    state: 'completed' | 'aborted',
  ): Promise<void> {
    if (!this.cardId || !this.client.cardkit) {
      await this.patchStaticInPlace(text, state);
      return;
    }

    const doCardUpdate = async (msgText: string): Promise<void> => {
      await this.setStreamingMode(false);
      const finalCard = buildStaticReplyCard(msgText, state);
      const seq = this.nextSequence();
      const resp = await this.client.cardkit!.v1.card.update({
        path: { card_id: this.cardId! },
        data: {
          card: { type: 'card_json', data: JSON.stringify(finalCard) },
          sequence: seq,
          uuid: randomUUID(),
        },
      });
      assertLarkOk(resp, 'cardkit.card.update');
    };

    try {
      try {
        await doCardUpdate(text);
      } catch (err) {
        if (!isFeishuAudit230028(err)) throw err;
        await doCardUpdate(sanitizeEmailsForFeishuAudit(text));
      }
    } catch {
      // In-place fallback: patch the exact messageId instead of sending a duplicate message
      await this.patchStaticInPlace(text, state);
    }
  }

  private async patchStaticInPlace(
    text: string,
    state: ReplyCardState,
  ): Promise<void> {
    if (!this.messageId) return;
    const patchWith = async (msgText: string): Promise<void> => {
      const resp = await this.client.im.v1.message.patch({
        path: { message_id: this.messageId! },
        data: {
          content: JSON.stringify(buildStaticReplyCard(msgText, state)),
        },
      });
      assertLarkOk(resp, 'im.message.patch');
    };
    try {
      await patchWith(text);
    } catch (err) {
      if (!isFeishuAudit230028(err)) throw err;
      await patchWith(sanitizeEmailsForFeishuAudit(text));
    }
  }

  private scheduleRenewal(): void {
    this.clearRenewalTimer();
    this.renewalTimer = setTimeout(() => {
      if (this.state !== 'streaming' || this.legacyPatch || !this.cardId) return;
      void this.enqueue(async () => {
        if (this.state !== 'streaming' || this.legacyPatch || !this.cardId) return;
        try {
          await this.setStreamingMode(false);
          await this.setStreamingMode(true);
          this.scheduleRenewal();
        } catch {
          // If renewal fails, fall back to in-place static patch on subsequent updates
          this.legacyPatch = true;
        }
      });
    }, this.leaseRenewMs);
    this.renewalTimer.unref?.();
  }

  private clearFlushTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private clearRenewalTimer(): void {
    if (this.renewalTimer) {
      clearTimeout(this.renewalTimer);
      this.renewalTimer = null;
    }
  }
}
