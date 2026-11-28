import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { AlertTriangle, Check, Copy, Download, Pause, Play, Volume2 } from 'lucide-react';
import type { AudioAttachmentMeta, MessageVoiceState } from '../../shared/protocol';
import { copyTextToClipboard } from '../utils/clipboard';
import { voiceDownloadUrl } from '../utils/tts-config';

const RATES = [1, 1.25, 1.5, 2];
const RATE_KEY = 'ngpa:voice:playback-rate';
const RATE_LISTENERS = new Set<() => void>();
const EMPTY_WAVEFORM = Array.from({ length: 48 }, () => 25);
const BUSY_WAVEFORM = Array.from({ length: 48 }, (_, i) => 22 + Math.round(68 * Math.abs(Math.sin(i * 0.38) * Math.cos(i * 0.12))));
let activeAudio: HTMLAudioElement | null = null;
let playbackRate = 1;
let lastPlaybackIntent = 0;

export function beginVoicePlayback() {
  return ++lastPlaybackIntent;
}

try {
  const saved = Number(globalThis.localStorage?.getItem(RATE_KEY));
  if (RATES.includes(saved)) playbackRate = saved;
} catch { /* storage may be disabled */ }

function subscribeRate(listener: () => void) {
  RATE_LISTENERS.add(listener);
  return () => { RATE_LISTENERS.delete(listener); };
}

function changeRate(rate: number) {
  playbackRate = rate;
  try { localStorage.setItem(RATE_KEY, String(rate)); } catch { /* use tab-local rate */ }
  for (const listener of RATE_LISTENERS) listener();
}

function clock(seconds: number) {
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

function Wave({ waveform, progress }: { waveform: number[]; progress: number }) {
  return <span className="voice-wave-bars" aria-hidden="true">
    {waveform.map((value, index) => <i key={index} className={index < progress * waveform.length ? 'passed' : undefined}
      style={{ height: `${Math.max(12, Math.min(value, 100))}%` }} />)}
  </span>;
}

interface VoiceAudioCardProps {
  src: string;
  name?: string;
  audio?: AudioAttachmentMeta;
  downloadUrl?: string;
  /** An explicit user request; if autoplay is blocked the play button remains available. */
  playRequest?: number;
}

export function VoiceAudioCard({ src, name, audio, downloadUrl, playRequest }: VoiceAudioCardProps) {
  const element = useRef<HTMLAudioElement>(null);
  const [duration, setDuration] = useState((audio?.durationMs ?? 0) / 1000);
  const [elapsed, setElapsed] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState(false);
  const [copied, setCopied] = useState(false);
  const rate = useSyncExternalStore(subscribeRate, () => playbackRate, () => 1);
  const waveform = audio?.waveform.length === 48 ? audio.waveform : EMPTY_WAVEFORM;
  const progress = duration ? Math.min(1, elapsed / duration) : 0;

  useEffect(() => {
    const target = element.current;
    return () => {
      target?.pause();
      if (activeAudio === target) activeAudio = null;
    };
  }, [src]);

  useEffect(() => { if (element.current) element.current.playbackRate = rate; }, [rate]);

  useEffect(() => {
    const target = element.current;
    if (!target || !playRequest || playRequest !== lastPlaybackIntent) return;
    activeAudio?.pause();
    activeAudio = target;
    void target.play().catch((failure: unknown) => {
      if (activeAudio === target) activeAudio = null;
      if (!(failure instanceof DOMException && ['NotAllowedError', 'AbortError'].includes(failure.name))) setError(true);
    });
  }, [playRequest, src]);

  async function toggle() {
    const target = element.current;
    if (!target) return;
    beginVoicePlayback();
    if (!target.paused) { target.pause(); return; }
    if (error) { setError(false); target.load(); }
    activeAudio?.pause();
    activeAudio = target;
    try { await target.play(); } catch (failure) {
      if (activeAudio === target) activeAudio = null;
      if (!(failure instanceof DOMException && failure.name === 'AbortError')) setError(true);
    }
  }

  return (
    <section className="voice-audio" aria-label={name ?? '语音播放'}>
      <audio ref={element} src={src} preload="metadata"
        onLoadedMetadata={(event) => {
          const actual = event.currentTarget.duration;
          if (Number.isFinite(actual) && actual > 0) setDuration(actual);
        }}
        onTimeUpdate={(event) => setElapsed(event.currentTarget.currentTime)}
        onPlay={(event) => {
          const target = event.currentTarget;
          if (activeAudio !== target) { target.pause(); return; }
          setPlaying(true);
        }}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onError={() => { setPlaying(false); setError(true); }}
      />
      <div className="voice-audio-row">
        <button type="button" className="voice-play" aria-label={playing ? '暂停' : '播放'} onClick={() => void toggle()}>
          {playing ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" />}
        </button>
        <div className="voice-wave">
          <Wave waveform={waveform} progress={progress} />
          <input type="range" min="0" max={duration || 1} step="any" value={Math.min(elapsed, duration)}
            disabled={!duration} aria-label="播放进度" aria-valuetext={`${clock(elapsed)} / ${clock(duration)}`}
            onChange={(event) => {
              const next = Number(event.currentTarget.value);
              if (element.current && element.current.readyState > 0) {
                element.current.currentTime = next;
                setElapsed(next);
              }
            }} />
        </div>
        <span className="voice-clock tabular">{clock(elapsed)} <span>/</span> {duration ? clock(duration) : '–:––'}</span>
        <select className="voice-rate tabular" aria-label="播放速度" value={rate} onChange={(event) => changeRate(Number(event.target.value))}>
          {RATES.map((value) => <option key={value} value={value}>{value}×</option>)}
        </select>
        {downloadUrl && <a className="icon-btn sm" href={voiceDownloadUrl(downloadUrl)} aria-label="下载语音" title="下载语音" download={name}>
          <Download size={15} />
        </a>}
      </div>
      {error && <div className="voice-status-line" role="alert">
        <span>音频未能播放。</span><button type="button" className="btn xs" onClick={() => void toggle()}>重试播放</button>
      </div>}
      {audio?.transcript && (
        <details className="voice-transcript">
          <summary>口播稿</summary>
          <div className="voice-transcript-body">
            <p>{audio.transcript}</p>
            <button type="button" className="icon-btn sm" title={copied ? '已复制' : '复制口播稿'} aria-label={copied ? '已复制' : '复制口播稿'}
              onClick={() => void copyTextToClipboard(audio.transcript!).then(setCopied)}>
              {copied ? <Check size={14} /> : <Copy size={14} />}
            </button>
          </div>
        </details>
      )}
    </section>
  );
}

export function VoiceSynthesisState({ state, onRetry }: { state: MessageVoiceState; onRetry?: () => void }) {
  if (state.status === 'ready') return null;
  if (state.status === 'error') return (
    <div className="voice-audio voice-status-line" role="alert">
      <AlertTriangle size={15} /><span>{state.error}</span>
      {onRetry && <button type="button" className="btn xs" onClick={onRetry}>重试朗读</button>}
    </div>
  );
  return (
    <div className="voice-audio voice-skeleton" role="status">
      <Volume2 size={16} /><span>正在合成语音</span>
      <span className="voice-wave"><Wave waveform={BUSY_WAVEFORM} progress={0} /></span>
    </div>
  );
}
