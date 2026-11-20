// Settings Tab 3: System, Cron Scheduled Prompts, Outbox Inspector, Diagnostics, Theme & Logout.

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Clock,
  Loader2,
  LogOut,
  MailWarning,
  Monitor,
  Moon,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Sun,
  Trash2,
} from 'lucide-react';
import type {
  CronJobDto,
  OutboxRecordDto,
  SessionDto,
  SystemPreferencesDto,
  SystemStatusDto,
} from '../../shared/protocol';
import { api, type BindingRecordDto, type SystemPreferencesPatch } from '../api/client';
import { formatBytes, formatDateTime, formatUptime } from '../utils/format';
import type { ThemePreference } from '../utils/theme';
import { FolderPicker } from './FolderPicker';
import { ChannelBadge } from './Icons';

export interface SettingsSystemProps {
  sessions: SessionDto[];
  preferences: SystemPreferencesDto | null;
  authRequired: boolean;
  themePref: ThemePreference;
  onThemeChange: (pref: ThemePreference) => void;
  onSavePreferences: (patch: SystemPreferencesPatch) => Promise<SystemPreferencesDto>;
  onLogout: () => Promise<void>;
  onToast: (text: string, tone?: 'info' | 'ok' | 'warn' | 'err') => void;
}

export function SettingsSystem({
  sessions,
  preferences,
  authRequired,
  themePref,
  onThemeChange,
  onSavePreferences,
  onLogout,
  onToast,
}: SettingsSystemProps) {
  const [defaultCwd, setDefaultCwd] = useState(preferences?.defaultCwd ?? '');
  const [maxConcurrent, setMaxConcurrent] = useState(preferences?.maxConcurrentTurns ?? 4);
  const [savingPrefs, setSavingPrefs] = useState(false);

  const [status, setStatus] = useState<SystemStatusDto | null>(null);
  const [cronJobs, setCronJobs] = useState<CronJobDto[]>([]);
  const [bindings, setBindings] = useState<BindingRecordDto[]>([]);
  const [outbox, setOutbox] = useState<OutboxRecordDto[]>([]);
  const [outboxFilter, setOutboxFilter] = useState<'failed' | 'pending' | 'all'>('failed');
  const [loadingAux, setLoadingAux] = useState(false);

  // New cron job form
  const [cronOpen, setCronOpen] = useState(false);
  const [cronForm, setCronForm] = useState({
    name: '',
    sessionId: sessions[0]?.id ?? '',
    scheduleType: 'cron' as 'cron' | 'once',
    scheduleExpr: '0 9 * * *',
    prompt: '',
    notifyBindingKey: '',
  });

  const sessionMap = useMemo(() => {
    const map = new Map<string, SessionDto>();
    for (const s of sessions) map.set(s.id, s);
    return map;
  }, [sessions]);

  useEffect(() => {
    if (!preferences) return;
    setDefaultCwd(preferences.defaultCwd);
    setMaxConcurrent(preferences.maxConcurrentTurns);
  }, [preferences]);

  useEffect(() => {
    if (!cronForm.sessionId && sessions[0]) {
      setCronForm((f) => ({ ...f, sessionId: sessions[0]!.id }));
    }
  }, [sessions, cronForm.sessionId]);

  const loadAll = useCallback(async () => {
    setLoadingAux(true);
    try {
      const [sys, cronRes, outboxRes, bindRes] = await Promise.all([
        api.getSystemStatus(),
        api.listCronJobs(),
        api.listImOutbox({
          status: outboxFilter === 'all' ? undefined : outboxFilter,
          limit: 50,
        }),
        api.listImBindings().catch(() => ({ bindings: [] as BindingRecordDto[] })),
      ]);
      setStatus(sys);
      setCronJobs(cronRes.jobs);
      setOutbox(outboxRes.records);
      setBindings(bindRes.bindings);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '加载系统信息失败', 'err');
    } finally {
      setLoadingAux(false);
    }
  }, [outboxFilter, onToast]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleSavePrefs = async () => {
    setSavingPrefs(true);
    try {
      await onSavePreferences({
        defaultCwd: defaultCwd.trim() || undefined,
        maxConcurrentTurns: Math.max(1, Math.min(32, Math.round(Number(maxConcurrent) || 4))),
      });
      onToast('系统参数已保存', 'ok');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存失败', 'err');
    } finally {
      setSavingPrefs(false);
    }
  };

  const handleCreateCron = async () => {
    if (!cronForm.name.trim() || !cronForm.sessionId || !cronForm.prompt.trim()) return;
    try {
      await api.createCronJob({
        name: cronForm.name.trim(),
        sessionId: cronForm.sessionId,
        scheduleType: cronForm.scheduleType,
        scheduleExpr: cronForm.scheduleExpr.trim(),
        prompt: cronForm.prompt.trim(),
        notifyBindingKey: cronForm.notifyBindingKey.trim() || undefined,
      });
      setCronForm((f) => ({ ...f, name: '', prompt: '', notifyBindingKey: '' }));
      setCronOpen(false);
      await loadAll();
      onToast('定时任务已创建', 'ok');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '创建定时任务失败', 'err');
    }
  };

  const handleToggleCron = async (job: CronJobDto) => {
    try {
      await api.updateCronJob(job.id, { enabled: !job.enabled });
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '更新失败', 'err');
    }
  };

  const handleRunCron = async (id: string) => {
    try {
      await api.runCronJob(id);
      onToast('已立即触发该定时提示词', 'ok');
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '触发失败', 'err');
    }
  };

  const handleDeleteCron = async (id: string) => {
    try {
      await api.deleteCronJob(id);
      await loadAll();
      onToast('定时任务已删除', 'ok');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '删除失败', 'err');
    }
  };

  const handleRetryOutbox = async (id: string) => {
    try {
      await api.retryImOutbox(id);
      await loadAll();
      onToast('已加入重试队列', 'ok');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '重试失败', 'err');
    }
  };

  const handleDeleteOutbox = async (id: string) => {
    try {
      await api.deleteImOutbox(id);
      await loadAll();
      onToast('已移除出站记录', 'ok');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '删除失败', 'err');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      {/* Appearance & General */}
      <section className="card">
        <div className="card-head">
          <div>
            <h2 className="card-title">基础与外观</h2>
            <p className="card-sub">默认工作目录、并发执行上限与纸墨明暗主题。</p>
          </div>
          <div className="row-gap">
            {authRequired && (
              <button
                type="button"
                className="btn sm danger"
                onClick={() => void onLogout()}
              >
                <LogOut size={13} />
                <span>退出登录</span>
              </button>
            )}
            <button
              type="button"
              className="btn sm primary"
              disabled={savingPrefs}
              onClick={() => void handleSavePrefs()}
            >
              {savingPrefs && <Loader2 size={13} className="spin" />}
              <span>保存设置</span>
            </button>
          </div>
        </div>

        <div className="row-between">
          <div>
            <div className="field-label">主题模式</div>
            <div className="field-hint">暖纸亮色 / 炭墨暗色 / 跟随系统</div>
          </div>
          <div className="pill-group" role="radiogroup" aria-label="主题模式">
            <button
              type="button"
              role="radio"
              aria-checked={themePref === 'light'}
              className={`pill-btn${themePref === 'light' ? ' active' : ''}`}
              onClick={() => onThemeChange('light')}
            >
              <Sun size={12} />
              <span>亮色</span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={themePref === 'dark'}
              className={`pill-btn${themePref === 'dark' ? ' active' : ''}`}
              onClick={() => onThemeChange('dark')}
            >
              <Moon size={12} />
              <span>暗色</span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={themePref === 'system'}
              className={`pill-btn${themePref === 'system' ? ' active' : ''}`}
              onClick={() => onThemeChange('system')}
            >
              <Monitor size={12} />
              <span>系统</span>
            </button>
          </div>
        </div>

        <div className="grid-2">
          <div className="field">
            <label className="field-label">默认工作目录（defaultCwd）</label>
            <FolderPicker value={defaultCwd} onChange={setDefaultCwd} />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="max-concurrent">
              最大并发执行数（maxConcurrentTurns）
            </label>
            <input
              id="max-concurrent"
              className="input mono"
              type="number"
              min={1}
              max={32}
              value={maxConcurrent}
              onChange={(e) => setMaxConcurrent(Number(e.target.value))}
            />
            <span className="field-hint">允许同时运行的 CLI 会话上限（1～32，推荐 2～6）。</span>
          </div>
        </div>
      </section>

      {/* Lightweight Cron Scheduled Prompts */}
      <section className="card">
        <div className="card-head">
          <div className="row-gap">
            <Clock size={17} className="subtle" />
            <div>
              <h2 className="card-title">定时触发提示词（Cron / Once）</h2>
              <p className="card-sub">
                在指定时间向某个会话投递一条定时提示词，适合每日简报、定时巡检等轻量提醒。
              </p>
            </div>
          </div>
          <button
            type="button"
            className="btn xs primary"
            onClick={() => setCronOpen((v) => !v)}
          >
            <Plus size={12} />
            <span>新建定时任务</span>
          </button>
        </div>

        {cronOpen && (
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
                <label className="field-label">任务名称</label>
                <input
                  className="input"
                  value={cronForm.name}
                  onChange={(e) => setCronForm((f) => ({ ...f, name: e.target.value }))}
                  placeholder="例如：每日晨报"
                />
              </div>
              <div className="field">
                <label className="field-label">执行会话</label>
                <select
                  className="select"
                  value={cronForm.sessionId}
                  onChange={(e) => setCronForm((f) => ({ ...f, sessionId: e.target.value }))}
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
              <div className="field">
                <label className="field-label">类型</label>
                <select
                  className="select"
                  value={cronForm.scheduleType}
                  onChange={(e) =>
                    setCronForm((f) => ({
                      ...f,
                      scheduleType: e.target.value as 'cron' | 'once',
                    }))
                  }
                >
                  <option value="cron">周期 Cron</option>
                  <option value="once">单次 ISO 时间</option>
                </select>
              </div>
            </div>

            <div className="grid-2">
              <div className="field">
                <label className="field-label">
                  {cronForm.scheduleType === 'cron' ? 'Cron 表达式' : '触发时间 (ISO 8601)'}
                </label>
                <input
                  className="input mono"
                  value={cronForm.scheduleExpr}
                  onChange={(e) => setCronForm((f) => ({ ...f, scheduleExpr: e.target.value }))}
                  placeholder={
                    cronForm.scheduleType === 'cron' ? '0 9 * * *' : '2026-11-21T09:00:00+08:00'
                  }
                />
              </div>
              <div className="field">
                <label className="field-label">通知 IM 绑定键（可选）</label>
                <input
                  className="input mono"
                  list="cron-binding-keys"
                  value={cronForm.notifyBindingKey}
                  onChange={(e) => setCronForm((f) => ({ ...f, notifyBindingKey: e.target.value }))}
                  placeholder="留空仅记录在会话中"
                />
                {bindings.length > 0 && (
                  <datalist id="cron-binding-keys">
                    {bindings.map((b) => (
                      <option key={b.bindingKey} value={b.bindingKey}>
                        {b.chatName ? `${b.channel}: ${b.chatName}` : b.bindingKey}
                      </option>
                    ))}
                  </datalist>
                )}
              </div>
            </div>

            <div className="field">
              <label className="field-label">提示词内容</label>
              <textarea
                className="textarea"
                rows={2}
                value={cronForm.prompt}
                onChange={(e) => setCronForm((f) => ({ ...f, prompt: e.target.value }))}
                placeholder="输入定时投递给 Agent 的指令…"
              />
            </div>

            <div className="modal-foot">
              <button type="button" className="btn xs" onClick={() => setCronOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="btn xs primary"
                disabled={!cronForm.name.trim() || !cronForm.prompt.trim() || !cronForm.sessionId}
                onClick={() => void handleCreateCron()}
              >
                创建任务
              </button>
            </div>
          </div>
        )}

        {cronJobs.length === 0 ? (
          <div className="empty-inline-box">
            <span>还没有定时任务。可以安排每日代码库巡检、工作日报总结，并自动推送到飞书 / Telegram / 微信。</span>
            {!cronOpen && (
              <button type="button" className="btn xs" onClick={() => setCronOpen(true)}>
                <Plus size={12} />
                <span>新建第一个任务</span>
              </button>
            )}
          </div>
        ) : (
          <div className="data-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>任务与会话</th>
                  <th>规则</th>
                  <th>下次 / 上次</th>
                  <th>启用</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {cronJobs.map((job) => {
                  const sess = sessionMap.get(job.sessionId);
                  return (
                    <tr key={job.id}>
                      <td>
                        <div className="row-gap" style={{ gap: 6 }}>
                          <span style={{ fontWeight: 550 }}>{job.name}</span>
                          {sess && <span className="badge neutral">{sess.title}</span>}
                          {job.notifyBindingKey && (
                            <span className="badge neutral mono" title={`通知目标：${job.notifyBindingKey}`}>
                              {job.notifyBindingKey}
                            </span>
                          )}
                        </div>
                        <div className="subtle truncate" style={{ maxWidth: 280 }}>
                          {job.prompt}
                        </div>
                        {job.lastError && (
                          <div style={{ color: 'var(--crimson)', fontSize: 11, marginTop: 2 }}>
                            {job.lastError}
                          </div>
                        )}
                      </td>
                      <td>
                        <span className="badge neutral mono">{job.scheduleExpr}</span>
                      </td>
                      <td className="subtle tabular" style={{ fontSize: 11 }}>
                        <div>下次：{job.nextRunAt ? formatDateTime(job.nextRunAt) : '—'}</div>
                        {job.lastRunAt && (
                          <div>
                            上次：{formatDateTime(job.lastRunAt)}{' '}
                            {job.lastStatus && `(${job.lastStatus})`}
                          </div>
                        )}
                      </td>
                      <td>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={job.enabled}
                          aria-label={`启用任务 ${job.name}`}
                          className="switch"
                          onClick={() => void handleToggleCron(job)}
                        >
                          <span className="switch-thumb" />
                        </button>
                      </td>
                      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <button
                          type="button"
                          className="icon-btn sm"
                          onClick={() => void handleRunCron(job.id)}
                          title="立即运行一次"
                          aria-label="立即运行"
                        >
                          <Play size={13} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn sm danger"
                          onClick={() => void handleDeleteCron(job.id)}
                          title="删除任务"
                          aria-label="删除任务"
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

      {/* Outbox Failed / Pending Inspector */}
      <section className="card">
        <div className="card-head">
          <div className="row-gap">
            <MailWarning size={17} className="subtle" />
            <div>
              <h2 className="card-title">IM 出站投递队列（Outbox）</h2>
              <p className="card-sub">查看投递失败或排队中的 IM 回复，支持一键重试或清理。</p>
            </div>
          </div>
          <div className="row-gap">
            <div className="pill-group">
              {(['failed', 'pending', 'all'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  className={`pill-btn${outboxFilter === k ? ' active' : ''}`}
                  onClick={() => setOutboxFilter(k)}
                >
                  {k === 'failed' ? '失败' : k === 'pending' ? '排队中' : '全部'}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="btn xs"
              disabled={loadingAux}
              onClick={() => void loadAll()}
            >
              <RefreshCw size={11} className={loadingAux ? 'spin' : undefined} />
              <span>刷新</span>
            </button>
          </div>
        </div>

        {outbox.length === 0 ? (
          <div className="empty-inline-box">
            <span>
              {outboxFilter === 'failed'
                ? '没有投递失败的 IM 出站记录，所有回复送达正常。'
                : '当前筛选下没有出站队列记录。'}
            </span>
          </div>
        ) : (
          <div className="data-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>渠道 / 目标</th>
                  <th>状态</th>
                  <th>内容摘要 / 错误</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {outbox.map((rec) => {
                  const canRetry = rec.status === 'failed' || rec.status === 'pending';
                  return (
                    <tr key={rec.id}>
                      <td>
                        <ChannelBadge channel={rec.channel} compact />
                        <div className="mono subtle" style={{ fontSize: 10.5, marginTop: 3 }}>
                          {rec.targetKey}
                        </div>
                      </td>
                      <td>
                        <span
                          className={`badge ${rec.status === 'failed' ? 'err' : rec.status === 'sent' ? 'ok' : 'warn'}`}
                        >
                          {rec.status} ({rec.attempts})
                        </span>
                      </td>
                      <td style={{ maxWidth: 320 }}>
                        {rec.preview && <div className="truncate">{rec.preview}</div>}
                        {rec.lastError && (
                          <div style={{ color: 'var(--crimson)', fontSize: 11 }}>{rec.lastError}</div>
                        )}
                      </td>
                      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        {canRetry && (
                          <button
                            type="button"
                            className="icon-btn sm"
                            onClick={() => void handleRetryOutbox(rec.id)}
                            title="重试投递"
                            aria-label="重试投递"
                          >
                            <RotateCcw size={13} />
                          </button>
                        )}
                        <button
                          type="button"
                          className="icon-btn sm danger"
                          onClick={() => void handleDeleteOutbox(rec.id)}
                          title="删除记录"
                          aria-label="删除记录"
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

      {/* Daemon Diagnostics */}
      <section className="card">
        <div className="card-head">
          <div className="row-gap">
            <Activity size={17} className="subtle" />
            <div>
              <h2 className="card-title">守护进程诊断</h2>
              <p className="card-sub">本地常驻服务运行指标与持久化路径。</p>
            </div>
          </div>
          {status && <span className="badge neutral mono">v{status.version}</span>}
        </div>

        {status ? (
          <>
            <div className="grid-3">
              <div className="stat-box">
                <span className="stat-label">运行时长</span>
                <span className="stat-value">{formatUptime(status.uptimeSec)}</span>
              </div>
              <div className="stat-box">
                <span className="stat-label">内存占用 (RSS)</span>
                <span className="stat-value">{formatBytes(status.rssBytes)}</span>
              </div>
              <div className="stat-box">
                <span className="stat-label">进程 PID / 活跃轮次</span>
                <span className="stat-value">
                  {status.pid} · {status.activeTurns} 运行中
                </span>
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 'var(--fs-xs)' }}>
              <div className="row-between">
                <span className="subtle">监听地址</span>
                <span className="mono">
                  {status.host}:{status.port}
                </span>
              </div>
              <div className="row-between">
                <span className="subtle">数据目录</span>
                <span className="mono truncate" style={{ maxWidth: 460 }} title={status.dataDir}>
                  {status.dataDir}
                </span>
              </div>
              <div className="row-between">
                <span className="subtle">Transcripts 目录</span>
                <span className="mono truncate" style={{ maxWidth: 460 }} title={status.transcriptsDir}>
                  {status.transcriptsDir}
                </span>
              </div>
              {status.agentsMdPath && (
                <div className="row-between">
                  <span className="subtle">随身记忆与全局规则 (AGENTS.md)</span>
                  <span className="mono truncate" style={{ maxWidth: 460 }} title={status.agentsMdPath}>
                    {status.agentsMdPath}
                  </span>
                </div>
              )}
              <div className="row-between">
                <span className="subtle">访问认证</span>
                <span>{status.authRequired ? '已启用 Token 保护' : '仅本机回环免登录'}</span>
              </div>
            </div>
          </>
        ) : (
          <div className="row-gap subtle" style={{ fontSize: 'var(--fs-xs)' }}>
            <Loader2 size={14} className="spin" />
            <span>获取运行指标…</span>
          </div>
        )}
      </section>
    </div>
  );
}
