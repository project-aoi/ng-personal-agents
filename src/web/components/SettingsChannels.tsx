// Settings Tab 2: IM Channels, Pairing & Bound Session Routing.
// Unified cards for Feishu, Telegram, QQ, WeChat (with inline QR modal reacting to SSE wechat_qr),
// pairing approval / code generation / allowlist revoke, and bound session routing table.

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  KeyRound,
  Link2,
  Loader2,
  Plus,
  QrCode,
  RefreshCw,
  ShieldCheck,
  TestTube2,
  Trash2,
  X,
} from 'lucide-react';
import {
  CHANNEL_IDS,
  type AllowlistEntryDto,
  type ChannelId,
  type ChannelStatusDto,
  type PairingRequestDto,
  type SessionDto,
} from '../../shared/protocol';
import { api, type BindingRecordDto } from '../api/client';
import type { WechatQrState } from '../state/reducer';
import {
  buildChannelConfigPayload,
  defaultChannelForm,
  FEISHU_DOMAIN_CN,
  FEISHU_DOMAIN_LARK,
  formatSecretPlaceholder,
  hydrateChannelForm,
  type ChannelFormState,
} from '../utils/channel-config';
import { channelLabel, formatDateTime, formatRelativeTime } from '../utils/format';
import { ChannelBadge, ChannelStateBadge } from './Icons';

export interface SettingsChannelsProps {
  channels: ChannelStatusDto[];
  sessions: SessionDto[];
  pairing: { pending: PairingRequestDto[]; allowlist: AllowlistEntryDto[] };
  wechatQr: WechatQrState;
  onSetWechatQr: (qr: WechatQrState) => void;
  onRefreshChannels: () => Promise<void>;
  onRefreshPairing: () => Promise<void>;
  onToast: (text: string, tone?: 'info' | 'ok' | 'warn' | 'err') => void;
}

