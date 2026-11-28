import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AttachmentMeta, SequencedLiveEvent } from '../../src/shared/protocol.js';
import { AppStore } from '../../src/server/db/store.js';
import { EventBus } from '../../src/server/events/bus.js';
import { TranscriptManager } from '../../src/server/transcripts/manager.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('TranscriptManager', () => {
  it('flushes user, steered, and assistant turns in seq order without duplication, writes divider on reset, and rebuilds INDEX.md', () => {
    const dir = makeTempDir('ngpa-tr-');
    const store = new AppStore(path.join(dir, 'ngpa.db'));
    const transcriptsDir = path.join(dir, 'transcripts');
    const tm = new TranscriptManager(store, transcriptsDir);

    try {
      const s = store.createSession({
        title: 'Port Decision',
        cwd: dir,
        runner: 'claude',
        model: 'sonnet',
      });
      store.upsertBinding({
        bindingKey: 'feishu:oc_1',
        channel: 'feishu',
        chatId: 'oc_1',
        chatType: 'group',
        chatName: 'Arch',
        sessionId: s.id,
      });

      store.insertMessage({
        sessionId: s.id,
        role: 'user',
        status: 'done',
        sourceChannel: 'feishu',
        sourceChatId: 'oc_1',
        senderName: 'Alice',
        content: '我们决定把端口设为 3090',
      });
      store.insertMessage({
        sessionId: s.id,
        role: 'user',
        status: 'steered',
        sourceChannel: 'feishu',
        sourceChatId: 'oc_1',
        senderName: 'Alice',
        content: '顺便把默认 host 设为 127.0.0.1',
      });
      store.insertMessage({
        sessionId: s.id,
        role: 'assistant',
        status: 'done',
        sourceChannel: 'feishu',
        content: '收到，默认 127.0.0.1:3090 已记录。',
        trace: {
          runner: 'claude',
          model: 'sonnet',
          tools: [
            {
              toolUseId: 't1',
              toolName: 'Read',
              inputSummary: 'config.ts',
              startedAt: 1,
              endedAt: 10,
              durationMs: 9,
            },
          ],
        },
      });

      expect(tm.flushSessionMessages(s.id)).toBe(3);
      // Idempotent second flush writes zero duplicate messages
      expect(tm.flushSessionMessages(s.id)).toBe(0);

      const detail = tm.readDetail(s.id)!;
      expect(detail.relPath).toMatch(/^sessions\/\d{4}-\d{2}\/\d{4}-\d{2}-\d{2}_sess_/);
      expect(detail.content).toContain('我们决定把端口设为 3090');
      expect(detail.content).toContain('[steered]');
      expect(detail.content).toContain('顺便把默认 host 设为 127.0.0.1');
      expect(detail.content).toContain('<!-- tools: Read(config.ts) -->');

      // Append reset divider
      tm.appendContextResetDivider(s.id);
      const afterReset = tm.readDetail(s.id)!;
      expect(afterReset.content).toContain('Context reset at');

      // Check INDEX.md atomic output
      const indexMd = fs.readFileSync(path.join(transcriptsDir, 'INDEX.md'), 'utf-8');
      expect(indexMd).toContain(s.transcript_rel_path);
      expect(indexMd).toContain('web, feishu');
      expect(indexMd).toContain('Port Decision');

      // Static prompt hint stays byte-identical across calls
      expect(tm.getStaticSystemPromptHint()).toBe(tm.getStaticSystemPromptHint());
      expect(tm.getStaticSystemPromptHint()).toContain(transcriptsDir);

      // Search returns matchLine + snippet
      const hits = tm.listAndSearch('3090');
      expect(hits).toHaveLength(1);
      expect(hits[0]?.sessionId).toBe(s.id);
      expect(hits[0]?.matchLine).toBeGreaterThan(0);
      expect(hits[0]?.snippet).toContain('3090');
    } finally {
      store.checkpointAndClose();
    }
  });
  it('archives a pure voice message and appends a late attachment under its original message ID', () => {
    const dir = makeTempDir('ngpa-tr-voice-');
    const store = new AppStore(path.join(dir, 'ngpa.db'));
    const tm = new TranscriptManager(store, path.join(dir, 'transcripts'));
    try {
      const s = store.createSession({ title: 'Voice transcript', cwd: dir, runner: 'claude' });
      const audio: AttachmentMeta = {
        id: 'att_pure', name: 'voice.mp3', path: path.join(dir, 'voice.mp3'), url: '/api/attachments/voice.mp3',
        isImage: false, kind: 'audio', mimeType: 'audio/mpeg', sizeBytes: 8800,
        audio: { origin: 'tts', durationMs: 7350, waveform: [1, 2], transcript: '晚安。\n明天见。',
          tts: { provider: 'google-gemini', model: 'gemini-3.8-flash-tts', voice: 'Leda' } },
      };
      const voice = store.insertMessage({ sessionId: s.id, role: 'assistant', content: '', sourceChannel: 'web', attachments: [audio] });
      tm.appendVoiceTranscriptNote(s.id, voice.id, audio); // not yet archived: normal flush owns it
      const text = store.insertMessage({ sessionId: s.id, role: 'assistant', content: '补充正文', sourceChannel: 'web' });
      expect(tm.flushSessionMessages(s.id)).toBe(2);
      const later = { ...audio, id: 'att_later', audio: { ...audio.audio!, transcript: '朗读正文' } };
      store.appendMessageAttachments(text.id, [later]);
      tm.appendVoiceTranscriptNote(s.id, text.id, later);
      const markdown = tm.readDetail(s.id)!.content;
      expect(markdown).toContain('7.35 s · Leda / gemini-3.8-flash-tts');
      expect(markdown).toContain(audio.path);
      expect(markdown.match(/晚安。 明天见。/g)).toHaveLength(1);
      expect(markdown).toContain('语音附件 · `' + text.id + '`');
      expect(markdown).toContain('朗读正文');
    } finally { store.checkpointAndClose(); }
  });
});

