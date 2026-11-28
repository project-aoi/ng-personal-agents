import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SessionRow } from '../db/store.js';
import { assertPathWithin, isSensitiveFilePath } from '../security.js';
import { TtsError, type VoiceDraftMeta } from './types.js';

const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const DRAFT_TTL = 24 * 60 * 60 * 1000;
const DRAFT_FILE = /^vd_[\da-f-]{36}\.mp3$/;
const SESSION_ID = /^[\w-]+$/;
const within = (root: string, file: string) => {
  const relative = path.relative(root, file);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
};
const invalidPath = () => new TtsError('invalid_path', '文件必须位于本会话草稿、工作目录或系统临时目录内，且不能指向敏感文件。');

function draftRoot(attachmentsDir: string, sessionId: string): string {
  if (!SESSION_ID.test(sessionId)) throw invalidPath();
  const attachments = assertPathWithin(attachmentsDir, attachmentsDir);
  const logical = path.join(attachmentsDir, sessionId, '.voice-drafts');
  const real = assertPathWithin(attachmentsDir, logical);
  if (real !== path.join(attachments, sessionId, '.voice-drafts')) throw invalidPath();
  return logical;
}

interface DraftRecord extends VoiceDraftMeta {
  sessionId: string;
  stat: fs.Stats;
  createdAt: number;
}

export class VoiceDrafts {
  private readonly records = new Map<string, DraftRecord>();

  constructor(private readonly dataDir: string, private readonly attachmentsDir: string) {}

  resolve(session: SessionRow, input: unknown): string {
    if (typeof input !== 'string' || !input || input.includes('\0') || input.length > 4096) throw invalidPath();
    const file = path.resolve(session.cwd, input);
    try {
      const drafts = draftRoot(this.attachmentsDir, session.id);
      const roots = [drafts, path.resolve(session.cwd), path.resolve(os.tmpdir())]
        .flatMap((logical) => {
          // A draft's returned canonical path must also be usable on systems such as macOS
          // where the configured data or temp directory can have a symlinked prefix.
          const physical = assertPathWithin(logical, logical);
          return [logical, physical].map((base) => ({ base, managed: logical === drafts }));
        }).sort((a, b) => b.base.length - a.base.length);
      const root = roots.find(({ base }) => within(base, file));
      if (!root || file === root.base || (!root.managed && !fs.statSync(root.base).isDirectory())) throw invalidPath();
      const real = assertPathWithin(root.base, file);
      if (isSensitiveFilePath(file) || isSensitiveFilePath(real)) throw invalidPath();
      const realData = assertPathWithin(this.dataDir, this.dataDir);
      const realDrafts = assertPathWithin(drafts, drafts);
      for (const protectedRoot of ['config', 'runtime', 'transcripts', 'agents', 'tts-tmp', 'attachments']) {
        if (within(path.join(realData, protectedRoot), real) && !within(realDrafts, real)) throw invalidPath();
      }
      return real;
    } catch {
      throw invalidPath();
    }
  }

  output(session: SessionRow, requested: unknown): { draftId: string; filePath: string } {
    const draftId = 'vd_' + randomUUID();
    const filePath = this.resolve(session, requested === undefined
      ? path.join(draftRoot(this.attachmentsDir, session.id), draftId + '.mp3') : requested);
    if (path.extname(filePath).toLowerCase() !== '.mp3') {
      throw new TtsError('invalid_path', '生成路径须以 .mp3 结尾。');
    }
    if (fs.existsSync(filePath) || (requested !== undefined && !fs.existsSync(path.dirname(filePath)))) {
      throw new TtsError('invalid_path', '输出文件已存在，或输出目录不存在；请指定新的 MP3 文件。');
    }
    return { draftId, filePath };
  }

  write(session: SessionRow, output: { draftId: string; filePath: string }, requested: unknown, mp3: Buffer, audio: VoiceDraftMeta['audio']) {
    // Re-resolve the originally requested path after the network/encoding work.
    const logical = requested ?? path.join(draftRoot(this.attachmentsDir, session.id), output.draftId + '.mp3');
    const file = this.resolve(session, logical);
    if (file !== output.filePath) throw invalidPath();
    if (requested === undefined) fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, mp3);
        this.records.set(file, { draftId: output.draftId, audio, sessionId: session.id,
          stat: fs.fstatSync(fd), createdAt: Date.now() });
      } catch (error) {
        fs.unlinkSync(file);
        throw error;
      } finally { fs.closeSync(fd); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw invalidPath();
      throw error;
    }
  }

  read(session: SessionRow, requested: unknown): { bytes: Buffer; draft?: VoiceDraftMeta } {
    const file = this.resolve(session, requested);
    const badFile = () => new TtsError('invalid_audio', '请选择不超过 25 MiB 的有效普通音频文件。');
    const expected = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!expected?.isFile() || expected.nlink !== 1 || expected.size === 0 || expected.size > MAX_AUDIO_BYTES) throw badFile();
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size === 0 || stat.size > MAX_AUDIO_BYTES ||
          stat.ino !== expected.ino || stat.dev !== expected.dev || this.resolve(session, requested) !== file) throw badFile();
      const bytes = Buffer.allocUnsafe(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const n = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
        if (!n) break;
        offset += n;
      }
      const after = fs.fstatSync(fd);
      if (offset !== bytes.length || after.ctimeMs !== stat.ctimeMs || after.size !== stat.size) throw badFile();
      const cached = this.records.get(file);
      const draft = cached?.sessionId === session.id && Date.now() - cached.createdAt < DRAFT_TTL &&
        cached.stat.ino === stat.ino && cached.stat.dev === stat.dev && cached.stat.size === stat.size &&
        cached.stat.mtimeMs === stat.mtimeMs && cached.stat.ctimeMs === stat.ctimeMs ? cached : undefined;
      return { bytes, draft };
    } finally { fs.closeSync(fd); }
  }

  forgetSession(sessionId: string) {
    for (const [file, record] of this.records) if (record.sessionId === sessionId) this.records.delete(file);
  }

  prune(now = Date.now()) {
    for (const [file, record] of this.records) if (now - record.createdAt > DRAFT_TTL) this.records.delete(file);
    for (const entry of fs.readdirSync(this.attachmentsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !SESSION_ID.test(entry.name)) continue;
      let root: string;
      try { root = draftRoot(this.attachmentsDir, entry.name); }
      catch { continue; } // Never follow a managed directory alias while pruning.
      if (!fs.existsSync(root)) continue;
      for (const file of fs.readdirSync(root, { withFileTypes: true })) {
        if (!file.isFile() || !DRAFT_FILE.test(file.name)) continue;
        const target = path.join(root, file.name);
        const stat = fs.lstatSync(target, { throwIfNoEntry: false });
        if (stat?.isFile() && now - stat.mtimeMs > DRAFT_TTL) fs.unlinkSync(target);
      }
    }
  }
}
