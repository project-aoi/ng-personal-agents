import type { TtsModel, TtsVoicePresetDto } from '../../shared/protocol.js';
import type { TtsConfigStored } from './types.js';

export const FLASH_TTS = 'gemini-3.8-flash-tts' satisfies TtsModel;
export const LITE_TTS = 'gemini-3.8-flash-lite-tts' satisfies TtsModel;
const ZEPHYR_STYLE = 'bright, bubbly, optimistic young girl in her early twenties, clear crisp higher voice, smiling and enthusiastic, natural lively Mandarin rhythm, warm and encouraging';

export const TTS_VOICE_PRESETS: readonly TtsVoicePresetDto[] = [
  { id: '01-zephyr-genki-sweet', label: '清甜元气', description: '吐字清亮，停顿里带一点自然笑意。', model: FLASH_TTS, voice: 'Zephyr', languageCode: 'cmn-CN', seed: 102, style: ZEPHYR_STYLE },
  { id: '02-jajp7-lively-bright', label: '明亮俏皮', description: '声线偏高，普通话轻快利落。', model: FLASH_TTS, voice: 'ja-jp-assistant-7', languageCode: 'cmn-CN', seed: 108, style: 'bright, breezy, youthful, cheerful genki girl speaking fluent natural Mandarin Chinese, clear higher pitch, energetic and optimistic, smiling voice' },
  { id: '03-zhcn-techagent-crisp', label: '原生普通话', description: '清晰自然，像熟悉的同事在说话。', model: FLASH_TTS, voice: 'zh-cn-techagent-1', languageCode: 'cmn-CN', seed: 107, style: 'very cheerful, lively, youthful, bright and playful 20-year-old Mandarin girl, smiling voice, energetic rising intonation, sweet and encouraging like a close energetic partner, not formal customer service' },
  { id: '04-leda-sunny-smile', label: '阳光甜笑', description: '声音柔和，带着温暖的笑意。', model: FLASH_TTS, voice: 'Leda', languageCode: 'cmn-CN', seed: 202, style: 'sweet, cheerful, lively 19-year-old Mandarin girl, clear articulation, bright smiling voice, upbeat and genuinely optimistic, natural conversational partner', isDefault: true },
  { id: '05-laomedeia-energetic-brisk', label: '干练明快', description: '节奏紧凑，适合简报与日常播报。', model: FLASH_TTS, voice: 'Laomedeia', languageCode: null, seed: 103, style: 'super upbeat, cheerful, youthful and energetic young Mandarin girl, bright sparkling tone, lively conversational pacing, warm and encouraging best-friend vibe' },
  { id: '06-zephyr-lite-fast', label: 'Lite 速生', description: '保留清甜声线，缩短合成等待。', model: LITE_TTS, voice: 'Zephyr', languageCode: 'cmn-CN', seed: 202, style: ZEPHYR_STYLE },
];
export const DEFAULT_TTS_PRESET = TTS_VOICE_PRESETS[3]!;

export function defaultTtsConfig(): TtsConfigStored {
  const { model, voice, languageCode, style, seed } = DEFAULT_TTS_PRESET;
  return {
    enabled: false, provider: 'google-gemini',
    google: { apiKey: '', endpointMode: 'gemini-api', model, voice, languageCode: languageCode ?? undefined, style, seed, fallbackToLiteOn429: true },
    defaultMode: 'auto', autoReplyInboundVoice: true,
    maxCharsPerTurn: 1200, segmentTargetChars: 450, maxConcurrentJobs: 2,
    maxCliGeneratesPerTurn: 5, maxCliSendsPerTurn: 3,
  };
}
