import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../src/web/api/client';
import { isPlayableAudioAttachment } from '../../src/web/utils/tts-config';
import {
  buildChannelConfigPayload,
  defaultChannelForm,
  FEISHU_DOMAIN_CN,
  FEISHU_DOMAIN_LARK,
  formatSecretPlaceholder,
  hydrateChannelForm,
  normalizeFeishuApiDomain,
} from '../../src/web/utils/channel-config';
import {
  buildLiveStreamUrl,
  formatTurnStatus,
  parseTranscriptFrontmatter,
} from '../../src/web/utils/format';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('IM channel config hydration & PUT payload alignment with server gateway', () => {
  it('normalizes Feishu apiDomain to exact domains expected by resolveFeishuDomain()', () => {
    expect(normalizeFeishuApiDomain(undefined)).toBe(FEISHU_DOMAIN_CN);
    expect(normalizeFeishuApiDomain('')).toBe(FEISHU_DOMAIN_CN);
    expect(normalizeFeishuApiDomain('feishu')).toBe(FEISHU_DOMAIN_CN);
    expect(normalizeFeishuApiDomain('open.feishu.cn')).toBe(FEISHU_DOMAIN_CN);
    expect(normalizeFeishuApiDomain('https://open.feishu.cn')).toBe(FEISHU_DOMAIN_CN);
    expect(normalizeFeishuApiDomain('lark')).toBe(FEISHU_DOMAIN_LARK);
    expect(normalizeFeishuApiDomain('open.larksuite.com')).toBe(FEISHU_DOMAIN_LARK);
    expect(normalizeFeishuApiDomain('open.larkoffice.com')).toBe(FEISHU_DOMAIN_LARK);
    expect(normalizeFeishuApiDomain('https://open.my-corp.internal')).toBe(
      'https://open.my-corp.internal',
    );
  });

  it('hydrates Feishu config from gateway maskedConfig and omits untouched secrets on PUT', () => {
    const form = hydrateChannelForm(
      { enabled: true },
      {
        enabled: true,
        appId: 'cli_abc123',
        appSecret: '',
        hasAppSecret: true,
        appSecretMasked: 'sec_***7890',
        apiDomain: 'open.feishu.cn',
        streamingCard: true,
        progressCard: false,
        replyThreadingMode: 'agent',
      },
    );

    expect(form.apiDomain).toBe('open.feishu.cn');
    expect(form.progressCard).toBe(false);
    expect(form.replyThreadingMode).toBe('agent');
    expect(form.appSecret).toBe('');
    expect(formatSecretPlaceholder(form.hasAppSecret, form.appSecretMasked)).toBe(
      '已配置（sec_***7890，留空保持不变）',
    );

    const payload = buildChannelConfigPayload('feishu', form);
    expect(payload).toEqual({
      enabled: true,
      appId: 'cli_abc123',
      apiDomain: 'open.feishu.cn',
      streamingCard: true,
      progressCard: false,
      replyThreadingMode: 'agent',
    });
    expect('appSecret' in payload).toBe(false);

    const withNewSecret = buildChannelConfigPayload('feishu', {
      ...form,
      appSecret: '  new-secret-val  ',
      apiDomain: 'lark',
    });
    expect(withNewSecret['appSecret']).toBe('new-secret-val');
    expect(withNewSecret['apiDomain']).toBe('open.larksuite.com');
  });

  it('builds exact Telegram, QQ, and WeChat PUT payloads preserving untouched secrets and allowing clearing optional URLs', () => {
    const tg = hydrateChannelForm(
      { enabled: true },
      {
        hasBotToken: true,
        botTokenMasked: '1234***abcd',
        proxyUrl: 'http://127.0.0.1:7890',
        liveStream: false,
      },
    );
    expect(buildChannelConfigPayload('telegram', { ...tg, proxyUrl: '' })).toEqual({
      enabled: true,
      proxyUrl: '',
      liveStream: false,
    });

    const qq = hydrateChannelForm(
      { enabled: true },
      { appId: '10203040', hasAppSecret: true, appSecretMasked: 'qq_s***9999' },
    );
    expect(buildChannelConfigPayload('qq', qq)).toEqual({
      enabled: true,
      appId: '10203040',
    });

    const wc = {
      ...defaultChannelForm(),
      enabled: true,
      ilinkBotId: 'bot_wx_1',
      baseUrl: 'https://ilinkai.weixin.qq.com',
      cdnBaseUrl: '',
    };
    expect(buildChannelConfigPayload('wechat', wc)).toEqual({
      enabled: true,
      ilinkBotId: 'bot_wx_1',
      baseUrl: 'https://ilinkai.weixin.qq.com',
      cdnBaseUrl: '',
    });
  });
});

