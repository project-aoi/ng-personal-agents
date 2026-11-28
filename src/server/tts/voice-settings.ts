import type { SessionDto, TtsVoiceMode, TtsVoiceOverride } from '../../shared/protocol.js';
import { FLASH_TTS, LITE_TTS, TTS_VOICE_PRESETS } from './presets.js';
import { TtsError } from './types.js';

export function parseVoiceMode(value: unknown): TtsVoiceMode | null {
  if (value === null || value === 'off' || value === 'auto' || value === 'always') return value;
  throw new TtsError('invalid_request', '语音模式须为 off、auto 或 always。');
}

/** Session and CLI overrides can select a voice, never a credential, endpoint, or executable. */
export function parseVoiceOverride(value: unknown): TtsVoiceOverride | null {
  if (value === null) return null;
  const invalid = () => new TtsError('invalid_request', '语音参数无效；仅支持 model、voice、languageCode、style 和 seed。');
  if (typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const out: TtsVoiceOverride = {};
  for (const [key, v] of Object.entries(value)) {
    if (key === 'model' && (v === FLASH_TTS || v === LITE_TTS)) out.model = v;
    else if (key === 'seed' && (v === null || (typeof v === 'number' && Number.isInteger(v) && v >= -2147483648 && v <= 2147483647))) out.seed = v;
    else if (key === 'voice' || key === 'languageCode' || key === 'style') {
      if (v === null && key !== 'voice') out[key] = null;
      else if (typeof v === 'string' && !v.includes('\0') && v.length <= { voice: 128, languageCode: 35, style: 1000 }[key] &&
          (key !== 'voice' || v.trim())) out[key] = v.trim();
      else throw invalid();
    } else throw invalid();
  }
  return out;
}

type VoiceSession = Pick<SessionDto, 'voiceMode' | 'voiceOverride'>;
type VoicePatch = { voiceMode?: TtsVoiceMode; voiceOverride?: TtsVoiceOverride };
type VoiceSummary = { enabled: boolean; configured: boolean; defaultMode: TtsVoiceMode; voice: string };

export function executeVoiceCommand(
  args: string[], session: VoiceSession,
  update: (patch: VoicePatch) => VoiceSession | null,
  summary?: VoiceSummary,
): string {
  try {
    const [action = 'status', value] = args;
    let current: VoiceSession | null = session;
    if (args.length <= 1 && (action === 'off' || action === 'auto' || action === 'always')) {
      current = update({ voiceMode: action });
    } else if (args.length === 2 && action === 'voice' && value) {
      current = update({ voiceOverride: parseVoiceOverride({ ...session.voiceOverride, voice: value })! });
    } else if (args.length === 2 && action === 'preset') {
      const preset = TTS_VOICE_PRESETS.find((p) => p.id === value);
      if (!preset) return `找不到语音预设。可用 ID：${TTS_VOICE_PRESETS.map((p) => p.id).join('、')}`;
      const { model, voice, style, languageCode, seed } = preset;
      current = update({ voiceOverride: { model, voice, style, languageCode, seed } });
    } else if (action !== 'status' || args.length > 1) {
      return '用法：/voice [status|off|auto|always|voice <name>|preset <id>]';
    }
    if (!current) return '找不到会话。';
    const mode = current.voiceMode ?? summary?.defaultMode ?? 'auto';
    const label = { off: '关闭自动朗读', auto: '按需语音', always: '自动朗读' }[mode];
    const voice = current.voiceOverride?.voice ?? summary?.voice ?? '默认';
    return `语音模式：${label}（${mode}） · 音色：${voice}${summary && (!summary.enabled || !summary.configured) ? ' · 全局语音合成未启用或未配置' : ''}`;
  } catch (error) {
    if (error instanceof TtsError) return error.message;
    throw error;
  }
}
