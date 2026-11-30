// Complete typed HTTP REST client matching docs/api-contract.md.

import type {
  ActiveTurnSnapshot,
  AgentsMdDto,
  AllowlistEntryDto,
  AttachmentMeta,
  BackendVariant,
  ChannelId,
  ChannelStatusDto,
  CronJobDto,
  LinkedChannelSummary,
  MessageDto,
  OutboxRecordDto,
  PairingRequestDto,
  RunnerId,
  RunnerInfoDto,
  SessionDto,
  SessionHistoryResponse,
  SystemPreferencesDto,
  SystemStatusDto,
  TtsConfigDto,
  TtsConfigUpdateDto,
  TtsMessageResultDto,
  TtsTestRequestDto,
  TtsTestResultDto,
  TtsVoiceDto,
  TranscriptDetailDto,
  TranscriptEntryDto,
} from '../../shared/protocol';

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export interface AuthStatusResponse {
  authRequired: boolean;
  authenticated: boolean;
  host: string;
}

export interface SendMessageResponse {
  action: 'started' | 'steered' | 'queued' | 'command';
  message?: MessageDto;
  commandReply?: string;
}

export interface InterruptSessionResponse {
  ok: true;
  interrupted: boolean;
  cancelledQueuedCount?: number;
  session?: SessionDto;
  activeTurn?: ActiveTurnSnapshot | null;
}

export interface DirListingResponse {
  currentPath: string;
  parentPath: string | null;
  dirs: Array<{ name: string; path: string }>;
}

export interface ChannelDetailResponse {
  channel: ChannelStatusDto;
  config: Record<string, unknown>;
}

export type BindingRecordDto = LinkedChannelSummary & {
  sessionId: string;
  sessionTitle?: string;
};

export interface OutboxListResponse {
  records: OutboxRecordDto[];
  counts: { pending: number; failed: number };
}

export interface SystemPreferencesPatch {
  defaultCwd?: string;
  defaultRunner?: RunnerId;
  defaultModel?: string | null;
  defaultEffort?: string | null;
  maxConcurrentTurns?: number;
}

type UnauthorizedHandler = () => void;
let onUnauthorizedHandler: UnauthorizedHandler | null = null;

export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  onUnauthorizedHandler = handler;
}

const DEFAULT_TIMEOUT_MS = 15_000;

async function request<T>(
  path: string,
  options: RequestInit & { timeoutMs?: number; skipAuthNotify?: boolean } = {},
): Promise<T> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, skipAuthNotify = false, ...init } = options;
  const controller = new AbortController();
  const isFormData = typeof FormData !== 'undefined' && init.body instanceof FormData;
  const timer = setTimeout(() => controller.abort(), isFormData ? 120_000 : timeoutMs);

  const headers: Record<string, string> = isFormData
    ? {}
    : { 'Content-Type': 'application/json' };
  if (init.headers) {
    const extra = new Headers(init.headers);
    extra.forEach((value, key) => {
      headers[key] = value;
    });
  }

  let res: Response;
  try {
    res = await fetch(path, {
      credentials: 'same-origin',
      ...init,
      headers,
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new ApiError(408, '请求超时，请检查服务状态');
    }
    throw new ApiError(0, '无法连接到本地服务');
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 401) {
    if (!skipAuthNotify) {
      onUnauthorizedHandler?.();
    }
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(401, body.error || '需要登录认证');
  }

  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(res.status, body.error || `请求失败 (${res.status})`);
  }

  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

function qs(params: Record<string, string | number | boolean | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    sp.set(k, String(v));
  }
  const str = sp.toString();
  return str ? `?${str}` : '';
}

