import type { AttachmentMeta, TtsConfigDto, TtsConfigUpdateDto, TtsVoicePresetDto } from '../../shared/protocol';

export const VOICE_SAMPLE_TEXT = '嗨！早上好呀～刚刚帮你把那个 bug 修完啦，全部测试都一路绿灯通过咯！<short pause> 别太累着自己，一会儿架构评审会前我提前把重点整理好发你，加油，今天也一定会超顺利的！';

export function presetPatch(preset: TtsVoicePresetDto) {
  const { model, voice, languageCode, style, seed } = preset;
  return { model, voice, languageCode, style, seed };
}

export function matchesPreset(google: TtsConfigUpdateDto['google'], preset: TtsVoicePresetDto): boolean {
  return google?.model === preset.model && google?.voice === preset.voice &&
    (google?.languageCode || null) === preset.languageCode && google?.style === preset.style && google?.seed === preset.seed;
}

export function makeTtsForm(config: TtsConfigDto): TtsConfigUpdateDto {
  const { google: { hasApiKey: _has, apiKeyMasked: _masked, ...google }, enabled, defaultMode,
    autoReplyInboundVoice, maxCharsPerTurn, maxConcurrentJobs, segmentTargetChars,
    maxCliGeneratesPerTurn, maxCliSendsPerTurn, ffmpegPath } = config;
  return {
    enabled, defaultMode, autoReplyInboundVoice, maxCharsPerTurn, maxConcurrentJobs, segmentTargetChars,
    maxCliGeneratesPerTurn, maxCliSendsPerTurn, ffmpegPath: ffmpegPath ?? null,
    google: {
      ...google, apiKey: '', baseUrl: google.baseUrl ?? null, proxyUrl: google.proxyUrl ?? null,
      style: google.style ?? null, languageCode: google.languageCode ?? null, seed: google.seed ?? null,
    },
  };
}

const PLAYABLE_AUDIO_MIMES = new Set([
  'audio/mpeg', 'audio/mp3', 'audio/ogg', 'audio/opus', 'audio/wav', 'audio/x-wav',
  'audio/mp4', 'audio/x-m4a', 'audio/aac', 'audio/flac', 'audio/webm',
]);

export function isPlayableAudioAttachment({ isImage, kind, mimeType }: Pick<AttachmentMeta, 'isImage' | 'kind' | 'mimeType'>): boolean {
  return !isImage && (kind === 'audio' || kind === undefined) && PLAYABLE_AUDIO_MIMES.has(mimeType);
}

export function voiceDownloadUrl(url: string): string {
  return url + (url.includes('?') ? '&download=1' : '?download=1');
}

/** Send only changed fields; a stale tab must not overwrite another tab's untouched settings. */
export function buildTtsPatch(config: TtsConfigDto, form: TtsConfigUpdateDto): TtsConfigUpdateDto {
  const { google: beforeVoice, ...before } = makeTtsForm(config);
  const { google: afterVoice, ...after } = form;
  const changes = <T extends object>(old: T, value: T) => Object.fromEntries(
    Object.entries(value).filter(([key, next]) => old[key as keyof T] !== next && next !== undefined),
  ) as Partial<T>;
  const google = changes(beforeVoice ?? {}, afterVoice ?? {});
  return { ...changes(before, after), ...(Object.keys(google).length ? { google } : {}) };
}
