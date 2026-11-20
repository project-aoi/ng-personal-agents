// Clean New Session modal: optional title, interactive FolderPicker, runner, model & effort.

import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Loader2, X } from 'lucide-react';
import {
  RUNNER_IDS,
  type BackendVariant,
  type RunnerId,
  type RunnerInfoDto,
  type SessionDto,
  type SystemPreferencesDto,
} from '../../shared/protocol';
import { runnerLabel } from '../utils/format';
import { FolderPicker } from './FolderPicker';

export interface NewSessionModalProps {
  open: boolean;
  runners: RunnerInfoDto[];
  preferences: SystemPreferencesDto | null;
  onClose: () => void;
  onCreate: (body: {
    title?: string;
    cwd?: string;
    runner?: RunnerId;
    model?: string;
    modelProvider?: string;
    effort?: string;
    backendVariant?: BackendVariant;
  }) => Promise<SessionDto>;
}

export function NewSessionModal({
  open,
  runners,
  preferences,
  onClose,
  onCreate,
}: NewSessionModalProps) {
  const defaultRunner = preferences?.defaultRunner ?? runners.find((r) => r.health.available)?.id ?? 'claude';
  const [title, setTitle] = useState('');
  const [cwd, setCwd] = useState(preferences?.defaultCwd ?? '');
  const [runner, setRunner] = useState<RunnerId>(defaultRunner);
  const [model, setModel] = useState(preferences?.defaultModel ?? '');
  const [modelProvider, setModelProvider] = useState('');
  const [effort, setEffort] = useState(preferences?.defaultEffort ?? '');
  const [backendVariant, setBackendVariant] = useState<BackendVariant>('standard');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wasOpenRef = useRef(false);

  // Initialize form ONLY when transitioning from closed -> open (never wipe user input if SSE refreshes runners/preferences mid-edit).
  useEffect(() => {
    const opening = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!opening) return;

    setTitle('');
    setCwd(preferences?.defaultCwd ?? '');
    const initRunner =
      preferences?.defaultRunner ?? runners.find((r) => r.health.available)?.id ?? 'claude';
    setRunner(initRunner);
    setModel(initRunner === preferences?.defaultRunner ? (preferences?.defaultModel ?? '') : '');
    setModelProvider('');
    setEffort(initRunner === preferences?.defaultRunner ? (preferences?.defaultEffort ?? '') : '');
    setBackendVariant('standard');
    setError(null);
  }, [open, preferences, runners]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const runnerInfo = useMemo(() => runners.find((r) => r.id === runner), [runners, runner]);
  const models = runnerInfo?.models ?? [];
  const selectedModel = models.find((m) => m.id === model);
  const efforts =
    selectedModel?.supportedEfforts && selectedModel.supportedEfforts.length > 0
      ? selectedModel.supportedEfforts
      : (runnerInfo?.capabilities.supportedEfforts ?? []);

  const providers = useMemo(() => {
    if (runner !== 'traex') return [];
    return Array.from(new Set(models.map((m) => m.modelProvider).filter((x): x is string => Boolean(x))));
  }, [runner, models]);

  if (!open) return null;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onCreate({
        title: title.trim() || undefined,
        cwd: cwd.trim() || undefined,
        runner,
        model: model.trim() || undefined,
        modelProvider: runner === 'traex' && modelProvider ? modelProvider : undefined,
        effort: effort || undefined,
        backendVariant: runner === 'traex' ? backendVariant : undefined,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建会话失败');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-session-title"
        onSubmit={(e) => void handleSubmit(e)}
      >
        <div className="modal-head">
          <h2 id="new-session-title" className="modal-title">
            新建会话
          </h2>
          <button
            type="button"
            className="icon-btn sm"
            onClick={onClose}
            aria-label="关闭"
          >
            <X size={16} />
          </button>
        </div>

        <div className="field">
          <label className="field-label" htmlFor="ns-title">
            会话标题（可选）
          </label>
          <input
            id="ns-title"
            className="input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="留空将自动命名，如「排查接口超时」"
            autoFocus
          />
        </div>

        <div className="field">
          <label className="field-label">工作目录（cwd）</label>
          <FolderPicker
            value={cwd}
            onChange={setCwd}
            placeholder={preferences?.defaultCwd || '/home/desktop/dev'}
          />
          <span className="field-hint">
            Agent 将直接在此真实目录执行命令；删除会话绝不会删除你的本地目录。
          </span>
        </div>

        <div className="field">
          <span className="field-label">执行引擎（Runner）</span>
          <div className="mp-runner-tabs">
            {RUNNER_IDS.map((rid) => {
              const info = runners.find((r) => r.id === rid);
              const avail = info?.health.available ?? false;
              return (
                <button
                  key={rid}
                  type="button"
                  className={`mp-runner-tab${runner === rid ? ' active' : ''}`}
                  onClick={() => {
                    setRunner(rid);
                    setModel('');
                    setModelProvider('');
                    setEffort('');
                  }}
                >
                  <span className={`dot ${avail ? 'ok' : 'off'}`} />
                  <span>{runnerLabel(rid)}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="field">
          <label className="field-label" htmlFor="ns-model">
            模型
          </label>
          <select
            id="ns-model"
            className="select"
            value={model}
            onChange={(e) => {
              const nextModel = e.target.value;
              setModel(nextModel);
              const found = models.find((m) => m.id === nextModel);
              setModelProvider(found?.modelProvider ?? '');
              if (
                effort &&
                found?.supportedEfforts &&
                found.supportedEfforts.length > 0 &&
                !found.supportedEfforts.includes(effort)
              ) {
                setEffort('');
              }
            }}
          >
            <option value="">跟随 CLI 默认模型</option>
            {models.map((m) => (
              <option key={`${m.modelProvider ?? ''}:${m.id}`} value={m.id}>
                {m.label}
                {m.modelProvider ? ` (${m.modelProvider})` : ''}
              </option>
            ))}
          </select>
        </div>

        {efforts.length > 0 && (
          <div className="field">
            <span className="field-label">推理强度</span>
            <div className="pill-group">
              <button
                type="button"
                className={`pill-btn${!effort ? ' active' : ''}`}
                onClick={() => setEffort('')}
              >
                默认
              </button>
              {efforts.map((ef) => (
                <button
                  key={ef}
                  type="button"
                  className={`pill-btn mono${effort === ef ? ' active' : ''}`}
                  onClick={() => setEffort(ef)}
                >
                  {ef}
                </button>
              ))}
            </div>
          </div>
        )}

        {runner === 'traex' && (
          <div className="grid-2" style={{ gap: 10 }}>
            {providers.length > 0 && (
              <div className="field">
                <span className="field-label">Model Provider</span>
                <select
                  className="select"
                  value={modelProvider}
                  onChange={(e) => setModelProvider(e.target.value)}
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
            <div className="field">
              <span className="field-label">Backend Variant</span>
              <div className="pill-group">
                {(['standard', 'max'] as BackendVariant[]).map((v) => (
                  <button
                    key={v}
                    type="button"
                    className={`pill-btn${backendVariant === v ? ' active' : ''}`}
                    onClick={() => setBackendVariant(v)}
                  >
                    {v === 'max' ? 'Max' : 'Standard'}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        {error && (
          <div className="turn-error-box" role="alert">
            <span>{error}</span>
          </div>
        )}

        <div className="modal-foot">
          <button type="button" className="btn" onClick={onClose} disabled={submitting}>
            取消
          </button>
          <button type="submit" className="btn primary" disabled={submitting}>
            {submitting && <Loader2 size={14} className="spin" />}
            <span>创建并进入</span>
          </button>
        </div>
      </form>
    </div>
  );
}
