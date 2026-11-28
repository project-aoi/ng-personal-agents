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
  { name: 'model', usage: '/model [runner] <模型名>', description: '查看或切换当前引擎/模型', webPrimary: true },
  { name: 'effort', usage: '/effort <low|medium|high|xhigh|default>', description: '调整推理强度', webPrimary: true },
  {
    name: 'agents',
    usage: '/agents [show|add <规则>|clear]',
    description: '查看或更新跨 Agent 随身记忆与全局规则 (AGENTS.md)',
    webPrimary: true,
  },
  { name: 'new', usage: '/new [标题]', description: '新建并切换到一个独立会话', webPrimary: true },
  { name: 'voice', usage: '/voice [status|off|auto|always|voice <音色>|preset <ID>]', description: '查看或更改会话语音模式与音色', webPrimary: true },
  { name: 'status', usage: '/status', description: '查看当前会话与 Runner 状态', webPrimary: true },
  { name: 'help', usage: '/help', description: '查看所有可用命令', webPrimary: true },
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

/**
 * True when the user has already typed a complete known slash command (e.g. `/help`, `/model`)
 * rather than a partial prefix (e.g. `/` or `/mo`), so Enter executes instead of autocompleting.
 */
export function isExactSlashCommandInput(
  input: string,
  hints: readonly SlashCommandHint[],
): boolean {
  const trimmed = input.trim().toLowerCase();
  if (!trimmed.startsWith('/')) return false;
  const cmd = trimmed.slice(1);
  if (!cmd) return false;
  return hints.some((h) => h.name === cmd);
}
