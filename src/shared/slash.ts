// Shared slash-command parser & path-collision guard.
// Prevents Unix paths like `/tmp/app.log check this` or `/home/desktop/...` from being misparsed as slash commands.

export const KNOWN_SLASH_COMMANDS = [
  'help',
  'h',
  'stop',
  'status',
  'where',
  'new',
  'clear',
  'model',
  'effort',
  'sessions',
  'list',
  'ls',
  'bind',
  'unbind',
  'mention',
  'pair',
  'agents',
  'voice',
] as const;

export type KnownSlashCommand = (typeof KNOWN_SLASH_COMMANDS)[number];

const KNOWN_SET = new Set<string>(KNOWN_SLASH_COMMANDS);

const UNIX_PATH_PREFIXES = new Set([
  'tmp',
  'var',
  'etc',
  'usr',
  'opt',
  'home',
  'Users',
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

export interface ParsedSlashCommand {
  name: KnownSlashCommand;
  rawArgs: string;
  args: string[];
}

/**
 * Strip leading `@Mention` tokens common in Feishu/QQ/Telegram group messages before checking `/command`.
 */
export function stripLeadingMentions(input: string): string {
  let s = input.trim();
  // Strip XML/bracket mentions like `<@!12345>` or `@_user_1` or `@BotName `
  while (/^(?:<@!?\w+>|@\S+)\s+/.test(s)) {
    s = s.replace(/^(?:<@!?\w+>|@\S+)\s+/, '').trimStart();
  }
  return s;
}

/**
 * Parse a known slash command while safely ignoring file paths (`/home/...`, `/tmp/a.log`, `/foo/bar`).
 */
export function parseSlashCommand(rawInput: string): ParsedSlashCommand | null {
  const trimmed = stripLeadingMentions(rawInput);
  if (!trimmed.startsWith('/')) return null;

  const firstSpaceIdx = trimmed.search(/\s/);
  const firstToken = firstSpaceIdx === -1 ? trimmed.slice(1) : trimmed.slice(1, firstSpaceIdx);
  if (!firstToken) return null;

  // Ignore multi-segment paths like `/tmp/foo.log` or `/bind/something`
  if (firstToken.includes('/')) return null;

  // Strip Telegram `@BotUsername` suffix: `/model@MyPersonalBot` -> `model`
  const atIdx = firstToken.indexOf('@');
  const rawCmd = (atIdx === -1 ? firstToken : firstToken.slice(0, atIdx)).toLowerCase();

  if (!rawCmd || UNIX_PATH_PREFIXES.has(rawCmd)) return null;
  if (!KNOWN_SET.has(rawCmd)) return null;

  const rawArgs = firstSpaceIdx === -1 ? '' : trimmed.slice(firstSpaceIdx + 1).trim();
  const args = rawArgs ? rawArgs.split(/\s+/).filter(Boolean) : [];

  return {
    name: rawCmd as KnownSlashCommand,
    rawArgs,
    args,
  };
}
