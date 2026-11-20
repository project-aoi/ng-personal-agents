import crypto from 'node:crypto';
import type {
  AllowlistEntryDto,
  ChannelId,
  PairingRequestDto,
} from '../../shared/protocol.js';

export const PAIRING_KV_KEY = 'im:pairing';
export const PAIRING_CODE_LENGTH = 6;
export const PAIRING_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const REJECT_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes

export interface OwnerPairingCode {
  code: string;
  channel: ChannelId;
  createdAt: number;
  expiresAt: number;
}

interface PersistedPairingState {
  pending: PairingRequestDto[];
  allowlist: AllowlistEntryDto[];
  ownerCodes: OwnerPairingCode[];
}

export interface PairingKvBackend {
  getKv<T = unknown>(key: string): T | null;
  setKv(key: string, value: unknown): void;
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateCryptoCode(length = PAIRING_CODE_LENGTH): string {
  const limit = 256 - (256 % CODE_ALPHABET.length);
  let out = '';
  while (out.length < length) {
    const byte = crypto.randomBytes(1)[0] ?? 0;
    if (byte < limit) {
      out += CODE_ALPHABET[byte % CODE_ALPHABET.length] ?? 'A';
    }
  }
  return out;
}

function normalizeCode(raw: string): string {
  return raw.trim().toUpperCase();
}

export class PairingStore {
  private readonly kv: PairingKvBackend;
  private readonly nowFn: () => number;
  private readonly rejectCooldowns = new Map<string, number>();

  constructor(kv: PairingKvBackend, opts?: { now?: () => number }) {
    this.kv = kv;
    this.nowFn = opts?.now ?? (() => Date.now());
  }

  private loadRaw(): PersistedPairingState {
    const stored = this.kv.getKv<Partial<PersistedPairingState>>(PAIRING_KV_KEY);
    return {
      pending: Array.isArray(stored?.pending) ? [...stored.pending] : [],
      allowlist: Array.isArray(stored?.allowlist) ? [...stored.allowlist] : [],
      ownerCodes: Array.isArray(stored?.ownerCodes) ? [...stored.ownerCodes] : [],
    };
  }

  private loadPruned(): { state: PersistedPairingState; changed: boolean } {
    const now = this.nowFn();
    const state = this.loadRaw();
    const origPending = state.pending.length;
    const origOwnerCodes = state.ownerCodes.length;

    state.pending = state.pending.filter((req) => req.expiresAt > now);
    state.ownerCodes = state.ownerCodes.filter((entry) => entry.expiresAt > now);

    const changed =
      state.pending.length !== origPending ||
      state.ownerCodes.length !== origOwnerCodes;
    return { state, changed };
  }

  private save(state: PersistedPairingState): void {
    this.kv.setKv(PAIRING_KV_KEY, state);
  }

  private uniqueCode(state: PersistedPairingState): string {
    const used = new Set<string>([
      ...state.pending.map((p) => p.code),
      ...state.ownerCodes.map((c) => c.code),
    ]);
    let code = generateCryptoCode();
    while (used.has(code)) {
      code = generateCryptoCode();
    }
    return code;
  }

  isAllowed(channel: ChannelId, chatId: string): boolean {
    const { state } = this.loadPruned();
    return state.allowlist.some(
      (entry) => entry.channel === channel && entry.chatId === chatId,
    );
  }

  getState(): { pending: PairingRequestDto[]; allowlist: AllowlistEntryDto[] } {
    const { state, changed } = this.loadPruned();
    if (changed) this.save(state);
    return {
      pending: state.pending,
      allowlist: state.allowlist,
    };
  }

  /**
   * Explicitly add a chat/user to the allowlist (e.g. WeChat QR scanner's own `ilink_user_id`).
   * Never call this automatically for `my_chat_member` group adds!
   */
  allowDirectly(input: {
    channel: ChannelId;
    chatId: string;
    chatType: 'dm' | 'group';
    label?: string;
  }): AllowlistEntryDto {
    const { state } = this.loadPruned();
    const now = this.nowFn();
    const existingIdx = state.allowlist.findIndex(
      (e) => e.channel === input.channel && e.chatId === input.chatId,
    );
    const entry: AllowlistEntryDto = {
      channel: input.channel,
      chatId: input.chatId,
      chatType: input.chatType,
      label: input.label,
      approvedAt: now,
    };
    if (existingIdx >= 0) {
      state.allowlist[existingIdx] = entry;
    } else {
      state.allowlist.push(entry);
    }
    state.pending = state.pending.filter(
      (p) => !(p.channel === input.channel && p.chatId === input.chatId),
    );
    this.rejectCooldowns.delete(`${input.channel}:${input.chatId}`);
    this.save(state);
    return entry;
  }

  revoke(channel: ChannelId, chatId: string): boolean {
    const { state } = this.loadPruned();
    const before = state.allowlist.length;
    state.allowlist = state.allowlist.filter(
      (entry) => !(entry.channel === channel && entry.chatId === chatId),
    );
    if (state.allowlist.length === before) return false;
    this.save(state);
    return true;
  }