export const api = {
  // 1. Health & Auth
  getHealth: () =>
    request<{ ok: true; version: string; uptimeSec: number; activeTurns: number }>('/api/health', {
      skipAuthNotify: true,
    }),

  getAuthStatus: () =>
    request<AuthStatusResponse>('/api/auth/status', { skipAuthNotify: true }),

  login: (token: string) =>
    request<{ ok: true; authenticated: true }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ token }),
      skipAuthNotify: true,
    }),

  logout: () =>
    request<{ ok: true }>('/api/auth/logout', { method: 'POST', skipAuthNotify: true }),

  // 2. Sessions, Messages & Attachments
  listSessions: (opts?: { q?: string; channel?: string; archived?: boolean }) =>
    request<{ sessions: SessionDto[] }>(
      `/api/sessions${qs({
        q: opts?.q,
        channel: opts?.channel && opts.channel !== 'all' ? opts.channel : undefined,
        archived: opts?.archived ? 1 : 0,
      })}`,
    ),

  createSession: (body: {
    title?: string;
    cwd?: string;
    runner?: RunnerId;
    model?: string;
    modelProvider?: string;
    effort?: string;
    backendVariant?: BackendVariant;
  }) =>
    request<{ session: SessionDto }>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updateSession: (
    id: string,
    patch: {
      title?: string;
      cwd?: string;
      runner?: RunnerId;
      model?: string | null;
      modelProvider?: string | null;
      effort?: string | null;
      backendVariant?: BackendVariant | null;
      pinned?: boolean;
      archived?: boolean;
      voiceMode?: SessionDto['voiceMode'] | null;
      voiceOverride?: SessionDto['voiceOverride'] | null;
    },
  ) =>
    request<{ session: SessionDto }>(`/api/sessions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  deleteSession: (id: string) =>
    request<{ ok: true }>(`/api/sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  clearSession: (id: string) =>
    request<{ ok: true; session: SessionDto }>(`/api/sessions/${encodeURIComponent(id)}/clear`, {
      method: 'POST',
    }),

  getSessionMessages: (id: string, opts?: { beforeSeq?: number; limit?: number }) =>
    request<SessionHistoryResponse>(
      `/api/sessions/${encodeURIComponent(id)}/messages${qs({
        beforeSeq: opts?.beforeSeq,
        limit: opts?.limit ?? 50,
      })}`,
    ),

  sendMessage: (
    id: string,
    body: {
      content: string;
      clientId?: string;
      attachmentIds?: string[];
      mode?: 'auto' | 'steer' | 'queue';
    },
  ) =>
    request<SendMessageResponse>(`/api/sessions/${encodeURIComponent(id)}/messages`, {
      method: 'POST',
      body: JSON.stringify(body),
      timeoutMs: 30_000,
    }),

  interruptSession: (id: string, opts?: { cancelQueued?: boolean }) =>
    request<InterruptSessionResponse>(
      `/api/sessions/${encodeURIComponent(id)}/interrupt`,
      {
        method: 'POST',
        body: JSON.stringify(opts ?? {}),
      },
    ),

  cancelQueuedMessage: (id: string, messageId: string) =>
    request<{ ok: true; message: MessageDto }>(
      `/api/sessions/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}`,
      { method: 'DELETE' },
    ),

  uploadAttachments: (id: string, files: File[]) => {
    const formData = new FormData();
    for (const f of files) {
      formData.append('files', f);
    }
    return request<{ attachments: AttachmentMeta[] }>(
      `/api/sessions/${encodeURIComponent(id)}/attachments`,
      {
        method: 'POST',
        body: formData,
      },
    );
  },

  // 3. Filesystem Directory Helper
  listDirs: (dirPath?: string) =>
    request<DirListingResponse>(`/api/fs/dirs${qs({ path: dirPath })}`),

  // 4. Runners & Models
  listRunners: () => request<{ runners: RunnerInfoDto[] }>('/api/runners'),

  refreshRunner: (id: RunnerId) =>
    request<{ runner: RunnerInfoDto }>(`/api/runners/${encodeURIComponent(id)}/refresh`, {
      method: 'POST',
      timeoutMs: 30_000,
    }),

  // 5. Transcripts Explorer
  listTranscripts: (q?: string) =>
    request<{ entries: TranscriptEntryDto[]; transcriptsDir: string }>(
      `/api/transcripts${qs({ q })}`,
    ),

  getTranscript: (sessionId: string) =>
    request<{ transcript: TranscriptDetailDto }>(
      `/api/transcripts/${encodeURIComponent(sessionId)}`,
    ),

  // 6. IM Channels, Pairing, Bindings & Outbox
  listImChannels: () => request<{ channels: ChannelStatusDto[] }>('/api/im/channels'),

  getImChannel: (channel: ChannelId) =>
    request<ChannelDetailResponse>(`/api/im/channels/${encodeURIComponent(channel)}`),

  updateImChannel: (channel: ChannelId, config: Record<string, unknown>) =>
    request<{ channel: ChannelStatusDto }>(`/api/im/channels/${encodeURIComponent(channel)}`, {
      method: 'PUT',
      body: JSON.stringify(config),
      timeoutMs: 25_000,
    }),

  testImChannel: (channel: ChannelId) =>
    request<{ ok: boolean; detail: string }>(
      `/api/im/channels/${encodeURIComponent(channel)}/test`,
      { method: 'POST', timeoutMs: 25_000 },
    ),

  startWechatQr: () =>
    request<{ qrDataUrl?: string; qrUrl?: string; message: string }>(
      '/api/im/channels/wechat/qr',
      { method: 'POST', timeoutMs: 25_000 },
    ),

  getImPairing: () =>
    request<{ pending: PairingRequestDto[]; allowlist: AllowlistEntryDto[] }>('/api/im/pairing'),

  approvePairing: (code: string) =>
    request<{ approved: AllowlistEntryDto }>('/api/im/pairing/approve', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),

  generatePairingCode: (channel: ChannelId) =>
    request<{ code: string; expiresAt: number }>('/api/im/pairing/code', {
      method: 'POST',
      body: JSON.stringify({ channel }),
    }),

  revokeAllowlist: (channel: ChannelId, chatId: string) =>
    request<{ ok: true }>(
      `/api/im/pairing/allowlist/${encodeURIComponent(channel)}/${encodeURIComponent(chatId)}`,
      { method: 'DELETE' },
    ),

  listImBindings: () => request<{ bindings: BindingRecordDto[] }>('/api/im/bindings'),

  createImBinding: (body: {
    channel: ChannelId;
    chatId: string;
    chatType?: 'dm' | 'group';
    chatName?: string;
    sessionId: string;
    requireMention?: boolean;
    conversationMode?: 'chat' | 'thread';
    replyPolicy?: 'origin' | 'mirror';
    enabled?: boolean;
  }) =>
    request<{ binding: BindingRecordDto }>('/api/im/bindings', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updateImBinding: (
    bindingKey: string,
    patch: {
      sessionId?: string;
      chatName?: string;
      requireMention?: boolean;
      conversationMode?: 'chat' | 'thread';
      replyPolicy?: 'origin' | 'mirror';
      enabled?: boolean;
    },
  ) =>
    request<{ binding: BindingRecordDto }>(
      `/api/im/bindings/${encodeURIComponent(bindingKey)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    ),

  deleteImBinding: (bindingKey: string) =>
    request<{ ok: true }>(`/api/im/bindings/${encodeURIComponent(bindingKey)}`, {
      method: 'DELETE',
    }),

  listImOutbox: (opts?: { status?: 'pending' | 'sending' | 'sent' | 'failed'; limit?: number }) =>
    request<OutboxListResponse>(
      `/api/im/outbox${qs({ status: opts?.status, limit: opts?.limit ?? 50 })}`,
    ),

  retryImOutbox: (id: string) =>
    request<{ ok: true }>(`/api/im/outbox/${encodeURIComponent(id)}/retry`, { method: 'POST' }),

  deleteImOutbox: (id: string) =>
    request<{ ok: true }>(`/api/im/outbox/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // 7. Cron & System
  listCronJobs: () => request<{ jobs: CronJobDto[] }>('/api/cron'),

  createCronJob: (body: {
    name: string;
    sessionId: string;
    scheduleType: 'cron' | 'once';
    scheduleExpr: string;
    prompt: string;
    notifyBindingKey?: string;
    enabled?: boolean;
  }) =>
    request<{ job: CronJobDto }>('/api/cron', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updateCronJob: (
    id: string,
    patch: {
      name?: string;
      sessionId?: string;
      scheduleType?: 'cron' | 'once';
      scheduleExpr?: string;
      prompt?: string;
      notifyBindingKey?: string | null;
      enabled?: boolean;
    },
  ) =>
    request<{ job: CronJobDto }>(`/api/cron/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  deleteCronJob: (id: string) =>
    request<{ ok: true }>(`/api/cron/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  runCronJob: (id: string) =>
    request<{ ok: true }>(`/api/cron/${encodeURIComponent(id)}/run`, { method: 'POST' }),

  getTtsConfig: () => request<TtsConfigDto>('/api/tts/config'),
  updateTtsConfig: (patch: TtsConfigUpdateDto) => request<TtsConfigDto>('/api/tts/config', {
    method: 'PUT', body: JSON.stringify(patch),
  }),
  testTts: (body: TtsTestRequestDto) => request<TtsTestResultDto>('/api/tts/test', {
    method: 'POST', body: JSON.stringify(body), timeoutMs: 185_000,
  }),
  listTtsVoices: (languageCode?: string) => request<{ voices: TtsVoiceDto[] }>(
    '/api/tts/voices' + (languageCode ? `?languageCode=${encodeURIComponent(languageCode)}` : ''),
  ),
  synthesizeMessage: (sessionId: string, messageId: string) => request<TtsMessageResultDto>(
    `/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/tts`,
    { method: 'POST', timeoutMs: 185_000 },
  ),

  getSystemStatus: () => request<SystemStatusDto>('/api/system/status'),

  updateSystemPreferences: (patch: SystemPreferencesPatch) =>
    request<{ preferences: SystemPreferencesDto }>('/api/system/preferences', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  // 8. Global Cross-Agent Rules (AGENTS.md)
  getAgentsMd: () => request<{ agentsMd: AgentsMdDto }>('/api/agents-md'),

  updateAgentsMd: (content: string) =>
    request<{ agentsMd: AgentsMdDto }>('/api/agents-md', {
      method: 'PUT',
      body: JSON.stringify({ content }),
    }),
};
