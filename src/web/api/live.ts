// Managed EventSource client for GET /api/events with monotonic seq tracking,
// jittered exponential backoff, visibilitychange instant wake, and auth-expiry awareness.

import type { SequencedLiveEvent } from '../../shared/protocol';
import { buildLiveStreamUrl } from '../utils/format';

export { buildLiveStreamUrl };

export type ConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

export interface LiveStreamOptions {
  enabled: boolean;
  getLastSeq: () => number;
  getServerEpoch?: () => string | null;
  onEvent: (envelope: SequencedLiveEvent) => void;
  onStateChange: (state: ConnectionState) => void;
  onAuthError?: () => void;
}

const MIN_BACKOFF_MS = 800;
const MAX_BACKOFF_MS = 20_000;

export function connectLiveStream(opts: LiveStreamOptions): () => void {
  if (!opts.enabled) {
    opts.onStateChange('disconnected');
    return () => undefined;
  }

  let es: EventSource | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let stopped = false;
  let everOpened = false;

  const clearRetry = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const open = () => {
    if (stopped) return;
    clearRetry();
    opts.onStateChange(everOpened ? 'reconnecting' : 'connecting');

    const since = opts.getLastSeq();
    const epoch = opts.getServerEpoch?.() ?? null;
    const url = buildLiveStreamUrl(since, epoch);
    const source = new EventSource(url, { withCredentials: true });
    es = source;

    source.onopen = () => {
      if (stopped || es !== source) return;
      attempt = 0;
      everOpened = true;
      opts.onStateChange('connected');
    };

    source.onmessage = (ev: MessageEvent<string>) => {
      if (stopped || es !== source) return;
      try {
        const parsed = JSON.parse(ev.data) as SequencedLiveEvent;
        if (parsed && typeof parsed.seq === 'number' && parsed.event) {
          opts.onEvent(parsed);
        }
      } catch {
        // Ignore malformed frame
      }
    };

    source.onerror = () => {
      if (stopped || es !== source) return;
      source.close();
      es = null;
      opts.onStateChange('reconnecting');

      // Probe auth on failure after first attempt so 401 doesn't spin forever
      if (attempt >= 1 && opts.onAuthError) {
        fetch('/api/auth/status', { credentials: 'same-origin' })
          .then((r) => (r.ok ? r.json() : null))
          .then((data: { authRequired?: boolean; authenticated?: boolean } | null) => {
            if (!stopped && data?.authRequired && !data.authenticated) {
              opts.onAuthError?.();
            }
          })
          .catch(() => undefined);
      }

      const base = Math.min(MAX_BACKOFF_MS, MIN_BACKOFF_MS * 2 ** attempt);
      attempt += 1;
      const jitter = 0.75 + Math.random() * 0.5;
      retryTimer = setTimeout(open, Math.round(base * jitter));
    };
  };

  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible' && !stopped && !es) {
      clearRetry();
      attempt = 0;
      open();
    }
  };

  const onOnline = () => {
    if (!stopped && !es) {
      clearRetry();
      attempt = 0;
      open();
    }
  };

  open();
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('online', onOnline);

  return () => {
    stopped = true;
    clearRetry();
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('online', onOnline);
    es?.close();
    es = null;
  };
}