describe('EventBus', () => {
  it('coalesces turn_delta events, preserves causal order before non-delta events, replays ring buffer, and closes streams', async () => {
    const bus = new EventBus({ maxBufferSize: 5, coalesceMs: 30 });
    const received: SequencedLiveEvent[] = [];
    let closedCount = 0;

    bus.subscribe(
      (ev) => received.push(ev),
      () => {
        closedCount += 1;
      },
    );

    bus.publishDelta('s1', 't1', { textDelta: 'Hel' });
    bus.publishDelta('s1', 't1', { textDelta: 'lo ' });
    bus.publishDelta('s1', 't1', { textDelta: 'World' });
    // Non-delta event for s1 MUST flush accumulated deltas first!
    bus.publish({
      type: 'turn_completed',
      sessionId: 's1',
      turnId: 't1',
      status: 'done',
    });

    expect(received).toHaveLength(2);
    expect(received[0]?.event).toEqual({
      type: 'turn_delta',
      sessionId: 's1',
      turnId: 't1',
      textDelta: 'Hello World',
    });
    expect(received[1]?.event.type).toBe('turn_completed');
    expect(received[0]!.seq).toBe(1);
    expect(received[1]!.seq).toBe(2);

    // Timer-based flush test
    bus.publishDelta('s2', 't2', { thinkingDelta: 'hmm' });
    await new Promise((r) => setTimeout(r, 60));
    expect(received).toHaveLength(3);
    expect(received[2]?.event).toEqual({
      type: 'turn_delta',
      sessionId: 's2',
      turnId: 't2',
      thinkingDelta: 'hmm',
    });

    // Overflow ring buffer (maxBufferSize = 5)
    for (let i = 0; i < 6; i++) {
      bus.publish({ type: 'outbox_updated', pending: i, failed: 0 });
    }
    expect(bus.getLatestSeq()).toBe(9);
    expect(bus.getReplaySince(1).resyncRequired).toBe(true);
    expect(bus.getReplaySince(999).resyncRequired).toBe(true);

    const catchUp = bus.getReplaySince(7);
    expect(catchUp.resyncRequired).toBe(false);
    expect(catchUp.events.map((e) => e.seq)).toEqual([8, 9]);

    bus.closeAll();
    expect(closedCount).toBe(1);
  });
});
