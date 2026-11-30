import { useEffect, useState, type FormEvent } from 'react';
import { AudioLines, ChevronRight, Loader2, Volume2 } from 'lucide-react';
import type { TtsConfigDto, TtsConfigUpdateDto, TtsTestResultDto, TtsVoiceDto } from '../../shared/protocol';
import { api } from '../api/client';
import { buildTtsPatch, makeTtsForm, matchesPreset, presetPatch, VOICE_SAMPLE_TEXT } from '../utils/tts-config';
import { beginVoicePlayback, VoiceAudioCard } from './VoiceAudioCard';

type VoicePatch = NonNullable<TtsConfigUpdateDto['google']>;
type OnToast = (text: string, tone?: 'info' | 'ok' | 'warn' | 'err') => void;

function Audition({ result, intent }: { result: TtsTestResultDto; intent: number }) {
  const [src, setSrc] = useState('');
  useEffect(() => {
    const bytes = Uint8Array.from(atob(result.audioBase64), (char) => char.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: result.mimeType }));
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [result]);
  return src ? (
    <div className="voice-audition-result">
      <p className="voice-audition-meta"><strong>{result.audio.tts?.voice}</strong> · {result.audio.tts?.model}</p>
      <VoiceAudioCard src={src} audio={result.audio} playRequest={intent} name="试听结果" />
    </div>
  ) : null;
}

