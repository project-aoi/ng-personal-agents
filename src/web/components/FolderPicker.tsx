// Reusable interactive directory browser backed by GET /api/fs/dirs.

import { useCallback, useEffect, useState } from 'react';
import { ArrowUp, Folder, FolderOpen, Loader2 } from 'lucide-react';
import { api, type DirListingResponse } from '../api/client';

export function FolderPicker({
  value,
  onChange,
  placeholder = '/path/to/workspace',
}: {
  value: string;
  onChange: (dirPath: string) => void;
  placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const [listing, setListing] = useState<DirListingResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const browse = useCallback(async (targetPath?: string) => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listDirs(targetPath);
      setListing(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法读取目录');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open && !listing) {
      void browse(value.trim() || undefined);
    }
  }, [open, listing, value, browse]);

  const selectDir = (dirPath: string) => {
    onChange(dirPath);
    void browse(dirPath);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', gap: 6 }}>
        <input
          className="input mono"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && open) {
              e.stopPropagation();
              setOpen(false);
            }
          }}
          placeholder={placeholder}
          aria-label="目录路径"
        />
        <button
          type="button"
          className="btn"
          onClick={() => {
            const next = !open;
            setOpen(next);
            if (next) void browse(value.trim() || undefined);
          }}
        >
          <FolderOpen size={14} />
          <span>{open ? '收起' : '浏览'}</span>
        </button>
      </div>

      {open && (
        <div className="folder-picker">
          <div className="fp-bar">
            <button
              type="button"
              className="icon-btn sm"
              disabled={!listing?.parentPath || loading}
              onClick={() => listing?.parentPath && selectDir(listing.parentPath)}
              title="上级目录"
              aria-label="上级目录"
            >
              <ArrowUp size={14} />
            </button>
            <span className="mono truncate" style={{ flex: 1, fontSize: 11.5 }}>
              {listing?.currentPath || value || '~'}
            </span>
            {listing && (
              <button
                type="button"
                className="btn xs"
                onClick={() => {
                  onChange(listing.currentPath);
                  setOpen(false);
                }}
              >
                选择当前目录
              </button>
            )}
          </div>

          {error ? (
            <div style={{ padding: '10px 12px', fontSize: 'var(--fs-xs)', color: 'var(--crimson)' }}>
              {error}
            </div>
          ) : loading ? (
            <div className="row-gap subtle" style={{ padding: '12px', fontSize: 'var(--fs-xs)' }}>
              <Loader2 size={13} className="spin" />
              <span>读取目录中…</span>
            </div>
          ) : listing && listing.dirs.length > 0 ? (
            <div className="fp-list">
              {listing.dirs.map((d) => (
                <button
                  key={d.path}
                  type="button"
                  className="fp-item"
                  onClick={() => selectDir(d.path)}
                >
                  <Folder size={13} className="subtle" />
                  <span className="mono truncate">{d.name}</span>
                </button>
              ))}
            </div>
          ) : (
            <div className="subtle" style={{ padding: '10px 12px', fontSize: 'var(--fs-xs)' }}>
              此目录下没有子文件夹
            </div>
          )}
        </div>
      )}
    </div>
  );
}
