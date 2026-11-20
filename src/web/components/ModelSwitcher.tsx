// 1-click inline Runner / Model / Effort Switcher popover in the Chat header.
// Supports all 4 runners (Claude, Codex, AGY, TraeX), searchable model catalog,
// live refresh, dynamic effort pills, and conditional TraeX modelProvider / backendVariant.

import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Loader2, RefreshCw, Search } from 'lucide-react';
import {
  RUNNER_IDS,
  type BackendVariant,
  type RunnerId,
  type RunnerInfoDto,
  type SessionDto,
} from '../../shared/protocol';
import { runnerLabel, shortModelName } from '../utils/format';

export interface ModelSwitcherProps {
  session: SessionDto;
  runners: RunnerInfoDto[];
  onSwitch: (patch: {
    runner?: RunnerId;
    model?: string | null;
    modelProvider?: string | null;
    effort?: string | null;
    backendVariant?: BackendVariant | null;
  }) => Promise<void>;
  onRefreshRunner: (id: RunnerId) => Promise<void>;
  onError?: (message: string) => void;
}

export function ModelSwitcher({
  session,
  runners,
  onSwitch,
  onRefreshRunner,
  onError,
}: ModelSwitcherProps) {
  const [open, setOpen] = useState(false);
  const [tabRunner, setTabRunner] = useState<RunnerId>(session.runner);
  const [query, setQuery] = useState('');
  const [customModel, setCustomModel] = useState('');
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setTabRunner(session.runner);
  }, [session.id, session.runner]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const runnerMap = useMemo(() => {
    const map = new Map<RunnerId, RunnerInfoDto>();
    for (const r of runners) map.set(r.id, r);
    return map;
  }, [runners]);

  const activeInfo = runnerMap.get(tabRunner);
  const models = activeInfo?.models ?? [];

  const filteredModels = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return models;
    return models.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        m.label.toLowerCase().includes(q) ||
        (m.description && m.description.toLowerCase().includes(q)) ||
        (m.modelProvider && m.modelProvider.toLowerCase().includes(q)),
    );
  }, [models, query]);

  const selectedModelObj = useMemo(() => {
    if (tabRunner !== session.runner || !session.model) return undefined;
    return models.find(
      (m) =>
        m.id === session.model &&
        (!session.modelProvider || !m.modelProvider || m.modelProvider === session.modelProvider),
    );
  }, [models, session.model, session.modelProvider, session.runner, tabRunner]);

  const efforts = useMemo(() => {
    if (selectedModelObj?.supportedEfforts && selectedModelObj.supportedEfforts.length > 0) {
      return selectedModelObj.supportedEfforts;
    }
    return activeInfo?.capabilities.supportedEfforts ?? [];
  }, [selectedModelObj, activeInfo]);

  const providers = useMemo(() => {
    if (tabRunner !== 'traex') return [];
    const set = new Set<string>();
    for (const m of models) {
      if (m.modelProvider) set.add(m.modelProvider);
    }
    return Array.from(set);
  }, [tabRunner, models]);

  const variants = useMemo(() => {
    if (tabRunner !== 'traex') return [];
    if (selectedModelObj?.backendVariants && selectedModelObj.backendVariants.length > 0) {
      return selectedModelObj.backendVariants;
    }
    return activeInfo?.capabilities.supportsBackendVariant
      ? [
          { id: 'standard' as BackendVariant, label: 'Standard' },
          { id: 'max' as BackendVariant, label: 'Max' },
        ]
      : [];
  }, [tabRunner, selectedModelObj, activeInfo]);

  const apply = async (patch: Parameters<ModelSwitcherProps['onSwitch']>[0]) => {
    if (saving) return;
    const normalizedPatch = { ...patch };
    const switchingRunner =
      normalizedPatch.runner !== undefined && normalizedPatch.runner !== session.runner;
    if (switchingRunner) {
      // Never carry a stale model/provider/variant across different CLI runners.
      if (normalizedPatch.model === undefined) {
        normalizedPatch.model = null;
      }
      if (normalizedPatch.modelProvider === undefined) {
        normalizedPatch.modelProvider = null;
      }
      if (normalizedPatch.runner !== 'traex' && normalizedPatch.backendVariant === undefined) {
        normalizedPatch.backendVariant = null;
      }
    }

    setSaving(true);
    try {
      await onSwitch(normalizedPatch);
    } catch (err) {
      onError?.(err instanceof Error ? err.message : '更新模型设置失败');
    } finally {
      setSaving(false);
    }
  };

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await onRefreshRunner(tabRunner);
    } catch (err) {
      onError?.(err instanceof Error ? err.message : '刷新模型列表失败');
    } finally {
      setRefreshing(false);
    }
  };

  const isSameRunner = tabRunner === session.runner;

  return (
    <div className="popover-anchor" ref={wrapRef}>
      <button
        type="button"
        className="model-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={`当前引擎：${runnerLabel(session.runner)}${session.model ? ` · ${session.model}` : ''}`}
      >
        <span className="model-trigger-runner">{runnerLabel(session.runner)}</span>
        <span className="model-trigger-model">{shortModelName(session.model)}</span>
        {session.effort && <span className="model-trigger-effort">{session.effort}</span>}
        {saving ? (
          <Loader2 size={12} className="spin" />
        ) : (
          <ChevronDown size={13} className="subtle" />
        )}
      </button>

      {open && (
        <div className="model-popover" role="dialog" aria-label="切换引擎与模型">
          {/* 4 Runner Tabs */}
          <div className="mp-runner-tabs" role="tablist">
            {RUNNER_IDS.map((rid) => {
              const info = runnerMap.get(rid);
              const avail = info?.health.available ?? false;
              const isSelectedTab = tabRunner === rid;
              return (
                <button
                  key={rid}
                  type="button"
                  role="tab"
                  aria-selected={isSelectedTab}
                  className={`mp-runner-tab${isSelectedTab ? ' active' : ''}`}
                  onClick={() => {
                    setTabRunner(rid);
                    setQuery('');
                  }}
                >
                  <span className={`dot ${avail ? 'ok' : 'off'}`} />
                  <span>{runnerLabel(rid)}</span>
                </button>
              );
            })}
          </div>

          {/* Health & Refresh Row */}
          <div className="mp-section-head">
            <span className="subtle" style={{ fontSize: 'var(--fs-xs)' }}>
              {activeInfo?.health.available
                ? `${activeInfo.health.version || '已就绪'}${activeInfo.health.authSummary ? ` · ${activeInfo.health.authSummary}` : ''}`
                : activeInfo?.health.error || '本机未检测到该 CLI'}
            </span>
            <button
              type="button"
              className="btn xs ghost"
              onClick={() => void handleRefresh()}
              disabled={refreshing}
            >
              <RefreshCw size={11} className={refreshing ? 'spin' : undefined} />
              <span>刷新</span>
            </button>
          </div>

          {/* Search Model */}
          {models.length > 5 && (
            <div style={{ position: 'relative' }}>
              <Search
                size={13}
                className="subtle"
                style={{ position: 'absolute', left: 9, top: '50%', transform: 'translateY(-50%)' }}
              />
              <input
                className="input"
                style={{ height: 30, paddingLeft: 28, fontSize: 'var(--fs-xs)' }}
                placeholder="筛选模型…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
          )}

          {/* Model List */}
          <div className="mp-models-list">
            <button
              type="button"
              className={`mp-model-item${isSameRunner && !session.model ? ' selected' : ''}`}
              onClick={() =>
                void apply({
                  runner: tabRunner,
                  model: null,
                  modelProvider: null,
                  effort: null,
                  backendVariant: null,
                })
              }
            >
              <div className="mp-model-top">
                <span className="mp-model-name">跟随 CLI 默认模型</span>
                {isSameRunner && !session.model && (
                  <Check size={13} style={{ color: 'var(--emerald)' }} />
                )}
              </div>
            </button>

            {filteredModels.map((m) => {
              const isSelected =
                isSameRunner &&
                session.model === m.id &&
                (!m.modelProvider || !session.modelProvider || session.modelProvider === m.modelProvider);

              return (
                <button
                  key={`${m.modelProvider ?? ''}:${m.id}`}
                  type="button"
                  className={`mp-model-item${isSelected ? ' selected' : ''}`}
                  onClick={() =>
                    void apply({
                      runner: tabRunner,
                      model: m.id,
                      modelProvider: m.modelProvider ?? null,
                      backendVariant: tabRunner === 'traex' ? (session.backendVariant ?? null) : null,
                      effort:
                        session.effort &&
                        m.supportedEfforts &&
                        !m.supportedEfforts.includes(session.effort)
                          ? null
                          : session.effort ?? null,
                    })
                  }
                >
                  <div className="mp-model-top">
                    <span className="mp-model-name">{m.label}</span>
                    <div className="row-gap" style={{ gap: 4 }}>
                      {m.modelProvider && (
                        <span className="badge neutral mono">{m.modelProvider}</span>
                      )}
                      {isSelected && <Check size={13} style={{ color: 'var(--emerald)' }} />}
                    </div>
                  </div>
                  {m.id !== m.label && <span className="mp-model-id">{m.id}</span>}
                </button>
              );
            })}

            {filteredModels.length === 0 && (
              <div className="subtle" style={{ padding: '10px', fontSize: 'var(--fs-xs)', textAlign: 'center' }}>
                {query ? '无匹配模型' : '暂无可用模型列表'}
              </div>
            )}
          </div>

          {/* Custom Model ID */}
          <div style={{ display: 'flex', gap: 6 }}>
            <input
              className="input mono"
              style={{ height: 29, fontSize: 'var(--fs-xs)' }}
              placeholder="或输入自定义 Model ID…"
              value={customModel}
              onChange={(e) => setCustomModel(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter' && customModel.trim()) {
                  e.preventDefault();
                  void apply({
                    runner: tabRunner,
                    model: customModel.trim(),
                    modelProvider: null,
                    backendVariant: tabRunner === 'traex' ? (session.backendVariant ?? null) : null,
                  });
                  setCustomModel('');
                }
              }}
            />
            <button
              type="button"
              className="btn sm"
              disabled={!customModel.trim() || saving}
              onClick={() => {
                if (!customModel.trim()) return;
                void apply({
                  runner: tabRunner,
                  model: customModel.trim(),
                  modelProvider: null,
                  backendVariant: tabRunner === 'traex' ? (session.backendVariant ?? null) : null,
                });
                setCustomModel('');
              }}
            >
              应用
            </button>
          </div>

          {/* Dynamic Reasoning Effort Pills */}
          {efforts.length > 0 && (
            <div className="field">
              <span className="field-label">推理强度（Effort）</span>
              <div className="pill-group">
                <button
                  type="button"
                  className={`pill-btn${isSameRunner && !session.effort ? ' active' : ''}`}
                  onClick={() => void apply({ runner: tabRunner, effort: null })}
                >
                  默认
                </button>
                {efforts.map((ef) => (
                  <button
                    key={ef}
                    type="button"
                    className={`pill-btn mono${isSameRunner && session.effort === ef ? ' active' : ''}`}
                    onClick={() => void apply({ runner: tabRunner, effort: ef })}
                  >
                    {ef}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Conditional TraeX Provider & Backend Variant */}
          {tabRunner === 'traex' && (providers.length > 0 || variants.length > 0) && (
            <div className="grid-2" style={{ gap: 10 }}>
              {providers.length > 0 && (
                <div className="field">
                  <span className="field-label">Model Provider</span>
                  <select
                    className="select"
                    style={{ height: 30, fontSize: 'var(--fs-xs)' }}
                    value={isSameRunner ? (session.modelProvider ?? '') : ''}
                    onChange={(e) =>
                      void apply({
                        runner: 'traex',
                        modelProvider: e.target.value || null,
                      })
                    }
                  >
                    <option value="">自动</option>
                    {providers.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {variants.length > 0 && (
                <div className="field">
                  <span className="field-label">Backend Variant</span>
                  <div className="pill-group">
                    {variants.map((v) => (
                      <button
                        key={v.id}
                        type="button"
                        className={`pill-btn${isSameRunner && (session.backendVariant ?? 'standard') === v.id ? ' active' : ''}`}
                        onClick={() =>
                          void apply({ runner: 'traex', backendVariant: v.id })
                        }
                      >
                        {v.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
