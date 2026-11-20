// Settings Tab 1: Runners & Models — live health cards for Claude, Codex, AGY, TraeX + default preferences.

import { useEffect, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  Loader2,
  RefreshCw,
  ScrollText,
  XCircle,
} from 'lucide-react';
import {
  RUNNER_IDS,
  type RunnerId,
  type RunnerInfoDto,
  type SystemPreferencesDto,
} from '../../shared/protocol';
import type { SystemPreferencesPatch } from '../api/client';
import { formatRelativeTime, runnerLabel } from '../utils/format';

export interface SettingsRunnersProps {
  runners: RunnerInfoDto[];
  preferences: SystemPreferencesDto | null;
  onRefreshRunner: (id: RunnerId) => Promise<void>;
  onSavePreferences: (patch: SystemPreferencesPatch) => Promise<SystemPreferencesDto>;
  onOpenAgentsMd?: () => void;
  onToast: (text: string, tone?: 'info' | 'ok' | 'warn' | 'err') => void;
}

export function SettingsRunners({
  runners,
  preferences,
  onRefreshRunner,
  onSavePreferences,
  onOpenAgentsMd,
  onToast,
}: SettingsRunnersProps) {
  const [refreshingId, setRefreshingId] = useState<RunnerId | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [defaultRunner, setDefaultRunner] = useState<RunnerId>(
    preferences?.defaultRunner ?? 'claude',
  );
  const [defaultModel, setDefaultModel] = useState(preferences?.defaultModel ?? '');
  const [defaultEffort, setDefaultEffort] = useState(preferences?.defaultEffort ?? '');
  const [savingPref, setSavingPref] = useState(false);

  useEffect(() => {
    if (!preferences) return;
    setDefaultRunner(preferences.defaultRunner);
    setDefaultModel(preferences.defaultModel ?? '');
    setDefaultEffort(preferences.defaultEffort ?? '');
  }, [preferences]);

  const handleRefresh = async (id: RunnerId) => {
    if (refreshingId) return;
    setRefreshingId(id);
    try {
      await onRefreshRunner(id);
      onToast(`${runnerLabel(id)} 状态与模型列表已刷新`, 'ok');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '刷新失败', 'err');
    } finally {
      setRefreshingId(null);
    }
  };

  const selectedRunnerInfo = runners.find((r) => r.id === defaultRunner);
  const selectedModels = selectedRunnerInfo?.models ?? [];
  const selectedModelObj = selectedModels.find((m) => m.id === defaultModel);
  const efforts =
    selectedModelObj?.supportedEfforts && selectedModelObj.supportedEfforts.length > 0
      ? selectedModelObj.supportedEfforts
      : (selectedRunnerInfo?.capabilities.supportedEfforts ?? []);

  const handleSaveDefaults = async () => {
    setSavingPref(true);
    try {
      await onSavePreferences({
        defaultRunner,
        defaultModel: defaultModel.trim() || null,
        defaultEffort: defaultEffort || null,
      });
      onToast('默认引擎与模型配置已保存', 'ok');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存失败', 'err');
    } finally {
      setSavingPref(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      {/* Global Default Runner & Model */}
      <section className="card">
        <div className="card-head">
          <div>
            <h2 className="card-title">新会话默认引擎</h2>
            <p className="card-sub">
              新建 Web 会话或首次收到 IM 消息自动建会话时，默认使用的 CLI Runner、模型与推理强度。
            </p>
          </div>
          <button
            type="button"
            className="btn sm primary"
            disabled={savingPref}
            onClick={() => void handleSaveDefaults()}
          >
            {savingPref && <Loader2 size={13} className="spin" />}
            <span>保存默认设置</span>
          </button>
        </div>

        <div className="grid-3">
          <div className="field">
            <label className="field-label" htmlFor="pref-runner">
              默认 Runner
            </label>
            <select
              id="pref-runner"
              className="select"
              value={defaultRunner}
              onChange={(e) => {
                setDefaultRunner(e.target.value as RunnerId);
                setDefaultModel('');
                setDefaultEffort('');
              }}
            >
              {RUNNER_IDS.map((rid) => (
                <option key={rid} value={rid}>
                  {runnerLabel(rid)} ({rid})
                </option>
              ))}
            </select>
          </div>

          <div className="field">
            <label className="field-label" htmlFor="pref-model">
              默认模型
            </label>
            <select
              id="pref-model"
              className="select"
              value={defaultModel}
              onChange={(e) => setDefaultModel(e.target.value)}
            >
              <option value="">跟随 CLI 默认</option>
              {defaultModel && !selectedModels.some((m) => m.id === defaultModel) && (
                <option value={defaultModel}>{defaultModel} (自定义)</option>
              )}
              {selectedModels.map((m) => (
                <option key={`${m.modelProvider ?? ''}:${m.id}`} value={m.id}>
                  {m.label}
                  {m.modelProvider ? ` (${m.modelProvider})` : ''}
                </option>
              ))}
            </select>
          </div>

          <div className="field">
            <label className="field-label" htmlFor="pref-effort">
              默认推理强度
            </label>
            <select
              id="pref-effort"
              className="select"
              value={defaultEffort}
              onChange={(e) => setDefaultEffort(e.target.value)}
              disabled={efforts.length === 0}
            >
              <option value="">默认</option>
              {efforts.map((ef) => (
                <option key={ef} value={ef}>
                  {ef}
                </option>
              ))}
            </select>
          </div>
        </div>
      </section>

      {onOpenAgentsMd && (
        <section className="card" style={{ padding: '14px 18px' }}>
          <div className="row-between">
            <div className="row-gap" style={{ gap: 10 }}>
              <ScrollText size={17} className="subtle" />
              <div>
                <h2 className="card-title">随身记忆与全局规则 (AGENTS.md)</h2>
                <p className="card-sub">
                  统一管理 Claude、Codex、AGY、TraeX 跨会话共享的随身记忆、长期偏好与工程规范，支持 Agent 对话中自主维护。
                </p>
              </div>
            </div>
            <button type="button" className="btn sm" onClick={onOpenAgentsMd}>
              <span>编辑 AGENTS.md</span>
              <ArrowRight size={13} />
            </button>
          </div>
        </section>
      )}

      {/* Live Health Cards for All 4 Runners */}
      <div className="grid-2">
        {RUNNER_IDS.map((rid) => {
          const info = runners.find((r) => r.id === rid);
          const health = info?.health;
          const isOpen = !!expanded[rid];
          const isRefreshing = refreshingId === rid;

          return (
            <section key={rid} className="card">
              <div className="card-head">
                <div className="row-gap">
                  <Cpu size={17} className="subtle" />
                  <div>
                    <div className="row-gap" style={{ gap: 7 }}>
                      <h3 className="card-title">{info?.label ?? runnerLabel(rid)}</h3>
                      <span className="badge runner">{rid}</span>
                    </div>
                    <div className="card-sub">
                      {health?.checkedAt
                        ? `检测于 ${formatRelativeTime(health.checkedAt)}`
                        : '尚未检测'}
                    </div>
                  </div>
                </div>

                <div className="row-gap" style={{ gap: 6 }}>
                  {health?.available ? (
                    <span className="badge ok">
                      <CheckCircle2 size={11} />
                      <span>{health.authenticated ? '已就绪' : '未登录'}</span>
                    </span>
                  ) : (
                    <span className="badge neutral">
                      <XCircle size={11} />
                      <span>未安装</span>
                    </span>
                  )}
                  <button
                    type="button"
                    className="btn xs"
                    disabled={isRefreshing}
                    onClick={() => void handleRefresh(rid)}
                  >
                    <RefreshCw size={11} className={isRefreshing ? 'spin' : undefined} />
                    <span>刷新</span>
                  </button>
                </div>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 'var(--fs-xs)' }}>
                {health?.version && (
                  <div className="row-between">
                    <span className="subtle">版本</span>
                    <span className="mono">{health.version}</span>
                  </div>
                )}
                {health?.binaryPath && (
                  <div className="row-between">
                    <span className="subtle">路径</span>
                    <span className="mono truncate" style={{ maxWidth: 240 }} title={health.binaryPath}>
                      {health.binaryPath}
                    </span>
                  </div>
                )}
                {health?.authSummary && (
                  <div className="row-between">
                    <span className="subtle">登录态</span>
                    <span>{health.authSummary}</span>
                  </div>
                )}
                {info && (
                  <div className="row-between">
                    <span className="subtle">能力</span>
                    <span className="row-gap" style={{ gap: 4 }}>
                      {info.capabilities.midTurnSteer && (
                        <span className="badge neutral">支持中途插话</span>
                      )}
                      {info.capabilities.thinkingStreaming && (
                        <span className="badge neutral">思考流</span>
                      )}
                      {info.capabilities.supportsBackendVariant && (
                        <span className="badge neutral">Variant</span>
                      )}
                    </span>
                  </div>
                )}
                {health?.error && (
                  <div style={{ color: 'var(--crimson)', marginTop: 4 }}>{health.error}</div>
                )}
              </div>

              {/* Expandable Model Catalog */}
              {info && info.models.length > 0 && (
                <div>
                  <button
                    type="button"
                    className="btn xs ghost"
                    onClick={() => setExpanded((prev) => ({ ...prev, [rid]: !prev[rid] }))}
                  >
                    {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    <span>可用模型目录（{info.models.length}）</span>
                  </button>

                  {isOpen && (
                    <div
                      style={{
                        marginTop: 8,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                        maxHeight: 220,
                        overflowY: 'auto',
                        padding: 8,
                        borderRadius: 'var(--r-md)',
                        background: 'var(--bg)',
                        border: '1px solid var(--border-subtle)',
                      }}
                    >
                      {info.models.map((m) => (
                        <div
                          key={`${m.modelProvider ?? ''}:${m.id}`}
                          style={{ fontSize: 'var(--fs-xs)', display: 'flex', flexDirection: 'column', gap: 2 }}
                        >
                          <div className="row-between">
                            <span style={{ fontWeight: 550 }}>{m.label}</span>
                            <div className="row-gap" style={{ gap: 4 }}>
                              {m.modelProvider && (
                                <span className="badge neutral mono">{m.modelProvider}</span>
                              )}
                              {m.supportedEfforts && m.supportedEfforts.length > 0 && (
                                <span className="subtle mono" style={{ fontSize: 10.5 }}>
                                  {m.supportedEfforts.join('/')}
                                </span>
                              )}
                            </div>
                          </div>
                          {m.id !== m.label && (
                            <span className="mono subtle" style={{ fontSize: 11 }}>
                              {m.id}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
