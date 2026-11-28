import type {
  BackendVariant,
  ChannelId,
  LinkedChannelSummary,
  RunnerId,
  RunnerInfoDto,
  RunnerModelDto,
  SessionDto,
} from '../../shared/protocol.js';
import {
  parseSlashCommand,
  stripLeadingMentions,
  type ParsedSlashCommand,
} from '../../shared/slash.js';
import {
  appendAgentsMdRule,
  EMPTY_AGENTS_MD_HEADER,
} from '../agents-md/manager.js';
import { executeVoiceCommand } from '../tts/voice-settings.js';
import type { CardActionResponse, IMHostServices } from './types.js';
import {
  buildModelConfigCard,
  MODEL_CARD_ACTION,
  MODEL_CARD_DEFAULT_VALUE,
  type ModelCardField,
} from './adapters/feishu-cards.js';

export interface CommandReply {
  text: string;
  card?: Record<string, unknown>;
}

export interface CommandExecutionContext {
  channel: ChannelId;
  chatId: string;
  chatType: 'dm' | 'group';
  chatName?: string;
  bindingKey: string;
  binding: (LinkedChannelSummary & { sessionId: string }) | null;
  session: SessionDto | null;
  supportsCards: boolean;
}

const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const VALID_VARIANTS = new Set<BackendVariant>(['standard', 'max']);
const RESET_TOKENS = new Set([
  'default',
  'defaults',
  'inherit',
  'none',
  'null',
  'off',
  'clear',
  'reset',
  '-',
  '默认',
  '清除',
]);

/**
 * Strip leading mentions including Feishu display names that contain spaces
 * (e.g. `@Happy Claw /status`), then run the shared `parseSlashCommand`.
 */
export function stripNamedMentions(
  rawText: string,
  mentionNames: string[] = [],
): string {
  let out = rawText.trim();
  const tokens = mentionNames
    .map((n) => `@${n.trim()}`)
    .filter((t) => t.length > 1)
    .sort((a, b) => b.length - a.length);

  for (let guard = 0; guard < 8; guard += 1) {
    const before = out;
    for (const token of tokens) {
      if (out.startsWith(token)) {
        out = out.slice(token.length).trimStart();
        break;
      }
    }
    if (out !== before) continue;
    const stripped = stripLeadingMentions(out);
    if (stripped === out) break;
    out = stripped;
  }
  return out.trim();
}

export function parseImSlashCommand(
  rawText: string,
  mentionNames: string[] = [],
): ParsedSlashCommand | null {
  const cleaned = stripNamedMentions(rawText, mentionNames);
  return parseSlashCommand(cleaned);
}

export function formatHelpText(): string {
  return [
    'Available commands:',
    '  /help (/h)                 Show this command list',
    '  /stop                      Interrupt the active turn',
    '  /status                    Show current session status',
    '  /where                     Show channel binding & workspace info',
    '  /new [title]               Create and bind a new session',
    '  /clear                     Reset native runner context for this session',
    '  /model [args]              Inspect or switch runner / model / effort / variant',
    '  /effort <level|default>    Switch reasoning effort',
    '  /sessions (/list, /ls)     List sessions',
    '  /bind <id-or-title>        Bind this chat to an existing session',
    '  /unbind                    Unbind this chat from its current session',
    '  /mention [on|off]          Toggle group @mention requirement',
    '  /voice [status|off|auto|always|voice <name>|preset <id>]  Set voice mode or voice',
    '  /agents [show|add|clear]   View or update cross-agent memory & rules (AGENTS.md)',
    '  /pair <code>               Pair an unauthorized chat using an owner code',
  ].join('\n');
}

function tokenizeArgs(raw: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (const ch of raw.trim()) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) tokens.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function findRunner(
  runners: RunnerInfoDto[],
  spec: string,
): RunnerInfoDto | undefined {
  const norm = spec.trim().toLowerCase();
  return (
    runners.find((r) => r.id.toLowerCase() === norm) ??
    runners.find((r) => r.label.trim().toLowerCase() === norm)
  );
}

function matchModelsInRunner(
  runner: RunnerInfoDto,
  spec: string,
): RunnerModelDto[] {
  const norm = spec.trim().toLowerCase();
  const exact = runner.models.filter((m) => m.id.toLowerCase() === norm);
  if (exact.length > 0) return exact;
  const byLabel = runner.models.filter(
    (m) => m.label.trim().toLowerCase() === norm,
  );
  if (byLabel.length > 0) return byLabel;
  const prefix = runner.models.filter((m) => m.id.toLowerCase().startsWith(norm));
  if (prefix.length > 0) return prefix;
  return runner.models.filter(
    (m) =>
      m.id.toLowerCase().includes(norm) || m.label.toLowerCase().includes(norm),
  );
}

