// Pure channel config form hydration & PUT payload serializer aligned with src/server/im/gateway.ts.
// Zero DOM imports — directly unit-testable in Node Vitest.

import type { ChannelId, ChannelStatusDto } from '../../shared/protocol';

export const FEISHU_DOMAIN_CN = 'open.feishu.cn';
export const FEISHU_DOMAIN_LARK = 'open.larksuite.com';

export interface ChannelFormState {
  loaded: boolean;
  enabled: boolean;
  // Feishu / QQ
  appId: string;
  appSecret: string;
  hasAppSecret: boolean;
  appSecretMasked: string | null;
  // Feishu
  apiDomain: string;
  streamingCard: boolean;
  progressCard: boolean;
  replyThreadingMode: 'auto' | 'agent';
  // Telegram / WeChat
  botToken: string;
  hasBotToken: boolean;
  botTokenMasked: string | null;
  // Telegram
  proxyUrl: string;
  liveStream: boolean;
  // WeChat
  ilinkBotId: string;
  baseUrl: string;
  cdnBaseUrl: string;
}

export function defaultChannelForm(): ChannelFormState {
  return {
    loaded: false,
    enabled: false,
    appId: '',
    appSecret: '',
    hasAppSecret: false,
    appSecretMasked: null,
    apiDomain: FEISHU_DOMAIN_CN,
    streamingCard: true,
    progressCard: true,
    replyThreadingMode: 'auto',
    botToken: '',
    hasBotToken: false,
    botTokenMasked: null,
    proxyUrl: '',
    liveStream: true,
    ilinkBotId: '',
    baseUrl: '',
    cdnBaseUrl: '',
  };
}

/**
 * Normalize Feishu apiDomain values to exact domains expected by `resolveFeishuDomain()` in
 * `src/server/im/adapters/feishu.ts` (`open.feishu.cn` / `open.larksuite.com` / custom URL).
 */
export function normalizeFeishuApiDomain(raw: unknown): string {
  const val = typeof raw === 'string' ? raw.trim() : '';
  if (!val) return FEISHU_DOMAIN_CN;
  const lower = val.toLowerCase();
  if (lower === 'feishu' || lower === 'open.feishu.cn' || lower === 'https://open.feishu.cn') {
    return FEISHU_DOMAIN_CN;
  }
  if (
    lower === 'lark' ||
    lower === 'open.larksuite.com' ||
    lower === 'https://open.larksuite.com' ||
    lower === 'open.larkoffice.com' ||
    lower === 'https://open.larkoffice.com'
  ) {
    return FEISHU_DOMAIN_LARK;
  }
  return val;
}

function asStr(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function asBool(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}

export function hydrateChannelForm(
  status: Pick<ChannelStatusDto, 'enabled'>,
  cfg: Record<string, unknown>,
): ChannelFormState {
  const threading = cfg['replyThreadingMode'] === 'agent' ? 'agent' : 'auto';
  return {
    loaded: true,
    enabled: status.enabled,
    appId: asStr(cfg['appId']),
    appSecret: '', // Always blank on load so untouched secrets stay preserved server-side
    hasAppSecret: asBool(cfg['hasAppSecret'], false),
    appSecretMasked: typeof cfg['appSecretMasked'] === 'string' ? cfg['appSecretMasked'] : null,
    apiDomain: normalizeFeishuApiDomain(cfg['apiDomain']),
    streamingCard: asBool(cfg['streamingCard'], true),
    progressCard: asBool(cfg['progressCard'], true),
    replyThreadingMode: threading,
    botToken: '', // Always blank on load so untouched secrets stay preserved server-side
    hasBotToken: asBool(cfg['hasBotToken'], false),
    botTokenMasked: typeof cfg['botTokenMasked'] === 'string' ? cfg['botTokenMasked'] : null,
    proxyUrl: asStr(cfg['proxyUrl']),
    liveStream: asBool(cfg['liveStream'], true),
    ilinkBotId: asStr(cfg['ilinkBotId']),
    baseUrl: asStr(cfg['baseUrl']),
    cdnBaseUrl: asStr(cfg['cdnBaseUrl']),
  };
}

export function buildChannelConfigPayload(
  channel: ChannelId,
  form: ChannelFormState,
): Record<string, unknown> {
  const payload: Record<string, unknown> = { enabled: form.enabled };
  if (channel === 'feishu') {
    payload['appId'] = form.appId.trim();
    if (form.appSecret.trim()) payload['appSecret'] = form.appSecret.trim();
    payload['apiDomain'] = normalizeFeishuApiDomain(form.apiDomain);
    payload['streamingCard'] = form.streamingCard;
    payload['progressCard'] = form.progressCard;
    payload['replyThreadingMode'] = form.replyThreadingMode;
  } else if (channel === 'telegram') {
    if (form.botToken.trim()) payload['botToken'] = form.botToken.trim();
    payload['proxyUrl'] = form.proxyUrl.trim();
    payload['liveStream'] = form.liveStream;
  } else if (channel === 'qq') {
    payload['appId'] = form.appId.trim();
    if (form.appSecret.trim()) payload['appSecret'] = form.appSecret.trim();
  } else if (channel === 'wechat') {
    if (form.botToken.trim()) payload['botToken'] = form.botToken.trim();
    if (form.ilinkBotId.trim()) payload['ilinkBotId'] = form.ilinkBotId.trim();
    if (form.baseUrl.trim()) payload['baseUrl'] = form.baseUrl.trim();
    payload['cdnBaseUrl'] = form.cdnBaseUrl.trim();
  }
  return payload;
}

export function formatSecretPlaceholder(
  hasSecret: boolean,
  masked: string | null,
  fallbackHasCredentials?: boolean,
): string {
  if (hasSecret && masked) {
    return `已配置（${masked}，留空保持不变）`;
  }
  if (hasSecret || fallbackHasCredentials) {
    return '已配置（留空保持不变）';
  }
  return '请输入凭据';
}
