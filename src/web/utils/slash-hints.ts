// Pure slash-command hint catalog & matcher aligned with src/shared/slash.ts (Node-testable).

import { KNOWN_SLASH_COMMANDS, type KnownSlashCommand } from '../../shared/slash';

export interface SlashCommandHint {
  name: KnownSlashCommand;
  usage: string;
  description: string;
  /** True for commands commonly used in WebUI composer */
  webPrimary: boolean;
}

const SLASH_HINTS: readonly SlashCommandHint[] = [
  { name: 'clear', usage: '/clear', description: '清空当前会话上下文并重新开始', webPrimary: true },
  { name: 'stop', usage: '/stop', description: '立即中断正在执行的轮次', webPrimary: true },
  { name: 'model', usage: '/model <模型名>', description: '查看或切换当前模型', webPrimary: true },
  { name: 'effort', usage: '/effort <low|medium|high|xhigh>', description: '调整推理强度', webPrimary: true },
  { name: 'new', usage: '/new [标题]', description: '新建一个独立会话', webPrimary: true },
  { name: 'status', usage: '/status', description: '查看当前会话与 Runner 状态', webPrimary: true },
  { name: 'help', usage: '/help', description: '查看所有可用命令', webPrimary: true },
  { name: 'sessions', usage: '/sessions', description: '列出最近会话', webPrimary: false },
  { name: 'bind', usage: '/bind <sessionId>', description: '绑定 IM 渠道到指定会话', webPrimary: false },
  { name: 'unbind', usage: '/unbind', description: '解除当前 IM 渠道绑定', webPrimary: false },
  { name: 'mention', usage: '/mention <on|off>', description: '开关群聊 @提及 触发要求', webPrimary: false },
];

const UNIX_PATH_PREFIXES = new Set([
  'tmp',
  'var',
  'etc',
  'usr',
  'opt',
  'home',
  'users',
  'root',
  'dev',
  'proc',
  'sys',
  'mnt',
  'media',
  'srv',
  'run',
  'lib',
  'bin',
  'sbin',
  'app',
  'workspace',
]);

/**
 * Return matching slash-command hints ONLY when the user is typing a slash command at the start
 * of the composer without a second `/` (so Unix paths like `/tmp/foo` or `/home/desktop` never pop up).
 */
export function matchSlashHints(input: string): SlashCommandHint[] {
  if (!input.startsWith('/')) return [];
  // Do not pop hints once a space or newline or second slash appears (user is typing args or a file path)
  if (/[\s\n]/.test(input)) return [];
  const token = input.slice(1);
  if (token.includes('/')) return [];

  const lower = token.toLowerCase();
  if (lower && UNIX_PATH_PREFIXES.has(lower)) return [];

  if (!lower) {
    return SLASH_HINTS.filter((h) => h.webPrimary);
  }

  return SLASH_HINTS.filter(
    (h) =>
      KNOWN_SLASH_COMMANDS.includes(h.name) &&
      (h.name.startsWith(lower) || h.description.toLowerCase().includes(lower)),
  );
}