function buildFeishuModelCardForSession(
  session: SessionDto,
  bindingKey: string,
  runners: RunnerInfoDto[],
  note?: string,
): Record<string, unknown> {
  const currentRunner = runners.find((r) => r.id === session.runner);
  const currentModel = currentRunner?.models.find((m) => m.id === session.model);
  const efforts =
    currentModel?.supportedEfforts?.length
      ? currentModel.supportedEfforts
      : currentRunner?.capabilities.supportedEfforts ?? [];
  const variants = currentModel?.backendVariants ?? [];

  const fields: ModelCardField[] = [
    {
      field: 'runner',
      label: 'Runner',
      placeholder: 'Select runner',
      selected: session.runner,
      options: runners.map((r) => ({
        value: r.id,
        label: r.health.available ? `${r.label} (${r.id})` : `${r.label} (${r.id}) ⚠️`,
      })),
    },
  ];

  if (currentRunner) {
    fields.push({
      field: 'model',
      label: 'Model',
      placeholder: 'Default model',
      selected: session.model ?? MODEL_CARD_DEFAULT_VALUE,
      options: [
        { value: MODEL_CARD_DEFAULT_VALUE, label: 'Default (Runner default)' },
        ...currentRunner.models.map((m) => ({
          value: m.id,
          label: m.label !== m.id ? `${m.label} (${m.id})` : m.id,
        })),
      ],
    });
  }

  if (efforts.length > 0) {
    fields.push({
      field: 'effort',
      label: 'Reasoning Effort',
      placeholder: 'Default effort',
      selected: session.effort ?? MODEL_CARD_DEFAULT_VALUE,
      options: [
        { value: MODEL_CARD_DEFAULT_VALUE, label: 'Default' },
        ...efforts.map((e) => ({ value: e, label: e })),
      ],
    });
  }

  if (variants.length > 0) {
    fields.push({
      field: 'variant',
      label: 'Backend Variant',
      placeholder: 'Default variant',
      selected: session.backendVariant ?? MODEL_CARD_DEFAULT_VALUE,
      options: [
        { value: MODEL_CARD_DEFAULT_VALUE, label: 'Default' },
        ...variants.map((v) => ({ value: v.id, label: v.label || v.id })),
      ],
    });
  }

  const summaryLines = [
    `Runner: \`${session.runner}\`${currentRunner && !currentRunner.health.available ? ' ⚠️ unavailable' : ''}`,
    `Model: \`${session.model ?? 'default'}\``,
    `Effort: \`${session.effort ?? 'default'}\``,
  ];
  if (session.backendVariant) {
    summaryLines.push(`Variant: \`${session.backendVariant}\``);
  }

  return buildModelConfigCard({
    locationLine: session.title,
    summaryLines,
    fields,
    sessionId: session.id,
    bindingKey,
    note,
    warning:
      currentRunner && !currentRunner.health.available
        ? `Runner "${currentRunner.id}" is currently unavailable: ${currentRunner.health.error ?? 'not detected'}`
        : undefined,
  });
}

function formatModelStatusText(
  session: SessionDto,
  runners: RunnerInfoDto[],
): string {
  const currentRunner = runners.find((r) => r.id === session.runner);
  const lines = [
    `⚙️ Model Config — ${session.title}`,
    `Runner: ${session.runner}${currentRunner && !currentRunner.health.available ? ' (unavailable)' : ''}`,
    `Model: ${session.model ?? 'default'}`,
    `Effort: ${session.effort ?? 'default'}`,
  ];
  if (session.backendVariant) {
    lines.push(`Variant: ${session.backendVariant}`);
  }
  lines.push(
    '',
    `Runners: ${runners.map((r) => (r.health.available ? r.id : `${r.id}⚠️`)).join(' / ')}`,
  );
  if (currentRunner && currentRunner.models.length > 0) {
    const shown = currentRunner.models.slice(0, 8).map((m) => m.id);
    lines.push(
      `Models (${currentRunner.id}): ${shown.join(' / ')}${currentRunner.models.length > 8 ? ` … (${currentRunner.models.length} total)` : ''}`,
    );
  }
  lines.push(
    '',
    'Usage: /model list [runner] | /model <runner> [model] | /model <model> | /model effort:<lvl> | /model reset',
  );
  return lines.join('\n');
}