export function SettingsVoice({ onSave, onToast }: {
  onSave: (patch: TtsConfigUpdateDto) => Promise<TtsConfigDto>;
  onToast: OnToast;
}) {
  const [config, setConfig] = useState<TtsConfigDto>();
  const [form, setForm] = useState<TtsConfigUpdateDto>();
  const [loadError, setLoadError] = useState('');
  const [loadingKey, setLoadingKey] = useState(0);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [sample, setSample] = useState(VOICE_SAMPLE_TEXT);
  const [trial, setTrial] = useState<{ result: TtsTestResultDto; intent: number }>();
  const [trialError, setTrialError] = useState('');
  const [voices, setVoices] = useState<TtsVoiceDto[]>([]);
  const [voiceStatus, setVoiceStatus] = useState('');
  const [listingVoices, setListingVoices] = useState(false);

  useEffect(() => {
    let stopped = false;
    setLoadError('');
    void api.getTtsConfig().then((dto) => {
      if (stopped) return;
      setConfig(dto);
      setForm(makeTtsForm(dto));
    }, (error: unknown) => {
      if (!stopped) setLoadError(error instanceof Error ? error.message : '无法读取语音设置。');
    });
    return () => { stopped = true; };
  }, [loadingKey]);

  if (loadError) return <div className="card" role="alert">
    <p>{loadError}</p><button type="button" className="btn sm" onClick={() => setLoadingKey((key) => key + 1)}>重试加载</button>
  </div>;
  if (!form || !config) return <div className="card" role="status"><span className="row-gap"><Loader2 size={15} className="spin" /> 正在加载语音设置</span></div>;

  const google = form.google ?? {};
  const patchGoogle = (patch: VoicePatch) => setForm((old) => ({ ...old, google: { ...old?.google, ...patch } }));
  const patchForm = (patch: TtsConfigUpdateDto) => setForm((old) => ({ ...old, ...patch }));
  const patch = buildTtsPatch(config, form);
  const dirty = Object.keys(patch).length > 0;
  const hasKey = !google.clearApiKey && Boolean(config.google.hasApiKey || google.apiKey?.trim());

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!form || saving || testing) return;
    setSaving(true);
    try {
      const fresh = await onSave(patch);
      setConfig(fresh);
      setForm(makeTtsForm(fresh));
      onToast('语音设置已保存。', 'ok');
    } catch (error) {
      onToast(error instanceof Error ? error.message : '无法保存语音设置。', 'err');
    } finally { setSaving(false); }
  }

  async function test() {
    if (!form || testing || !sample.trim()) return;
    const intent = beginVoicePlayback();
    setTesting(true);
    setTrial(undefined);
    setTrialError('');
    try {
      const result = await api.testTts({ text: sample, config: form });
      setTrial({ result, intent });
    } catch (error) {
      setTrialError(error instanceof Error ? error.message : '试听失败，请重试。');
    } finally { setTesting(false); }
  }

  async function listVoices() {
    setListingVoices(true);
    setVoiceStatus('');
    try {
      const { voices: catalog } = await api.listTtsVoices(google.languageCode || undefined);
      setVoices(catalog);
      setVoiceStatus(catalog.length ? `已载入 ${catalog.length} 个音色，请在音色字段选择或继续输入。` : '此语言未列出音色，可直接输入音色名称。');
    } catch (error) {
      setVoiceStatus(error instanceof Error ? error.message : '音色查询失败。');
    } finally { setListingVoices(false); }
  }

  return (
    <form className="voice-settings" onSubmit={(event) => void save(event)}>
      <header className="voice-settings-intro">
        <div>
          <p className="voice-kicker"><AudioLines size={15} /> GEMINI TTS</p>
          <h2>语音合成</h2>
          <p>选一种声音，试读一段话。启用后，聊天里的助手回复可单独朗读。</p>
        </div>
        <span className={`badge ${config.ffmpegAvailable ? 'ok' : 'warn'}`} title={config.ffprobeAvailable ? 'FFprobe 已就绪' : 'FFprobe 未找到'}>
          {config.ffmpegAvailable ? 'FFmpeg 就绪' : '缺少 FFmpeg 或 MP3 编码器'}
        </span>
      </header>

      <fieldset className="voice-settings-fields" disabled={saving}>
        <section className="card">
          <div className="card-head">
            <div><h3 className="card-title">人设预设</h3><p className="card-sub">选中即填入配方，可直接试听。</p></div>
            <label className="voice-check"><input type="checkbox" checked={form.enabled} onChange={(event) => patchForm({ enabled: event.target.checked })} />启用消息朗读</label>
          </div>
          <div className="voice-presets" role="group" aria-label="音色预设">
            {config.presets.map((preset, index) => (
              <button type="button" key={preset.id} className="voice-preset" aria-pressed={matchesPreset(google, preset)}
                onClick={() => patchGoogle(presetPatch(preset))}>
                <span className="voice-preset-tag"><span className="tabular">{String(index + 1).padStart(2, '0')}</span> {preset.isDefault && <span>默认</span>}</span>
                <strong>{preset.label}</strong>
                <span className="voice-preset-model">{preset.voice}</span>
                <span className="voice-preset-desc">{preset.description}</span>
              </button>
            ))}
          </div>
          <details className="voice-custom">
            <summary><ChevronRight size={15} />微调声音</summary>
            <div className="voice-fields">
              <label className="field"><span className="field-label">模型</span>
                <select className="input" value={google.model} onChange={(event) => patchGoogle({ model: event.target.value as VoicePatch['model'] })}>
                  <option value="gemini-3.8-flash-tts">Gemini 3.8 Flash TTS</option>
                  <option value="gemini-3.8-flash-lite-tts">Gemini 3.8 Flash-Lite TTS</option>
                </select>
              </label>
              <label className="field"><span className="field-label">音色</span>
                <input className="input" value={google.voice ?? ''} maxLength={128} required list="gemini-tts-voices" onChange={(event) => patchGoogle({ voice: event.target.value })} />
                <datalist id="gemini-tts-voices">{voices.map(({ name, displayName }) => <option key={name} value={name} label={displayName} />)}</datalist>
              </label>
              <label className="field"><span className="field-label">语言代码</span>
                <input className="input" value={google.languageCode ?? ''} placeholder="自动识别" maxLength={35} onChange={(event) => patchGoogle({ languageCode: event.target.value || null })} />
              </label>
              <label className="field"><span className="field-label">Seed <span className="subtle">· 可选</span></span>
                <input className="input" type="number" min={-2147483648} max={2147483647} value={google.seed ?? ''} placeholder="随机" onChange={(event) => patchGoogle({ seed: event.target.value ? event.target.valueAsNumber : null })} />
              </label>
            </div>
            <label className="field"><span className="field-label">说话风格</span>
              <textarea className="textarea voice-textarea" rows={2} value={google.style ?? ''} maxLength={1000} placeholder="描述语气、说话节奏或情绪"
                onChange={(event) => patchGoogle({ style: event.target.value || null })} />
            </label>
          </details>
        </section>

        <section className="card">
          <h3 className="card-title">连接与试听</h3>
          <div className="voice-key-row">
            <label className="field"><span className="field-label">Gemini API Key</span>
              <input className="input" type="password" autoComplete="new-password" spellCheck={false} value={google.apiKey ?? ''}
                placeholder={google.clearApiKey ? '保存后清除' : config.google.apiKeyMasked ?? '输入 API Key'} maxLength={1024}
                onChange={(event) => patchGoogle({ apiKey: event.target.value, clearApiKey: undefined })} />
            </label>
            {config.google.hasApiKey && <button type="button" className="btn sm ghost" onClick={() =>
              patchGoogle({ apiKey: '', clearApiKey: google.clearApiKey ? undefined : true })}>
              {google.clearApiKey ? '撤销清除' : '清除 Key'}
            </button>}
          </div>
          {config.google.hasApiKey && !google.clearApiKey && <p className="field-hint">留空会保留已保存的 Key。</p>}
          <div className="row-gap">
            <button type="button" className="btn primary sm" disabled={testing || !hasKey || !sample.trim()} onClick={() => void test()}>
              {testing ? <Loader2 size={15} className="spin" /> : <Volume2 size={15} />}
              {testing ? '正在合成…' : '测试合成并试听'}
            </button>
            <span className="field-hint">{!hasKey ? '填写 API Key 后可试听。' : '使用当前表单，不会保存设置。'}</span>
          </div>
          <details className="voice-custom voice-sample-text">
            <summary><ChevronRight size={15} />编辑试读文字</summary>
            <label className="field"><span className="field-label">试读文字</span>
              <textarea className="textarea voice-textarea" rows={3} value={sample} maxLength={4000} onChange={(event) => setSample(event.target.value)} />
            </label>
          </details>
          {trialError && <p className="voice-test-error" role="alert">{trialError}</p>}
          {trial && <Audition result={trial.result} intent={trial.intent} />}
        </section>

        <details className="card voice-advanced">
          <summary><ChevronRight size={15} />端点、代理与限额</summary>
          <div className="voice-fields">
            <label className="field"><span className="field-label">端点</span>
              <select className="input" value={google.endpointMode} onChange={(event) => patchGoogle({ endpointMode: event.target.value as VoicePatch['endpointMode'] })}>
                <option value="gemini-api">Gemini API · v1beta</option>
                <option value="vertex-ai">Vertex AI</option>
              </select>
            </label>
            <label className="field"><span className="field-label">自定义端点</span>
              <input className="input" value={google.baseUrl ?? ''} placeholder="留空使用默认端点" maxLength={2048}
                onChange={(event) => patchGoogle({ baseUrl: event.target.value || null })} />
            </label>
            <label className="field"><span className="field-label">HTTPS 代理</span>
              <input className="input" value={google.proxyUrl ?? ''} placeholder="http://127.0.0.1:7890" maxLength={2048} autoComplete="off"
                onChange={(event) => patchGoogle({ proxyUrl: event.target.value || null })} />
            </label>
            <label className="field"><span className="field-label">FFmpeg 路径</span>
              <input className="input" value={form.ffmpegPath ?? ''} placeholder="使用系统 ffmpeg" onChange={(event) => patchForm({ ffmpegPath: event.target.value || null })} />
            </label>
          </div>
          <div className="row-gap">
            <button type="button" className="btn sm" disabled={listingVoices || !config.google.hasApiKey} onClick={() => void listVoices()}>
              {listingVoices ? '正在查询…' : '查询音色目录'}
            </button>
            <span className="field-hint" aria-live="polite">{voiceStatus || '使用已保存的端点和 Key；语言代码留空查询全部。'}</span>
          </div>
          <label className="voice-check"><input type="checkbox" checked={google.fallbackToLiteOn429}
            onChange={(event) => patchGoogle({ fallbackToLiteOn429: event.target.checked })} />Flash 达到配额时切换到 Flash-Lite</label>
          <div className="voice-fields">
            <label className="field"><span className="field-label">默认会话模式</span>
              <select className="input" value={form.defaultMode} onChange={(event) => patchForm({ defaultMode: event.target.value as TtsConfigUpdateDto['defaultMode'] })}>
                <option value="auto">按需</option><option value="off">关闭自动朗读</option><option value="always">始终朗读</option>
              </select>
            </label>
            {([
              ['maxCharsPerTurn', '单次最多字数', 4000],
              ['segmentTargetChars', '每段最多字数', 450],
              ['maxConcurrentJobs', '合成并发数', 8],
              ['maxCliGeneratesPerTurn', '每轮 CLI 生成上限', 20],
              ['maxCliSendsPerTurn', '每轮 CLI 发送上限', 20],
            ] as const).map(([key, label, max]) => (
              <label className="field" key={key}><span className="field-label">{label}</span>
                <input className="input" type="number" min={1} max={max} required value={form[key] ?? ''} onChange={(event) => patchForm({ [key]: event.target.valueAsNumber })} />
              </label>
            ))}
          </div>
          <label className="voice-check"><input type="checkbox" checked={form.autoReplyInboundVoice}
            onChange={(event) => patchForm({ autoReplyInboundVoice: event.target.checked })} />收到 IM 语音时优先用语音回复</label>
          <p className="field-hint">默认模式、CLI 限额和 IM 回复方式将在接通对应功能后生效；不影响当前手动朗读。</p>
        </details>
      </fieldset>

      <footer className={`voice-settings-actions${dirty ? ' dirty' : ''}`}>
        <span className="field-hint" role="status">{dirty ? '有未保存的更改' : '没有未保存的更改'}</span>
        <button type="submit" className="btn primary" disabled={!dirty || saving || testing}>
          {saving && <Loader2 size={15} className="spin" />}{saving ? '正在保存…' : '保存语音设置'}
        </button>
      </footer>
    </form>
  );
}
