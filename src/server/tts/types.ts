import type { AudioAttachmentMeta, TtsConfigDto, TtsGoogleConfigDto, TtsModel, TtsVoiceDto } from '../../shared/protocol.js';

export type { TtsVoiceMode } from '../../shared/protocol.js';

export type TtsGoogleConfig = TtsGoogleConfigDto & { apiKey: string };
export type TtsConfigStored = Pick<TtsConfigDto,
  'enabled' | 'provider' | 'defaultMode' | 'autoReplyInboundVoice' | 'maxCharsPerTurn' |
  'segmentTargetChars' | 'maxConcurrentJobs' | 'maxCliGeneratesPerTurn' | 'maxCliSendsPerTurn' | 'ffmpegPath'
> & { google: TtsGoogleConfig };

export interface VoiceDraftMeta {
  draftId: string;
  audio: AudioAttachmentMeta;
}

export type ChannelAudioProfile = 'mp3' | 'telegram-opus' | 'feishu-opus';

export interface TtsProvider {
  synthesize(text: string, config: TtsGoogleConfig, signal: AbortSignal): Promise<{ pcm: Buffer; model: TtsModel }>;
  listVoices(config: TtsGoogleConfig, languageCode: string | undefined, signal: AbortSignal): Promise<TtsVoiceDto[]>;
}

export class TtsError extends Error {
  constructor(
    public readonly code: 'invalid_request' | 'tts_disabled' | 'not_configured' | 'not_found' |
      'ffmpeg_unavailable' | 'invalid_audio' | 'invalid_path' | 'daemon_unreachable' | 'rate_limited' | 'synthesis_failed' | 'cancelled',
    message: string,
  ) {
    super(message);
    this.name = 'TtsError';
  }
}