async function handleModelCommand(
  rawArgs: string,
  ctx: CommandExecutionContext,
  host: IMHostServices,
): Promise<CommandReply> {
  if (!ctx.session) {
    return { text: 'No session is currently bound to this chat. Send a message or /new first.' };
  }
  const runners = await host.listRunners();
  const tokens = tokenizeArgs(rawArgs);

  if (tokens.length === 0) {
    const text = formatModelStatusText(ctx.session, runners);
    const card = ctx.supportsCards
      ? buildFeishuModelCardForSession(ctx.session, ctx.bindingKey, runners)
      : undefined;
    return { text, card };
  }

  const head = (tokens[0] ?? '').toLowerCase();
  if (head === 'list' || head === 'ls') {
    const filter = tokens[1];
    if (filter) {
      const r = findRunner(runners, filter);
      if (!r) {
        return {
          text: `Unknown runner "${filter}". Available: ${runners.map((x) => x.id).join(' / ')}`,
        };
      }
      const lines = [
        `${r.label} (${r.id})${r.health.available ? '' : ' ⚠️ unavailable'}`,
        ...r.models.map((m) => `  · ${m.id}${m.label !== m.id ? ` (${m.label})` : ''}`),
      ];
      return { text: lines.join('\n') };
    }
    const lines = runners.map((r) => {
      const sample = r.models.slice(0, 6).map((m) => m.id).join(' / ') || '(empty)';
      return `${r.id === ctx.session!.runner ? '▶' : '·'} ${r.id}${r.health.available ? '' : '⚠️'}: ${sample}`;
    });
    return { text: lines.join('\n') };
  }

  if (tokens.length === 1 && RESET_TOKENS.has(head)) {
    const updated = host.updateSession(ctx.session.id, {
      model: null,
      modelProvider: null,
      effort: null,
      backendVariant: null,
    });
    const text = '✅ Reset model / effort / variant to runner defaults.';
    return {
      text,
      card:
        ctx.supportsCards && updated
          ? buildFeishuModelCardForSession(updated, ctx.bindingKey, runners, text)
          : undefined,
    };
  }

  let nextRunner: RunnerId = ctx.session.runner;
  let runnerExplicit = false;
  let nextModel: string | null | undefined = undefined;
  let nextModelProvider: string | null | undefined = undefined;
  let nextEffort: string | null | undefined = undefined;
  let nextVariant: BackendVariant | null | undefined = undefined;
  const positional: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const kv = tok.match(/^([a-zA-Z_]+)[=:](.+)$/);
    if (kv) {
      const k = kv[1]!.toLowerCase();
      const v = kv[2]!.trim();
      if (k === 'runner' || k === 'engine') {
        const matched = findRunner(runners, v);
        if (!matched) return { text: `Unknown runner "${v}".` };
        nextRunner = matched.id;
        runnerExplicit = true;
        continue;
      }
      if (k === 'effort' || k === 'thinking') {
        if (RESET_TOKENS.has(v.toLowerCase())) nextEffort = null;
        else if (VALID_EFFORTS.has(v.toLowerCase())) nextEffort = v.toLowerCase();
        else return { text: `Invalid effort "${v}". Valid: ${[...VALID_EFFORTS].join(' / ')}` };
        continue;
      }
      if (k === 'variant' || k === 'backend') {
        if (RESET_TOKENS.has(v.toLowerCase())) nextVariant = null;
        else if (VALID_VARIANTS.has(v.toLowerCase() as BackendVariant)) {
          nextVariant = v.toLowerCase() as BackendVariant;
        } else {
          return { text: `Invalid variant "${v}". Valid: standard / max` };
        }
        continue;
      }
      if (k === 'model' || k === 'm') {
        nextModel = RESET_TOKENS.has(v.toLowerCase()) ? null : v;
        continue;
      }
    }
    positional.push(tok);
  }

  if (positional.length > 0 && nextModel === undefined) {
    const maybeRunner = findRunner(runners, positional[0]!);
    if (maybeRunner && !runnerExplicit) {
      nextRunner = maybeRunner.id;
      runnerExplicit = true;
      if (positional.length > 1) {
        const rest = positional.slice(1).join(' ');
        nextModel = RESET_TOKENS.has(rest.toLowerCase()) ? null : rest;
      } else if (nextRunner !== ctx.session.runner) {
        nextModel = null;
        nextModelProvider = null;
      }
    } else {
      const spec = positional.join(' ');
      if (RESET_TOKENS.has(spec.toLowerCase())) {
        nextModel = null;
      } else {
        // Infer runner if not explicitly given
        const currentRunnerObj = runners.find((r) => r.id === nextRunner);
        const inCurrent = currentRunnerObj
          ? matchModelsInRunner(currentRunnerObj, spec)
          : [];
        if (inCurrent.length === 1) {
          nextModel = inCurrent[0]!.id;
          nextModelProvider = inCurrent[0]!.modelProvider ?? null;
        } else if (inCurrent.length > 1) {
          return {
            text: `Ambiguous model "${spec}": ${inCurrent.map((m) => m.id).join(' / ')}`,
          };
        } else if (!runnerExplicit) {
          const owners = runners.filter((r) => matchModelsInRunner(r, spec).length > 0);
          if (owners.length === 1) {
            nextRunner = owners[0]!.id;
            const m = matchModelsInRunner(owners[0]!, spec);
            if (m.length === 1) {
              nextModel = m[0]!.id;
              nextModelProvider = m[0]!.modelProvider ?? null;
            } else {
              nextModel = spec;
            }
          } else {
            nextModel = spec;
          }
        } else {
          nextModel = spec;
        }
      }
    }
  } else if (typeof nextModel === 'string') {
    const runnerObj = runners.find((r) => r.id === nextRunner);
    const matches = runnerObj ? matchModelsInRunner(runnerObj, nextModel) : [];
    if (matches.length === 1) {
      nextModel = matches[0]!.id;
      nextModelProvider = matches[0]!.modelProvider ?? null;
    }
  }

  const patch: Parameters<IMHostServices['updateSession']>[1] = {};
  if (nextRunner !== ctx.session.runner) {
    patch.runner = nextRunner;
    if (nextModel === undefined) {
      patch.model = null;
      patch.modelProvider = null;
    }
    if (nextVariant === undefined) patch.backendVariant = null;
  }
  if (nextModel !== undefined) {
    patch.model = nextModel;
    patch.modelProvider = nextModel === null ? null : (nextModelProvider ?? null);
  }
  if (nextEffort !== undefined) patch.effort = nextEffort;
  if (nextVariant !== undefined) patch.backendVariant = nextVariant;

  const updated = host.updateSession(ctx.session.id, patch);
  if (!updated) return { text: 'Failed to update session configuration.' };

  const text = `✅ Updated: runner=${updated.runner}, model=${updated.model ?? 'default'}, effort=${updated.effort ?? 'default'}${updated.backendVariant ? `, variant=${updated.backendVariant}` : ''}`;
  return {
    text,
    card: ctx.supportsCards
      ? buildFeishuModelCardForSession(updated, ctx.bindingKey, runners, text)
      : undefined,
  };
}