describe('SSE live stream URL & HTTP REST client contract alignment', () => {
  it('builds /api/events reconnect URL with both since and epoch query parameters', () => {
    expect(buildLiveStreamUrl(0, null)).toBe('/api/events');
    expect(buildLiveStreamUrl(0, 'ep-1')).toBe('/api/events');
    expect(buildLiveStreamUrl(42, null)).toBe('/api/events?since=42');
    expect(buildLiveStreamUrl(42, 'ep-abc-123')).toBe('/api/events?since=42&epoch=ep-abc-123');
  });

  it('encodes bindingKey and chatId route params, sends null to clear preferences, and uploads multipart under files field', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, init });
        return new Response(JSON.stringify({ ok: true, binding: {}, preferences: {}, attachments: [], action: 'command', commandReply: 'Status OK' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    await api.updateImBinding('qq:group:987654', { requireMention: false });
    expect(calls[0]?.url).toBe('/api/im/bindings/qq%3Agroup%3A987654');
    expect(calls[0]?.init?.method).toBe('PATCH');

    await api.deleteImBinding('feishu:oc_123:topic:om_456');
    expect(calls[1]?.url).toBe('/api/im/bindings/feishu%3Aoc_123%3Atopic%3Aom_456');
    expect(calls[1]?.init?.method).toBe('DELETE');

    await api.revokeAllowlist('qq', 'c2c:user_open_id');
    expect(calls[2]?.url).toBe('/api/im/pairing/allowlist/qq/c2c%3Auser_open_id');
    expect(calls[2]?.init?.method).toBe('DELETE');

    await api.updateSystemPreferences({
      defaultRunner: 'claude',
      defaultModel: null,
      defaultEffort: null,
    });
    expect(calls[3]?.url).toBe('/api/system/preferences');
    expect(calls[3]?.init?.method).toBe('PUT');
    expect(JSON.parse(String(calls[3]?.init?.body))).toEqual({
      defaultRunner: 'claude',
      defaultModel: null,
      defaultEffort: null,
    });

    const file = new File(['hello'], 'note.txt', { type: 'text/plain' });
    await api.uploadAttachments('sess_1', [file]);
    expect(calls[4]?.url).toBe('/api/sessions/sess_1/attachments');
    expect(calls[4]?.init?.method).toBe('POST');
    const body = calls[4]?.init?.body as FormData;
    expect(body).toBeInstanceOf(FormData);
    expect(body.getAll('files')).toHaveLength(1);
    const hdrs = calls[4]?.init?.headers as Record<string, string>;
    expect(hdrs['Content-Type']).toBeUndefined();

    const cmdRes = await api.sendMessage('sess_1', { content: '/status' });
    expect(cmdRes.action).toBe('command');
    expect(cmdRes.commandReply).toBe('Status OK');
  });

  it('aligns AGENTS.md, interruptSession, and cancelQueuedMessage REST contracts', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, init });
        return new Response(
          JSON.stringify({
            ok: true,
            interrupted: false,
            activeTurn: null,
            message: { id: 'msg_q1', status: 'interrupted' },
            agentsMd: {
              path: '/home/desktop/.ng-personal-agents/AGENTS.md',
              content: '# Rules',
              hash: 'abc123',
              sizeBytes: 7,
              updatedAt: 1000,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );

    const getRes = await api.getAgentsMd();
    expect(calls[0]?.url).toBe('/api/agents-md');
    expect(getRes.agentsMd.hash).toBe('abc123');

    await api.updateAgentsMd('# Updated Rules');
    expect(calls[1]?.url).toBe('/api/agents-md');
    expect(calls[1]?.init?.method).toBe('PUT');
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ content: '# Updated Rules' });

    const intRes = await api.interruptSession('sess_42', { cancelQueued: true });
    expect(calls[2]?.url).toBe('/api/sessions/sess_42/interrupt');
    expect(calls[2]?.init?.method).toBe('POST');
    expect(JSON.parse(String(calls[2]?.init?.body))).toEqual({ cancelQueued: true });
    expect(intRes.interrupted).toBe(false);
    expect(intRes.activeTurn).toBeNull();

    const cancelRes = await api.cancelQueuedMessage('sess_42', 'msg_q1');
    expect(calls[3]?.url).toBe('/api/sessions/sess_42/messages/msg_q1');
    expect(calls[3]?.init?.method).toBe('DELETE');
    expect(cancelRes.message.status).toBe('interrupted');
  });
});

describe('Turn status localization & transcript YAML frontmatter parser', () => {
  it('distinguishes routine turn phases from alert states accurately', () => {
    expect(formatTurnStatus('Starting…')).toEqual({ text: '正在启动执行…', isAlert: false });
    expect(formatTurnStatus('Thinking…')).toEqual({ text: '正在思考…', isAlert: false });
    expect(formatTurnStatus('Writing…')).toEqual({ text: '正在输出回复…', isAlert: false });
    expect(formatTurnStatus('Running Bash…')).toEqual({
      text: '正在调用 Bash…',
      isAlert: false,
    });
    expect(formatTurnStatus('Interrupting…')).toEqual({
      text: '正在中断当前执行…',
      isAlert: true,
    });
    expect(formatTurnStatus('Applying steering instruction…')).toEqual({
      text: '正在应用插话引导…',
      isAlert: false,
    });
    expect(formatTurnStatus('Recovering (context_overflow)…').isAlert).toBe(true);
  });

  it('extracts transcript frontmatter cleanly without corrupting body or plain markdown', () => {
    const md = [
      '---',
      'session_id: sess_42',
      'title: "Audit \\"Seam\\""',
      'cwd: /home/desktop/dev',
      'created_at: 2026-11-20T12:00:00.000Z',
      '---',
      '',
      '### [2026-11-20 20:00:00] user (web)',
      'Hello world',
    ].join('\n');

    const parsed = parseTranscriptFrontmatter(md);
    expect(parsed.meta).toEqual({
      session_id: 'sess_42',
      title: 'Audit "Seam"',
      cwd: '/home/desktop/dev',
      created_at: '2026-11-20T12:00:00.000Z',
    });
    expect(parsed.body).toBe('### [2026-11-20 20:00:00] user (web)\nHello world');

    const plain = '# Just Markdown\n\nBody text';
    expect(parseTranscriptFrontmatter(plain)).toEqual({ meta: {}, body: plain });
  });
});