export function SettingsChannels({
  channels,
  sessions,
  pairing,
  wechatQr,
  onSetWechatQr,
  onRefreshChannels,
  onRefreshPairing,
  onToast,
}: SettingsChannelsProps) {
  const [forms, setForms] = useState<Record<ChannelId, ChannelFormState>>({
    feishu: defaultChannelForm(),
    telegram: defaultChannelForm(),
    qq: defaultChannelForm(),
    wechat: defaultChannelForm(),
  });
  const [savingCh, setSavingCh] = useState<ChannelId | null>(null);
  const [testingCh, setTestingCh] = useState<ChannelId | null>(null);
  const [testNotes, setTestNotes] = useState<Partial<Record<ChannelId, { ok: boolean; detail: string }>>>({});
  const [qrModalOpen, setQrModalOpen] = useState(false);
  const [qrStarting, setQrStarting] = useState(false);
  const prevQrStateRef = useRef(wechatQr.state);

  // Pairing controls
  const [manualCode, setManualCode] = useState('');
  const [approvingCode, setApprovingCode] = useState<string | null>(null);
  const [generatedCode, setGeneratedCode] = useState<{ channel: ChannelId; code: string; expiresAt: number } | null>(null);

  // Bindings controls
  const [bindings, setBindings] = useState<BindingRecordDto[]>([]);
  const [loadingBindings, setLoadingBindings] = useState(false);
  const [addBindOpen, setAddBindOpen] = useState(false);
  const [newBind, setNewBind] = useState({
    channel: 'feishu' as ChannelId,
    chatId: '',
    chatType: 'dm' as 'dm' | 'group',
    chatName: '',
    sessionId: sessions[0]?.id ?? '',
  });

  const loadChannelDetails = useCallback(async () => {
    const entries = await Promise.all(
      CHANNEL_IDS.map(async (ch) => {
        try {
          const detail = await api.getImChannel(ch);
          return [ch, detail] as const;
        } catch {
          return [ch, null] as const;
        }
      }),
    );

    setForms((prev) => {
      const next = { ...prev };
      for (const [ch, detail] of entries) {
        if (!detail) continue;
        next[ch] = hydrateChannelForm(detail.channel, detail.config ?? {});
      }
      return next;
    });
  }, []);

  const loadBindings = useCallback(async () => {
    setLoadingBindings(true);
    try {
      const res = await api.listImBindings();
      setBindings(res.bindings);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '加载绑定列表失败', 'err');
    } finally {
      setLoadingBindings(false);
    }
  }, [onToast]);

  useEffect(() => {
    void loadChannelDetails();
    void onRefreshPairing();
    void loadBindings();
  }, [loadChannelDetails, onRefreshPairing, loadBindings]);

  useEffect(() => {
    if (!newBind.sessionId && sessions[0]) {
      setNewBind((b) => ({ ...b, sessionId: sessions[0]!.id }));
    }
  }, [sessions, newBind.sessionId]);

  // Reload WeChat config ONLY when transitioning into `confirmed` (never spam toast on remount)
  useEffect(() => {
    const prev = prevQrStateRef.current;
    prevQrStateRef.current = wechatQr.state;
    if (prev !== 'confirmed' && wechatQr.state === 'confirmed') {
      void onRefreshChannels();
      void loadChannelDetails();
      void onRefreshPairing();
      onToast('微信扫码登录成功', 'ok');
    }
  }, [wechatQr.state, onRefreshChannels, loadChannelDetails, onRefreshPairing, onToast]);

  // Close WeChat QR modal on Escape
  useEffect(() => {
    if (!qrModalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setQrModalOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [qrModalOpen]);

  const patchForm = (ch: ChannelId, patch: Partial<ChannelFormState>) => {
    setForms((prev) => ({ ...prev, [ch]: { ...prev[ch], ...patch } }));
  };

  const handleSaveChannel = async (ch: ChannelId) => {
    if (savingCh) return;
    const f = forms[ch];
    setSavingCh(ch);
    try {
      const payload = buildChannelConfigPayload(ch, f);
      await api.updateImChannel(ch, payload);
      patchForm(ch, { appSecret: '', botToken: '' });
      await Promise.all([onRefreshChannels(), loadChannelDetails()]);
      onToast(`${channelLabel(ch)} 配置已保存`, 'ok');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存渠道配置失败', 'err');
    } finally {
      setSavingCh(null);
    }
  };

  const handleTestChannel = async (ch: ChannelId) => {
    if (testingCh) return;
    setTestingCh(ch);
    try {
      const res = await api.testImChannel(ch);
      setTestNotes((prev) => ({ ...prev, [ch]: res }));
      onToast(`${channelLabel(ch)} 测试${res.ok ? '成功' : '失败'}：${res.detail}`, res.ok ? 'ok' : 'err');
    } catch (err) {
      const detail = err instanceof Error ? err.message : '连接测试失败';
      setTestNotes((prev) => ({ ...prev, [ch]: { ok: false, detail } }));
      onToast(detail, 'err');
    } finally {
      setTestingCh(null);
    }
  };

  const handleStartWechatQr = async () => {
    setQrModalOpen(true);
    setQrStarting(true);
    onSetWechatQr({ state: 'idle', message: '正在获取登录二维码…' });
    try {
      const res = await api.startWechatQr();
      onSetWechatQr({
        state: 'qrcode',
        qrDataUrl: res.qrDataUrl,
        qrUrl: res.qrUrl,
        message: res.message,
      });
    } catch (err) {
      onSetWechatQr({
        state: 'error',
        message: err instanceof Error ? err.message : '获取微信二维码失败',
      });
    } finally {
      setQrStarting(false);
    }
  };

  const handleApproveCode = async (code: string) => {
    const trimmed = code.trim();
    if (!trimmed || approvingCode) return;
    setApprovingCode(trimmed);
    try {
      await api.approvePairing(trimmed);
      setManualCode('');
      await onRefreshPairing();
      onToast('配对请求已批准', 'ok');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '批准配对失败', 'err');
    } finally {
      setApprovingCode(null);
    }
  };

  const handleGenerateCode = async (channel: ChannelId) => {
    try {
      const res = await api.generatePairingCode(channel);
      setGeneratedCode({ channel, code: res.code, expiresAt: res.expiresAt });
      onToast(`已生成 ${channelLabel(channel)} 配对码：${res.code}`, 'ok');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '生成配对码失败', 'err');
    }
  };

  const handleRevokeAllowlist = async (channel: ChannelId, chatId: string) => {
    try {
      await api.revokeAllowlist(channel, chatId);
      await onRefreshPairing();
      onToast('已移出白名单', 'ok');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '撤销失败', 'err');
    }
  };

  const handleUpdateBinding = async (
    bindingKey: string,
    patch: Parameters<typeof api.updateImBinding>[1],
  ) => {
    try {
      await api.updateImBinding(bindingKey, patch);
      await loadBindings();
      onToast('路由绑定已更新', 'ok');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '更新绑定失败', 'err');
    }
  };

  const handleDeleteBinding = async (bindingKey: string) => {
    try {
      await api.deleteImBinding(bindingKey);
      await loadBindings();
      onToast('已删除绑定', 'ok');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '删除绑定失败', 'err');
    }
  };

  const handleCreateBinding = async () => {
    if (!newBind.chatId.trim() || !newBind.sessionId) return;
    try {
      await api.createImBinding({
        channel: newBind.channel,
        chatId: newBind.chatId.trim(),
        chatType: newBind.chatType,
        chatName: newBind.chatName.trim() || undefined,
        sessionId: newBind.sessionId,
      });
      setNewBind((b) => ({ ...b, chatId: '', chatName: '' }));
      setAddBindOpen(false);
      await loadBindings();
      onToast('已新增 IM 会话绑定', 'ok');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '创建绑定失败', 'err');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      {/* 4 Channel Cards */}
      <div className="grid-2">
        {CHANNEL_IDS.map((ch) => {
          const status = channels.find((c) => c.channel === ch);
          const f = forms[ch];
          const isSaving = savingCh === ch;
          const isTesting = testingCh === ch;
          const note = testNotes[ch];
          const isAppSecretChannel = ch === 'feishu' || ch === 'qq';
          const secretPlaceholder = formatSecretPlaceholder(
            isAppSecretChannel ? f.hasAppSecret : f.hasBotToken,
            isAppSecretChannel ? f.appSecretMasked : f.botTokenMasked,
            status?.hasCredentials,
          );
          const isCustomFeishuDomain =
            ch === 'feishu' &&
            f.apiDomain !== FEISHU_DOMAIN_CN &&
            f.apiDomain !== FEISHU_DOMAIN_LARK;

          return (
            <section key={ch} className="card">
              <div className="card-head">
                <div className="row-gap">
                  <ChannelBadge channel={ch} />
                  {status && <ChannelStateBadge state={status.state} />}
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={f.enabled}
                  aria-label={`启用 ${channelLabel(ch)}`}
                  className="switch"
                  onClick={() => patchForm(ch, { enabled: !f.enabled })}
                >
                  <span className="switch-thumb" />
                </button>
              </div>

              {(status?.statusText || status?.lastError) && (
                <div
                  style={{
                    fontSize: 'var(--fs-xs)',
                    color: status.lastError ? 'var(--crimson)' : 'var(--text-2)',
                  }}
                >
                  {status.lastError || status.statusText}
                </div>
              )}

              {/* Channel-specific fields */}
              {ch === 'feishu' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div className="grid-2" style={{ gap: 10 }}>
                    <div className="field">
                      <label className="field-label">App ID</label>
                      <input
                        className="input mono"
                        value={f.appId}
                        onChange={(e) => patchForm('feishu', { appId: e.target.value })}
                        placeholder="cli_xxx"
                      />
                    </div>
                    <div className="field">
                      <label className="field-label">App Secret</label>
                      <input
                        className="input mono"
                        type="password"
                        value={f.appSecret}
                        onChange={(e) => patchForm('feishu', { appSecret: e.target.value })}
                        placeholder={secretPlaceholder}
                      />
                    </div>
                  </div>
                  <div className="grid-2" style={{ gap: 10 }}>
                    <div className="field">
                      <label className="field-label">开放平台域名</label>
                      <select
                        className="select"
                        value={f.apiDomain}
                        onChange={(e) => patchForm('feishu', { apiDomain: e.target.value })}
                      >
                        <option value={FEISHU_DOMAIN_CN}>飞书（open.feishu.cn）</option>
                        <option value={FEISHU_DOMAIN_LARK}>Lark（open.larksuite.com）</option>
                        {isCustomFeishuDomain && (
                          <option value={f.apiDomain}>{f.apiDomain}（自定义）</option>
                        )}
                      </select>
                    </div>
                    <div className="field">
                      <label className="field-label">话题回复模式</label>
                      <select
                        className="select"
                        value={f.replyThreadingMode}
                        onChange={(e) =>
                          patchForm('feishu', {
                            replyThreadingMode: e.target.value === 'agent' ? 'agent' : 'auto',
                          })
                        }
                      >
                        <option value="auto">自动（群聊话题）</option>
                        <option value="agent">按话题拆分会话</option>
                      </select>
                    </div>
                  </div>
                  <div className="row-between">
                    <span className="field-label">CardKit 流式卡片输出</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={f.streamingCard}
                      aria-label="CardKit 流式卡片输出"
                      className="switch"
                      onClick={() => patchForm('feishu', { streamingCard: !f.streamingCard })}
                    >
                      <span className="switch-thumb" />
                    </button>
                  </div>
                  <div className="row-between">
                    <span className="field-label">任务进度卡片（工具轨迹 + 停止按钮）</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={f.progressCard}
                      aria-label="任务进度卡片"
                      className="switch"
                      onClick={() => patchForm('feishu', { progressCard: !f.progressCard })}
                    >
                      <span className="switch-thumb" />
                    </button>
                  </div>
                </div>
              )}

              {ch === 'telegram' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div className="field">
                    <label className="field-label">Bot Token</label>
                    <input
                      className="input mono"
                      type="password"
                      value={f.botToken}
                      onChange={(e) => patchForm('telegram', { botToken: e.target.value })}
                      placeholder={secretPlaceholder}
                    />
                  </div>
                  <div className="field">
                    <label className="field-label">HTTPS / SOCKS 代理（可选）</label>
                    <input
                      className="input mono"
                      value={f.proxyUrl}
                      onChange={(e) => patchForm('telegram', { proxyUrl: e.target.value })}
                      placeholder="http://127.0.0.1:7890"
                    />
                  </div>
                  <div className="row-between">
                    <span className="field-label">实时流式编辑消息</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={f.liveStream}
                      aria-label="实时流式编辑消息"
                      className="switch"
                      onClick={() => patchForm('telegram', { liveStream: !f.liveStream })}
                    >
                      <span className="switch-thumb" />
                    </button>
                  </div>
                </div>
              )}

              {ch === 'qq' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div className="field">
                    <label className="field-label">App ID</label>
                    <input
                      className="input mono"
                      value={f.appId}
                      onChange={(e) => patchForm('qq', { appId: e.target.value })}
                      placeholder="QQ Bot App ID"
                    />
                  </div>
                  <div className="field">
                    <label className="field-label">App Secret</label>
                    <input
                      className="input mono"
                      type="password"
                      value={f.appSecret}
                      onChange={(e) => patchForm('qq', { appSecret: e.target.value })}
                      placeholder={secretPlaceholder}
                    />
                  </div>
                </div>
              )}

              {ch === 'wechat' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div className="row-between">
                    <span className="field-hint">
                      推荐使用微信扫码直接登录 iLink Bot，也可手动填写凭据。
                    </span>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => void handleStartWechatQr()}
                    >
                      <QrCode size={13} />
                      <span>微信扫码登录</span>
                    </button>
                  </div>
                  <div className="grid-2" style={{ gap: 10 }}>
                    <div className="field">
                      <label className="field-label">Bot Token</label>
                      <input
                        className="input mono"
                        type="password"
                        value={f.botToken}
                        onChange={(e) => patchForm('wechat', { botToken: e.target.value })}
                        placeholder={secretPlaceholder}
                      />
                    </div>
                    <div className="field">
                      <label className="field-label">iLink Bot ID</label>
                      <input
                        className="input mono"
                        value={f.ilinkBotId}
                        onChange={(e) => patchForm('wechat', { ilinkBotId: e.target.value })}
                        placeholder="扫码后自动填充"
                      />
                    </div>
                  </div>
                  <details className="details-toggle">
                    <summary>高级端点配置（Base URL / CDN）</summary>
                    <div className="grid-2" style={{ gap: 10, marginTop: 8 }}>
                      <div className="field">
                        <label className="field-label">API Base URL</label>
                        <input
                          className="input mono"
                          value={f.baseUrl}
                          onChange={(e) => patchForm('wechat', { baseUrl: e.target.value })}
                          placeholder="https://ilinkai.weixin.qq.com"
                        />
                      </div>
                      <div className="field">
                        <label className="field-label">CDN Base URL（可选）</label>
                        <input
                          className="input mono"
                          value={f.cdnBaseUrl}
                          onChange={(e) => patchForm('wechat', { cdnBaseUrl: e.target.value })}
                          placeholder="留空使用默认 CDN"
                        />
                      </div>
                    </div>
                  </details>
                </div>
              )}

              {note && (
                <div
                  style={{
                    fontSize: 'var(--fs-xs)',
                    padding: '6px 9px',
                    borderRadius: 'var(--r-sm)',
                    background: note.ok ? 'var(--emerald-soft)' : 'var(--crimson-soft)',
                    color: note.ok ? 'var(--emerald)' : 'var(--crimson)',
                  }}
                >
                  {note.detail}
                </div>
              )}

              <div className="row-between" style={{ paddingTop: 4 }}>
                <button
                  type="button"
                  className="btn sm"
                  disabled={isTesting}
                  onClick={() => void handleTestChannel(ch)}
                >
                  {isTesting ? <Loader2 size={12} className="spin" /> : <TestTube2 size={12} />}
                  <span>测试连接</span>
                </button>
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={isSaving}
                  onClick={() => void handleSaveChannel(ch)}
                >
                  {isSaving && <Loader2 size={12} className="spin" />}
                  <span>保存并重连</span>
                </button>
              </div>
            </section>
          );
        })}
      </div>

      {/* Pairing & Allowlist Security */}
      <section className="card">
        <div className="card-head">
          <div className="row-gap">
            <ShieldCheck size={17} className="subtle" />
            <div>
              <h2 className="card-title">访问安全 · 配对与白名单</h2>
              <p className="card-sub">
                Telegram、QQ 与微信默认拒绝陌生会话，须经配对码批准后才可触发本机 CLI 执行。
              </p>
            </div>
          </div>
          <div className="row-gap">
            <button
              type="button"
              className="btn xs"
              onClick={() => void handleGenerateCode('telegram')}
            >
              <KeyRound size={11} />
              <span>生成 TG 配对码</span>
            </button>
            <button
              type="button"
              className="btn xs"
              onClick={() => void handleGenerateCode('qq')}
            >
              <KeyRound size={11} />
              <span>生成 QQ 配对码</span>
            </button>
            <button
              type="button"
              className="btn xs"
              onClick={() => void handleGenerateCode('wechat')}
            >
              <KeyRound size={11} />
              <span>生成微信配对码</span>
            </button>
          </div>
        </div>

        {generatedCode && (
          <div
            className="row-between"
            style={{
              padding: '9px 12px',
              borderRadius: 'var(--r-md)',
              background: 'var(--emerald-soft)',
              color: 'var(--emerald)',
              fontSize: 'var(--fs-xs)',
            }}
          >
            <span>
              在 {channelLabel(generatedCode.channel)} 发送{' '}
              <strong className="mono">/pair {generatedCode.code}</strong> 完成配对（有效期至{' '}
              {formatDateTime(generatedCode.expiresAt)}）
            </span>
            <button
              type="button"
              className="icon-btn sm"
              onClick={() => setGeneratedCode(null)}
              aria-label="关闭提示"
            >
              <X size={13} />
            </button>
          </div>
        )}

        {/* Manual Pairing Code Approve */}
        <div className="row-gap">
          <input
            className="input mono"
            style={{ maxWidth: 220 }}
            value={manualCode}
            onChange={(e) => setManualCode(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter' && manualCode.trim()) {
                e.preventDefault();
                void handleApproveCode(manualCode);
              }
            }}
            placeholder="输入 6 位配对码批准…"
            aria-label="配对码"
          />
          <button
            type="button"
            className="btn sm primary"
            disabled={!manualCode.trim() || Boolean(approvingCode)}
            onClick={() => void handleApproveCode(manualCode)}
          >
            <Check size={13} />
            <span>批准配对</span>
          </button>
        </div>

        {/* Pending Requests */}
        {pairing.pending.length > 0 && (
          <div className="field">
            <span className="field-label">待批准请求（{pairing.pending.length}）</span>
            <div className="data-table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>渠道</th>
                    <th>来源</th>
                    <th>配对码</th>
                    <th>时间</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {pairing.pending.map((p) => (
                    <tr key={p.code}>
                      <td>
                        <ChannelBadge channel={p.channel} compact />
                      </td>
                      <td>
                        <div>{p.senderName || p.chatName || p.chatId}</div>
                        <div className="mono subtle" style={{ fontSize: 10.5 }}>
                          {p.chatType} · {p.chatId}
                        </div>
                      </td>
                      <td className="mono">{p.code}</td>
                      <td className="subtle tabular">{formatRelativeTime(p.createdAt)}</td>
                      <td style={{ textAlign: 'right' }}>
                        <button
                          type="button"
                          className="btn xs primary"
                          disabled={approvingCode === p.code}
                          onClick={() => void handleApproveCode(p.code)}
                        >
                          批准
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Allowlist */}
        <div className="field">
          <span className="field-label">已授权白名单（{pairing.allowlist.length}）</span>
          {pairing.allowlist.length === 0 ? (
            <span className="field-hint">暂无已授权的 Telegram / QQ / 微信会话。</span>
          ) : (
            <div className="data-table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>渠道</th>
                    <th>会话 / 用户</th>
                    <th>授权时间</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {pairing.allowlist.map((entry) => (
                    <tr key={`${entry.channel}:${entry.chatId}`}>
                      <td>
                        <ChannelBadge channel={entry.channel} compact />
                      </td>
                      <td>
                        <div>{entry.label || entry.chatId}</div>
                        <div className="mono subtle" style={{ fontSize: 10.5 }}>
                          {entry.chatType} · {entry.chatId}
                        </div>
                      </td>
                      <td className="subtle tabular">{formatDateTime(entry.approvedAt)}</td>
                      <td style={{ textAlign: 'right' }}>
                        <button
                          type="button"
                          className="btn xs danger"
                          onClick={() => void handleRevokeAllowlist(entry.channel, entry.chatId)}
                        >
                          撤销
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      {/* Bound Session Routing Table */}
      <section className="card">
        <div className="card-head">
          <div className="row-gap">
            <Link2 size={17} className="subtle" />
            <div>
              <h2 className="card-title">IM 会话路由绑定（{bindings.length}）</h2>
              <p className="card-sub">
                控制每个 IM 私聊/群聊进入哪个会话、是否需要 @提及、是否按飞书话题拆分以及回复策略。
              </p>
            </div>
          </div>
          <div className="row-gap">
            <button
              type="button"
              className="btn xs"
              onClick={() => void loadBindings()}
              disabled={loadingBindings}
            >
              <RefreshCw size={11} className={loadingBindings ? 'spin' : undefined} />
              <span>刷新</span>
            </button>
            <button
              type="button"
              className="btn xs primary"
              onClick={() => setAddBindOpen((v) => !v)}
            >
              <Plus size={12} />
              <span>新增绑定</span>
            </button>
          </div>
        </div>

        {addBindOpen && (
          <div
            style={{
              padding: 12,
              borderRadius: 'var(--r-md)',
              background: 'var(--bg)',
              border: '1px solid var(--border-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <div className="grid-3">
              <div className="field">
                <label className="field-label">渠道</label>
                <select
                  className="select"
                  value={newBind.channel}
                  onChange={(e) => setNewBind((b) => ({ ...b, channel: e.target.value as ChannelId }))}
                >
                  {CHANNEL_IDS.map((ch) => (
                    <option key={ch} value={ch}>
                      {channelLabel(ch)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label className="field-label">Chat ID</label>
                <input
                  className="input mono"
                  value={newBind.chatId}
                  onChange={(e) => setNewBind((b) => ({ ...b, chatId: e.target.value }))}
                  placeholder="oc_xxx / c2c:xxx / chat_id"
                />
              </div>
              <div className="field">
                <label className="field-label">目标会话</label>
                <select
                  className="select"
                  value={newBind.sessionId}
                  onChange={(e) => setNewBind((b) => ({ ...b, sessionId: e.target.value }))}
                  disabled={sessions.length === 0}
                >
                  {sessions.length === 0 && <option value="">请先新建会话</option>}
                  {sessions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.title}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="grid-2">
              <div className="field">
                <label className="field-label">类型</label>
                <select
                  className="select"
                  value={newBind.chatType}
                  onChange={(e) =>
                    setNewBind((b) => ({ ...b, chatType: e.target.value as 'dm' | 'group' }))
                  }
                >
                  <option value="dm">私聊 (DM)</option>
                  <option value="group">群聊 (Group)</option>
                </select>
              </div>
              <div className="field">
                <label className="field-label">备注名称（可选）</label>
                <input
                  className="input"
                  value={newBind.chatName}
                  onChange={(e) => setNewBind((b) => ({ ...b, chatName: e.target.value }))}
                  placeholder="例如：研发值班群"
                />
              </div>
            </div>
            <div className="modal-foot">
              <button type="button" className="btn xs" onClick={() => setAddBindOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="btn xs primary"
                disabled={!newBind.chatId.trim() || !newBind.sessionId}
                onClick={() => void handleCreateBinding()}
              >
                确认绑定
              </button>
            </div>
          </div>
        )}

        {bindings.length === 0 ? (
          <div className="empty-inline-box">
            <span>
              暂无 IM 路由记录。在飞书 / Telegram / QQ / 微信向 Bot 发消息后，路由会自动出现在这里，也可以点击上方「新增绑定」手动关联。
            </span>
          </div>
        ) : (
          <div className="data-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>渠道与来源</th>
                  <th>绑定会话</th>
                  <th>需 @提及</th>
                  <th>话题模式</th>
                  <th>回复策略</th>
                  <th>启用</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {bindings.map((b) => {
                  const hasSessionOption = sessions.some((s) => s.id === b.sessionId);
                  return (
                    <tr key={b.bindingKey}>
                      <td>
                        <div className="row-gap" style={{ gap: 6 }}>
                          <ChannelBadge channel={b.channel} compact />
                          <span style={{ fontWeight: 550 }}>{b.chatName || b.chatId}</span>
                        </div>
                        <div className="mono subtle" style={{ fontSize: 10.5, marginTop: 2 }}>
                          {b.chatType} · {b.bindingKey}
                        </div>
                      </td>
                      <td>
                        <select
                          className="select"
                          style={{ height: 28, fontSize: 'var(--fs-xs)', minWidth: 140 }}
                          value={b.sessionId}
                          onChange={(e) =>
                            void handleUpdateBinding(b.bindingKey, { sessionId: e.target.value })
                          }
                        >
                          {!hasSessionOption && (
                            <option value={b.sessionId}>
                              {b.sessionTitle || b.sessionId} (已归档)
                            </option>
                          )}
                          {sessions.map((s) => (
                            <option key={s.id} value={s.id}>
                              {s.title}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={b.requireMention}
                          aria-label="需要 @提及"
                          className="switch"
                          onClick={() =>
                            void handleUpdateBinding(b.bindingKey, {
                              requireMention: !b.requireMention,
                            })
                          }
                        >
                          <span className="switch-thumb" />
                        </button>
                      </td>
                      <td>
                        <select
                          className="select"
                          style={{ height: 28, fontSize: 'var(--fs-xs)', width: 92 }}
                          value={b.conversationMode}
                          onChange={(e) =>
                            void handleUpdateBinding(b.bindingKey, {
                              conversationMode: e.target.value as 'chat' | 'thread',
                            })
                          }
                        >
                          <option value="chat">单会话</option>
                          <option value="thread">按话题</option>
                        </select>
                      </td>
                      <td>
                        <select
                          className="select"
                          style={{ height: 28, fontSize: 'var(--fs-xs)', width: 92 }}
                          value={b.replyPolicy}
                          onChange={(e) =>
                            void handleUpdateBinding(b.bindingKey, {
                              replyPolicy: e.target.value as 'origin' | 'mirror',
                            })
                          }
                        >
                          <option value="origin">仅来源</option>
                          <option value="mirror">全镜像</option>
                        </select>
                      </td>
                      <td>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={b.enabled}
                          aria-label="启用绑定"
                          className="switch"
                          onClick={() =>
                            void handleUpdateBinding(b.bindingKey, { enabled: !b.enabled })
                          }
                        >
                          <span className="switch-thumb" />
                        </button>
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <button
                          type="button"
                          className="icon-btn sm danger"
                          onClick={() => void handleDeleteBinding(b.bindingKey)}
                          aria-label="删除绑定"
                        >
                          <Trash2 size={13} />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* WeChat QR Login Modal */}
      {qrModalOpen && (
        <div
          className="modal-backdrop"
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget) setQrModalOpen(false);
          }}
        >
          <div className="modal-card" role="dialog" aria-modal="true" style={{ maxWidth: 380 }}>
            <div className="modal-head">
              <h3 className="modal-title">微信扫码登录</h3>
              <button
                type="button"
                className="icon-btn sm"
                onClick={() => setQrModalOpen(false)}
                aria-label="关闭"
              >
                <X size={16} />
              </button>
            </div>

            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 12,
                padding: '10px 0',
                textAlign: 'center',
              }}
            >
              {qrStarting ? (
                <div className="row-gap subtle" style={{ padding: 36 }}>
                  <Loader2 size={18} className="spin" />
                  <span>正在生成二维码…</span>
                </div>
              ) : wechatQr.qrDataUrl ? (
                <img
                  src={wechatQr.qrDataUrl}
                  alt="微信登录二维码"
                  style={{
                    width: 220,
                    height: 220,
                    borderRadius: 'var(--r-md)',
                    border: '1px solid var(--border)',
                    background: '#ffffff',
                    padding: 8,
                  }}
                />
              ) : wechatQr.qrUrl ? (
                <a href={wechatQr.qrUrl} target="_blank" rel="noopener noreferrer">
                  打开微信扫码链接
                </a>
              ) : null}

              <div
                style={{
                  fontSize: 'var(--fs-sm)',
                  color:
                    wechatQr.state === 'confirmed'
                      ? 'var(--emerald)'
                      : wechatQr.state === 'error' || wechatQr.state === 'expired'
                        ? 'var(--crimson)'
                        : 'var(--text-2)',
                }}
              >
                {wechatQr.message ||
                  (wechatQr.state === 'scanned'
                    ? '已扫码，请在微信端确认登录…'
                    : wechatQr.state === 'confirmed'
                      ? '登录成功！'
                      : wechatQr.state === 'expired'
                        ? '二维码已过期，请重新获取'
                        : '请使用微信扫描上方二维码')}
              </div>
            </div>

            <div className="modal-foot">
              {(wechatQr.state === 'expired' || wechatQr.state === 'error') && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => void handleStartWechatQr()}
                >
                  重新获取
                </button>
              )}
              <button
                type="button"
                className="btn sm primary"
                onClick={() => setQrModalOpen(false)}
              >
                完成
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