/**
 * Execute a parsed slash command in an IM context.
 */
export async function executeImCommand(
  cmd: ParsedSlashCommand,
  ctx: CommandExecutionContext,
  host: IMHostServices,
): Promise<CommandReply> {
  switch (cmd.name) {
    case 'help':
    case 'h':
      return { text: formatHelpText() };

    case 'pair':
      return { text: '✅ This chat is already paired and authorized.' };

    case 'voice': {
      const session = ctx.session;
      if (!session) return { text: '此频道尚未绑定会话。请先发送一条消息或使用 /bind。' };
      return { text: executeVoiceCommand(cmd.args, session, (patch) => host.updateSession(session.id, patch), host.getVoiceSettings?.()) };
    }

    case 'stop': {
      if (!ctx.session) return { text: 'No session bound to this chat.' };
      const stopped = await host.interruptSession(ctx.session.id);
      return {
        text: stopped ? '⏹ Stopped current execution.' : 'No active run in this session.',
      };
    }

    case 'status': {
      if (!ctx.session) {
        return { text: 'No session bound yet. Send any message to start one.' };
      }
      const s = ctx.session;
      return {
        text: [
          `📊 Session Status — ${s.title}`,
          `ID: ${s.id}`,
          `State: ${s.isRunning ? '🔄 Running' : 'Idle'}`,
          `Runner: ${s.runner} | Model: ${s.model ?? 'default'} | Effort: ${s.effort ?? 'default'}`,
          `CWD: ${s.cwd}`,
          `Turns: ${s.turnCount}`,
        ].join('\n'),
      };
    }

    case 'where': {
      if (!ctx.binding || !ctx.session) {
        return { text: `Binding: ${ctx.bindingKey} (unbound)` };
      }
      return {
        text: [
          `📍 Binding: ${ctx.bindingKey}`,
          `Session: ${ctx.session.title} (${ctx.session.id})`,
          `CWD: ${ctx.session.cwd}`,
          `Mode: ${ctx.binding.conversationMode} | Mention required: ${ctx.binding.requireMention ? 'on' : 'off'} | Reply policy: ${ctx.binding.replyPolicy}`,
        ].join('\n'),
      };
    }

    case 'new': {
      const title =
        cmd.rawArgs ||
        (ctx.chatName ? `${ctx.chatName}` : `${ctx.channel}:${ctx.chatId}`);
      const created = host.createSession({
        title,
        cwd: ctx.session?.cwd ?? host.getDefaultCwd(),
        runner: ctx.session?.runner,
        model: ctx.session?.model,
        effort: ctx.session?.effort,
      });
      host.upsertBinding({
        bindingKey: ctx.bindingKey,
        channel: ctx.channel,
        chatId: ctx.chatId,
        chatType: ctx.chatType,
        chatName: ctx.chatName,
        sessionId: created.id,
        requireMention: ctx.binding?.requireMention ?? ctx.chatType === 'group',
        conversationMode: ctx.binding?.conversationMode ?? 'chat',
        replyPolicy: ctx.binding?.replyPolicy ?? 'origin',
        enabled: true,
      });
      return {
        text: `✨ Created and bound new session "${created.title}" (${created.id}).`,
      };
    }

    case 'clear': {
      if (!ctx.session) return { text: 'No session bound to this chat.' };
      const ok = await host.clearSessionContext(ctx.session.id);
      return {
        text: ok
          ? `🧹 Context cleared for "${ctx.session.title}".`
          : 'Failed to clear session context.',
      };
    }

    case 'sessions':
    case 'list':
    case 'ls': {
      const sessions = host.listSessions().filter((s) => !s.archived);
      if (sessions.length === 0) return { text: 'No sessions yet.' };
      const lines = ['📂 Sessions:'];
      for (const s of sessions.slice(0, 20)) {
        const current = ctx.session?.id === s.id ? ' ◀ current' : '';
        const running = s.isRunning ? ' 🔄' : '';
        lines.push(
          `  · [${s.id.slice(0, 10)}] ${s.title} (${s.runner}${s.model ? `/${s.model}` : ''})${running}${current}`,
        );
      }
      if (sessions.length > 20) {
        lines.push(`  … (${sessions.length} total)`);
      }
      return { text: lines.join('\n') };
    }

    case 'bind': {
      const spec = cmd.rawArgs.trim();
      if (!spec) return { text: 'Usage: /bind <session-id-or-title>' };
      const sessions = host.listSessions().filter((s) => !s.archived);
      const lower = spec.toLowerCase();
      const matched =
        sessions.find((s) => s.id === spec) ??
        sessions.find((s) => s.id.toLowerCase().startsWith(lower)) ??
        sessions.find((s) => s.title.trim().toLowerCase() === lower);
      if (!matched) {
        return { text: `Session "${spec}" not found. Run /sessions to see available IDs.` };
      }
      host.upsertBinding({
        bindingKey: ctx.bindingKey,
        channel: ctx.channel,
        chatId: ctx.chatId,
        chatType: ctx.chatType,
        chatName: ctx.chatName,
        sessionId: matched.id,
        requireMention: ctx.binding?.requireMention ?? ctx.chatType === 'group',
        conversationMode: ctx.binding?.conversationMode ?? 'chat',
        replyPolicy: ctx.binding?.replyPolicy ?? 'origin',
        enabled: true,
      });
      return {
        text: `🔗 Bound ${ctx.bindingKey} → "${matched.title}" (${matched.id}).`,
      };
    }

    case 'unbind': {
      const removed = host.deleteBinding(ctx.bindingKey);
      return {
        text: removed
          ? `🔓 Unbound ${ctx.bindingKey}. The next message will start a fresh session.`
          : 'This chat is not currently bound.',
      };
    }

    case 'mention': {
      if (!ctx.binding) {
        return { text: 'No binding exists yet for this chat. Send a message or /new first.' };
      }
      const arg = (cmd.args[0] ?? '').toLowerCase();
      if (!arg) {
        return {
          text: `Group @mention requirement is currently ${ctx.binding.requireMention ? 'ON' : 'OFF'}. Use /mention on|off to change.`,
        };
      }
      let nextVal: boolean;
      if (arg === 'on' || arg === 'true' || arg === '1') nextVal = true;
      else if (arg === 'off' || arg === 'false' || arg === '0') nextVal = false;
      else return { text: 'Usage: /mention on|off' };

      host.upsertBinding({
        bindingKey: ctx.binding.bindingKey,
        channel: ctx.binding.channel,
        chatId: ctx.binding.chatId,
        chatType: ctx.binding.chatType,
        chatName: ctx.binding.chatName,
        sessionId: ctx.binding.sessionId,
        requireMention: nextVal,
        conversationMode: ctx.binding.conversationMode,
        replyPolicy: ctx.binding.replyPolicy,
        enabled: ctx.binding.enabled,
      });
      return {
        text: `✅ Group @mention requirement set to ${nextVal ? 'ON' : 'OFF'}.`,
      };
    }

    case 'effort': {
      if (!ctx.session) return { text: 'No session bound to this chat.' };
      const arg = (cmd.args[0] ?? '').toLowerCase();
      if (!arg) {
        return {
          text: `Current effort: ${ctx.session.effort ?? 'default'}. Usage: /effort <${[...VALID_EFFORTS].join('|')}|default>`,
        };
      }
      let nextEffort: string | null;
      if (RESET_TOKENS.has(arg)) {
        nextEffort = null;
      } else if (VALID_EFFORTS.has(arg)) {
        nextEffort = arg;
      } else {
        return {
          text: `Invalid effort "${arg}". Valid: ${[...VALID_EFFORTS].join(' / ')} / default`,
        };
      }
      const updated = host.updateSession(ctx.session.id, { effort: nextEffort });
      return {
        text: updated
          ? `✅ Effort set to ${updated.effort ?? 'default'}.`
          : 'Failed to update effort.',
      };
    }

    case 'model':
      return handleModelCommand(cmd.rawArgs, ctx, host);

    case 'agents': {
      if (!host.getAgentsMd || !host.updateAgentsMd) {
        return { text: 'Global AGENTS.md service is not available.' };
      }
      const sub = cmd.args[0]?.toLowerCase();
      if (!sub || sub === 'show') {
        const doc = host.getAgentsMd();
        const preview = doc.content.trim() || '(empty)';
        return {
          text: `📄 Global AGENTS.md (${doc.path}):\n\n${preview}`,
        };
      }
      if (sub === 'add') {
        const rule = cmd.rawArgs.replace(/^add\s+/i, '').trim();
        if (!rule) {
          return { text: 'Usage: /agents add <memory note or persistent rule>' };
        }
        const current = host.getAgentsMd();
        const nextContent = appendAgentsMdRule(current.content, rule);
        const updated = host.updateAgentsMd(nextContent);
        return {
          text: `✅ Added rule to AGENTS.md (${updated.sizeBytes} bytes). All runners and future sessions will inherit it.`,
        };
      }
      if (sub === 'clear') {
        const updated = host.updateAgentsMd(EMPTY_AGENTS_MD_HEADER);
        return { text: `✅ Reset AGENTS.md (${updated.path}).` };
      }
      return {
        text: 'Usage:\n- `/agents` — View global AGENTS.md (carry-on memory & rules)\n- `/agents add <rule>` — Append a dated entry (auto-prefixed with `[YYYY-MM-DD]`)\n- `/agents clear` — Reset global AGENTS.md',
      };
    }
  }
}