describe('Voice Settings and playback HTTP seams', () => {
  it('renders SILK and AMR as downloads while still playing legacy MP3 attachments', () => {
    for (const mimeType of ['audio/silk', 'audio/amr', 'audio/amr-wb']) {
      for (const kind of ['file', 'audio', undefined] as const) {
        expect(isPlayableAudioAttachment({ isImage: false, kind, mimeType })).toBe(false);
      }
    }
    const mp3 = { isImage: false, mimeType: 'audio/mpeg' };
    expect(isPlayableAudioAttachment(mp3)).toBe(true);
    expect(isPlayableAudioAttachment({ ...mp3, kind: 'audio' })).toBe(true);
    expect(isPlayableAudioAttachment({ ...mp3, kind: 'file' })).toBe(false);
  });

  it('switches all six typed presets without touching credentials; keeps Leda default and clears optional language for #05', async () => {
    const { TTS_VOICE_PRESETS, defaultTtsConfig } = await import('../../src/server/tts/presets.js');
    const { buildTtsPatch, makeTtsForm, matchesPreset, presetPatch, voiceDownloadUrl } = await import('../../src/web/utils/tts-config.js');
    const { google: { apiKey: _, ...google }, ...config } = defaultTtsConfig();
    const dto = {
      ...config, ...google, google: { ...google, apiKeyMasked: 'mock***mask', hasApiKey: true },
      configured: true, ffmpegAvailable: true, ffprobeAvailable: true, presets: [...TTS_VOICE_PRESETS],
    };
    const form = makeTtsForm(dto);
    expect(TTS_VOICE_PRESETS.map(({ voice }) => voice)).toEqual(['Zephyr', 'ja-jp-assistant-7', 'zh-cn-techagent-1', 'Leda', 'Laomedeia', 'Zephyr']);
    expect(TTS_VOICE_PRESETS.filter((preset) => matchesPreset(form.google, preset)).map(({ id, isDefault }) => [id, isDefault])).toEqual([['04-leda-sunny-smile', true]]);
    const patch = presetPatch(TTS_VOICE_PRESETS[4]!);
    expect(patch).toMatchObject({ voice: 'Laomedeia', languageCode: null, seed: 103 });
    expect(buildTtsPatch(dto, form)).toEqual({});
    expect(buildTtsPatch(dto, { ...form, google: { ...form.google, clearApiKey: true } })).toEqual({ google: { clearApiKey: true } });
    expect(buildTtsPatch(dto, { ...form, google: { ...form.google, ...patch } }).google).not.toHaveProperty('apiKey');
    expect(form.google?.apiKey).toBe('');
    expect(JSON.stringify(form)).not.toContain('mock***mask');
    expect(voiceDownloadUrl('/api/attachments/s/d/voice.mp3')).toBe('/api/attachments/s/d/voice.mp3?download=1');
    expect(voiceDownloadUrl('/voice.mp3?x=1')).toBe('/voice.mp3?x=1&download=1');
  });

  it('uses same-origin credentials, encoded path parameters and the expected JSON operations', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}));
    await api.getTtsConfig();
    await api.updateTtsConfig({ google: { clearApiKey: true } });
    await api.testTts({ text: '试听', config: { google: { voice: 'Leda' } } });
    await api.listTtsVoices('ja JP');
    await api.synthesizeMessage('s/1', 'm 2');
    expect(fetch.mock.calls.map(([url, options]) => [url, options?.method ?? 'GET', options?.credentials])).toEqual([
      ['/api/tts/config', 'GET', 'same-origin'],
      ['/api/tts/config', 'PUT', 'same-origin'],
      ['/api/tts/test', 'POST', 'same-origin'],
      ['/api/tts/voices?languageCode=ja%20JP', 'GET', 'same-origin'],
      ['/api/sessions/s%2F1/messages/m%202/tts', 'POST', 'same-origin'],
    ]);
    expect(JSON.parse(fetch.mock.calls[1]![1]!.body as string)).toEqual({ google: { clearApiKey: true } });
    expect(JSON.parse(fetch.mock.calls[2]![1]!.body as string)).toEqual({ text: '试听', config: { google: { voice: 'Leda' } } });
  });
});