  /**
   * Create (or reuse an unexpired) bot-issued pending pairing request for an unauthorized chat.
   * Enforces a 5-minute cooldown between rejection replies so strangers cannot spam the bot.
   */
  createOrReusePendingRequest(input: {
    channel: ChannelId;
    chatId: string;
    chatType: 'dm' | 'group';
    senderId?: string;
    senderName?: string;
    chatName?: string;
  }): { request: PairingRequestDto; created: boolean; shouldReply: boolean } {
    const now = this.nowFn();
    const { state } = this.loadPruned();

    const cooldownKey = `${input.channel}:${input.chatId}`;
    const lastReject = this.rejectCooldowns.get(cooldownKey) ?? 0;
    const shouldReply = lastReject === 0 || now - lastReject >= REJECT_COOLDOWN_MS;
    if (shouldReply) {
      this.rejectCooldowns.set(cooldownKey, now);
    }

    const existing = state.pending.find(
      (p) => p.channel === input.channel && p.chatId === input.chatId,
    );
    if (existing) {
      if (input.chatName && !existing.chatName) existing.chatName = input.chatName;
      if (input.senderName && !existing.senderName) {
        existing.senderName = input.senderName;
      }
      this.save(state);
      return { request: existing, created: false, shouldReply };
    }

    const request: PairingRequestDto = {
      code: this.uniqueCode(state),
      channel: input.channel,
      chatId: input.chatId,
      chatType: input.chatType,
      senderId: input.senderId,
      senderName: input.senderName,
      chatName: input.chatName,
      createdAt: now,
      expiresAt: now + PAIRING_TTL_MS,
    };
    state.pending.push(request);
    this.save(state);
    return { request, created: true, shouldReply };
  }

  /**
   * Owner approves a bot-issued pending pairing code (from WebUI Settings or `ngpa pair <code>`).
   */
  approvePendingCode(rawCode: string): AllowlistEntryDto | null {
    const code = normalizeCode(rawCode);
    if (!code) return null;

    const { state, changed } = this.loadPruned();
    const idx = state.pending.findIndex((p) => p.code === code);
    if (idx === -1) {
      if (changed) this.save(state);
      return null;
    }

    const req = state.pending[idx]!;
    state.pending.splice(idx, 1);

    const now = this.nowFn();
    const entry: AllowlistEntryDto = {
      channel: req.channel,
      chatId: req.chatId,
      chatType: req.chatType,
      label: req.chatName || req.senderName || req.chatId,
      approvedAt: now,
    };

    const existingIdx = state.allowlist.findIndex(
      (e) => e.channel === req.channel && e.chatId === req.chatId,
    );
    if (existingIdx >= 0) {
      state.allowlist[existingIdx] = entry;
    } else {
      state.allowlist.push(entry);
    }
    this.rejectCooldowns.delete(`${req.channel}:${req.chatId}`);
    this.save(state);
    return entry;
  }

  /**
   * Owner generates a one-time pairing code (10m TTL) that a chat can redeem via `/pair <code>`.
   */
  generateOwnerCode(channel: ChannelId): { code: string; expiresAt: number } {
    const now = this.nowFn();
    const { state } = this.loadPruned();

    // Keep at most one active owner-generated code per channel
    state.ownerCodes = state.ownerCodes.filter((c) => c.channel !== channel);
    const code = this.uniqueCode(state);
    const expiresAt = now + PAIRING_TTL_MS;
    state.ownerCodes.push({ code, channel, createdAt: now, expiresAt });
    this.save(state);
    return { code, expiresAt };
  }

  /**
   * Redeem an owner-generated `/pair <code>` sent inside an IM chat.
   */
  redeemOwnerCode(
    channel: ChannelId,
    rawCode: string,
    chat: { chatId: string; chatType: 'dm' | 'group'; label?: string },
  ): AllowlistEntryDto | null {
    const code = normalizeCode(rawCode);
    if (!code) return null;

    const { state, changed } = this.loadPruned();
    const idx = state.ownerCodes.findIndex(
      (c) => c.channel === channel && c.code === code,
    );
    if (idx === -1) {
      if (changed) this.save(state);
      return null;
    }

    // Consume single-use code
    state.ownerCodes.splice(idx, 1);
    state.pending = state.pending.filter(
      (p) => !(p.channel === channel && p.chatId === chat.chatId),
    );

    const now = this.nowFn();
    const entry: AllowlistEntryDto = {
      channel,
      chatId: chat.chatId,
      chatType: chat.chatType,
      label: chat.label || chat.chatId,
      approvedAt: now,
    };

    const existingIdx = state.allowlist.findIndex(
      (e) => e.channel === channel && e.chatId === chat.chatId,
    );
    if (existingIdx >= 0) {
      state.allowlist[existingIdx] = entry;
    } else {
      state.allowlist.push(entry);
    }
    this.rejectCooldowns.delete(`${channel}:${chat.chatId}`);
    this.save(state);
    return entry;
  }
}
