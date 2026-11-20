// Calm warm-paper Login screen rendered only when authRequired && !authenticated.

import { useState, type FormEvent } from 'react';
import { Eye, EyeOff, Loader2, Lock } from 'lucide-react';
import { BrandMark } from './Icons';

export function AuthGate({ onLogin }: { onLogin: (token: string) => Promise<void> }) {
  const [token, setToken] = useState('');
  const [reveal, setReveal] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = token.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onLogin(trimmed);
    } catch (err) {
      setError(err instanceof Error ? err.message : '认证失败，请核对访问令牌');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="auth-screen">
      <form className="auth-card" onSubmit={(e) => void handleSubmit(e)}>
        <div className="row-gap">
          <BrandMark />
          <div>
            <div style={{ fontWeight: 650, fontSize: 'var(--fs-md)' }}>ng-personal-agents</div>
            <div className="subtle" style={{ fontSize: 'var(--fs-xs)' }}>
              远程访问需要验证访问令牌
            </div>
          </div>
        </div>

        <div className="field">
          <label className="field-label" htmlFor="auth-token-input">
            访问令牌（Token）
          </label>
          <div style={{ position: 'relative' }}>
            <input
              id="auth-token-input"
              className="input mono"
              style={{ paddingRight: 36 }}
              type={reveal ? 'text' : 'password'}
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="输入守护进程配置的访问令牌"
              autoFocus
              autoComplete="current-password"
            />
            <button
              type="button"
              className="icon-btn sm"
              style={{ position: 'absolute', right: 4, top: 4 }}
              onClick={() => setReveal((v) => !v)}
              aria-label={reveal ? '隐藏令牌' : '显示令牌'}
            >
              {reveal ? <EyeOff size={14} /> : <Eye size={14} />}
            </button>
          </div>
          <span className="field-hint">
            可通过终端命令 <code className="mono">ngpa token</code> 查看或重置。
          </span>
        </div>

        {error && (
          <div className="turn-error-box" role="alert">
            <span>{error}</span>
          </div>
        )}

        <button
          type="submit"
          className="btn primary"
          disabled={!token.trim() || submitting}
          style={{ width: '100%', height: 38 }}
        >
          {submitting ? <Loader2 size={15} className="spin" /> : <Lock size={14} />}
          <span>{submitting ? '正在验证…' : '进入工作台'}</span>
        </button>
      </form>
    </div>
  );
}
