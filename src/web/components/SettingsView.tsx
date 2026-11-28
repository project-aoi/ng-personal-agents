// Settings sections share a single scroll surface.

import { AudioLines, Cpu, MessageSquare, PanelLeftOpen, SlidersHorizontal } from 'lucide-react';
import type {
  AllowlistEntryDto,
  ChannelStatusDto,
  PairingRequestDto,
  RunnerId,
  RunnerInfoDto,
  SessionDto,
  SystemPreferencesDto,
  TtsConfigDto,
  TtsConfigUpdateDto,
} from '../../shared/protocol';
import type { SystemPreferencesPatch } from '../api/client';
import type { WechatQrState } from '../state/reducer';
import type { ThemePreference } from '../utils/theme';
import { SettingsChannels } from './SettingsChannels';
import { SettingsRunners } from './SettingsRunners';
import { SettingsSystem } from './SettingsSystem';
import { SettingsVoice } from './SettingsVoice';

export type SettingsTabKey = 'runners' | 'channels' | 'system' | 'voice';

export interface SettingsViewProps {
  tab: SettingsTabKey;
  onTabChange: (tab: SettingsTabKey) => void;
  sidebarCollapsed: boolean;
  onExpandSidebar: () => void;
  runners: RunnerInfoDto[];
  channels: ChannelStatusDto[];
  sessions: SessionDto[];
  pairing: { pending: PairingRequestDto[]; allowlist: AllowlistEntryDto[] };
  outboxFailed: number;
  wechatQr: WechatQrState;
  preferences: SystemPreferencesDto | null;
  authRequired: boolean;
  themePref: ThemePreference;
  onThemeChange: (pref: ThemePreference) => void;
  onRefreshRunner: (id: RunnerId) => Promise<void>;
  onRefreshChannels: () => Promise<void>;
  onRefreshPairing: () => Promise<void>;
  onSetWechatQr: (qr: WechatQrState) => void;
  onSavePreferences: (patch: SystemPreferencesPatch) => Promise<SystemPreferencesDto>;
  onSaveTtsConfig: (patch: TtsConfigUpdateDto) => Promise<TtsConfigDto>;
  onOpenAgentsMd: () => void;
  onLogout: () => Promise<void>;
  onToast: (text: string, tone?: 'info' | 'ok' | 'warn' | 'err') => void;
}

export function SettingsView(props: SettingsViewProps) {
  const pendingPairingCount = props.pairing.pending.length;

  return (
    <div className="settings-view">
      <header className="settings-top">
        <div className="settings-top-row">
          <div className="row-gap">
            {props.sidebarCollapsed && (
              <button
                type="button"
                className="icon-btn sm desktop-only"
                onClick={props.onExpandSidebar}
                title="展开侧边栏"
              >
                <PanelLeftOpen size={16} />
              </button>
            )}
            <h1 style={{ fontSize: 'var(--fs-xl)', fontWeight: 650, letterSpacing: '-0.02em' }}>
              设置
            </h1>
          </div>
        </div>

        <nav className="settings-tabs" role="tablist" aria-label="设置分类">
          <button
            type="button"
            role="tab"
            aria-selected={props.tab === 'runners'}
            className={`settings-tab${props.tab === 'runners' ? ' active' : ''}`}
            onClick={() => props.onTabChange('runners')}
          >
            <Cpu size={14} />
            <span>Runners &amp; 模型</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={props.tab === 'channels'}
            className={`settings-tab${props.tab === 'channels' ? ' active' : ''}`}
            onClick={() => props.onTabChange('channels')}
          >
            <MessageSquare size={14} />
            <span>IM 渠道与路由</span>
            {pendingPairingCount > 0 && (
              <span className="badge warn tabular">{pendingPairingCount}</span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={props.tab === 'system'}
            className={`settings-tab${props.tab === 'system' ? ' active' : ''}`}
            onClick={() => props.onTabChange('system')}
          >
            <SlidersHorizontal size={14} />
            <span>系统与定时任务</span>
            {props.outboxFailed > 0 && (
              <span className="badge err tabular">{props.outboxFailed}</span>
            )}
          </button>
          <button type="button" role="tab" aria-selected={props.tab === 'voice'}
            className={`settings-tab${props.tab === 'voice' ? ' active' : ''}`} onClick={() => props.onTabChange('voice')}>
            <AudioLines size={14} />
            <span>语音合成</span>
          </button>
        </nav>
      </header>

      <div className="settings-body">
        <div className="settings-inner">
          {props.tab === 'runners' && (
            <SettingsRunners
              runners={props.runners}
              preferences={props.preferences}
              onRefreshRunner={props.onRefreshRunner}
              onSavePreferences={props.onSavePreferences}
              onOpenAgentsMd={props.onOpenAgentsMd}
              onToast={props.onToast}
            />
          )}

          {props.tab === 'channels' && (
            <SettingsChannels
              channels={props.channels}
              sessions={props.sessions}
              pairing={props.pairing}
              wechatQr={props.wechatQr}
              onSetWechatQr={props.onSetWechatQr}
              onRefreshChannels={props.onRefreshChannels}
              onRefreshPairing={props.onRefreshPairing}
              onToast={props.onToast}
            />
          )}

          {props.tab === 'voice' && <SettingsVoice onSave={props.onSaveTtsConfig} onToast={props.onToast} />}

          {props.tab === 'system' && (
            <SettingsSystem
              sessions={props.sessions}
              preferences={props.preferences}
              authRequired={props.authRequired}
              themePref={props.themePref}
              onThemeChange={props.onThemeChange}
              onSavePreferences={props.onSavePreferences}
              onLogout={props.onLogout}
              onToast={props.onToast}
            />
          )}
        </div>
      </div>
    </div>
  );
}