// ─── Feishu Interactive `/model` Card Callback Handler ─────────

function readNonEmptyString(val: unknown): string | null {
  return typeof val === 'string' && val.trim() ? val.trim() : null;
}

function readCardSelectedValue(
  action: Record<string, unknown>,
  field: string,
): string | null {
  const direct =
    readNonEmptyString(action.option) ?? readNonEmptyString(action.input_value);
  if (direct) return direct;
  if (Array.isArray(action.options)) {
    for (const item of action.options) {
      const s = readNonEmptyString(item);
      if (s) return s;
    }
  }
  const formVal = action.form_value;
  if (formVal && typeof formVal === 'object' && !Array.isArray(formVal)) {
    const rec = formVal as Record<string, unknown>;
    return (
      readNonEmptyString(rec[`ngpa_model_${field}`]) ??
      readNonEmptyString(rec[field])
    );
  }
  return null;
}

/**
 * Stateless Feishu `/model` card callback handler.
 * Routing context (`sessionId`, `bindingKey`) is embedded directly in `action.value`
 * and re-validated on every click so historical cards survive daemon restarts.
 */
export async function handleFeishuModelCardCallback(
  payload: Record<string, unknown>,
  host: IMHostServices,
): Promise<CardActionResponse | null> {
  const action = payload.action;
  if (!action || typeof action !== 'object' || Array.isArray(action)) {
    return null;
  }
  const actionRec = action as Record<string, unknown>;
  const value = actionRec.value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const valRec = value as Record<string, unknown>;
  if (valRec.action !== MODEL_CARD_ACTION) return null;

  const field = readNonEmptyString(valRec.field);
  const sessionId = readNonEmptyString(valRec.sessionId);
  const bindingKey = readNonEmptyString(valRec.bindingKey) ?? '';
  if (!field || !sessionId) {
    return { toast: { type: 'error', content: '无效的模型配置卡片参数' } };
  }

  const session = host.getSession(sessionId);
  if (!session) {
    return { toast: { type: 'error', content: '对应会话不存在或已被删除' } };
  }

  const runners = await host.listRunners();
  const rawChoice = field === 'reset' ? null : readCardSelectedValue(actionRec, field);
  const patch: Parameters<IMHostServices['updateSession']>[1] = {};
  let toastText = '已更新配置';

  if (field === 'reset') {
    patch.model = null;
    patch.modelProvider = null;
    patch.effort = null;
    patch.backendVariant = null;
    toastText = '已重置为默认配置';
  } else if (field === 'runner') {
    const matched = rawChoice ? findRunner(runners, rawChoice) : undefined;
    if (!matched) {
      return { toast: { type: 'error', content: '未知的 Runner' } };
    }
    patch.runner = matched.id;
    patch.model = null;
    patch.modelProvider = null;
    patch.backendVariant = null;
    toastText = `Runner 已切换为 ${matched.id}`;
  } else if (field === 'model') {
    if (!rawChoice || rawChoice === MODEL_CARD_DEFAULT_VALUE) {
      patch.model = null;
      patch.modelProvider = null;
      toastText = 'Model 已重置为默认';
    } else {
      const currentRunner = runners.find((r) => r.id === session.runner);
      const modelInfo = currentRunner?.models.find((m) => m.id === rawChoice);
      patch.model = rawChoice;
      patch.modelProvider = modelInfo?.modelProvider ?? null;
      patch.backendVariant = null;
      toastText = `Model 已切换为 ${rawChoice}`;
    }
  } else if (field === 'effort') {
    if (!rawChoice || rawChoice === MODEL_CARD_DEFAULT_VALUE) {
      patch.effort = null;
      toastText = 'Effort 已重置为默认';
    } else if (VALID_EFFORTS.has(rawChoice.toLowerCase())) {
      patch.effort = rawChoice.toLowerCase();
      toastText = `Effort 已切换为 ${patch.effort}`;
    } else {
      return { toast: { type: 'error', content: `无效的 Effort: ${rawChoice}` } };
    }
  } else if (field === 'variant') {
    if (!rawChoice || rawChoice === MODEL_CARD_DEFAULT_VALUE) {
      patch.backendVariant = null;
      toastText = 'Variant 已重置为默认';
    } else if (VALID_VARIANTS.has(rawChoice.toLowerCase() as BackendVariant)) {
      patch.backendVariant = rawChoice.toLowerCase() as BackendVariant;
      toastText = `Variant 已切换为 ${patch.backendVariant}`;
    } else {
      return { toast: { type: 'error', content: `无效的 Variant: ${rawChoice}` } };
    }
  } else {
    return { toast: { type: 'warning', content: `未知字段: ${field}` } };
  }

  const updated = host.updateSession(sessionId, patch);
  if (!updated) {
    return { toast: { type: 'error', content: '保存配置失败' } };
  }

  const card = buildFeishuModelCardForSession(
    updated,
    bindingKey,
    runners,
    toastText,
  );
  return {
    toast: { type: 'success', content: toastText },
    card,
  };
}
