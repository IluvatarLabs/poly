// Claude through one Agent SDK `query()` per process, which resumes the saved session or starts one. Input is
// streamed and stays open between turns, as a CLI session's does: each turn's prompt is a user message on it, and a
// note the user adds joins the running turn at its next step. Stop is the SDK's own interrupt, what Esc does, with
// what is queued cancelled. Work the CLI starts by itself while no turn runs is a turn of its own. Input closes, and
// the CLI exits by itself, only when the process is to end. Claude always starts as its CLI would in that folder.
import { randomUUID, type UUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import type {
  CanUseTool, EffortLevel, Options, PermissionMode, PermissionResult, PermissionUpdate, Query, SDKUserMessage, SlashCommand,
} from '@anthropic-ai/claude-agent-sdk';
import type { ApprovalChoice, ConversationHook, PlanUsage, SubagentRecord } from './contract.ts';
import { claudeRequestContext } from './context-state.ts';
import { askClaude, claudeWindow, cleanClaudeEnv, offered } from './providers.ts';
import { cannotShow, claudeAnswers, claudeQuestions, elicitationQuestions, type ElicitationParams } from './questions.ts';
import { isTimeoutError, withTccTimeoutHint } from './tcc-check.ts';
import { cutOutput, resultText } from './turn.ts';
import { claudeAllowsBypass, claudeStarting, claudeWantsBypass } from './final-machines/permissions.ts';
import { claudeMode } from './permission-modes.ts';
import { claudeRecords, claudeTranscript, withNarration } from './session-records.ts';
import { POLY_VERSION } from './version.ts';
import type { AgentCommand, ClaudeBlock, ClaudeMessage, ProviderEvent, Question, RemoteState, TaskInfo, TurnInput, WorkerCallbacks, WorkerConfig } from './worker-types.ts';

// The tools that change what Claude has scheduled.
const SCHEDULING = ['CronCreate', 'CronDelete', 'ScheduleWakeup'];

/** Poly as the Agent SDK's host app, `<name>/<version>` as the SDK asks: the name and version it gives Codex (`src/codex.ts`, `CLIENT_INFO`). */
const CLIENT_APP = `poly/${POLY_VERSION}`;

/**
 * A turn's choice as Claude Code's own permission mode (`permission-modes.ts` `claudeMode`): Manual `default`, Accept
 * edits `acceptEdits`, Plan `plan` (chosen over the rest, as plan mode is), Auto `auto`, Bypass permissions
 * `bypassPermissions` (`sdk.d.ts`, `Options.permissionMode`); with CLI settings there is none, so the CLI runs in its own.
 */
const permissionMode = (turn: Pick<TurnInput, 'mode' | 'approvalPolicy' | 'plan'>): PermissionMode | null => claudeMode(turn);

/** A speed as Claude Code's `fastMode` (`sdk.d.ts`, `Settings.fastMode`): `fast` on, any other off, none uses the user's own setting. */
const fastMode = (speed: string | null | undefined): boolean | null => (speed ? speed === 'fast' : null);

/** Claude launch options: user/project/local settings, Claude Code preset, permission mode, log read rule, and `allowDangerouslySkipPermissions` when bypass is enabled and requested (explicit Full access or CLI settings resolving to `bypassPermissions`). */
const bypassAllowed = (config: Pick<WorkerConfig, 'approvalPolicy'> & { workspace?: string | null }): boolean =>
  claudeWantsBypass(config.approvalPolicy, config.workspace ?? null);
export function launchOptions(config: Pick<WorkerConfig, 'mode' | 'approvalPolicy' | 'logPath' | 'parentLog' | 'plan'> & { workspace?: string | null }): Partial<Options> {
  const allowBypass = bypassAllowed(config);
  const rawMode = permissionMode(config);
  const mode = rawMode === 'bypassPermissions' && !allowBypass ? 'default' : rawMode;
  return {
    settingSources: ['user', 'project', 'local'],
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    ...(mode ? { permissionMode: mode } : {}),
    ...(allowBypass ? { allowDangerouslySkipPermissions: true } : {}),
    allowedTools: [`Read(/${config.logPath})`, ...(config.parentLog ? [`Read(/${config.parentLog})`] : [])],
  };
}

import { conversationHook, ORIGINAL_PROMPT } from './final-conversation/hooks.ts';
// Claude Code's own words when the user refuses a tool use: two sentences, then a third, or with what the user typed
// the line that leads into it. A skipped question is refused the same way.
const REFUSED = "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file).";
const refusal = (note?: string) => (note?.trim()
  ? `${REFUSED} To tell you how to proceed, the user said:\n${note}`
  : `${REFUSED} STOP what you are doing and wait for the user to tell you how to proceed.`);

// The settings files a lasting rule can name, by the short names Claude Code's program gives them.
const SETTINGS: Partial<Record<string, string>> = { userSettings: 'user', projectSettings: 'project', localSettings: 'local' };
// Claude's permission modes by the names the Claude app gives them.
const MODES: Partial<Record<string, string>> = { default: 'Manual', acceptEdits: 'Accept edits', plan: 'Plan', auto: 'Auto', bypassPermissions: 'Bypass permissions' };
const BEHAVIOURS = { allow: 'Allow', deny: 'Deny', ask: 'Ask before' } as const;
/** Whether a PreToolUse hook's answer asks the person, read as Claude Code reads it: one JSON object, else plain words. One begun but not whole counts as asking. */
function hookAsks(answer: string): boolean {
  if (!answer.trimStart().startsWith('{')) return false;
  try { return (JSON.parse(answer) as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision === 'ask'; } catch { return true; }
}

/**
 * What a suggestion Claude Code sent with a request grants, in its terms: a rule as its settings write one, `Tool(content)`.
 * Each rule and folder is in backticks, as Codex's own prompt marks a command prefix, so that the card shows it as code
 * (`final-tasks/cards.js` `approvalCard`); a list one of whose items holds a backtick itself is left plain. For what
 * Claude Code's own prompt has no words for (`claudeLasting`).
 */
function grants(update: PermissionUpdate): string {
  const listed = (items: string[]) => (items.some(item => item.includes('`')) ? items : items.map(item => `\`${item}\``)).join(', ');
  const rules = (list: { toolName: string; ruleContent?: string }[]) => listed(list.map(rule => (rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : rule.toolName)));
  switch (update.type) {
    case 'addRules':
    case 'replaceRules': return `${BEHAVIOURS[update.behavior]} ${rules(update.rules)}`;
    case 'removeRules': return `Remove the rule ${rules(update.rules)}`;
    case 'setMode': return MODES[update.mode] ?? update.mode;
    case 'addDirectories': return `Allow access to ${listed(update.directories)}`;
    case 'removeDirectories': return `Remove access to ${listed(update.directories)}`;
  }
}
const polyWords = (update: PermissionUpdate) => {
  const grant = grants(update);
  return update.destination === 'session' ? `${grant} for this chat` : `Always ${grant.charAt(0).toLowerCase()}${grant.slice(1)} in ${SETTINGS[update.destination]} settings`;
};

// A name or folder as code, as Claude Code's prompt sets it in bold; left plain where it holds a backtick itself.
const code = (text: string) => (text.includes('`') ? text : `\`${text}\``);
// Names as Claude Code's prompts list them: "a", "a and b", "a, b, and c".
const list = (items: string[]) => {
  const shown = [...new Set(items)].map(code);
  return shown.length < 3 ? shown.join(' and ') : `${shown.slice(0, -1).join(', ')}, and ${shown.at(-1)}`;
};
// A command rule as Claude Code's prompt names it: its prefix without `:*` or ` *`.
const prefix = (content: string) => (content.endsWith(':*') || content.endsWith(' *') ? content.slice(0, -2) : content);
// A Read rule's path as Claude Code's prompt names it: without `/**`, a leading `./`, or the first slash of `//`.
const readPath = (content: string) => content.replace(/\/\*\*$/, '').replace(/^\.\//, '').replace(/^\/\//, '/');
type RulesUpdate = Extract<PermissionUpdate, { type: 'addRules' }>;
const allows = (update: PermissionUpdate): update is RulesUpdate => update.type === 'addRules' && update.behavior === 'allow' && update.rules.length > 0;
// The two places Claude Code's prompts grant in: the session, and the project's own settings file that is not shared.
const near = (update: PermissionUpdate) => update.destination === 'session' || update.destination === 'localSettings';
const oneRule = (update: PermissionUpdate, toolName: string) => (allows(update) && update.rules.length === 1 && update.rules[0].toolName === toolName ? update.rules[0] : null);

/** A lasting choice on a Claude request: its words, and the suggestions it returns when taken. */
export interface ClaudeLasting { label: string; updates: PermissionUpdate[] }

/**
 * The "don't ask again" choice Claude Code's own prompt offers with a request, in its words (Claude Code 2.1.318, the
 * one this Agent SDK bundles: its prompts' consent rows). One choice returns every suggestion Claude Code sent, as the SDK
 * asks of a host's "always allow" (`sdk.d.ts:231-239`) and as Claude Code's own row applies all it shows; a skill's are
 * one choice each, as Claude Code's prompt offers the skill and its `name:*` family apart. A part Claude Code's prompt has
 * no words for keeps Poly's (`polyWords`), so the choice names all it grants. A suggestion for no settings file Poly
 * knows (`cliArg`) is left out. `cwd` is the folder Claude runs in, as its prompt names it, with `~` for the home folder.
 */
export function claudeLasting(tool: string, suggestions: PermissionUpdate[], cwd: string, home = os.homedir()): ClaudeLasting[] {
  const usable = suggestions.filter(update => update.destination === 'session' || SETTINGS[update.destination]);
  if (!usable.length) return [];
  const where = code(cwd === home ? '~' : cwd.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : cwd);
  if (tool === 'Skill') {
    return usable.map(update => {
      const rule = update.destination === 'localSettings' ? oneRule(update, 'Skill') : null;
      const name = rule?.ruleContent ?? '';
      const words = !name || name.endsWith(' *') ? null
        : name.endsWith(':*') ? `Yes, and don't ask again for ${code(name)} commands in ${where}` : `Yes, and don't ask again for ${code(name)} in ${where}`;
      return { label: words ?? polyWords(update), updates: [update] };
    });
  }
  const left = new Set(usable);
  const parts: string[] = [];
  const take = (picked: PermissionUpdate[], words: (picked: PermissionUpdate[]) => string | null) => {
    const label = picked.length ? words(picked) : null;
    if (!label) return;
    parts.push(label);
    for (const update of picked) left.delete(update);
  };
  const rules = (picked: PermissionUpdate[], toolName: string) => picked.filter(allows).flatMap(update => update.rules).filter(rule => rule.toolName === toolName).map(rule => rule.ruleContent ?? '');
  const folders = (picked: PermissionUpdate[]) => picked.flatMap(update => (update.type === 'addDirectories' ? update.directories : []));
  if (tool === 'Bash' || tool === 'PowerShell') {
    // The shell's prompt: its command prefixes, the paths it may read and the folders it may reach, in one sentence.
    take(usable.filter(update => near(update) && (update.type === 'addDirectories' ? update.directories.length > 0
      : allows(update) && update.rules.every(rule => rule.ruleContent && (rule.toolName === tool ? prefix(rule.ruleContent) : rule.toolName === 'Read' && readPath(rule.ruleContent))))), picked => {
      const commands = rules(picked, tool).map(prefix);
      const places = [...folders(picked), ...rules(picked, 'Read').map(readPath)];
      if (!commands.length) return folders(picked).length ? `Yes, and always allow access to ${list(places)} from this project` : `Yes, allow reading from ${list(places)} from this project`;
      if (!places.length) return `Yes, and don't ask again for ${list(commands)} commands in ${where}`;
      return places.length === 1 && commands.length === 1 ? `Yes, and allow access to ${list(places)} and ${list(commands)} commands` : `Yes, and allow ${list(places)} access and ${list(commands)} commands`;
    });
  } else {
    // A file tool's prompt: accept edits, then folders, then paths to read, for the session; a web fetch's, its host; any
    // other tool's, the tool itself in the project.
    take(usable.filter(update => update.type === 'setMode' && update.destination === 'session' && update.mode === 'acceptEdits'),
      () => 'Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session');
    take(usable.filter(update => update.type === 'addDirectories' && update.destination === 'session' && update.directories.length > 0),
      picked => `Yes, and always allow access to ${[...new Set(folders(picked))].map(code).join(', ')} for this session`);
    take(usable.filter(update => update.destination === 'session' && allows(update) && update.rules.every(rule => rule.toolName === 'Read' && rule.ruleContent && readPath(rule.ruleContent))),
      picked => `Yes, allow reading from ${list(rules(picked, 'Read').map(readPath))} during this session`);
    take(usable.filter(update => update.destination === 'localSettings' && oneRule(update, 'WebFetch')?.ruleContent?.startsWith('domain:')),
      picked => `Yes, and don't ask again for ${list(rules(picked, 'WebFetch').map(content => content.slice('domain:'.length)))}`);
    if (tool === 'Monitor') {
      take(usable.filter(update => near(update) && allows(update)),
        picked => `Yes, and don't ask again for ${list(picked.filter(allows).flatMap(update => update.rules).map(rule => (rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : rule.toolName)))}`);
    }
    take(usable.filter(update => update.destination === 'localSettings' && oneRule(update, tool)?.ruleContent === undefined && oneRule(update, tool) !== null),
      () => `Yes, and don't ask again for ${code(tool)} commands in ${where}`);
  }
  // One row, its parts joined by "; " as Claude Code's own prompt joins them (`combineRows`: an edit outside the project
  // reads "Yes, and switch to accept edits (…) for this session; Yes, and always allow access to /tmp/x for this session").
  return [{ label: [...parts, ...[...left].map(polyWords)].join('; '), updates: usable }];
}

/** What the session may go into on leaving plan mode, as Claude Code's plan dialog asks it (`claudePlanChoices`). */
export interface PlanModes { bypass: boolean; auto: boolean; resumeAuto: boolean }

/**
 * The choices Claude Code's plan dialog offers when Claude asks to leave plan mode, in its words and order (Claude Code
 * 2.1.318, the one this Agent SDK bundles: the dialog's `yyt`, its rows `yFe` and `Mtt`; Claude Code 2.1.340 holds the
 * same words). With a plan: where the session may bypass permissions (`bypass`, launched for it), "Yes, and switch to
 * BYPASS PERMISSIONS (no further prompts) for this session"; else where auto mode is available (`auto`), "Yes, and use
 * auto mode"; else "Yes, auto-accept edits"; then "Yes, manually approve edits", and "No, keep planning", whose field
 * takes what to change. Without one: "Yes, and use auto mode" where the session ran in auto mode before (`resumeAuto`),
 * else "Yes, and switch to default (ask each time) for this session", and "No". Each "Yes" is named by the mode it puts
 * the session in; the mode's name, which Claude Code sets in bold, is in backticks. Not offered: "Yes, clear context …
 * and …", which Claude Code shows only under its setting `showClearContextOnPlanAccept` and carries out in its terminal
 * alone, and "No, refine with Ultraplan in a cloud session", its terminal's cloud flow.
 */
export function claudePlanChoices(plan: string, can: PlanModes): ApprovalChoice[] {
  if (!plan.trim()) {
    return [
      can.resumeAuto ? { id: 'auto', kind: 'session', label: 'Yes, and use auto mode' }
        : { id: 'default', kind: 'session', label: 'Yes, and switch to `default (ask each time)` for this session' },
      { id: 'deny', kind: 'deny', label: 'No' },
    ];
  }
  return [
    can.bypass ? { id: 'bypassPermissions', kind: 'session', label: 'Yes, and switch to `BYPASS PERMISSIONS (no further prompts)` for this session' }
      : can.auto ? { id: 'auto', kind: 'session', label: 'Yes, and use auto mode' }
        : { id: 'acceptEdits', kind: 'session', label: 'Yes, auto-accept edits' },
    { id: 'default', kind: 'session', label: 'Yes, manually approve edits' },
    { id: 'deny', kind: 'deny', label: 'No, keep planning' },
  ];
}

/** A turn's user message: its images as image blocks, as the SDK takes them (`sdk.d.ts:6655-6660`), then its text. */
async function userContent(prompt: string, images: string[]): Promise<SDKUserMessage['message']['content']> {
  if (!images.length) return prompt;
  const blocks = await Promise.all(images.map(async path => {
    const data = await readFile(path);
    const type = webImageMime(data);
    if (!type) throw new Error(`${path} is not a PNG, JPEG, GIF or WebP image.`);
    return { type: 'image' as const, source: { type: 'base64' as const, media_type: type, data: data.toString('base64') } };
  }));
  return [...blocks, ...(prompt ? [{ type: 'text' as const, text: prompt }] : [])];
}

/**
 * Claude Code's commands as the `/` menu offers them. One row for each name, the one `/name` runs where rows share it:
 * Claude Code's own (`builtin`) before a user's, project's, plugin's or MCP server's (`sdk.d.ts:9893-9896`). Without the
 * names it marks as bound to its own terminal (`terminal_slash_commands`: "Phone/remote UIs should hide these from command
 * menus", `:6337-6339`), since Poly drives no CLI's screen, and without what `/model`, `/config` and `/autocompact`
 * reach (`offered`).
 */
export function claudeCommands(list: SlashCommand[], terminal: string[]): AgentCommand[] {
  const byName = new Map<string, SlashCommand>();
  for (const command of list) {
    if (typeof command?.name !== 'string' || !command.name || terminal.includes(command.name)) continue;
    const known = byName.get(command.name);
    if (!known || (command.builtin === true && known.builtin !== true)) byName.set(command.name, command);
  }
  return offered([...byName.values()].map(command => ({
    name: command.name, description: typeof command.description === 'string' ? command.description : '',
    hint: typeof command.argumentHint === 'string' ? command.argumentHint : '', aliases: Array.isArray(command.aliases) ? command.aliases.filter(alias => typeof alias === 'string') : [],
  })));
}

// The text Claude Code adds to a user message for the model alone.
const REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

/** A `<task-notification>` text as its summary and status; null for any other text. */
function taskNotice(text: string): { text: string; status: string | null } | null {
  const whole = /^\s*<task-notification>([\s\S]*?)<\/task-notification>\s*$/.exec(text);
  if (!whole) return null;
  const tag = (name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(whole[1])?.[1].trim() || null;
  const status = tag('status');
  return { text: tag('summary') ?? `Background task ${status ?? 'ended'}`, status };
}
/** `SDKMessageOrigin` (`sdk.d.ts`): "A host wrapping keyboard input must stamp {kind:'human'} explicitly". */
const HUMAN = { kind: 'human' } as const;
/**
 * A message another Poly chat sent (`WorkerConfig.peer`), stamped as Claude Code's own kind for a message from another
 * session (`sdk.d.ts`, `SDKMessageOrigin` `peer`), never as the user's typing. Claude Code accepts it from a third-party
 * host as a message with no origin (`turnOrigin: 'sdk'`), keeping its words verbatim.
 */
const originOf = (peer: WorkerConfig['peer']) => (peer
  ? { kind: 'peer' as const, from: peer.from, name: peer.name, ...(peer.fromMode ? { fromMode: peer.fromMode } : {}) }
  : HUMAN);
/** A user message the CLI wrote back, with where it came from as it marks it. */
interface Replayed {
  origin?: { kind?: string; name?: unknown; from?: unknown; server?: unknown; body?: unknown };
  /** A plugin's message, its own words: undeclared in `sdk.d.ts`, read in the frame itself. */
  plugin_prompt?: { name?: unknown; text?: unknown };
  message?: { content?: unknown };
}
/**
 * Who sent a replayed user message, as Claude Code marks it (`sdk.d.ts`, `SDKMessageOrigin`): null, the user, on another
 * device; a plugin (`{ kind: 'plugin', name }`, which `sdk.d.ts` does not declare), under its name as Claude Code's own
 * screen shows it; another session, a channel's server, a coordinating session, or a sender it could not name.
 * Undefined means no external sender: a task's note, a follow-up of the CLI's own, an observer's, or none (Poly's own).
 */
function sentBy(frame: Replayed): { name: string; text: string } | null | undefined {
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);
  const origin = frame.origin;
  const from = (name: string | null, words: string | null = null) => (name ? { name, text: words ?? replayWords(frame.message?.content) ?? '' } : undefined);
  switch (origin?.kind) {
    case 'human': return null;
    case 'plugin': return from(text(origin.name) ?? text(frame.plugin_prompt?.name) ?? 'A plugin', text(frame.plugin_prompt?.text));
    case 'peer': return from(text(origin.name) ?? text(origin.from) ?? 'Another session', text(origin.body));
    case 'channel': return from(text(origin.server) ?? 'A channel');
    case 'coordinator': return from('Coordinator');
    case 'unclassified': return from('Unknown sender');
    default: return undefined;
  }
}
/** A replayed user message's words: its text, and its images named; null where it carries neither. */
function replayWords(content: unknown): string | null {
  if (typeof content === 'string') return content.trim() ? content : null;
  if (!Array.isArray(content)) return null;
  const blocks = content as { type?: string; text?: string }[];
  const text = blocks.filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n');
  const images = blocks.filter(block => block.type === 'image').length;
  const words = [text, images ? `[${images} image${images === 1 ? '' : 's'}]` : ''].filter(Boolean).join('\n');
  return words.trim() ? words : null;
}
/**
 * A sub-agent's conversation as Claude Code keeps it, read with the SDK's own `getSubagentMessages` (`sdk.d.ts:973`),
 * which needs no process (the live process's `subagent` reads this way, and the engine where the chat has none), and
 * turned into records as History reads a session (`src/session-records.ts`, `claudeRecords`), each step with its call's
 * id and each message with its time, for a tab that draws it as the chat is drawn. Left out, as Claude Code keeps them
 * from the reader: messages the SDK marks `is_meta` (Claude Code's `isMeta`, `isCompactSummary` or
 * `isVisibleInTranscriptOnly`, by `getSubagentMessages`' own mapping in `sdk.mjs`, though `sdk.d.ts` does not declare
 * it), and `<system-reminder>` blocks in a user message's text, whose other text stays. Claude Code's note that a
 * background task ended, which its terminal shows as its summary line ("Background command "…" completed (exit code 0)"),
 * is a `notice`, not words of the user's.
 */
export async function readClaudeSubagent(session: string, id: string, cwd: string): Promise<SubagentRecord[]> {
  const { getSubagentMessages } = await import('@anthropic-ai/claude-agent-sdk');
  // Each message of a sub-agent's own transcript names the tool call that started it (`parent_tool_use_id`), which in a
  // session's transcript marks a sub-agent's message as not the session's (`claudeRecords`): here they are its own.
  const messages = (await getSubagentMessages(session, id, { dir: cwd }))
    .filter(entry => (entry as { is_meta?: unknown }).is_meta !== true).map(entry => ({ ...entry, parent_tool_use_id: null }));
  const records: SubagentRecord[] = [];
  for (const record of await claudeRecords(messages, cwd, { own: true })) {
    if (record.type !== 'message' || record.role !== 'user') { records.push(record); continue; }
    const text = record.text.replace(REMINDER, '').trim();
    const notice = taskNotice(text);
    if (notice) records.push({ type: 'message', role: 'notice', text: notice.text, status: notice.status, at: record.at });
    else if (text) records.push({ ...record, text });
  }
  return records;
}

type RateWindow = { status?: string; resetsAt?: number; utilization?: number };
type RateInfo = RateWindow & { rateLimitType?: string; unifiedWindows?: Record<string, RateWindow> };
/**
 * A `rate_limit_event` as a plan-usage reading. Claude Code sends one with a process's first turn and again
 * when the reading changes (`sdk.d.ts:5957`). It names each window in `unifiedWindows` (undeclared in `sdk.d.ts`);
 * without them, it falls back to the single window it names. Utilization is a 0–1 fraction, converted to the percentage
 * `PlanUsage.used` expects. Each window takes its name and scope from `claudeWindow` (`src/providers.ts`), matching
 * manual Refresh.
 */
function planUsage(info: RateInfo): PlanUsage {
  const named: [string, RateWindow][] = info.unifiedWindows && Object.keys(info.unifiedWindows).length ? Object.entries(info.unifiedWindows)
    : info.rateLimitType ? [[info.rateLimitType, info]] : [];
  return {
    at: new Date().toISOString(),
    windows: named.map(([key, window]) => {
      const { name, scope } = claudeWindow(key);
      return {
        name,
        used: typeof window.utilization === 'number' ? window.utilization * 100 : null,
        resetsAt: typeof window.resetsAt === 'number' ? new Date(window.resetsAt * 1000).toISOString() : null,
        status: window.status ?? null,
        scope: scope ?? null,
      };
    }),
  };
}

import { webImageMime } from './final-files/images.ts';
// One task as Claude Code reports it (`background_tasks_changed` and the task messages, `sdk.d.ts:3840-3870`, `:6401-6532`).
interface SdkTask { task_id: string; task_type?: string; subagent_type?: string; description?: string; parent_task_id?: string; ambient?: boolean; prompt?: string; is_backgrounded?: boolean }
/**
 * A task as Claude Code's own panel under the prompt shows it: when it started, its prompt, and from its
 * `task_progress` (`sdk.d.ts`, `SDKTaskProgressMessage`) its tool uses, tokens and latest tool, as the CLI reports them.
 */
interface LiveTask {
  id: string; type: string | null; agentType: string | null; description: string; parent: string | null; state: TaskInfo['state'];
  startedAt: string; prompt: string | null; tools: number | null; tokens: number | null; latest: string | null;
  /**
   * It runs in the background, once said, for good: started so (`task_started` `is_backgrounded`), moved there (Send now's
   * `task_updated` `patch.is_backgrounded`), or listed in `background_tasks_changed`. Only such a sub-agent's end reaches
   * the model as a `<task-notification>`, and so only its end is shown (`agentEnded`): a foreground one's `task_notification`
   * comes too (2.1.353), with no line in the terminal.
   */
  background: boolean;
}
// A background sub-agent's end as Claude Code's terminal puts it in the conversation before the turn that answers it
// (2.1.340 and 2.1.353, offline): `Agent "worker one" finished · 15s`, and, stopped from its list (x), `Agent "worker
// one" was stopped by user`. A failed one's line is not seen offline: `failed`.
function agentEnded(task: LiveTask, status: unknown, ms: unknown): string {
  const name = `Agent "${task.description || task.agentType || 'sub-agent'}"`;
  if (status === 'stopped') return `${name} was stopped by user`;
  if (status !== 'completed') return `${name} failed`;
  const secs = typeof ms === 'number' && ms > 0 ? Math.round(ms / 1000) : 0;
  const time = [secs >= 3600 ? `${Math.floor(secs / 3600)}h` : '', secs >= 60 ? `${Math.floor((secs % 3600) / 60)}m` : '', secs ? `${secs % 60}s` : ''].filter(Boolean).join(' ');
  return `${name} finished${time ? ` · ${time}` : ''}`;
}
// The tasks whose latest output `getTaskOutput` reads: shells and monitors (`sdk.d.ts:4393`), by Claude Code's own names.
const WITH_OUTPUT = ['local_bash', 'monitor_mcp', 'monitor_ws'];
// A sub-agent is named by its type and its task; any other task by its description.
const taskName = (task: LiveTask) => (task.agentType ? `${task.agentType}: ${task.description}` : task.description);
const taskInfo = (task: LiveTask): TaskInfo => ({
  id: task.id, kind: task.type === 'local_agent' ? 'agent' : task.type === 'local_bash' ? 'command' : 'task', title: taskName(task),
  cwd: null, sub: task.parent, state: task.state, stoppable: true, output: WITH_OUTPUT.includes(task.type ?? ''),
  // Claude Code accepts `send_task_message` only from its own desktop entrypoint (`claude-desktop` / `claude-desktop-3p`)
  // and rejects it from external hosts. Messages typed for a running sub-agent wait in Poly and are delivered once it
  // finishes, continuing it as its own session (`src/engine.ts`, `subagentSession`).
  startedAt: task.startedAt, endedAt: null, type: task.agentType, task: task.prompt ?? (task.description || null),
  tools: task.tools, tokens: task.tokens, latest: task.latest, canMessage: false,
});

// The SDK messages this adapter reads, loosely: the broker gets each one unchanged.
interface SdkMessage extends Partial<Omit<SdkTask, 'task_id'>> {
  type: string;
  subtype?: string;
  session_id?: string;
  message?: ClaudeMessage;
  /** Which of the message's blocks are words to the person, given as thinking (`withNarration`). */
  narration_block_indexes?: number[];
  parent_tool_use_id?: string | null;
  agent_id?: string;
  /** Set here: the sub-agent the message belongs to (`ProviderEvent.sub`). */
  sub?: string;
  event?: { content_block?: { type?: string }; delta?: { type?: string } };
  /** A `system/notification`'s, what the terminal shows for a moment. */
  key?: string;
  text?: string;
  status?: string;
  state?: string;
  permissionMode?: PermissionMode;
  tasks?: SdkTask[];
  task_id?: string;
  patch?: { status?: string; description?: string };
  /** The progress message's latest tool. */
  last_tool_name?: string;
  rate_limit_info?: RateInfo;
  model?: string;
  effort?: string | null;
  context_usage?: { total_tokens?: number; raw_max_tokens?: number; percentage?: number; model?: string };
  mcp_servers?: { name: string; status?: string }[];
  capabilities?: string[];
  /** `commands_changed`'s whole list (`sdk.d.ts:3877-3881`); `init`'s names bound to the terminal (`:6337-6339`). */
  commands?: SlashCommand[];
  terminal_slash_commands?: string[];
  /** The sends a main-thread reply or a result answers (`sdk.d.ts:3751-3755`, `:5824`, `:6038`). */
  user_message_uuid?: string;
  user_message_uuids?: string[];
  modelUsage?: Record<string, unknown>;
  usage?: Record<string, unknown>;
  total_cost_usd?: number;
  permission_denials?: { tool_use_id?: string }[];
  /** `init`: the folder the session works in, each turn (`sdk.d.ts`, `SDKSystemMessage.cwd`). */
  cwd?: string;
  /** A tool's result as Claude Code gives it whole beside its text: EnterWorktree's and ExitWorktree's among them (`sdk-tools.d.ts`). */
  tool_use_result?: unknown;
}

/**
 * The folder Claude Code's own session moved to, from what Claude Code reports: EnterWorktree's `worktreePath`
 * ("The session is now working in the worktree"), ExitWorktree's `restoredCwd`, else its `originalCwd`. Applies to the
 * main thread alone: a sub-agent's tools move no session.
 */
const WORKTREE_TOOLS = new Set(['EnterWorktree', 'ExitWorktree']);
function movedTo(message: SdkMessage, calls: Map<string, string>): string | null {
  if (message.type !== 'user' || message.parent_tool_use_id || message.agent_id || !Array.isArray(message.message?.content)) return null;
  const block = message.message.content.find(item => item.type === 'tool_result' && calls.has(item.tool_use_id || ''));
  if (!block) return null;
  const name = calls.get(block.tool_use_id || '');
  calls.delete(block.tool_use_id || '');
  const result = message.tool_use_result && typeof message.tool_use_result === 'object' ? message.tool_use_result as Record<string, unknown> : null;
  if (block.is_error || !result) return null;
  const folder = name === 'EnterWorktree' ? result.worktreePath : result.restoredCwd ?? result.originalCwd;
  return typeof folder === 'string' && folder ? folder : null;
}

type UsageCounts = Record<string, unknown>;
const USAGE_KEYS = [
  ['input_tokens', 'inputTokens'],
  ['output_tokens', 'outputTokens'],
  ['cache_read_input_tokens', 'cacheReadInputTokens'],
  ['cache_creation_input_tokens', 'cacheCreationInputTokens'],
] as const;

/**
 * The session taken back to `keep`, a message of it, and what to resume it at. Claude Code loads a session from its last
 * compaction on, so it knows no message before one ("No message found with message.uuid of: …"): its own fork, which reads
 * the whole transcript, goes back there, and is resumed as it is (`at` null). A fork's messages have ids of their own, each
 * naming the one it copies (`forkedFrom`), so a turn from before the fork is found by that.
 */
async function takenBack(sdk: typeof import('@anthropic-ai/claude-agent-sdk'), session: string, keep: string, workspace: string): Promise<{ session: string; at: string | null }> {
  const { file } = await claudeTranscript(session, workspace);
  const rows = file ? (await readFile(file, 'utf8')).split('\n').filter(row => row.includes(keep) || row.includes('"compact_boundary"')).map(row => JSON.parse(row)) : [];
  const from = rows.findIndex(row => row.uuid === keep || row.forkedFrom?.messageUuid === keep);
  if (from < 0) return { session, at: keep };
  const at: string = rows[from].uuid;
  if (!rows.slice(from).some(row => row.subtype === 'compact_boundary')) return { session, at };
  const title = (await sdk.getSessionInfo(session))?.customTitle;
  return { session: (await sdk.forkSession(session, { upToMessageId: at, ...(title ? { title } : {}) })).sessionId, at: null };
}

/**
 * One Claude process: its first turn, then each further turn the worker gives it or the CLI starts by itself, in the
 * same session. Resolves when the stream ends; throws on a provider error.
 */
export async function runClaude(config: WorkerConfig, callbacks: WorkerCallbacks): Promise<void> {
  const { event, approval, question, metadata, cancelled, stopped, steerable, turnEnded, turnStarted, scheduled, tasks, controls, mode, usage, title } = callbacks;
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  let stream: Query | undefined;
  // The session this process resumes. After the user edited the last message, it is the session as it stood before the
  // withdrawn turn (`rewind.keep`, below), or a new session where no turn of it is kept.
  const back = config.sessionId && config.rewind?.keep ? await takenBack(sdk, config.sessionId, config.rewind.keep, config.workspace) : null;
  const resumed = back ? back.session : config.rewind ? null : config.sessionId;
  // The session as Claude reports it at each start of a turn: a sub-agent's messages and the title are read under it.
  let session = resumed;
  // The session's EnterWorktree and ExitWorktree calls awaiting their results (`movedTo`).
  const worktreeCalls = new Map<string, string>();
  // The CLI's own interrupt, which also cancels every queued note (each carries its uuid): `cancel_queued`, the option
  // for a Stop button (`sdk.d.ts:4876-4878`). This CLI advertises it (`interrupt_cancel_queued_v1`) and honours it, where
  // a plain interrupt would let a queued note run after the stop. The declared `Query.interrupt()` takes no argument;
  // the SDK's bundle sends `cancel_queued` for `{ cancelQueued: true }`. An interrupt that is not honoured leaves the
  // turn running, and the chat offers Force restart 10 s after Stop (`engine.ts` `STUCK_MS`); nothing is killed.
  // Background sub-agents are spared, as Esc spares them in Claude Code's terminal (`perTaskStopAffordance`, below).
  // Once it is answered no queued note can run, so a turn with no request of the main thread under way (`busy`) ends
  // there (`review`): no result is to come to end it. Unless the turn's own prompt is still on its way: an interrupt sent
  // as it is given can be answered before Claude Code has queued it (`{ cancelled: [] }`, 2.1.353 offline), and then it
  // runs; the turn stays open, and the interrupt at its first request stops it (the message loop).
  const interrupt = () => {
    (stream as unknown as { interrupt(options: { cancelQueued: boolean }): Promise<unknown> } | undefined)?.interrupt({ cancelQueued: true }).then(answer => {
      // Only an answer that names what it cancelled can say the prompt was not among them.
      const dropped = (answer as { cancelled?: unknown } | null | undefined)?.cancelled;
      const coming = Array.isArray(dropped) && [...queued].some(([id, steer]) => !steer && !dropped.includes(id));
      if (!busy && !coming) turnOver = true;
      review();
    }, () => {});
  };
  // A turn runs from its prompt, or from the CLI's own start, until Claude says it is over (`review`). Stop interrupts it
  // the moment it arrives, and again each time the CLI starts another request before the turn is over (the message
  // loop); the process stays alive. A Stop that comes while the first turn's change is still being taken (`go`) is
  // acted on at that turn's first request. Nothing wakes on a timer, so an idle process stays asleep.
  let inTurn = false;
  // While a `!` command runs (`shellTurn`), Stop ends the command; the CLI, idle, has nothing to interrupt. `hold`: while
  // a `!` turn's messages are given, waits for the matching replayed `uuid` before Claude Code's idle/result resolves it.
  type ShellHold = { uuid: string | null; seen: boolean; ready: () => void; cancel: () => void };
  let shellStop: (() => void) | null = null;
  let hold: ShellHold | null = null;
  const activeHold = (): ShellHold | null => hold;
  stopped(() => { if (shellStop) shellStop(); else if (inTurn && !hold) interrupt(); });
  const inbox: (SDKUserMessage | null)[] = [];
  let wake: ((value: SDKUserMessage | null) => void) | null = null;
  let open = true;
  const deliver = (value: SDKUserMessage | null) => {
    const waiting = wake;
    if (waiting) {
      wake = null;
      waiting(value);
    } else {
      inbox.push(value);
    }
  };
  // Ends the input: the CLI finishes and exits by itself. Only when the process is to end. The SDK closes the CLI's input
  // only once its run has ended, so a turn still running then (one the CLI started as the process was being ended) is
  // interrupted first rather than left to run.
  const close = () => {
    if (!open) return;
    open = false;
    steerable(null);
    shellStop?.();
    hold?.cancel();
    if (inTurn && !hold) interrupt();
    deliver(null);
  };
  // Where the main thread is. `turnOver`: at rest after its result, which Claude Code sends once for each turn as "the
  // turn-complete signal" (`sdk.d.ts`, `SDKResultMessage`), or idle. A turn ends there, not at idle alone: Claude Code
  // reports idle only once its background sub-agents have finished too ("'idle' fires after heldBackResult flushes and
  // the bg-agent do-while exits", `SDKSessionStateChangedMessage`), while its terminal frees the prompt at the reply's
  // end and they run on ("Waiting for 1 background agent to finish"). `busy`: a request of the main thread is under way,
  // from its `init`, `requesting`, reply or a command Claude Code started, until its result or idle.
  let turnOver = false;
  let busy = false;
  // A turn Claude Code started by itself that has asked the model nothing and shown nothing yet: a result then ends no
  // turn. Claude Code may start a run for one background sub-agent's end and fold that end into the run after it, ending
  // the first with an empty result (`num_turns` 0; Stop all on two, 2.1.340 and 2.1.353); its terminal shows no such run,
  // so the run after it goes on in the same turn. Idle or Stop ends one that nothing follows.
  let quiet = false;
  // Why the turn's own message did not run: Claude Code said it will not run it (`receipt`), or it was never sent (`unsent`).
  // The turn ends failed, saying so.
  let unrun: Error | null = null;
  // MCP forms put to the person and not yet answered (`elicit`): the turn waits for them. A turn opened for one holds only
  // forms (`formOnly`) until the model is asked: a hook its Notification runs is not a run of the model's.
  let asking = 0;
  let formOnly = false;
  // Notes given to the running turn and not yet taken, by the uuid each was given, in the order given, each with
  // whether the engine gave it as a waiting message (`steer`): only such a one is taken back or sent now. The turn's own
  // prompt (`begin`), and a prompt the worker joined to a turn Claude Code started by itself (`joined`), are the turn's,
  // their records written already: each is waited for as a note is, so that a result before Claude Code took it (the
  // switch's note's) does not end the turn, and never taken back.
  const queued = new Map<string, boolean>();
  // The uuid of every user message Poly gives the CLI, so that its replay (`--replay-user-messages`) is told apart
  // from a message the CLI took from another device by Remote Control.
  const own = new Set<string>();
  // What Claude Code's own rewind of this session needs (`rewind`, below): the first message each turn's prompt went with (the
  // note's, where one went before it) and how often the session had been compacted by then, by the prompt's uuid; and the last
  // message Claude Code wrote back, which it wants named, so that no message another device sent since is taken back unseen.
  const prompts = new Map<string, { first: string; compactions: number }>();
  let compactions = 0;
  let lastPrompt = '';
  // The messages given to the running turn that Claude Code has not written back as taken, by uuid: `message`, how the log
  // knows each (`ConversationHook.message`).
  const given = new Map<string, { words: string; message: string; peer: boolean }>();
  // Which of them Claude Code's line about a prompt it ended is of. It names no id: it quotes the prompt, but for one no
  // person typed, which is `notice` (another chat's message; a background report or a timer, none of the chat's messages).
  // With no line (`unsaid`), the only one not taken.
  const endedPrompt = (line: { level?: unknown; content?: unknown } | null, kept = false): string | null | undefined => {
    if (kept || !given.size) return null;
    const said = String(line?.content ?? '').trimEnd();
    const found = [...given].find(([, item]) => (!line ? given.size === 1 : line.level === 'notice' ? item.peer : said.endsWith(`${ORIGINAL_PROMPT}${item.words.trim()}`)));
    if (!found) return line?.level === 'notice' ? null : undefined;
    given.delete(found[0]);
    if (queued.has(found[0])) took([found[0]]);
    return found[1].message;
  };
  // A hook's run that refused a message, until Claude Code's line says which, or the reply or result that follows shows it
  // is a Claude Code that has no such line.
  let unsaid: ConversationHook | null = null;
  // Background sub-agents' ends (`LiveTask.background`) Claude Code reported, each as its terminal's line for it ("Agent "…" finished · 15s",
  // `agentEnded`), until Claude Code takes them to the model, where its terminal shows them (2.1.340 and 2.1.353): at the
  // running turn's next request, or leading the turn it starts by itself for them (`agentEnd`). Idle lets them go.
  const ends: string[] = [];
  // Send now: the waiting messages Claude Code was asked to send at once (`sendNow`), until each is taken or the turn ends.
  // Meanwhile the CLI's result for the cut it makes for them (`aborted_*`) is not treated as a stop from another device.
  const sending = new Map<string, 'asked' | 'stopped' | 'delivering'>();
  // Notes Claude took: reported once each (`WorkerCallbacks.taken`), in the order given.
  const took = (ids: Iterable<string>) => {
    const now = [...ids].filter(id => queued.delete(id));
    for (const id of now) sending.delete(id);
    if (now.length) callbacks.taken(now);
  };
  // The switch's note, apart from a message that opens with a command, as Claude Code's own user message that is kept
  // in the transcript and starts no request (`sdk.d.ts`, `SDKUserMessage.shouldQuery`), so that the command is read as one.
  const giveNote = (note: string | undefined, prompt: string | undefined) => {
    const uuid = note ? randomUUID() : prompt;
    if (prompt) prompts.set(prompt, { first: uuid!, compactions });
    if (!note) return;
    own.add(uuid!);
    deliver({ type: 'user', uuid: uuid as UUID, parent_tool_use_id: null, shouldQuery: false, message: { role: 'user', content: note } });
  };
  const steer = async (text: string, id: string, joined = false, images: string[] = [], note?: string, peer?: WorkerConfig['peer']) => {
    if (!open || !inTurn || cancelled()) throw new Error('This turn has finished.');
    // Images go as image blocks beside text, as Claude Code queues a message with a pasted image while it works.
    const content = await userContent(text, images);
    if (!open || !inTurn || cancelled()) throw new Error('This turn has finished.');
    giveNote(note, joined ? id : undefined);
    queued.set(id, !joined);
    own.add(id);
    given.set(id, { words: text, message: joined ? 'prompt' : id, peer: Boolean(peer) });
    // Its uuid is the engine's id for it: Claude Code names it so in the replies that take it (`user_message_uuids`),
    // drops it by it (`cancel_async_message`), and Stop cancels it by it while it is still queued (`interrupt`).
    // The user's typed words are stamped as a host wrapping keyboard input must stamp them (`sdk.d.ts`, `SDKMessageOrigin`),
    // another chat's as a peer's.
    deliver({ type: 'user', uuid: id as UUID, parent_tool_use_id: null, priority: 'next', message: { role: 'user', content }, origin: originOf(peer) });
  };
  // Asks Claude Code to drop a note from its queue by its uuid; resolves with whether it did. A note it no longer
  // holds (passed to Claude, or folded into a request) is not dropped (`sdk.d.ts:4022-4028`). The bundle's
  // `cancelAsyncMessage`, a method of the query object that `sdk.d.ts` does not declare, called as `interrupt` is.
  const cancelQueued = async (id: string): Promise<boolean> =>
    Boolean(await (stream as unknown as { cancelAsyncMessage(uuid: string): Promise<boolean> }).cancelAsyncMessage(id));
  // Whether the Stop hook ran in the running turn after the last thing in it that could have changed what is scheduled
  // (a scheduling tool called after it clears it), and whether that turn could have changed it: it called a scheduling
  // tool, or the CLI started it by itself, as a task that comes due does.
  let hookRan = false;
  let touched = false;
  // The models that wrote the running turn's own replies, each once, in the order they first answered: its heading.
  const models: string[] = [];
  // A turn begins: with the worker's message, or with none when the CLI started it by itself. The message goes under the
  // engine's uuid for the turn's prompt (`checkpoint`), which names Claude Code's file checkpoint at it.
  const begin = (content?: SDKUserMessage['message']['content'], words = '', peer?: WorkerConfig['peer'], checkpoint?: string) => {
    inTurn = true;
    turnOver = false;
    quiet = false;
    formOnly = false;
    if (content === undefined) touched = true;
    steerable(steer);
    if (content === undefined) return;
    const uuid = checkpoint ?? randomUUID();
    own.add(uuid);
    queued.set(uuid, false);
    given.set(uuid, { words, message: 'prompt', peer: Boolean(peer) });
    deliver({ type: 'user', uuid: uuid as UUID, parent_tool_use_id: null, message: { role: 'user', content }, origin: originOf(peer) });
  };
  // What the CLI runs with: what it was started with, and for the model, where the start named none, what a resumed
  // session held (`held`: a session keeps its model and nothing else); then each change it took (`take`). Its speed is
  // its own at a start, the flag layer's being a process's alone, so the first turn's is given as a change.
  let current: TurnInput = { ...config, model: config.model ?? (resumed ? config.held?.model : null) ?? null, speed: null };
  let fastTold = '';
  // The process ends, and its turn fails with these words.
  let refused: Error | null = null;
  // What a new session of the person's in this folder would start with now, on `model`, as Claude Code itself says with no
  // prompt given: its permission mode (undeclared in `sdk.d.ts`, as `getSettings` is) and its effort. CLI settings and the
  // Default effort are these: a live process has no request that gives it back its own.
  const startedBypass = bypassAllowed(config);
  const starts = (model: string | null): Promise<{ mode?: PermissionMode; effort: EffortLevel | null }> => askClaude(config.bin, config.workspace, async claude => {
    const { current_permission_mode: mode } = await claude.initializationResult() as { current_permission_mode?: PermissionMode };
    const { applied } = await (claude as unknown as { getSettings(): Promise<{ applied?: { effort?: EffortLevel | null } }> }).getSettings();
    return { mode, effort: applied?.effort ?? null };
  }, 30_000, { settingSources: ['user', 'project', 'local'], ...(claudeAllowsBypass(config.workspace) ? { allowDangerouslySkipPermissions: true } : {}), ...(model ? { model } : {}), ...(config.agentType ? { agent: config.agentType } : {}) });
  // A permission choice given to the live session by the Agent SDK's `setPermissionMode`, as Claude Code's ⇧Tab changes its
  // mode at any time: the next call runs by it, a background sub-agent's too. One the person picks is always given; one that
  // comes with a turn only where it is not the last given, or that was refused, so that a mode the session was put in for
  // itself (an approval's "for this session") stays. CLI settings, whose mode Claude Code has yet to say (`starts`), are given
  // from Manual where the session's mode asks less than that, so that no call runs by the mode just left. One refused throws
  // Claude Code's words, and the session keeps the mode it had. Each waits for the one before it, and ends by telling the
  // engine what the session has (`WorkerCallbacks.holds`).
  let choosing: Promise<void> = Promise.resolve();
  // Such a choice is being given: the Manual on its way there is not a mode the session was put in.
  let settling = false;
  // The last choice given was refused.
  let turnedDown = false;
  // The mode and bypass availability the settings files named when the session last took its own: another there since is given with the next turn.
  const initialStart = claudeStarting(config.workspace);
  let ownFrom = initialStart.mode;
  let ownBypass = initialStart.bypass !== false;
  const choose = (choice: Pick<TurnInput, 'mode' | 'approvalPolicy' | 'plan'>, picked = false): Promise<void> => (choosing = choosing.catch(() => {}).then(async () => {
    const [before, was, given] = [current, named ?? permissionMode(current), permissionMode(choice)];
    const start = claudeStarting(config.workspace);
    const from = start.mode;
    const bypassOn = start.bypass !== false;
    const bypassDisabled = !bypassOn && (was === 'bypassPermissions' || given === 'bypassPermissions' || (!given && ownBypass));
    const changed = (!given && (from !== ownFrom || bypassOn !== ownBypass)) || bypassDisabled;
    if (!picked && !turnedDown && given === permissionMode(before) && !changed) return;
    // Bypass takes a process started with it (`engine.ts` `keeps`): one kept for its work asks until it ends.
    if (!picked && changed && from === 'bypassPermissions' && bypassOn && !startedBypass && given === permissionMode(before)) return;
    let next: PermissionMode | null = given === 'bypassPermissions' && !bypassOn ? 'default' : given;
    const looser = (!given || !bypassOn) && was && !['default', 'plan', 'dontAsk'].includes(was);
    let reset = false;
    settling = true;
    current = { ...before, mode: choice.mode, approvalPolicy: choice.approvalPolicy, plan: choice.plan };
    turnedDown = false;
    try {
      if (looser) {
        await stream!.setPermissionMode('default');
        named = 'default';
        reset = true;
      }
      next ??= (await starts(before.model)).mode ?? null;
      if (!bypassOn && next === 'bypassPermissions') next = 'default';
      if (!next) throw new Error('This Claude Code does not say which permission mode its own settings give: update Claude Code, or pick a mode.');
      named = (await stream!.setPermissionMode(next))?.mode ?? next;
      if (!given) [reported, ownFrom, ownBypass] = [named, from, bypassOn];
      else ownBypass = bypassOn;
    } catch (error) {
      current = before;
      turnedDown = true;
      if (reset && was && !(was === 'bypassPermissions' && (!bypassOn || (!given && !claudeAllowsBypass(config.workspace))))) {
        try { named = (await stream!.setPermissionMode(was))?.mode ?? was; } catch { /* stays default */ }
      }
      if (next !== 'bypassPermissions' || startedBypass) throw error;
      throw new Error(`${(error as Error).message}. What it has running goes on: send this again when that has finished, or stop it first.`);
    } finally {
      await caughtUp();
      settling = false;
      callbacks.holds({ mode: current.mode, approvalPolicy: current.approvalPolicy, plan: current.plan }, named, !turnedDown);
    }
  }));
  // A change since the last turn (for the first, since what the start and `held` give), given to the CLI before the
  // turn's prompt: the model and the effort in the session's flag layer, which writes no settings file
  // (`sdk.d.ts:3071-3072`), each set back to none as the person's own (`ownModel`, `starts`: `null` gives the model's default,
  // not the person's); the mode chosen, plan mode included, as the session's permission mode (`choose`). Only what changed is
  // sent, and the Default effort with each model, whose own it is.
  // The model a new session of the person's would start with, as Claude Code reads it: its environment's, else its
  // settings'; null, Claude Code's default, where neither names one or the settings cannot be read.
  const ownModel = async (): Promise<string | null> => {
    const effective = await sdk.resolveSettings({ cwd: config.workspace }).then(resolved => resolved.effective, (error: Error) => {
      console.error(`Claude's settings could not be read for its own model: ${error.message}`);
      return null;
    });
    return effective?.env?.ANTHROPIC_MODEL || process.env.ANTHROPIC_MODEL || effective?.model || null;
  };
  // The flag layer holds an effort, which a change of model leaves there.
  let effortGiven = Boolean(config.effort);
  const take = async (turn: TurnInput) => {
    // A live process takes no other folder (its live request takes only one inside a folder it has, `sdk.d.ts:5180`),
    // so a change of the project's folders is a new process, which the engine starts; one given here is refused.
    if (JSON.stringify(turn.folders ?? []) !== JSON.stringify(current.folders ?? [])) throw new Error('A running Claude process cannot be given other folders.');
    // First, and as the turn comes, so that a choice made after it stands.
    await choose(turn);
    const effort = turn.effort !== current.effort || (!turn.effort && effortGiven && turn.model !== current.model)
      ? (turn.effort as EffortLevel | null) ?? (await starts(turn.model)).effort : undefined;
    const flags = {
      ...(turn.model !== current.model ? { model: turn.model ?? await ownModel() } : {}),
      ...(effort !== undefined ? { effortLevel: effort } : {}),
      // Claude Code's own fast mode, in the same flag layer (`sdk.d.ts`, `applyFlagSettings`); `null` clears it, so
      // that the user's own settings decide again.
      ...(fastMode(turn.speed) !== fastMode(current.speed) ? { fastMode: fastMode(turn.speed) } : {}),
    };
    if (Object.keys(flags).length) await stream!.applyFlagSettings(flags);
    if (effort !== undefined) effortGiven = Boolean(effort);
    const { mode, approvalPolicy, plan } = current;
    current = { ...turn, mode, approvalPolicy, plan };
  };
  const refusing = (error: Error): never => {
    callbacks.refused();
    throw error;
  };
  // A turn that never reached Claude, a change refused or an image that could not be read: it ends failed in those words, and
  // the session goes on with what it runs. Work Claude Code started by itself meanwhile is in the turn, and ends it.
  const unsent = (error: Error) => {
    unrun = error;
    if (!inTurn) inTurn = turnOver = true;
    review();
  };
  // A turn of Poly's, the first included: its images read, its change given, then its message.
  const go = async (turn: TurnInput) => {
    if (typeof turn.shell === 'string') return shellTurn(turn, turn.shell.trim());
    let content: SDKUserMessage['message']['content'];
    try {
      [content] = await Promise.all([userContent(turn.prompt, turn.images), take(turn).catch(refusing)]);
    } catch (error) {
      return unsent(error as Error);
    }
    giveNote(turn.note, turn.checkpoint);
    begin(content, turn.prompt, turn.peer, turn.checkpoint);
  };
  /**
   * A `!` command (Claude Code's shell mode: its docs, interactive mode, "Shell mode with `!` prefix"), kept in the session
   * as Claude's desktop app keeps one: as user messages that start no request ("`shouldQuery: false` transcript appends
   * (e.g. CCD bash mode)", `sdk.d.ts`), so no model turn runs and Claude reads them with the next message. The command runs
   * where the chat runs (`runBash`), shown as the turn's step as it runs (`relay.command`); then the session is given what
   * Claude Code's own shell mode writes for a command it asks no reply to (`respondToBashCommands` false): its caveat, the
   * command and its output (`bashOutput`), or its words for a command Stop ended. Each goes once Claude Code has taken the
   * one before, as each is an entry of its own (given together, Claude Code runs some as one); none goes through its `@`
   * expansion, its slash commands or the context it adds to a typed prompt (`client_composed`), as its shell mode skips
   * them. The switch's note, where the session needs one, goes first.
   */
  const shellTurn = async (turn: TurnInput, command: string) => {
    try {
      await take(turn).catch(refusing);
    } catch (error) {
      return unsent(error as Error);
    }
    inTurn = true;
    turnOver = false;
    const idleHold = (): NonNullable<typeof hold> => ({ uuid: null, seen: false, ready: () => {}, cancel: () => {} });
    hold = idleHold();
    // The last message given, the turn's place in the session (`anchor`), which a later withdrawal resumes at.
    let last: string | null = null;
    // Each waits for Claude Code's own word that it is written: its result naming it, or its `command_lifecycle`
    // `completed` (`settled`), not idle, which background sub-agents keep off; a CLI that sends neither (no
    // `msg_lifecycle_v1`): its replay, then idle (`review`). One it never takes within 60 s ends the process.
    const apart = (content: string, composed = true) => new Promise<void>(resolve => {
      const uuid = randomUUID();
      own.add(uuid);
      turnOver = false;
      const late = setTimeout(() => {
        refused = new Error('Claude Code did not take the command\'s record within 60 s.');
        close();
      }, 60_000).unref();
      const currentHold: NonNullable<typeof hold> = {
        uuid,
        seen: false,
        cancel: () => clearTimeout(late),
        ready: () => {
          if (!currentHold.seen) return;
          clearTimeout(late);
          hold = idleHold();
          last = uuid;
          resolve();
        },
      };
      hold = currentHold;
      deliver({
        type: 'user', uuid: uuid as UUID, parent_tool_use_id: null, shouldQuery: false, message: { role: 'user', content },
        ...(composed ? { client_composed: true as const, origin: HUMAN } : {}),
      });
    });
    const noted = turn.note ? apart(turn.note, false) : null;
    const most = sdk.resolveSettings({ cwd: config.workspace }).then(resolved => resolved.effective.bashOutputMaxChars, () => undefined);
    const id = randomUUID();
    const abort = new AbortController();
    shellStop = () => abort.abort();
    if (cancelled()) abort.abort();
    event({ type: 'relay.command', id, stage: 'started', command });
    const ran = await runBash(command, config.workspace, abort.signal, delta => event({ type: 'relay.command', id, stage: 'output', delta }));
    shellStop = null;
    await noted;
    const cut = ran.interrupted || cancelled();
    event({
      type: 'relay.command', id, stage: 'completed', output: ran.error ? ran.error.message : ran.output, exitCode: ran.code,
      outcome: cut ? 'interrupted' : ran.error || bashFailed(command, ran.code) ? 'failed' : 'ok',
    });
    const output = cut ? BASH_INTERRUPTED : bashOutput(command, ran, outputLimit(await most));
    for (const content of [BASH_CAVEAT, `<bash-input>${command}</bash-input>`, output]) {
      if (!open) return;
      await apart(content);
    }
    if (!open) return;
    if (last) event({ type: 'relay.command', id, stage: 'kept', anchor: last });
    hold = null;
    endTurn();
  };
  // The title Claude Code writes for a session it starts is available once that session's first turn is over (as
  // `customTitle`), and is read then, once; a resumed session has had its own. Until it comes, or where it cannot be
  // read, the chat keeps the start of its first message.
  let titled = Boolean(resumed);
  const readTitle = () => {
    if (titled || !session) return;
    titled = true;
    // Its transcript is kept under the folder the session began in (`importer.ts` `claudeTranscript`): where the folder's
    // own lookup finds none, every project folder is searched (no `dir`).
    const id = session;
    sdk.getSessionInfo(id, { dir: config.workspace }).then(info => info ?? sdk.getSessionInfo(id))
      .then(info => { if (info?.customTitle) title(info.customTitle); }, () => {});
  };
  // The turn is over with nothing left that could start another: the worker records its end, then gives the next
  // turn or ends the process. A turn that could have changed what is scheduled and ended without Claude's own stop
  // leaves the count in doubt. From here the turn takes no note, as at any turn's end: one sent now is refused, so that
  // none is given to Claude Code and then forgotten.
  const endTurn = () => {
    if (!inTurn) return;
    steerable(null);
    queued.clear();
    given.clear();
    sending.clear();
    // A turn of Claude Code's own that asked the model nothing (`quiet`), as one that held only forms it put to the
    // person (`formOnly`), ran nothing that could fail: it ends as such, not as a turn cut short (`turn.ts`, `relay.no-request`).
    if ((quiet || formOnly) && !unrun && !cancelled()) event({ type: 'relay.no-request' });
    const failure = cancelled() ? null : unrun;
    inTurn = false;
    quiet = false;
    formOnly = false;
    unrun = null;
    if (touched && !hookRan) scheduled(null);
    touched = false;
    hookRan = false;
    models.length = 0;
    readTitle();
    void turnEnded(failure).then(turn => (turn === null ? close() : go(turn)));
  };
  // The turn ends once the main thread is at rest (`turnOver`) with nothing of the turn's waiting: its prompt taken and
  // no note left. A note still waiting goes out by itself, as Claude Code sends what is queued when a turn ends, in the
  // order typed, without another key press (its docs, interactive mode, "When Claude Code sends what you queued"; its
  // drain loop "starts the next queued turn immediately", `sdk.d.ts`, `SDKControlInterruptResponse.still_queued`), and
  // the request that takes it goes on in this turn (`follow`, `requesting`); Poly withdraws none. After Stop none can:
  // the interrupt cancelled what was queued (`interrupt`). A note taken back while Claude is at rest leaves the turn to
  // end here (`takeBack`). A `!` command's entry waits for its own word (`settled`) where the CLI gives one.
  const review = () => {
    if (!open || !inTurn || !turnOver || asking) return;
    if (hold) {
      if (!capabilities.includes('msg_lifecycle_v1')) hold.ready();
      return;
    }
    if (queued.size && !cancelled()) return;
    endTurn();
  };
  const follow = (message: SdkMessage) => {
    const main = !message.parent_tool_use_id && !message.agent_id;
    if (quiet && ((message.type === 'system' && ((message.subtype === 'status' && message.status === 'requesting') || String(message.subtype).startsWith('hook_')))
      || ((message.type === 'assistant' || message.type === 'user') && main))) quiet = false;
    // A command Claude Code starts, a request, or a reply of the main thread is work under way, even before its first
    // message: a slow request can still ask for permission, so the turn does not end at a rest that came before it.
    const lifecycle = message as { type: string; state?: unknown };
    if ((lifecycle.type === 'command_lifecycle' && lifecycle.state === 'started') || (message.type === 'assistant' && main)
      || (message.type === 'system' && message.subtype === 'init')) {
      busy = true;
      turnOver = false;
      formOnly = false;
    }
    if (message.type === 'result' && main) {
      busy = false;
      if (!quiet) turnOver = true;
      review();
    }
    if (message.type !== 'system') return;
    if (message.subtype === 'session_state_changed' && message.state === 'idle') {
      busy = false;
      turnOver = true;
      review();
    }
    // A note is taken when Claude Code says it took it (`receipt`). Only a CLI that sends no receipt (no
    // `msg_lifecycle_v1`) has its notes, and the turn's prompt, counted taken here, at the next request, as Claude Code
    // folds a plain note into it; a command (`/context`, a skill) it holds to the turn's end would be early.
    if (message.subtype === 'status' && message.status === 'requesting') {
      if (!capabilities.includes('msg_lifecycle_v1')) took(queued.keys());
      busy = true;
      formOnly = false;
      turnOver = false;
      review();
    }
  };
  // Claude Code's own receipt for a note it took (each `uuid` Poly gave it): `command_lifecycle` `started` for it, which a
  // plain note gets as it is folded into the next request and a command (`/context`, a skill) only as it runs, once the
  // turn has ended (its docs, interactive mode: "Claude Code holds them until the turn ends"); the replay of its uuid
  // (`--replay-user-messages`); or a reply or result naming it (`user_message_uuids`). Whichever comes first. Its final
  // state can come with no `started` before it ("Not a strict pairing: a terminal state may arrive for a command_uuid that
  // never emitted 'started'", the CLI's frame docs): `completed`, its turn ended cleanly, is a receipt too; `cancelled`,
  // `refused` or `discarded`, for a note Poly is not taking back itself (`withdrawing`), says Claude Code will not run it,
  // so the turn waits for it no more (`review`) and the engine gives it back to the box, given to no agent.
  const withdrawing = new Set<string>();
  // The turn's own message (its prompt, or one joined to a turn Claude Code started, `queued` false) is waited for as a
  // note is. Claude Code's final state for one it says it will not run (2.1.340 and 2.1.353: `cancelled` by an interrupt
  // with `cancel_queued`, which is Stop's, `refused` by its receive-side policy, `discarded` as its session ends) ends
  // the turn with nothing more to come: failed, saying so, unless Stop did it. Any final state at rest, where nothing
  // of the main thread is under way to end the turn by its result (`busy`), lets the turn end now: `completed` comes
  // after the result of the turn that took it, or alone ("control-request ACKs, duplicate deliveries").
  const receipt = (frame: { type?: string; state?: unknown; command_uuid?: unknown }) => {
    if (frame.type !== 'command_lifecycle' || typeof frame.command_uuid !== 'string' || !queued.has(frame.command_uuid)) return;
    const id = frame.command_uuid;
    if (frame.state === 'started') took([id]);
    else if (frame.state === 'completed') {
      took([id]);
      if (!busy) turnOver = true;
      review();
    } else if ((frame.state === 'cancelled' || frame.state === 'refused' || frame.state === 'discarded') && !withdrawing.has(id)) {
      if (queued.get(id) === false && !cancelled()) unrun = new Error(`Claude Code did not run this message (${frame.state}).`);
      if (queued.get(id)) callbacks.untaken(id);
      queued.delete(id);
      sending.delete(id);
      if (!busy) turnOver = true;
      review();
    }
  };

  // What Claude Code has told of its tasks (shells, sub-agents, monitors, workflows), each still live, by its id. The
  // whole list goes to the engine at each change, between turns too, and the engine keeps a process that holds one.
  // `background_tasks_changed` is what runs in the background, to be taken whole (`sdk.d.ts:3837-3838`); the task
  // messages also name work a turn waits for, such as a sub-agent, which can be stopped too. A task that is not
  // activity (`ambient`) is left out, as the SDK says a host should (`:3863`). A task's end has one writer, Claude
  // Code's `task_notification`, which is passed on before the list that no longer holds the task (`tasks`,
  // `src/worker-types.ts`): `track` only says whether the list changed, and the message loop sends it after the
  // message. A final `task_updated` comes just before its notification, so the task stays listed until then (`ending`),
  // whatever the background set says meanwhile; only Claude's idle state, where Claude Code reported no end, takes it
  // out without one.
  const running = new Map<string, LiveTask>();
  let background = new Set<string>();
  const ending = new Set<string>();
  // Each sub-agent's name, for as long as the process lives: the request of one that asks carries it.
  const subagents = new Map<string, string>();
  const keep = (task: SdkTask, listed = false) => {
    const known = running.get(task.task_id);
    const live: LiveTask = {
      id: task.task_id, type: task.task_type ?? known?.type ?? null, agentType: task.subagent_type ?? known?.agentType ?? null,
      description: task.description ?? known?.description ?? '', parent: task.parent_task_id ?? known?.parent ?? null, state: known?.state ?? 'running',
      startedAt: known?.startedAt ?? new Date().toISOString(), prompt: (typeof task.prompt === 'string' && task.prompt.trim() ? task.prompt : null) ?? known?.prompt ?? null,
      tools: known?.tools ?? null, tokens: known?.tokens ?? null, latest: known?.latest ?? null,
      background: known?.background === true || task.is_backgrounded === true || listed,
    };
    running.set(live.id, live);
    if (live.type === 'local_agent') subagents.set(live.id, taskName(live));
  };
  // Takes a message into the list; true where the list changed and is to be sent.
  const track = (message: SdkMessage): boolean => {
    if (message.type !== 'system') return false;
    const id = message.task_id;
    if (message.subtype === 'background_tasks_changed' && Array.isArray(message.tasks)) {
      const now = new Set<string>();
      for (const task of message.tasks) {
        if (task.ambient) running.delete(task.task_id);
        else { now.add(task.task_id); keep(task, true); }
      }
      for (const gone of background) if (!now.has(gone) && !ending.has(gone)) running.delete(gone);
      background = now;
      return true;
    }
    if (message.subtype === 'task_started' && id) {
      if (message.ambient) return false;
      keep({ ...message, task_id: id });
      return true;
    }
    if (message.subtype === 'task_updated' && id && running.has(id)) {
      const task = running.get(id)!;
      const status = message.patch?.status;
      if (status === 'completed' || status === 'failed' || status === 'killed') {
        ending.add(id);
        return false;
      }
      if (status) task.state = status === 'running' ? 'running' : 'waiting';
      if (message.patch?.description) task.description = message.patch.description;
      if ((message.patch as { is_backgrounded?: unknown } | undefined)?.is_backgrounded === true) task.background = true;
      return true;
    }
    // Claude Code's own count of a task's tool uses, tokens and latest tool, as its panel under the prompt shows them.
    if (message.subtype === 'task_progress' && id && running.has(id)) {
      const task = running.get(id)!;
      const counts = message.usage as { total_tokens?: unknown; tool_uses?: unknown } | undefined;
      if (typeof counts?.total_tokens === 'number') task.tokens = counts.total_tokens;
      if (typeof counts?.tool_uses === 'number') task.tools = counts.tool_uses;
      if (typeof message.last_tool_name === 'string' && message.last_tool_name) task.latest = message.last_tool_name;
      // A sub-agent's progress names what it does now ("Running the tests"), which is its latest activity, not its name:
      // its name is its type and its task (`taskName`), kept consistent from start to end.
      if (typeof message.description === 'string' && message.description) {
        if (task.type === 'local_agent') task.latest = message.description;
        else task.description = message.description;
      }
      return true;
    }
    if (message.subtype === 'task_notification' && id) {
      ending.delete(id);
      return running.delete(id);
    }
    if (message.subtype === 'session_state_changed' && message.state === 'idle') {
      // Work a turn waits for cannot outlive the turn, so once Claude is idle what still runs is in the background set,
      // and an end Claude Code did not report leaves no task behind (`sdk.d.ts:3838`).
      const ended = [...running.keys()].filter(key => !background.has(key));
      for (const key of ended) { running.delete(key); ending.delete(key); }
      return ended.length > 0;
    }
    return false;
  };
  // Tools answered here. Declining one is an answer Claude carries on from, unlike a request that never got through.
  const declined = new Set<string>();
  const todos = claudeTodos();
  // What the running CLI says it supports, from each turn's `init` (`sdk.d.ts`, `SDKSystemMessage.capabilities`).
  let capabilities: string[] = [];
  // The session's permission mode as Claude Code last named it (`init`, `status`).
  let named: PermissionMode | null = null;

  // Whether the person's settings hold an ask rule for a tool (`Bash`, `Bash(…)`); taken as one where they cannot be read.
  const rulesAsk = async (toolName: string): Promise<boolean> => {
    try {
      const rules = (await sdk.resolveSettings({ cwd: config.workspace })).effective.permissions?.ask ?? [];
      return rules.some(rule => rule === toolName || rule.startsWith(`${toolName}(`));
    } catch { return true; }
  };
  // The tools a hook of the person's has asked about in this process. Its answer (`hook_response`) comes before the ask it
  // leads to but names no call, so from the first one on each ask of that tool waits for them, as with a rule of theirs.
  const hookAsked = new Set<string>();
  // The wait for a context reading, the one time the message loop falls behind: an ask can overtake its hook's answer.
  let measuring: Promise<void> | null = null;
  const caughtUp = async (): Promise<void> => {
    do {
      await measuring;
      await new Promise(resolve => setImmediate(resolve));
    } while (measuring);
  };
  // Whether an ask is Claude Code's own check in Bypass permissions, and nothing of the person's asks with it (`decide`).
  const isOwnCheck = async (toolName: string, request: Parameters<CanUseTool>[2]): Promise<boolean> => {
    const why = (request as { decisionReasonType?: string }).decisionReasonType;
    if (request.matchedAskRule) return false;
    if (why !== 'safetyCheck' && (why !== 'subcommandResults' || !request.decisionReason?.trim() || await rulesAsk(toolName))) return false;
    await caughtUp();
    return named === 'bypassPermissions' && !hookAsked.has(toolName);
  };
  const decide = async (toolName: string, input: Record<string, unknown>, request: Parameters<CanUseTool>[2], id: string): Promise<PermissionResult> => {
    // The sub-agent that asks, where one does, by the name Claude Code gave it (`sdk.d.ts:296-297`).
    const sub = request.agentID ? { id: request.agentID, name: subagents.get(request.agentID) ?? request.agentID } : null;
    if (toolName === 'AskUserQuestion') {
      // The questions wait like an approval; skipped, they are refused in Claude Code's own words.
      const questions = claudeQuestions(input);
      const answers = questions.length ? await question({ id, questions, sub }) : null;
      return answers
        ? { behavior: 'allow', updatedInput: { ...input, ...claudeAnswers(input, answers, capabilities.includes('ask_user_question_unanswered_v1')) } }
        : { behavior: 'deny', message: refusal() };
    }
    // Bypass permissions still asks before a removal Claude Code cannot tell is safe, whatever its own switch for running
    // those unasked says, wherever a host can be asked, as in every chat here. `ownCheck` marks such an ask, which the
    // engine answers itself where the person chose never to be asked (`Settings.bypassNeverAsks`). Claude Code marks it a
    // safety check (`decisionReasonType`, given at run time and not in `sdk.d.ts`), or, for a removal inside a longer
    // command, `subcommandResults` with that check's own warning as the reason ("the wrapper itself has no text",
    // `sdk.d.ts`, `decision_reason`). An ask the person's own rule or hook demands comes as `rule`, `hook` or a
    // `subcommandResults` with no reason, and a safety check their rule also matched carries `matchedAskRule` ("the
    // user's stated intent is a human prompt", `sdk.d.ts`): each waits for them. A `subcommandResults` says nothing of a
    // rule that matched another part of the command, nor either kind of a hook that asked about the same call, so where
    // they have such a rule or hook for the tool it waits too (`rulesAsk`, `hookAsked`).
    const ownCheck = await isOwnCheck(toolName, request);
    // The request as Claude Code puts it: its own words where it gives them, and whether it opens on its decline
    // (`sdk.d.ts:262-290`). Every refusal takes the user's note, as the CLI's own "No, and tell Claude what to do
    // differently" does.
    const desc = request.description?.trim() || '';
    // An ask auto mode could not check comes with Claude Code's own reason ("Auto mode can't check actions in this
    // session, so this one needs your approval"), shown as any other.
    const reason = request.decisionReason?.trim() || '';
    const description = desc && reason && !desc.includes(reason) ? `${desc} (${reason})` : (desc || reason || null);
    const ask = {
      id, kind: toolName, input, sub,
      title: request.title ?? null, description, displayName: request.displayName ?? null,
      defaultDeny: request.defaultToNo === true, note: true, ownCheck,
    };
    if (toolName === 'ExitPlanMode') {
      // Claude asks to leave plan mode with its plan (which Claude Code reads from its plan file into the request) and
      // sends no choices with it: the card offers its plan dialog's (`claudePlanChoices`), under that dialog's title.
      const plan = typeof input.plan === 'string' ? input.plan : '';
      const written = Boolean(plan.trim());
      const choices = claudePlanChoices(plan, await planModes(written));
      const answer = await approval({
        ...ask, plan, choices, note: written,
        title: written ? 'Ready to code?' : 'Exit plan mode?', description: written ? description : 'Claude wants to exit plan mode',
      });
      if (!answer.allow) return { behavior: 'deny', message: refusal(answer.note) };
      const picked = (choices.find(choice => choice.id === answer.choice && choice.kind !== 'deny') ?? choices[0]).id as PermissionMode;
      current = { ...current, mode: 'edit', plan: false };
      // Each choice as Claude Code's dialog answers it: the plan unedited (`updatedInput` empty, so that Claude Code
      // drops the plan it put in the request and reads its plan file, as for a plan the user did not edit), with the
      // session's mode set by the row's own update (`setMode`, for the session). Auto mode's row has none: the dialog
      // moves the session to auto mode itself, through its mode change, which a host asks for by `setPermissionMode`;
      // where Claude Code refuses it, the tool goes back to the mode before plan mode or to `default`, as it does when
      // auto mode cannot be resumed, and the chat is told why.
      if (picked === 'auto') {
        try {
          await stream!.setPermissionMode('auto');
          mode('auto');
        } catch (error) {
          event({ type: 'relay.notice', text: `Claude Code did not switch to auto mode: ${(error as Error).message}`, displayOnly: true });
        }
        return { behavior: 'allow', updatedInput: {} };
      }
      return { behavior: 'allow', updatedInput: {}, updatedPermissions: [{ type: 'setMode', mode: picked, destination: 'session' }] };
    }
    // Claude Code's "don't ask again" choice, in its words, returning the suggestions it covers unchanged when taken;
    // Claude Code writes each to the session or the settings file it names (`claudeLasting`). A request marked
    // `suppressAlwaysAllowRule` offers none, not even for the session, as Claude Code saves nothing from its answer
    // (`sdk.d.ts:286-290`); nor one marked `autoModeUnchecked`, auto mode's safety check not having run, where "an allow
    // covers this call only" (`sdk.d.ts`, `autoModeUnchecked`).
    const lasting = request.suppressAlwaysAllowRule || request.autoModeUnchecked ? [] : claudeLasting(toolName, request.suggestions ?? [], config.workspace);
    const offered = new Map(lasting.map((choice, index) => [`lasting-${index}`, choice.updates]));
    const answer = await approval({
      ...ask, choices: [
        { id: 'once', kind: 'once', label: 'Approve' },
        ...lasting.map((choice, index): ApprovalChoice => ({
          id: `lasting-${index}`, kind: choice.updates.every(update => update.destination === 'session') ? 'session' : 'always', label: choice.label,
        })),
        { id: 'deny', kind: 'deny', label: 'Deny' },
      ],
    });
    if (!answer.allow) return { behavior: 'deny', message: refusal(answer.note) };
    const updates = answer.choice ? offered.get(answer.choice) : undefined;
    return { behavior: 'allow', updatedInput: input, ...(updates ? { updatedPermissions: updates } : {}) };
  };
  // The session's own permission mode, as it last reported one outside plan mode while on CLI settings.
  let reported: PermissionMode | null = null;
  // The model the session runs, as each turn's `init` names it.
  let sessionModel: string | null = null;
  // What the plan dialog offers this session, by Claude Code's own tests. Bypass: the process was started able to
  // bypass permissions (`launchOptions`, Full access) and settings do not disable it (`isBypassPermissionsModeAvailable`).
  // Auto mode: the session's model supports it (`supportsAutoMode`, Claude Code's own test of the model) and settings do
  // not disable it (`disableAutoMode`); a list that cannot be read offers none. Back to auto mode, for a request with no
  // plan: the session ran in auto mode before plan mode, the mode the chat or the session's own settings give it.
  const planModes = async (written: boolean): Promise<PlanModes> => {
    let settings: Awaited<ReturnType<typeof sdk.resolveSettings>>['effective'] | null = null;
    try { settings = (await sdk.resolveSettings({ cwd: config.workspace })).effective; } catch (error) { console.error(`Claude's settings could not be read for its plan's choices: ${(error as Error).message}`); }
    const bypass = startedBypass && settings?.permissions?.disableBypassPermissionsMode !== 'disable';
    let auto = false;
    if (settings?.disableAutoMode !== 'disable' && settings?.permissions?.disableAutoMode !== 'disable') {
      try {
        const named = [sessionModel, current.model].filter((name): name is string => Boolean(name));
        const models = await stream!.supportedModels();
        const row = named.length ? models.find(model => named.includes(model.value) || (model.resolvedModel !== undefined && named.includes(model.resolvedModel)))
          : models.find(model => model.value === 'default');
        auto = row?.supportsAutoMode === true;
      } catch (error) { console.error(`Claude's models could not be read for its plan's choices: ${(error as Error).message}`); }
    }
    const resumeAuto = !written && auto && (permissionMode({ mode: 'edit', approvalPolicy: current.approvalPolicy }) ?? reported ?? (await starts(current.model).catch(() => null))?.mode) === 'auto';
    return { bypass, auto, resumeAuto };
  };
  const canUseTool: CanUseTool = async (toolName, input, request) => {
    const id = request.toolUseID || `${Date.now()}-${Math.random()}`;
    // A request the CLI withdraws, as when another device answered it (Remote Control) or its turn was stopped, aborts
    // this `signal` (`sdk.mjs`, `handleControlCancelRequest`; the cancel says nothing of why): Poly's card closes, and the
    // engine says why as far as it can tell (`engine.ts` `requestClosed`).
    const signal = (request as { signal?: AbortSignal }).signal;
    const elsewhere = new Promise<PermissionResult>(resolve => {
      if (!signal) return;
      const closed = () => {
        event({ type: 'relay.request-closed', id });
        resolve({ behavior: 'deny', message: 'Answered on another device.' });
      };
      if (signal.aborted) closed();
      else signal.addEventListener('abort', closed, { once: true });
    });
    const result = await Promise.race([decide(toolName, input, request, id), elsewhere]);
    if (result.behavior === 'deny' && request.toolUseID) declined.add(request.toolUseID);
    return result;
  };
  // An MCP server asking the person for something while its tool runs (`Options.onElicitation`, `sdk.d.ts`
  // `ElicitationRequest`): a form, or a link to open (a sign-in), put to the person on the card Codex's own come on
  // (`questions.ts` `elicitationQuestions`), and answered as they answer it: accept with what they filled in, decline, or
  // cancel when they skip it. One the card cannot show is cancelled, and the chat says so. Claude Code withdrawing it
  // (`signal`: its server took it back, its call ended or it timed out, or another device answered it) closes the card,
  // the server named (`server`). One that comes while no turn runs (its tool call over, or a server asking by itself) is
  // shown at once, as Claude Code's terminal shows its form whenever a server asks: in a turn of Claude Code's own
  // (`turnStarted`) that holds only the form (`formOnly`, `quiet`) unless the model is asked meanwhile, ended once the last form is
  // answered with nothing else under way (`asking`, `busy`), as a turn that asked the model nothing (`endTurn`). Only a
  // process being ended declines it, as the SDK declines one with no handler.
  const elicit: NonNullable<Options['onElicitation']> = async (asked, { signal, requestId }) => {
    if (!open) return { action: 'decline' };
    if (!inTurn) {
      turnStarted();
      begin();
      // A form changes nothing scheduled; a run that follows in this turn and does is marked by its own tool calls.
      touched = false;
      quiet = true;
      formOnly = true;
    }
    asking += 1;
    try {
      return await elicited(asked, signal, requestId);
    } finally {
      // The last form answered: a turn that was over meanwhile, or one that held only forms, ends now (`review`).
      asking -= 1;
      if (inTurn && !asking) {
        if ((quiet || formOnly) && !busy) turnOver = true;
        setImmediate(review);
      }
    }
  };
  const elicited = async (asked: Parameters<NonNullable<Options['onElicitation']>>[0], signal: AbortSignal, requestId: string): ReturnType<NonNullable<Options['onElicitation']>> => {
    const id = `elicitation-${requestId}`;
    const params: ElicitationParams = {
      serverName: asked.serverName, message: asked.message, mode: asked.mode, url: asked.url,
      requestedSchema: asked.requestedSchema as ElicitationParams['requestedSchema'],
    };
    const form = elicitationQuestions(params);
    if (!form) {
      event({ type: 'relay.notice', text: cannotShow(params, 'Claude Code') });
      return { action: 'cancel' };
    }
    const withdrawn = new Promise<null>(resolve => {
      const closed = () => { event({ type: 'relay.request-closed', id, server: asked.serverName }); resolve(null); };
      if (signal.aborted) closed();
      else signal.addEventListener('abort', closed, { once: true });
    });
    const answers = await Promise.race([question({ id, questions: form.questions as Question[], sub: null }), withdrawn]);
    if (signal.aborted) return { action: 'cancel' };
    // MCP's `ElicitResult`: an accepted form's values (each a string, number, boolean or list of strings, `readField`).
    const { action, content } = form.respond(answers) as { action: 'accept' | 'decline' | 'cancel'; content: Record<string, string | number | boolean | string[]> | null };
    return { action, ...(action === 'accept' && content && typeof content === 'object' ? { content } : {}) };
  };

  // Claude sums a turn up only in its result, and a turn whose process ends before it gets none, so per-message usage is
  // added up meanwhile and marked partial. A result's `modelUsage` is the session's running total: across the process's
  // turns, and in a resumed session carried on from the totals its transcript saved (the SDK's
  // `SDKResultMessage.modelUsage`, `sdk.d.ts:6158`), which `src/usage.ts` differences against the previous turn's.
  const seenUsage = new Map<string, UsageCounts>();
  let lastModelUsage: Record<string, unknown> | null = null;
  const countMessage = ({ id, usage }: ClaudeMessage) => {
    if (!id || !usage) return;
    seenUsage.set(id, usage);
    const sum = (key: string) => {
      const values = [...seenUsage.values()].map(item => item[key]).filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
      return values.length ? values.reduce((total, value) => total + value, 0) : undefined;
    };
    const totals = Object.fromEntries(USAGE_KEYS.map(([key]) => [key, sum(key)]));
    const pending = Object.fromEntries(USAGE_KEYS.map(([key, name]) => [name, sum(key)]));
    metadata({ usage: { ...totals, partial: true, ...(lastModelUsage ? { modelUsage: lastModelUsage, pendingUsage: pending } : {}) } });
  };

  // After each turn, ask this process for context usage with `detail: 'summary'`, which "answers from the last
  // response's usage and local estimates without the per-category token-count calls" (`sdk.d.ts:3141-3152`), so no
  // network request is made; never `'full'`, which calls the token-count API. Its `percentage` is the share used
  // (`:4117`), passed straight through as the CLI's own figure without extra arithmetic. A process that does not answer
  // within 5 s leaves the turn's reading as it was, and the turn goes on to its end.
  const contextLeft = async (stream: Query): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      const reading = await Promise.race([
        stream.getContextUsage({ detail: 'summary' }),
        new Promise<null>(resolve => { timer = setTimeout(resolve, 5000, null); }),
      ]);
      if (!reading || typeof reading.percentage !== 'number' || !Number.isFinite(reading.percentage)) return;
      metadata({
        contextUsage: {
          used: reading.totalTokens ?? null, capacity: reading.rawMaxTokens ?? null, percent: reading.percentage, sense: 'used', model: reading.model || null,
          source: 'claude-context-summary', estimated: true, windowKind: 'compaction-policy-or-model',
        },
      });
    } catch {
      // No reading: the turn keeps what it had.
    } finally {
      clearTimeout(timer);
    }
  };

  const checkpointing = await sdk.resolveSettings({ cwd: config.workspace }).then(resolved => resolved.effective.fileCheckpointingEnabled !== false, () => true);
  try {
    const input = async function* (): AsyncGenerator<SDKUserMessage> {
      for (;;) {
        const next = inbox.length ? inbox.shift() ?? null : await new Promise<SDKUserMessage | null>(resolve => { wake = resolve; });
        if (!next) return;
        yield next;
      }
    };
    const options: Options = {
      includeHookEvents: true,
      cwd: config.workspace,
      // The project's additional folders that exist, passed via Claude Code's `--add-dir` option (`sdk.d.ts:1603-1607`).
      ...(config.folders?.length ? { additionalDirectories: [...config.folders] } : {}),
      pathToClaudeCodeExecutable: config.bin,
      // Poly names itself as the SDK's host app by the SDK's own variable (`sdk.d.ts`, `Options.env`,
      // `CLAUDE_AGENT_SDK_CLIENT_APP`), as it names itself to Codex (`src/codex.ts`, `CLIENT_INFO`), so a hook or mod can
      // tell an interactive chat from a script's run. Claude Code sends it only in its `x-client-app` request header and
      // User-Agent; it reaches no model.
      env: { ...cleanClaudeEnv(), CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1', CLAUDE_AGENT_SDK_CLIENT_APP: CLIENT_APP },
      ...launchOptions(config),
      // Claude names the tasks it has scheduled (wake-ups, loops, crons) to a host each time it stops by itself (`sdk.d.ts:10119-10121`),
      // and the engine keeps a process that holds one. A session hook, beside the user's own; it changes nothing.
      hooks: {
        Stop: [{
          hooks: [async input => {
            if (input.hook_event_name !== 'Stop') return {};
            hookRan = true;
            if (input.session_crons) scheduled(input.session_crons.length);
            return {};
          }],
        }],
      },
      includePartialMessages: true,
      // `replay-user-messages` re-emits each user message a turn takes (`claude --help`), so messages sent from another
      // device via Remote Control reach the chat; it reaches no model.
      // `chrome` enables Claude in Chrome when the user's `claudeInChromeDefaultEnabled` setting is on: non-interactive
      // Agent SDK sessions skip the setting unless `--chrome` (or `CLAUDE_CODE_ENABLE_CFC=1`) is passed explicitly.
      extraArgs: {
        'replay-user-messages': null,
        ...((config as { claudeChrome?: boolean }).claudeChrome === true ? { chrome: null } : {}),
      },
      ...(config.effort ? { effort: config.effort as EffortLevel } : {}),
      // Claude Code's own file checkpoints, which its `/rewind` restores code from (`Options.enableFileCheckpointing`): on,
      // as its terminal keeps them, unless the person's settings turn them off (`fileCheckpointingEnabled`).
      ...(checkpointing ? { enableFileCheckpointing: true } : {}),
      ...(resumed ? { resume: resumed } : {}),
      // After the user edited the last message, resume only up to the last kept turn's last message via Claude Code's
      // `resumeSessionAt` (`sdk.d.ts`, "only resume messages up to and including the message with this UUID"), as T3 Code
      // rolls back sessions (`ClaudeAdapterV2.ts`, `resolveClaudeRollbackResumeSessionAt`). Claude Code writes what
      // follows after that message in its own transcript; Poly rewrites no session file.
      ...(back?.at ? { resumeSessionAt: back.at } : {}),
      // With a withdrawal the main chat's next turn would resume past (`rewind`), the fork starts at the same message
      // (`resumeSessionAt`, above), so the side chat's session holds nothing the main chat withdrew.
      // A side chat's first turn forks the main chat's session via Claude Code's own `forkSession` (`sdk.d.ts`), with
      // nothing added to Claude Code's prompt, persisted as a normal session; where it forks none, a new session starts
      // (`src/engine.ts`, `sideAnew`). A bare Remote Control process given a switch note forks the same way with the
      // engine's fork id (`WorkerConfig.fork`; SDK `sessionId`) so the chat's log names the fork from its start.
      ...(((config.side && resumed === config.sessionId) || config.fork) && resumed ? { forkSession: true, ...(config.fork ? { sessionId: config.fork } : {}) } : {}),
      // A sub-agent continued as a session of its own runs as its own agent type (`WorkerConfig.agentType`).
      ...(config.agentType ? { agent: config.agentType } : {}),
      // A model or effort that was not chosen is not given at the start, so Claude Code's own setting applies. Where a
      // resumed session held a model, `go` then gives the person's own before the first message (`take`, `ownModel`).
      ...(config.model ? { model: config.model } : {}),
      // `agentProgressSummaries` stays off: it forks a sub-agent's conversation about every 30 s, making extra model
      // requests that a terminal session would not make (`sdk.d.ts:2150-2165`).
      canUseTool,
      // Where auto mode's safety check cannot run, Claude Code asks the person, as its terminal does, rather than refusing
      // the call (`Options.askWhenAutoModeCannotCheck`); such an ask comes marked `autoModeUnchecked` (`decide`).
      askWhenAutoModeCannotCheck: true,
      // Poly stops each background task by Claude Code's own `stop_task` (its Stop on a task, and Stop all sub-agents,
      // `controls`), so Stop ends the turn alone and spares running background sub-agents, as Esc does in Claude Code's
      // terminal ("Interrupted", the agent runs on); without the declaration an interrupt kills them
      // (`Options.perTaskStopAffordance`).
      perTaskStopAffordance: true,
      // An MCP server's form or sign-in link goes to the person, as Claude Code's terminal shows it (`elicit`); without a
      // handler the SDK declines every one.
      onElicitation: elicit,
    };
    const cliStartedAt = new Date().toISOString();
    const claude = sdk.query({ prompt: input(), options });
    stream = claude;
    metadata({ cliStartedAt });
    // Whether the user wants Remote Control on: a process started for it does, until turned off (`controls`), so a
    // deferred turn-on waiting for the switch note to finish does not re-enable it.
    let wanted = config.bare === 'remote-control';
    // Controls the engine can invoke on this process, between turns too: stopping a task (`stopTask`, `sdk.d.ts:3341-3344`);
    // reading a shell's or monitor's latest output (`getTaskOutput`, declared in request types at `sdk.d.ts:4392-4420`);
    // and reading a sub-agent's messages (`getSubagentMessages`, `sdk.d.ts:973`). Claude Code has no ACP selectors.
    controls({
      stopTask: id => claude.stopTask(id),
      // Stop all sub-agents, as Claude Code's `Ctrl+X Ctrl+K` stops its running sub-agents (its docs, interactive mode):
      // its own `stopTask` for each, the SDK having no request for all at once. One that ended meanwhile is no failure;
      // any other refusal is said in Claude Code's words. Its commands each keep their own Stop.
      stopAll: async ({ agents }) => {
        if (!agents) throw new Error('Claude Code stops each of its commands by its own Stop.');
        const ids = [...running.values()].filter(task => task.type === 'local_agent').map(task => task.id);
        const results = await Promise.allSettled(ids.map(id => claude.stopTask(id)));
        const failed = results.flatMap((result, index) => (result.status === 'rejected' && running.has(ids[index]) ? [`${subagents.get(ids[index]) ?? ids[index]}: ${(result.reason as Error).message}`] : []));
        if (failed.length) throw new Error(`Claude Code did not stop ${failed.join('; ')}`);
      },
      taskOutput: async id => (await (claude as unknown as { getTaskOutput(taskId: string): Promise<{ output: string }> }).getTaskOutput(id)).output,
      subagent: async id => {
        if (!session) throw new Error('Claude has not reported its session yet.');
        return readClaudeSubagent(session, id, config.workspace);
      },
      setOption: async () => { throw new Error('Claude has no selectors of an ACP agent.'); },
      // Claude Code's own file rewind (`Query.rewindFiles`, what its `/rewind` restores code by), on this process where it
      // holds the session asked for: the engine starts one of its own for any other (`rewind-service.ts`).
      rewindFiles: async (asked, checkpoint, dryRun) => {
        if (!session || asked !== session) return { other: true };
        return claude.rewindFiles(checkpoint, { dryRun });
      },
      // Claude Code's own rewind of a running session (`rewind_conversation`, undeclared in `sdk.d.ts` as `send_now` is),
      // which its terminal's Esc right after sending and `/rewind` match (measured, 2.1.357): what it had running before that
      // point runs on, and a sub-agent started after it is stopped. A prompt it never took is not found, and nothing of it is
      // to take back. One before a compaction is left to a start (`takenBack`): the summary, which a later resume of the
      // session is given, holds it.
      rewind: async (asked, turns) => {
        if (asked !== session || inTurn) return false;
        for (const { prompt, answered } of turns) {
          const at = prompt ? prompts.get(prompt) : undefined;
          if (answered && !prompt || compactions > (at?.compactions ?? (answered ? 0 : compactions))) return false;
          if (!prompt) continue;
          const { response } = await (claude as unknown as { request(body: Record<string, unknown>): Promise<{ response?: { rewound?: unknown; reason?: unknown } }> })
            .request({ subtype: 'rewind_conversation', target_message_uuid: at?.first ?? prompt, ...(lastPrompt ? { last_seen_user_message_uuid: lastPrompt } : {}) });
          if (response?.rewound === true) return true;
          if (answered || response?.reason !== 'target_not_found') return false;
        }
        return true;
      },
      // The session's name, as the app that hosts Claude Code renames it: its `rename_session` with `source: 'host'`,
      // which Claude Code counts as the user's own rename (`sdk.d.ts`, `SDKControlRenameSessionRequest`), and refuses for
      // a session this process has moved off.
      renameSession: async (asked, title) => {
        if (!session || asked !== session) return { other: true };
        await (claude as unknown as { renameSession(title: string, sessionId: string): Promise<void> }).renameSession(title, asked);
        return undefined;
      },
      // A permission choice, given to the live session at once, in a turn or between two.
      setMode: part => choose(part, true),
      // The session's MCP servers now, and reconnecting one, by Claude Code's own calls (`sdk.d.ts:3139`, `:3278`), as
      // `/mcp` shows and reconnects them; a reconnect that fails throws Claude Code's own words.
      mcpStatus: async () => (await claude.mcpServerStatus()).map(server => ({ name: server.name, status: server.status })),
      reconnectMcp: name => claude.reconnectMcpServer(name),
      // Honors what the user last asked for (`wanted`), including if they turned it off while a switch note was still
      // being delivered: nothing has been asked of the CLI yet, so off takes effect at once.
      remoteControl: on => {
        wanted = on;
        if (noting === null) return remoteControl(on);
        const state: RemoteState = { on: false, url: null, state: on ? 'connecting' : null };
        callbacks.remote(state);
        return Promise.resolve(state);
      },
      // Drops waiting notes from Claude Code's queue by uuid; any note already passed to Claude stays, and a refusal
      // throws Claude Code's own words.
      takeBack: async ids => {
        const asked = ids.filter(id => queued.get(id));
        // Claude Code's `cancelled` for each, which can come before its answer, is this act's (`receipt`), until each
        // dropped one has left `queued` here.
        for (const id of asked) withdrawing.add(id);
        try {
          const dropped = await Promise.all(asked.map(cancelQueued));
          const gone = asked.filter((_, index) => dropped[index]);
          // One sent now and taken back is no longer being sent; but where Claude Code cut the turn for it, or may have, its
          // result for the cut is still the cut's, not a stop from another device (the engine stops the turn).
          for (const id of gone) {
            queued.delete(id);
            if (sending.get(id) === 'delivering') sending.delete(id);
          }
          // Taken back while Claude is idle, nothing is left to start a request: the turn ends, once this answer has gone.
          if (gone.length) setImmediate(review);
          return gone;
        } finally {
          for (const id of asked) withdrawing.delete(id);
        }
      },
      // Send now: Claude Code's interrupt with `send_now` and the waiting message's uuid, which cuts the running tool or
      // request and runs that message next in the same session, answering `stopped`, `delivering`, or `nothing_waiting`.
      // Sent through Query's `request` method (undeclared in `sdk.d.ts`, like `cancelAsyncMessage`). Only sent when the
      // CLI advertises `interrupt_send_now_v1` in `init` capabilities (otherwise it would be read as a plain Stop), and
      // only for a message the engine gave as waiting (`queued`).
      sendNow: async id => {
        if (!inTurn || cancelled() || !queued.get(id)) return 'nothing_waiting';
        if (!capabilities.includes('interrupt_send_now_v1')) throw new Error('This Claude Code has no Send now: update Claude Code, or Stop the turn.');
        sending.set(id, 'asked');
        try {
          const answer = await (claude as unknown as { request(body: Record<string, unknown>): Promise<{ response?: { send_now?: unknown } } | undefined> })
            .request({ subtype: 'interrupt', send_now: true, message_uuid: id });
          const said = answer?.response?.send_now;
          const outcome = said === 'delivering' || said === 'nothing_waiting' ? said : 'stopped';
          if (outcome === 'nothing_waiting') sending.delete(id);
          else if (sending.has(id)) sending.set(id, outcome);
          return outcome;
        } catch (error) {
          sending.delete(id);
          throw error;
        }
      },
    });
    if (config.folders?.length) callbacks.folders(true);
    // Claude Code's Remote Control via the CLI's own `enableRemoteControl` request (undeclared in `sdk.d.ts`, called as
    // `cancelAsyncMessage` is; following Zed's `remote-control.ts`), scoped to this process alone: it ends with the
    // process. Nothing reaches the model. A failure is reported once in the CLI's words as a chat notice.
    const remoteControl = async (on: boolean): Promise<RemoteState> => {
      const text = (value: unknown) => (typeof value === 'string' && value ? value : null);
      try {
        const answer = await (claude as unknown as { enableRemoteControl(enabled: boolean, name?: string): Promise<Record<string, unknown> | undefined> }).enableRemoteControl(on);
        const state: RemoteState = { on, url: on ? text(answer?.session_url) ?? text(answer?.connect_url) : null, state: on ? 'connected' : null };
        callbacks.remote(state);
        return state;
      } catch (error) {
        const state: RemoteState = { on: false, url: null, state: null, error: `Could not ${on ? 'start' : 'stop'} Remote Control: ${(error as Error).message}` };
        callbacks.remote(state);
        return state;
      }
    };
    // The switch's note given to a process started for Remote Control on a session that lacks it (`config.note`, the
    // engine's `startBare`), as a `shouldQuery: false` user message (as `go` gives one), before Remote Control turns on
    // and before any turn, so the first message from another device or from Poly reaches a session that has it. Claude
    // Code writes it in the session and answers with init, replay, an empty result, and idle; that answer belongs to
    // the note, not a turn (`noting`). On error, Remote Control does not start and the process exits with the CLI's words.
    let noting: ((failure: string | null) => void) | null = null;
    const noted = config.bare && config.note ? new Promise<string | null>(done => { noting = done; }) : Promise.resolve(null);
    if (config.bare && config.note) {
      const uuid = randomUUID();
      own.add(uuid);
      deliver({ type: 'user', uuid: uuid as UUID, parent_tool_use_id: null, shouldQuery: false, message: { role: 'user', content: config.note } });
    }
    void noted.then(failure => {
      if (failure !== null) {
        refused = new Error(failure);
        callbacks.remote({ on: false, state: null, error: `Remote Control did not start: ${failure}` });
        close();
        return;
      }
      // A process started for Remote Control alone turns it on at once, as the CLI's `/rc` does, unless the user turned
      // it off while the note was being taken (Disconnect, `wanted`).
      if (config.bare === 'remote-control' && wanted) void remoteControl(true);
    });
    // The commands this process lists, read once it has started (`supportedCommands()`, `sdk.d.ts:3121`), then replaced
    // by each `commands_changed` (`:3875-3881`), minus the names `init` marks as bound to the terminal. A push that came
    // before the first answer is the newer list.
    let commands: SlashCommand[] | null = null;
    let terminal: string[] = [];
    const listCommands = () => { if (commands) callbacks.commands(claudeCommands(commands, terminal)); };
    claude.supportedCommands().then(list => {
      if (commands) return;
      commands = list;
      listCommands();
    }, () => {});
    // Before its message, so that a model a resumed session held and the turn does not name is cleared. A `bare`
    // process takes no prompt now (it reaches no model) and waits for the chat's next turn.
    if (config.bare) {
      const waited = callbacks.waitTurn();
      void noted.then(failure => waited.then(turn => (turn === null || failure !== null ? close() : go(turn))));
    } else void go(config);
    let ready = false;
    try {
      for await (const received of claude) {
      const raw = received as unknown as SdkMessage;
      // A message the CLI took and wrote back (`--replay-user-messages`, `isReplay`) came from elsewhere when it has a
      // sender (`sentBy`: its `origin`, no parent tool, not synthetic) and is not one of Poly's own uuids (removed on
      // echo; following Zed's `isRemoteHumanMessage`). The CLI's own user-role messages (like `<local-command-stdout>`)
      // carry no origin.
      const frame = raw as unknown as Replayed & { type: string; subtype?: string; isReplay?: boolean; isSynthetic?: boolean; uuid?: string; parent_tool_use_id?: string | null; state?: unknown; detail?: unknown };
      if (frame.type === 'user' && frame.isReplay) {
        const uuid = String(frame.uuid ?? '');
        if (uuid && !frame.parent_tool_use_id) lastPrompt = uuid;
        const sentByPoly = own.delete(uuid);
        given.delete(uuid);
        // A note of Poly's that Claude Code wrote back has been taken (`receipt`).
        if (sentByPoly && queued.has(uuid)) took([uuid]);
        const current = activeHold();
        if (sentByPoly && current?.uuid === uuid) {
          current.seen = true;
          turnOver = false;
        }
        const words = !sentByPoly && frame.parent_tool_use_id === null && !frame.isSynthetic && sentBy(frame) !== undefined ? replayWords(frame.message?.content) : null;
        if (words !== null) {
          if (!inTurn && open) {
            turnStarted();
            begin();
          }
          const from = sentBy(frame);
          event({ type: 'relay.remote-message', id: String(frame.uuid || randomUUID()), text: words, ...(from ? { from } : {}) });
        }
        continue;
      }
      const answered = raw as unknown as { subtype?: string; hook_event?: string; hook_name?: string; stdout?: string; output?: string };
      if (answered.subtype === 'hook_response' && answered.hook_event === 'PreToolUse' && hookAsks(answered.stdout || answered.output || '')) {
        hookAsked.add(String(answered.hook_name).replace(/^PreToolUse:/, ''));
      }
      // Claude Code's answer to the note given at the start (`config.note`), up to its result: belongs to the note, which
      // starts no turn (nothing else can come before it: no turn is given and Remote Control is off until it is in).
      if (noting) {
        if (raw.type === 'result') {
          const settle: (failure: string | null) => void = noting;
          noting = null;
          const answer = raw as SdkMessage & { is_error?: boolean; result?: unknown; errors?: unknown };
          const words = typeof answer.result === 'string' && answer.result ? answer.result : Array.isArray(answer.errors) ? answer.errors.join('; ') : answer.subtype ?? 'no reason given';
          settle(answer.is_error === true || answer.subtype !== 'success' ? `Claude Code did not take the chat's note (${words}).` : null);
        }
        continue;
      }
      // Another device's `/clear` (`SDKConversationResetMessage`), surfaced between turns too.
      if (frame.type === 'conversation_reset') {
        callbacks.remote({ notice: 'The conversation was cleared from another device; Claude Code goes on in a new conversation.' });
        continue;
      }
      // Remote Control's connection state (`{ state, detail, failure_kind, … }`): updates state only, with `failed` and
      // `policy_disabled` turning it off and surfacing `detail`.
      if (frame.type === 'system' && frame.subtype === 'bridge_state') {
        const state = typeof frame.state === 'string' ? frame.state : null;
        const off = state === 'failed' || state === 'policy_disabled';
        callbacks.remote({ state, ...(off ? { on: false, error: `Remote Control ${state === 'failed' ? 'failed' : 'is turned off by policy'}${typeof frame.detail === 'string' && frame.detail ? `: ${frame.detail}` : '.'}` } : {}) });
        continue;
      }
      // A turn stopped from another device ends `aborted_*` with no Stop from Poly: treat as stopped, not failed.
      // Exclude cuts Claude Code makes for a Send now message (`sending`), since the turn continues into it.
      if (raw.type === 'result' && /^aborted_/.test(String((raw as { terminal_reason?: unknown }).terminal_reason ?? '')) && !cancelled() && !sending.size) {
        event({ type: 'relay.stopped-elsewhere' });
      }
      const message: SdkMessage = raw.type === 'result' && raw.permission_denials?.length
        ? { ...raw, permission_denials: raw.permission_denials.filter(denial => !declined.has(denial.tool_use_id || '')) }
        : raw;
      // A request begins: each CLI turn opens with `init`, and each model request reports `requesting`.
      const requesting = message.type === 'system' && (message.subtype === 'init' || (message.subtype === 'status' && message.status === 'requesting'));
      if (inTurn) {
        // After Stop, a request the interrupt did not cancel is interrupted too, as is the first request of a turn whose
        // Stop came before it began.
        if (requesting && cancelled() && !hold) interrupt();
      } else if (open && (requesting || (message.type === 'assistant' && !message.parent_tool_use_id && !message.agent_id))) {
        // The main thread is working with no turn of Poly's: a background sub-agent or command it started has ended, a
        // wake-up or loop came due, or a hook woke it. In its own terminal that work runs, so it is a turn from its
        // first request on, opening with the sub-agents' ends that woke it, as the terminal shows them (`ends`). What
        // a background sub-agent does meanwhile is its own (`sub`, its row and record), and opens no turn; nor do the
        // background notices before such a turn, Claude Code's state, nor a result alone. One opened at `init` is `quiet`
        // until the run asks or shows something.
        turnStarted();
        begin();
        quiet = message.type === 'system' && message.subtype === 'init';
      }
      if (inTurn && requesting) for (const text of ends.splice(0)) event({ type: 'relay.notice', text, displayOnly: true, agentEnd: true });
      if (message.type === 'system' && message.subtype === 'task_notification' && message.task_id) {
        const task = running.get(message.task_id);
        if (task?.type === 'local_agent' && !task.parent && task.background) ends.push(agentEnded(task, message.status, (message.usage as { duration_ms?: unknown } | undefined)?.duration_ms));
      }
      if (message.type === 'system' && message.subtype === 'session_state_changed' && message.state === 'idle') ends.length = 0;
      if (message.type === 'system' && message.subtype === 'init' && message.session_id) session = message.session_id;
      // The folder the session works in, as Claude Code names it at each turn's start, and at once when the session's own
      // EnterWorktree or ExitWorktree moves it: the chat follows the session there (`engine.ts` `follow`).
      if (message.type === 'system' && message.subtype === 'init' && typeof message.cwd === 'string' && message.cwd) callbacks.folder?.(message.cwd);
      if (message.type === 'assistant' && !message.parent_tool_use_id && !message.agent_id) {
        for (const block of message.message?.content ?? []) if (block.type === 'tool_use' && block.id && WORKTREE_TOOLS.has(String(block.name))) worktreeCalls.set(block.id, String(block.name));
      }
      const moved = worktreeCalls.size ? movedTo(message, worktreeCalls) : null;
      if (moved) callbacks.folder?.(moved);
      if (message.type === 'system' && message.subtype === 'compact_boundary') compactions++;
      if (message.type === 'system' && message.subtype === 'init') capabilities = Array.isArray(message.capabilities) ? message.capabilities : [];
      // A command list replaced whole, or the terminal-bound names as each turn's `init` gives them.
      if (message.type === 'system' && message.subtype === 'commands_changed' && Array.isArray(message.commands)) {
        commands = message.commands;
        listCommands();
      }
      if (message.type === 'system' && message.subtype === 'init') {
        const bound = Array.isArray(message.terminal_slash_commands) ? message.terminal_slash_commands : [];
        if (JSON.stringify(bound) !== JSON.stringify(terminal)) {
          terminal = bound;
          listCommands();
        }
      }
      // A main-thread reply, or the result, names each send it answers by its uuid, "so a consumer that sent any of them
      // can bind this reply to its own send by finding its uuid anywhere in the list" (`sdk.d.ts:3755`, `:5824`, `:6038`).
      if (queued.size && (message.type === 'result' || ((message.type === 'assistant' || message.type === 'stream_event') && !message.parent_tool_use_id && !message.agent_id))) {
        took(message.user_message_uuids ?? (message.user_message_uuid ? [message.user_message_uuid] : []));
      }
      if (queued.size) receipt(frame as { type?: string; state?: unknown; command_uuid?: unknown });
      const listed = track(message);
      if (message.type === 'assistant' && message.message) {
        if (message.message.content?.some(block => block.type === 'tool_use' && SCHEDULING.includes(String(block.name)))) {
          touched = true;
          hookRan = false;
        }
        // Not a subagent's, and not a message Claude Code writes itself (an API error, say), which it names `<synthetic>`.
        const by = message.message.model;
        if (!message.parent_tool_use_id && !message.agent_id && by && by !== '<synthetic>' && !models.includes(by)) models.push(by);
        countMessage(message.message);
        const reading = !message.parent_tool_use_id && !message.agent_id ? claudeRequestContext(message.message.usage) : null;
        if (reading) metadata({ contextUsage: { ...reading, model: message.message.model || null } });
      }
      if (message.type === 'stream_event' && (message.event?.content_block?.type === 'thinking' || message.event?.delta?.type === 'thinking_delta')) {
        event({ type: 'relay.progress', phase: 'reasoning' });
      }
      if (message.type === 'system' && message.subtype === 'status' && message.status === 'compacting') event({ type: 'relay.progress', phase: 'compacting' });
      // The session's permission mode, each time Claude Code names it (`init` at each turn's start, or `status` on any
      // change: Accept edits after a choice for the session that sets it, or the mode a plan's approval set).
      if (message.type === 'system' && (message.subtype === 'status' || message.subtype === 'init') && message.permissionMode && !settling) {
        // If the session left plan mode externally (e.g., approved in SITREP or over Remote Control), follow it here as
        // we do for local approvals (`canUseTool`) so the next turn does not re-enter plan mode (`take`).
        if (message.permissionMode !== 'plan' && permissionMode(current) === 'plan') current = { ...current, mode: 'edit', plan: false };
        mode(message.permissionMode);
        named = message.permissionMode;
        if (message.permissionMode !== 'plan' && !permissionMode(current)) reported = message.permissionMode;
      }
      // Why Fast mode is not serving ("Fast mode disabled · Out of usage credits"), which Claude Code says every turn: shown once.
      if (message.type === 'system' && message.subtype === 'notification' && String(message.key).startsWith('fast-mode') && message.text && message.text !== fastTold) {
        fastTold = message.text;
        event({ type: 'relay.notice', text: message.text, displayOnly: true, agentEnd: true });
      }
      if (message.type === 'rate_limit_event' && message.rate_limit_info) {
        const reading = planUsage(message.rate_limit_info);
        if (reading.windows.length) usage(reading);
      }
      if (message.type === 'system' && message.subtype === 'init') {
        sessionModel = message.model || null;
        metadata({
          effectiveModel: message.model || 'unknown', transport: 'sdk',
          effectiveEffort: message.effort ?? current.effort ?? null, ...(!ready ? { sessionReadyAt: new Date().toISOString() } : {}),
        });
        ready = true;
        // The session's MCP servers and their states, whole, as each turn's `init` names them (`sdk.d.ts:6322-6330`).
        if (Array.isArray(message.mcp_servers)) {
          callbacks.mcp(message.mcp_servers.filter(server => typeof server?.name === 'string').map(server => ({ name: server.name, status: String(server.status ?? '') })));
        }
      }
      // The context reading as Claude Code sends it (unsolicited): tokens in use, window, and percentage used, passed
      // through verbatim as reported (`SDKContextUsage`, `sdk.d.ts:3921-3941`). Attached to `/context` results only (`:3795-3798`).
      if (message.context_usage && !message.parent_tool_use_id) {
        const { total_tokens: used, raw_max_tokens: capacity, percentage: percent } = message.context_usage;
        const shown = typeof percent === 'number' && Number.isFinite(percent) ? percent : null;
        metadata({
          contextUsage: {
            used: used ?? null, capacity: capacity ?? null, model: message.context_usage.model, percent: shown, ...(shown !== null ? { sense: 'used' as const } : {}),
            source: 'claude-context-report', estimated: true, windowKind: 'compaction-policy-or-model',
          },
        });
      }
      if (message.type === 'result') {
        // Headed by the models that wrote the turn's replies; with none, what `init` reported stands. The usage counters
        // also count Claude Code's own requests and what a resumed session used before, so they name no heading.
        metadata({
          ...(models.length ? { effectiveModel: models.join(', ') } : {}),
          ...(message.usage || message.modelUsage ? { usage: { ...message.usage, ...(message.modelUsage ? { modelUsage: message.modelUsage } : {}) } } : {}),
          costUSD: message.total_cost_usd,
        });
        lastModelUsage = message.modelUsage || null;
        seenUsage.clear();
        // Read context summary before the turn ends so it attaches to this turn.
        measuring = contextLeft(claude);
        await measuring;
        measuring = null;
      }
      // The sub-agent a message belongs to, where Claude Code names it: its own messages carry `agent_id` or
      // `parent_tool_use_id`, and a task message names a sub-agent by its task id, which is its agent id. With it the
      // worker passes the message on between turns too (`ChildMessage`, `src/worker-types.ts`).
      const sub = message.agent_id
        ?? (message.task_id && subagents.has(message.task_id) ? message.task_id : undefined)
        ?? (typeof message.parent_tool_use_id === 'string' && message.parent_tool_use_id ? message.parent_tool_use_id : undefined);
      const hook = !sub ? conversationHook(message, 'claude') : null;
      if (hook?.status === 'blocked' && message.subtype === 'hook_response') unsaid = hook;
      else if (hook) {
        if (message.subtype === 'informational') {
          unsaid = null;
          hook.message = endedPrompt(raw as { level?: unknown; content?: unknown }, hook.status === 'stopped');
        }
        event({ type: 'conversation.hook', hook });
      } else if (unsaid && !sub && (message.type === 'assistant' || message.type === 'result')) {
        event({ type: 'conversation.hook', hook: { ...unsaid, message: endedPrompt(null) } });
        unsaid = null;
      }
      // Passed on before the list it changed (a task's end before the list without it) and before `follow`, which can end
      // the turn on this message (a result, or the idle state).
      // Claude Code omits `isReplay` for `<bash-stdout>` messages, but still names the message uuid on `init`, `result`,
      // and `command_lifecycle`; gate `hold` on seeing that uuid so an unrelated background-task idle cannot resolve early.
      // The entry is written at its result naming it or its lifecycle `completed` (`settled`, `apart`).
      const held = activeHold();
      let settled = false;
      if (held?.uuid) {
        const lifecycle = frame.type === 'command_lifecycle' ? (frame as { command_uuid?: unknown }).command_uuid : undefined;
        const named = (raw.type === 'result' || (raw.type === 'system' && raw.subtype === 'init'))
          && (raw.user_message_uuid === held.uuid || (Array.isArray(raw.user_message_uuids) && raw.user_message_uuids.includes(held.uuid)));
        if (lifecycle === held.uuid || named) {
          held.seen = true;
          turnOver = false;
        }
        settled = (raw.type === 'result' && named) || (lifecycle === held.uuid && frame.state === 'completed');
      }
      const told = message.type === 'assistant' && Array.isArray(message.message?.content)
        ? { ...message, message: { ...message.message, content: withNarration(message.message.content, message.narration_block_indexes) } } : message;
      event(withoutTodos(sub ? { ...told, sub } : told, todos, event) as unknown as ProviderEvent);
      if (listed) tasks([...running.values()].map(taskInfo));
      follow(message);
      if (settled && held === activeHold()) held?.ready();
      }
    } catch (error) {
      throw !ready && isTimeoutError(error) ? await withTccTimeoutHint(error, config.workspace) : error;
    }
    if (refused) throw refused;
  } finally {
    close();
    stopped(null);
    controls(null);
  }
}

// Claude's task list feeds the turn's plan rather than appearing as tool steps, so it is shown once: TodoWrite, which
// gives the whole list each time and which older Claude Code still sends, and the task tools Claude Code gives on Opus
// 4.7, Sonnet 4.6, Haiku 4.5 and earlier models, and on others with `CLAUDE_CODE_ENABLE_TODO_TOOLS` (its documentation,
// "Task list"; seen on 2.1.337: TaskCreate `{ subject, description, activeForm? }` answered "Task #1 created
// successfully: …", also when the call named it by `title`; TaskUpdate `{ taskId, status }` answered "Updated task #1
// status"). Those change one task each, so the session's list is kept here as Claude Code keeps it, each task by the id
// and words its TaskCreate's result names, else by the order the tasks were made, and given whole after each change, as
// TodoWrite gives it. A change is taken from its result: a TaskCreate's id is known only there, and a call Claude Code
// refused changed nothing.
const TASK_TOOLS = new Set(['TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet']);
interface ClaudeTodos { ids: Set<string>; calls: Map<string, { name: string; input: Record<string, unknown> }>; tasks: { id: string; subject: string; activeForm: string; status: string }[]; made: number }
const claudeTodos = (): ClaudeTodos => ({ ids: new Set(), calls: new Map(), tasks: [], made: 0 });
const words = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
function withoutTodos(message: SdkMessage, todos: ClaudeTodos, event: (value: ProviderEvent) => void): SdkMessage {
  const content = message.message?.content;
  if (!Array.isArray(content)) return message;
  if (message.type === 'assistant') {
    for (const block of content) {
      if (block.type !== 'tool_use') continue;
      if (block.name === 'TodoWrite') {
        if (block.id) todos.ids.add(block.id);
        const list = (block.input as { todos?: { status?: string; activeForm?: string; content?: string }[] } | undefined)?.todos;
        const steps = (Array.isArray(list) ? list : []).map(todo => ({
          text: todo.status === 'in_progress' && todo.activeForm ? todo.activeForm : todo.content,
          status: todo.status === 'completed' ? 'done' : todo.status === 'in_progress' ? 'active' : 'pending',
        }));
        event({ type: 'relay.plan', steps });
      } else if (block.name && TASK_TOOLS.has(block.name) && block.id) {
        todos.ids.add(block.id);
        todos.calls.set(block.id, { name: block.name, input: block.input && typeof block.input === 'object' ? block.input as Record<string, unknown> : {} });
      }
    }
  }
  let changed = false;
  for (const block of content) {
    const call = block.type === 'tool_result' ? todos.calls.get(block.tool_use_id || '') : undefined;
    if (!call) continue;
    todos.calls.delete(block.tool_use_id || '');
    if (block.is_error) continue;
    if (call.name === 'TaskCreate') {
      // Its result names the task it made, which is what Claude Code keeps whatever the call named it by (a `title` in
      // place of `subject` is taken too: seen from Haiku 4.5 on 2.1.337).
      const made = /Task #([^\s:]+) created[^:\n]*(?::\s*([^\n]+))?/.exec(resultText(block.content));
      const subject = words(made?.[2]) || words(call.input.subject) || words(call.input.title);
      if (!subject) continue;
      todos.made += 1;
      todos.tasks.push({ id: made?.[1] ?? String(todos.made), subject, activeForm: words(call.input.activeForm), status: 'pending' });
      changed = true;
    } else if (call.name === 'TaskUpdate') {
      const at = todos.tasks.findIndex(task => task.id === String(call.input.taskId ?? ''));
      if (at < 0) continue;
      const task = todos.tasks[at];
      if (call.input.status === 'deleted') todos.tasks.splice(at, 1);
      else todos.tasks[at] = { ...task, ...(words(call.input.status) ? { status: words(call.input.status) } : {}), ...(words(call.input.subject) ? { subject: words(call.input.subject) } : {}), ...(words(call.input.activeForm) ? { activeForm: words(call.input.activeForm) } : {}) };
      changed = true;
    }
  }
  if (changed) {
    event({
      type: 'relay.plan',
      steps: todos.tasks.map(task => ({
        text: task.status === 'in_progress' && task.activeForm ? task.activeForm : task.subject,
        status: task.status === 'completed' ? 'done' : task.status === 'in_progress' ? 'active' : 'pending',
      })),
    });
  }
  const hidden = (block: ClaudeBlock) => (block.type === 'tool_use' && (block.name === 'TodoWrite' || (Boolean(block.name) && TASK_TOOLS.has(block.name || ''))))
    || (block.type === 'tool_result' && todos.ids.has(block.tool_use_id || ''));
  const kept = content.filter(block => !hidden(block));
  return kept.length === content.length ? message : { ...message, message: { ...message.message, content: kept } };
}

// ---- Claude Code's shell mode: a `!` command (`shellTurn`) ------------------------------------------------------------
// What Claude Code's shell mode gives the session for a command it asks no reply to, read in its bundle (2.1.335,
// `processBashCommand`, and the Bash tool it runs the command with; the caveat's words and the tags the same in 2.1.340):
// its caveat; the command as `<bash-input>{command}</bash-input>`; then the output as
// `<bash-stdout>…</bash-stdout><bash-stderr>…</bash-stderr>`. Its Bash tool merges the command's stderr into its stdout. A
// command that succeeded gives that output with its leading blank lines and its end trimmed, or "(Bash completed with no
// output)", and an empty stderr; one that failed (the tool's own reading of its exit code, `bashFailed`) an empty stdout and
// the output whole as stderr; one that could not run "Command failed: {why}" as stderr alone. Each part is escaped as the CLI
// escapes it (`bashEscape`). An output past the person's `bashOutputMaxChars` (default 30,000, 4,000 to 128,000) is cut to
// it, its start and end kept (`cutOutput`), where Claude Code would keep the whole in a file and give a preview.
import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { basename, isAbsolute } from 'node:path';

// The CLI's markers, said before an output that holds one, then `&`, `<` and `>` escaped.
const BASH_MARKERS = ['<artifact-content-authored-by-others/>', '<remote-control-device-report/>'];
const escapeXml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const bashEscape = (text: string): string => `${BASH_MARKERS.filter(marker => text.includes(marker)).map(marker => `${marker} `).join('')}${escapeXml(text)}`;
// The CLI's caveat before a command's messages that ask for no reply, and its words for a command that was stopped.
const BASH_CAVEAT = "<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request, and its output goes straight to the user. It's recorded here as context for later messages.</local-command-caveat>";
const BASH_INTERRUPTED = '[Request interrupted by user]';
// How much of an output Claude Code gives inline: the person's `bashOutputMaxChars`, clamped as it clamps it.
const outputLimit = (setting: unknown): number => (typeof setting === 'number' && Number.isFinite(setting) ? Math.min(128_000, Math.max(4_000, Math.floor(setting))) : 30_000);

// The last simple command of a command line: what follows its last `;`, `&`, `|` or new line outside quotes.
function lastCommand(command: string): string {
  let quote: string | null = null;
  let start = 0;
  let last = '';
  for (let at = 0; at < command.length; at++) {
    const char = command[at];
    if (quote) {
      if (char === '\\' && quote === '"') at++;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '\\') at++;
    else if (char === "'" || char === '"') quote = char;
    else if (char === ';' || char === '&' || char === '|' || char === '\n') {
      const part = command.slice(start, at).trim();
      if (part) last = part;
      start = at + 1;
    }
  }
  return command.slice(start).trim() || last;
}

// Whether the Bash tool reads an exit code as a failure: for `grep`, `rg`, `egrep`, `fgrep`, `find`, `diff`, `test`, `[`,
// `git diff` and `git grep`, as the last command, only a code of 2 or more; for any other, any code but 0.
const ONE_IS_AN_ANSWER = new Set(['grep', 'rg', 'egrep', 'fgrep', 'find', 'diff', 'test', '[']);
function bashFailed(command: string, code: number | null): boolean {
  if (code === null) return true;
  const words = lastCommand(command).replace(/^(?:[A-Za-z_]\w*=[^\s"'`$\\()<>]*[ \t]+)+/, '').split(/\s+/);
  let answers = ONE_IS_AN_ANSWER.has(words[0] ?? '');
  if (words[0] === 'git') {
    for (let at = 1; at < words.length; at++) {
      if (words[at].startsWith('-')) { if (words[at] === '-C' || words[at] === '-c') at++; continue; }
      answers = words[at] === 'diff' || words[at] === 'grep';
      break;
    }
  }
  return answers ? code >= 2 : code !== 0;
}

/** The command's output message, as the CLI writes it for what `runBash` gave, cut to `most` characters. */
function bashOutput(command: string, ran: { output: string; code: number | null; error: Error | null }, most: number): string {
  const kept = (text: string) => (text.length > most ? cutOutput(text, most) : text);
  if (ran.error) return `<bash-stderr>Command failed: ${escapeXml(ran.error.message)}</bash-stderr>`;
  if (bashFailed(command, ran.code)) return `<bash-stdout></bash-stdout><bash-stderr>${bashEscape(kept(ran.output))}</bash-stderr>`;
  const shown = ran.output.replace(/^(\s*\n)+/, '').trimEnd();
  return `<bash-stdout>${bashEscape(shown.trim() ? kept(shown) : '(Bash completed with no output)')}</bash-stdout><bash-stderr></bash-stderr>`;
}

/**
 * The shell Claude Code's Bash tool runs a command in, as its shell finder picks one (2.1.340's bundle): `CLAUDE_CODE_SHELL`,
 * then `SHELL`, where either is bash or zsh; then zsh, else bash (bash first where `SHELL` is bash) on the `PATH` and in
 * `/bin`, `/usr/bin`, `/usr/local/bin` and `/opt/homebrew/bin`. None: Claude Code runs nothing either ("No suitable shell
 * found").
 */
function bashShell(): string | null {
  const named = [process.env.CLAUDE_CODE_SHELL, process.env.SHELL].filter((one): one is string => Boolean(one && (one.includes('bash') || one.includes('zsh'))));
  const [first, second] = process.env.SHELL?.includes('bash') ? ['bash', 'zsh'] : ['zsh', 'bash'];
  const onPath = (name: string) => (process.env.PATH ?? '').split(':').filter(dir => isAbsolute(dir)).map(dir => `${dir}/${name}`);
  const usual = [first, second].flatMap(name => ['/bin', '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin'].map(dir => `${dir}/${name}`));
  return [...named, ...onPath(first), ...usual, ...onPath(second)].find(file => {
    try { accessSync(file, constants.X_OK); return isAbsolute(file); } catch { return false; }
  }) ?? null;
}

// Each `!` command's process group while anything in it runs, so that a job it left running (`sleep 60 &`) ends with the
// worker: the engine ends a worker by SIGTERM to its own group, which a command in a group of its own is not in. A group
// with nothing left in it is let go within 10 s, so that its number, once the system gives it to another, is never ended.
const bashGroups = new Set<number>();
let bashEnds = false;
let bashCheck: NodeJS.Timeout | null = null;
const endBashGroups = () => { for (const group of bashGroups) { try { process.kill(-group, 'SIGKILL'); } catch { /* Gone already. */ } } };
const lettingGo = () => {
  for (const group of bashGroups) { try { process.kill(-group, 0); } catch { bashGroups.delete(group); } }
  if (!bashGroups.size && bashCheck) { clearInterval(bashCheck); bashCheck = null; }
};
function holdBashGroup(group: number): void {
  bashGroups.add(group);
  bashCheck ??= setInterval(lettingGo, 10_000).unref();
  if (bashEnds) return;
  bashEnds = true;
  process.once('exit', endBashGroups);
  process.once('SIGTERM', () => { endBashGroups(); process.exit(143); });
}

/**
 * Runs a `!` command as Claude Code's Bash tool runs its shell mode's: in bash or zsh (`bashShell`), with what the shell's
 * startup file sets up (the tool runs each command after a snapshot of it: aliases, functions, options), in the chat's
 * folder, unsandboxed (its docs: shell mode runs outside the sandbox), its stdin empty, its stderr merged into its stdout,
 * with no time limit of Poly's. Done when the shell exits: a job it left running (`&`) keeps neither the turn nor its
 * output open. Aborted (Stop), its process group is ended. The output comes as it is written, then whole.
 */
function runBash(command: string, cwd: string, signal: AbortSignal, written: (text: string) => void): Promise<{ output: string; code: number | null; interrupted: boolean; error: Error | null }> {
  const shell = bashShell();
  if (!shell) return Promise.resolve({ output: '', code: null, interrupted: false, error: new Error('No suitable shell found: Claude Code runs commands in bash or zsh.') });
  const name = basename(shell);
  const startup = name.includes('zsh') ? 'poly_rc="${ZDOTDIR:-$HOME}/.zshrc"; ' : 'shopt -s expand_aliases; poly_rc="$HOME/.bashrc"; ';
  const script = `poly_cmd=$1; set --; ${startup}[ -r "$poly_rc" ] && . "$poly_rc" >/dev/null 2>&1 </dev/null; unset poly_rc; eval "$poly_cmd" 2>&1`;
  return new Promise(resolve => {
    let output = '';
    let interrupted = false;
    const child = spawn(shell, ['-l', '-c', script, name, command], { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const pid = child.pid;
    if (pid !== undefined) holdBashGroup(pid);
    const take = (text: string) => { output += text; written(text); };
    child.stdout.setEncoding('utf8').on('data', take);
    child.stderr.setEncoding('utf8').on('data', take);
    let killer: NodeJS.Timeout | undefined;
    let exited = false;
    const end = () => {
      if (pid === undefined || exited) return;
      interrupted = true;
      try { process.kill(-pid, 'SIGTERM'); } catch { /* Gone already. */ }
      killer = setTimeout(() => {
        if (bashGroups.has(pid)) {
          try { process.kill(-pid, 'SIGKILL'); } catch { /* Gone already. */ }
          lettingGo();
        }
      }, 2000).unref();
    };
    if (signal.aborted) end();
    else signal.addEventListener('abort', end, { once: true });
    let settled = false;
    const finish = (code: number | null, error: Error | null) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', end);
      // Keep the 2 s SIGKILL escalation alive if Stop was requested and a child in the process group outlived the shell.
      if (!interrupted || (pid !== undefined && !bashGroups.has(pid))) clearTimeout(killer);
      // What a job left running writes later is not the command's.
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ output, code, interrupted, error });
    };
    child.on('error', error => finish(null, error));
    // The shell's end, then what its pipes still hold: at once where nothing else holds them, else 100 ms on.
    child.on('exit', code => {
      exited = true;
      lettingGo();
      const late = setTimeout(() => finish(code, null), 100);
      child.on('close', () => { clearTimeout(late); finish(code, null); });
    });
  });
}
