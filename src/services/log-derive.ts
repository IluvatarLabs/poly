// Pure log-derivation, session choice, `<poly-note>` delta calculation, and selection helpers.
// Zero mutable engine state; preserves harness-switch invariants byte-for-byte.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { toGiveBack } from '../codex.ts';
import {
  AGENTS, type Agent, type AgentState, type BriefKind, type BriefPin, type ChatSummary, type FollowUp, type FollowUpFrom, type LogRecord,
  type OwnSettings, type PlanStep, type Selection, type SessionMode,
} from '../contract.ts';
import { isCompact } from '../brief.ts';
import { BLOCKED } from '../final-conversation/hooks.ts';
import { sanitizeStepOutput } from '../final-conversation/step-sanitize.ts';
import { claudeProvider, claudeProviderKey, claudeTurnProvider, isEffort } from '../final-machines/permissions.ts';
import { codexModel, listFetched, makerListFile } from '../final-machines/provider-catalogue.ts';
import { antigravityMode, givenClaudeMode, isApproval, levelOf, profileOf, settled } from '../permission-modes.ts';
import { parse as parseToml } from 'smol-toml';
import { codexHome } from '../../server/explorer.ts';
import { harnessAcp, ownPlanPicked } from '../providers.ts';
import { cutOutput } from '../turn.ts';
import type { WorkerConfig } from '../worker-types.ts';
import {
  KEPT_OUTPUT, SELECTION_FIELDS, invalid, isNative, isTranscript, ofSession,
  type ChatEntry, type Of, type OwnRead, type OwnRecord,
} from './engine-types.ts';

export const claudeServerName = (name: string): string => name.replace(/[^a-zA-Z0-9_-]/g, '_');

export const gone = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ESRCH' || (code === 'EPERM' && process.platform === 'darwin');
};

// The folder of a file attached to a message, which names it by its path alone on a line after the words (`public/core.js`
// `messageParts`). `asRead`: the message with its files by their names, as the page shows it; `titled`: a title's words,
// the message's own, or, where there are none, the files' names.
const KEPT_IN = /\/(?:staged|staged-remote|\.poly\/drops)\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
function messageParts(text: string): { words: string; names: string[] } {
  let words = text;
  const names: string[] = [];
  for (;;) {
    const from = words.lastIndexOf('\n') + 1;
    const line = words.slice(from), ticks = /^`+/.exec(line)?.[0] ?? '';
    const path = ticks ? line.slice(ticks.length, -ticks.length).replace(/^ (.*) $/, '$1') : line;
    const at = path.lastIndexOf('/');
    // Alone on its line: in backticks where it holds a space or a bracket (`quotePathForPrompt`), and no backticks like them inside.
    if (!path.startsWith('/') || at === path.length - 1 || !KEPT_IN.test(path.slice(0, at))
      || Boolean(ticks) !== /[\s()[\]<>]/.test(path) || (ticks && (!line.endsWith(ticks) || path.includes(ticks)))) return { words, names };
    names.unshift(path.slice(at + 1));
    words = words.slice(0, Math.max(0, from - 1));
  }
}
export function asRead(text: string): string {
  const { words, names } = messageParts(text);
  return names.length ? [words, ...names].filter(Boolean).join('\n') : text;
}
export function titled(text: string): string {
  const { words, names } = messageParts(text.trim());
  return words.trim() || names.join(' ');
}
export const titleOf = (text: string): string => {
  const chars = [...titled(text)];
  return chars.length > 64 ? `${chars.slice(0, 63).join('').trimEnd()}…` : chars.join('');
};

export const sameOptions = (a?: Record<string, string>, b?: Record<string, string>): boolean =>
  JSON.stringify(Object.entries(a ?? {}).sort()) === JSON.stringify(Object.entries(b ?? {}).sort());

export const chosen = (selection: Partial<Selection>, field: (typeof SELECTION_FIELDS)[number]) =>
  (field === 'speed' ? selection.speed ?? null : field === 'plan' ? selection.plan === true : selection[field]);

export const sameSelection = (a: Selection, b: Selection): boolean =>
  SELECTION_FIELDS.every(field => chosen(a, field) === chosen(b, field)) && sameOptions(a.options, b.options);

/** Codex's own mode key a selection gives its session; null for CLI settings. */
const givenCodexMode = (selection: Pick<Selection, 'access' | 'approval'>): string | null => {
  const level = selection.access === 'read' ? 'manual' : levelOf('codex', selection.approval);
  if (level === 'cli') return null;
  const profile = profileOf(level);
  if (profile) return profile;
  if (level === 'manual') return 'read-only';
  if (level === 'edits') return 'ask';
  if (level === 'auto') return 'auto';
  if (level === 'full') return 'full';
  return null;
};

/** The agent's own mode a selection gives its session, Claude's, Codex's, or Antigravity's; null for its own (CLI settings). */
export const givenMode = (selection: Selection): string | null => (selection.agent === 'antigravity'
  ? antigravityMode({ mode: selection.access, approvalPolicy: selection.approval, plan: selection.plan === true })
  : selection.agent === 'codex' ? givenCodexMode(selection)
  : givenClaudeMode(selection));

/**
 * How a chat's last turn ended. One its agent gave up by itself failed (Codex, once its own reviewer has refused it three
 * times); one the person ended did not, by Stop (`Turn.end`'s words) or by denying what it asked (`denied`: Codex's `cancel`).
 */
export function endOf(end: Of<'turn-end'>, denied?: string): { status: string; category: string | null } {
  const category = end.error?.category ?? null;
  const gaveUp = category === 'interrupted' && end.error?.message !== 'Stopped by the user.' && denied !== end.turn;
  return { status: gaveUp ? 'failed' : end.status, category };
}

export function lastOf(end: { status: string; category: string | null } | null): ChatSummary['last'] {
  if (!end) return null;
  if (end.status === 'completed') return 'completed';
  if (end.status === 'interrupted') return end.category === 'restart' ? 'cut' : 'stopped';
  return end.category === 'limit' ? 'limit' : 'failed';
}

/**
 * The command of a message to Codex or Claude that opens with `!`, which each runs as a shell command (Codex's screen,
 * `strip_prefix('!')`; Claude Code's shell mode, the input after its `!`), but not "!" and digits alone as its first word,
 * Poly's mention of a GitLab merge request (`public/final-compose/mention.js`). Null for any other message and agent.
 * `public/composer.js` `opensCommand` reads it alike.
 */
export const shellOf = (agent: Agent, text: string | null): string | null =>
  ((agent === 'codex' || agent === 'claude') && text?.startsWith('!') && !/^!\d+(?:\s|$)/.test(text) ? text.slice(1) : null);

// A Codex process on a maker's provider reads that provider's table (its address and key) and its model list once, at its
// start: one whose table or list changed since (edited or removed) is started again at its chat's next turn, so the turn
// runs on what they now say, or fails in Codex's own words where the provider is gone. Any other write to `config.toml`,
// Codex's own among them, leaves it running. The table holds the key, so it is compared by a hash kept in memory alone;
// and, second, by a hash of it without its key, by which `src/engine.ts` `give` detects a key-only rotation.
// Both carry the count of Saves in Codex's dialog that changed the table (`codexSaved`):
// a Save that changed only the key looks in the file like a rotation, so the Save records it directly and ends the
// existing process cleanly.
const codexSaves = new Map<string, number>();
/** A Save in Codex's dialog (`settings-service.ts` `nativeConfig`) that changed provider `id`'s table, counted in this
 *  engine's memory: the engine that holds the processes of this machine's Codex. */
export const codexSaved = (id: string): void => { codexSaves.set(id, (codexSaves.get(id) ?? 0) + 1); };
const codexProviderStamps = (id: string): [string, string] => {
  let table = 'unread';
  let keyless = 'unread';
  const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  try {
    const parsed = parseToml(fs.readFileSync(path.join(codexHome(), 'config.toml'), 'utf8')) as { model_providers?: Record<string, unknown> };
    const own = parsed.model_providers?.[id] ?? null;
    table = hash(own);
    keyless = hash(own && typeof own === 'object' ? { ...own, experimental_bearer_token: undefined } : own);
  } catch { /* An unreadable file: the same stamp while it stays so. */ }
  // A gateway's catalogue Poly reads (OpenRouter's, `listFetched`) changes as the gateway changes it, not as the person
  // does: a process keeps the one it started with, as Codex keeps a catalogue it read, and the next process takes the new.
  let list = '';
  if (!listFetched(id)) try { const { mtimeMs, size } = fs.statSync(makerListFile(id)); list = `${mtimeMs}:${size}`; } catch { /* No list. */ }
  const saves = codexSaves.get(id) ?? 0;
  return [`${table}:${list}:${saves}`, `${keyless}:${list}:${saves}`];
};
/**
 * Whether a Codex model (`codexModel`) names a provider that Codex's configuration no longer defines:
 * removed since a turn ran on it. Checks every config layer Codex reads (`codex-rs/config/src/loader/mod.rs`
 * `load_config_layers_state`): its packaged defaults define none (`config/defaults.toml`); the system's
 * `/etc/codex/config.toml`, the user's `config.toml` (where Poly writes a maker's table; a profile's file only by `--profile`,
 * which Poly never passes) and the legacy `/etc/codex/managed_config.toml` are read here; a project's `.codex` may define
 * none (`PROJECT_LOCAL_CONFIG_DENYLIST`). Where a layer Poly cannot read is in force, macOS managed preferences
 * (`loader/macos.rs`, `com.openai.codex`) or a workspace's cloud bundle (its cache, `cloud-config/src/cache.rs`), or a file
 * cannot be read or parsed, it is not known, and nothing is called gone. False for any other model; no layer at all
 * defines none. Read again only when a file's time or size changes.
 */
let providersRead: { stamp: string; ids: ReadonlySet<string> | null } | null = null;
const CODEX_LAYERS = (): string[] => ['/etc/codex/config.toml', path.join(codexHome(), 'config.toml'), '/etc/codex/managed_config.toml'];
const unreadLayer = (): boolean => {
  const managed = '/Library/Managed Preferences';
  let user = '';
  try { user = os.userInfo().username; } catch { /* No account name: the device's preferences alone. */ }
  if (fs.existsSync(path.join(managed, 'com.openai.codex.plist')) || (user && fs.existsSync(path.join(managed, user, 'com.openai.codex.plist')))) return true;
  try { return fs.readdirSync(codexHome()).some(name => name === 'cloud-config-bundle-cache.json' || /^managed-config-.+\.json$/.test(name)); } catch { return false; }
};
export const codexProviderGone = (model: string | null): boolean => {
  const { provider } = codexModel(model);
  if (!provider || unreadLayer()) return false;
  const files = CODEX_LAYERS();
  const stamps: string[] = [];
  for (const file of files) {
    try { const { mtimeMs, size } = fs.statSync(file); stamps.push(`${file}:${mtimeMs}:${size}`); } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') return false;
      stamps.push(`${file}:-`);
    }
  }
  const stamp = stamps.join('|');
  if (providersRead?.stamp !== stamp) {
    let ids: Set<string> | null = new Set();
    for (const file of files) {
      if (!ids) break;
      let raw: string;
      try { raw = fs.readFileSync(file, 'utf8'); } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') ids = null;
        continue;
      }
      try {
        const parsed = parseToml(raw) as { model_providers?: Record<string, unknown> };
        for (const id of Object.keys(parsed.model_providers && typeof parsed.model_providers === 'object' ? parsed.model_providers : {})) ids.add(id);
      } catch { ids = null; /* Not TOML: not known, so nothing is called gone. */ }
    }
    providersRead = { stamp, ids };
  }
  return providersRead.ids !== null && !providersRead.ids.has(provider);
};
/** The provider a process starts on, as one string to compare (`give`), and the same with Codex's key left out,
 *  each with the count of Saves that changed Codex's table (`codexSaved`). */
export const providerKeys = (config: Pick<WorkerConfig, 'modelProvider' | 'provider'> & { claudeChrome?: boolean }): [string, string] => {
  const head = [config.provider === 'claude' ? claudeProviderKey() : null, config.modelProvider ?? null, config.provider === 'claude' ? config.claudeChrome === true : false];
  const stamps = config.modelProvider ? codexProviderStamps(config.modelProvider) : [null, null];
  return [JSON.stringify([...head, stamps[0]]), JSON.stringify([...head, stamps[1]])];
};
export const providerKey = (config: Pick<WorkerConfig, 'modelProvider' | 'provider'> & { claudeChrome?: boolean }): string => providerKeys(config)[0];

/**
 * The provider a turn of this selection runs on, as its `turn` record keeps it (`ranOn`): Codex's, the maker's provider id
 * its model carries (`codexModel`); Claude Code's, its kind and address as its settings name them now
 * (`claudeTurnProvider`); null for the CLI's own account or default provider, and for every other agent.
 */
export const providerOf = (selection: Pick<Selection, 'agent' | 'model'>): string | null =>
  (selection.agent === 'codex' ? codexModel(selection.model).provider : selection.agent === 'claude' ? claudeTurnProvider() : null);
/** Whether a turn of this selection runs on a maker of the catalogue by name: Codex on a model carrying a maker's provider,
 *  Claude Code on settings whose address is a maker's. */
const onMaker = (selection: Pick<Selection, 'agent' | 'model'>): boolean =>
  (selection.agent === 'codex' ? codexModel(selection.model).provider !== null : selection.agent === 'claude' && claudeProvider().named !== null);
/**
 * Whether the agent's next turn runs on another provider than its last (`sessionFor`). Where the last turn's record names
 * its provider (`ranOn`, null included), a change is any difference. A record written before the field existed (`main`'s)
 * is a change only where the next turn runs on a maker by name: none existed then, so such a session ran on what the CLI
 * itself was on, and Codex refuses to resume a thread onto another provider; anything else resumes as it did on `main`.
 */
export const providerChanged = (last: Pick<Of<'turn'>, 'ranOn'> | undefined, selection: Pick<Selection, 'agent' | 'model'>): boolean =>
  Boolean(last) && (Object.hasOwn(last!, 'ranOn') ? (last!.ranOn ?? null) !== providerOf(selection) : onMaker(selection));

export const scopeMatches = (scope: string | null | undefined, model: string | null): boolean =>
  !scope || Boolean(model && scope.toLowerCase().split(',').some(token => token && model.toLowerCase().includes(token)));

export function inPlace(from: Selection, to: Selection): boolean {
  // Full access as a launch setting (Antigravity's flag, OpenCode's and Kilo's `fullEnv`): a change to or from it takes a new process.
  if (to.agent === 'antigravity' || harnessAcp(to.agent).fullEnv) {
    const mode = (selection: Selection) => (selection.access === 'read' || selection.plan === true || ownPlanPicked(selection.agent, selection.options) ? 'plan' : selection.approval);
    const [was, next] = [mode(from), mode(to)];
    return (was === 'full') === (next === 'full');
  }
  // Claude Code takes Bypass permissions, which CLI settings may name too, only in a session started with them (`keeps`).
  return to.agent !== 'claude' || givenMode(from) === givenMode(to) || ![null, 'bypassPermissions'].includes(givenMode(to));
}

export interface TurnInfo {
  rec: Of<'turn'>;
  end: Of<'turn-end'> | null;
  text: string | null;
  images?: string[];
  /** The point the turn's session was taken back to as it started (`Derived.rewind`): an edited message's turn, or the first after a rewind. */
  rewound?: { keep: string; drop: string };
  added?: boolean;
  /** Its message was refused by the person's own hook (`UserPromptSubmit`), so its CLI gave it to no model: no note tells it to one either (`untold`). */
  refused?: true;
  /** Its message was refused, and the note sent with it, yet the agent worked on one sent after: its session lacks what the note told. */
  unnoted?: true;
  /** Given no note, after two running were refused (`sessionFor`): what came before it is not offered to its session again. */
  noteHeld?: true;
  /** An ACP agent's turn cut before its message, and any note with it, went to the agent (`acp.ts` `turn`): its session lacks both. */
  unsent?: true;
  /** An ACP agent's "/compact": it goes to the agent alone, and what the session lacks waits for the next message (`engine.ts` `begin`). */
  compacts?: true;
}

export interface Derived {
  /** The ids of the messages the person's own hook refused (`untold`): one sent into a running turn, or a turn's own. */
  refusedNotes: Set<string>;
  /** How many turns running an agent's hook refused a message that a note went with (`sessionFor`). */
  noteRefusals: Partial<Record<Agent, number>>;
  selection: Selection | null;
  agents: Record<Agent, AgentState>;
  options: Record<Agent, Record<string, string> | undefined>;
  lastTurn: Partial<Record<Agent, Of<'turn'>>>;
  held: Partial<Record<Agent, NonNullable<WorkerConfig['held']>>>;
  own: Partial<Record<Agent, OwnSettings>>;
  plan: PlanStep[] | null;
  turns: TurnInfo[];
  used: Set<Agent>;
  withdrawn: Set<string>;
  rewind: Partial<Record<Agent, { keep: string; drop: string }>>;
  notes: string;
  pins: BriefPin[];
  edits: Partial<Record<Agent, string>>;
  restore: Of<'restore'> | null;
  /** Sessions only the process that opened them can go on in: an ACP agent's with no `session/load` or `session/resume`. */
  unresumable: Set<string>;
}

type Fresh = Pick<AgentState, 'session' | 'cache' | 'context' | 'totals' | 'spend'>;
const fresh = (): Fresh => ({ session: null, cache: null, context: null, totals: null, spend: null });

export const stateOf = (d: Pick<Derived, 'agents'>, agent: Agent): AgentState =>
  (d.agents[agent] ??= { model: null, effort: null, mode: null, ...fresh() });

export function withdrawnOf(records: LogRecord[], also: string | null = null): Set<string> {
  const undone = new Set(records.flatMap(record => (record.type === 'rewind-undo' ? [record.rewind] : [])));
  const turns = new Set<string>(also === null ? [] : [also]);
  for (const record of records) if (record.type === 'rewind' && !(record.by && undone.has(record.by))) turns.add(record.turn);
  return turns;
}

/**
 * A run of the person's hook that kept one of the chat's messages from its agent (`hook.message`: which). Before 0.3.24 Claude's,
 * of a turn's own message, was logged as Claude Code's line about it, as if a reply.
 */
export const refuses = (record: LogRecord): boolean => record.type === 'message' && (record.hook
  ? record.hook.event.toLowerCase() === 'userpromptsubmit' && ['blocked', 'stopped'].includes(record.hook.status) && record.hook.message !== null
  : record.role === 'assistant' && record.agent === 'claude' && record.text.startsWith(BLOCKED));

/** What no agent is told of: the turns the person withdrew, those whose message their own hook refused, and (by id) a message sent into a turn that it refused. */
export const untold = (d: Pick<Derived, 'withdrawn' | 'turns' | 'refusedNotes'>): Set<string> => new Set([...d.withdrawn, ...d.refusedNotes, ...d.turns.flatMap(info => (info.refused ? [info.rec.turn] : []))]);

export const hidden = (record: LogRecord, withdrawn: Set<string>): boolean =>
  withdrawn.size > 0 && record.type !== 'rewind' && record.type !== 'restore' && (('turn' in record && typeof record.turn === 'string' && withdrawn.has(record.turn))
    || (record.type === 'message' && withdrawn.has(record.id)));

/** A side chat's parent's pin: one of the parent's records given with the side chat's (`earlier`, `engine.ts` `sideBefore`), or
 *  one the side chat wrote of a parent's record (`parent`). Its `recordSeq` is the parent log's number. */
const parentPin = (record: Of<'brief-pin'>): boolean => (record as { earlier?: number }).earlier !== undefined || record.parent === true;

/** Pins have no turn of their own. Hide both events when their source is withdrawn. On the compact
 * index a command or reasoning step may have no fact, so its pin already names the source turn. A parent's pin names
 * the parent's record by its number there (`earlier`), never one of the side chat's own of that number. */
function withdrawnPins(records: LogRecord[], withdrawn: Set<string>): Set<string> {
  const dropped = new Set<string>();
  if (!withdrawn.size || !records.some(r => r.type === 'brief-pin')) return dropped;
  const targets = new Set<number>();
  const parentTargets = new Set<number>();
  for (const r of records) {
    const earlier = (r as { earlier?: number }).earlier;
    if (hidden(r, withdrawn)) {
      if (earlier === undefined) targets.add(r.seq);
      else parentTargets.add(earlier);
    }
    if (r.type === 'brief-pin' && ((parentPin(r) ? parentTargets : targets).has(r.recordSeq) || (r.sourceTurn && withdrawn.has(r.sourceTurn)))) dropped.add(r.id);
  }
  return dropped;
}

export function pinsOf(records: LogRecord[], withdrawn: Set<string>): BriefPin[] {
  const active = new Map<string, BriefPin>();
  const dropped = withdrawnPins(records, withdrawn);
  for (const r of records) {
    if (r.type === 'brief-pin' && !dropped.has(r.id)) {
      const { id, recordSeq, quote, role, at, sourceAgent, sourceAt, sourceFrom } = r;
      active.set(id, {
        id, recordSeq, quote, role, at,
        ...(sourceAgent !== undefined ? { sourceAgent } : {}), ...(typeof sourceAt === 'string' ? { sourceAt } : {}),
        ...(typeof sourceFrom === 'string' ? { sourceFrom } : {}), ...(parentPin(r) ? { parent: true as const } : {}),
      });
    } else if (r.type === 'brief-unpin') active.delete(r.id);
  }
  return [...active.values()];
}

function visibleRecord(records: LogRecord[], withdrawn: Set<string>) {
  const dropped = withdrawnPins(records, withdrawn);
  return (r: LogRecord) => !hidden(r, withdrawn) && !((r.type === 'brief-pin' || r.type === 'brief-unpin') && dropped.has(r.id));
}

/**
 * Each folder that has been the chat's own or was renamed, and the one its changes are in now: a hand-off between the
 * project and its worktree takes them along, as a new name does; a move, which names its project, leaves them.
 */
export function checkouts(records: LogRecord[]): Map<string, string> {
  const now = new Map<string, string>();
  let project = '';
  let own = '';
  for (const record of records) {
    if (record.type === 'meta' && record.renamed) {
      const { from, to } = record.renamed;
      for (const [folder, at] of now.set(to, to).set(from, now.get(from) ?? from)) if (at === from) now.set(folder, to);
      if (project === from) project = to;
      if (own === from) own = to;
    }
    if (record.type !== 'chat' && record.type !== 'checkout') continue;
    project = record.project ?? project;
    const next = record.worktree?.path ?? project;
    if (!record.project) for (const [folder, at] of now) if (at === own) now.set(folder, next);
    now.set(next, next);
    own = next;
  }
  return now;
}

/** Where a file is now: in the place of the innermost of the folders it is in (`checkouts`). */
export function carried(file: string, now: Map<string, string>): string {
  const inside = [...now.keys()].filter(folder => file === folder || file.startsWith(`${folder}${path.sep}`));
  const folder = inside.reduce((one, two) => (two.length > one.length ? two : one), '');
  return folder ? `${now.get(folder)}${file.slice(folder.length)}` : file;
}

export function shown(records: LogRecord[], withdrawn: Set<string>): LogRecord[] {
  return withdrawn.size ? records.filter(visibleRecord(records, withdrawn)) : records;
}

/**
 * The standing conversation for a switch or Fresh context. Leave out the queue, withdrawn turns, and
 * metadata still carrying their text. Return each unchanged record by identity so its original line can be copied.
 */
export function agentRecordFilter(entry: ChatEntry, records: LogRecord[], withdrawn: Set<string>) {
  const from = ((entry.meta.sideParent && !ofSession(entry)) || entry.meta.promotedFrom) && !entry.meta.sideOwnHistory ? records.findIndex(record => record.type === 'selection') : 0;
  const first = records.find((record, index): record is Of<'message'> => index >= from && from >= 0 && record.type === 'message' && record.role === 'user' && !hidden(record, withdrawn));
  const activeFirst = first ? titleOf(first.from?.text ?? first.text) : null;
  const visible = visibleRecord(records, withdrawn);
  return (record: LogRecord): LogRecord | null => {
    if (!visible(record)) return null;
    if ((record.type === 'rewind' || record.type === 'restore') && withdrawn.has(record.turn)) return null;
    if (record.type !== 'meta') return record;
    const dropPatch = record.turnPatch !== undefined && withdrawn.has(record.turnPatch.turn);
    const dropFiles = record.turnFiles !== undefined && withdrawn.has(record.turnFiles.turn);
    const dropTitle = record.title?.by === 'agent' && typeof record.title.turn === 'string' && withdrawn.has(record.title.turn);
    const dropFirst = withdrawn.size > 0 && record.first !== undefined && record.first !== activeFirst;
    if (!dropPatch && !dropFiles && !dropTitle && !dropFirst && record.followUps === undefined) return record;
    const kept = { ...record };
    if (dropPatch) delete kept.turnPatch;
    if (dropFiles) delete kept.turnFiles;
    if (dropTitle) delete kept.title;
    if (dropFirst) delete kept.first;
    delete kept.followUps;
    return kept;
  };
}

/** A queued message another chat sent: its sender, its words, the sender's chat and class where known. */
const copyFrom = (from: FollowUpFrom): FollowUpFrom => ({
  name: from.name, text: from.text, ...(typeof from.chat === 'string' ? { chat: from.chat } : {}),
  ...(from.mode === 'bypass' || from.mode === 'prompting' ? { mode: from.mode } : {}),
});

/** The request ids one message can go under: the page's own, sent at once, and the queue's for it. */
export function sentIds(id: string): string[] {
  const own = id.replace(/^follow-up:/, '');
  return [own, `follow-up:${own}`];
}

export function copyFollowUp(item: FollowUp): FollowUp {
  const images = Array.isArray(item.images) ? item.images.filter(image => typeof image === 'string') : [];
  return {
    id: item.id, text: item.text,
    ...(images.length ? { images, ...(Array.isArray(item.imageNames) ? { imageNames: [...item.imageNames] } : {}) } : {}),
    ...(item.shell === true ? { shell: true as const } : {}),
    ...(item.from && typeof item.from.name === 'string' && typeof item.from.text === 'string' ? { from: copyFrom(item.from) } : {}),
    ...(item.held === true ? { held: true as const } : {}),
    state: item.state, ...(typeof item.error === 'string' ? { error: item.error } : {}),
  };
}

/**
 * A queued message as the log keeps it (`metaRecord`, written again with each change of the queue): another chat's
 * words once, in `text` after the line naming it, its `from` saying where they begin (`at`), not a second copy.
 */
export function storedFollowUp(item: FollowUp): Record<string, unknown> {
  const copy = copyFollowUp(item);
  const from = copy.from;
  if (!from || !copy.text.endsWith(from.text)) return copy as unknown as Record<string, unknown>;
  const { text: _words, ...rest } = from;
  return { ...copy, from: { ...rest, at: copy.text.length - from.text.length } };
}

/**
 * The queue as a meta record holds it: a message of another chat's whole again from `text` (`storedFollowUp`), or as a
 * log written before kept it, its words in `from.text`.
 */
export const followUpsOf = (value: unknown): FollowUp[] => (Array.isArray(value) ? value : [])
  .filter(item => item && typeof item === 'object' && typeof item.id === 'string' && typeof item.text === 'string' && (item.state === 'queued' || item.state === 'failed'))
  .map(item => {
    const from = item.from as (Partial<FollowUpFrom> & { at?: unknown }) | undefined;
    const at = from && typeof from.text !== 'string' && Number.isInteger(from.at) && (from.at as number) >= 0 && (from.at as number) <= item.text.length ? from.at as number : null;
    return copyFollowUp(at === null ? item : { ...item, from: { ...from, text: item.text.slice(at) } });
  });

export function derive(records: LogRecord[], withdraw: string | null = null): Derived {
  const d: Derived = {
    selection: null, agents: {}, options: {}, lastTurn: {}, held: {}, own: {}, plan: null, turns: [], used: new Set(),
    withdrawn: withdrawnOf(records, withdraw), refusedNotes: new Set(), noteRefusals: {}, rewind: {}, notes: '', pins: [], edits: {}, restore: null, unresumable: new Set(),
  };
  const decided = new Map<Agent, string>();
  for (const agent of AGENTS) stateOf(d, agent);
  const byId = new Map<string, TurnInfo>();
  const pendingClear = new Map<Agent, string>();
  const goneTurns = new Map<string, { rec: Of<'turn'>; anchor: string | null; refused?: boolean }>();
  // The turns whose CLI opened the session (`session`), a Codex thread already taken back to a kept point by then
  // (`codex.ts`, `thread.started`); those with a run of the person's hook that refused a message, and with work of the agent's.
  const opened = new Set<string>();
  const stopped = new Set<string>();
  const worked = new Set<string>();
  // The turns whose own message was refused, and with it any note.
  const barred = new Set<string>();
  // Each turn's own message, by its record's id.
  const openers = new Map<string, string>();
  // The messages sent into a turn since the agent's last work in it: a refusal that does not say which it is of
  // (`hook.message`: an older log's, or one whose CLI's words matched none) is taken to be of each, and of the turn's own
  // where no work came before it.
  const sentIn = new Map<string, string[]>();
  const choose = (record: Of<'selection'> | Of<'turn'>) => {
    const { agent, model, effort, access, approval, options, speed, plan } = record;
    d.selection = settled({ agent, model, effort, access, approval, ...(options ? { options } : {}), ...(speed ? { speed } : {}), ...(plan === true ? { plan } : {}) });
    Object.assign(stateOf(d, agent), { model, effort });
    d.options[agent] = options;
  };
  const leave = (agent: Agent) => {
    Object.assign(stateOf(d, agent), fresh());
    d.held[agent] = undefined;
    d.own[agent] = undefined;
  };
  const withdrawTurn = (id: string, by?: string) => {
    const was = goneTurns.get(id);
    if (!was) return;
    const agent = was.rec.agent;
    const resumed = was.rec.session === 'resume';
    // A turn its CLI refused, or one cut before its new session or Codex's thread opened, is in no session, which stays as
    // that turn found it: a later turn withdrawn with it (`by`) decides.
    if (was.refused || (!was.anchor && !opened.has(id) && (agent === 'codex' || !resumed))) return;
    if (by) {
      if (decided.get(agent) === by) return;
      decided.set(agent, by);
    }
    if (!resumed) return;
    // The kept point is the end of the session's last turn whose message its CLI took: one a hook refused left none. Nor did
    // one Claude never answered: Claude goes back past it, and the next turn is given it as missed (`decide`).
    const keep = d.turns.findLast(info => info.rec.agent === agent && (info.rec.session === 'new' || (!info.refused && (agent !== 'claude' || Boolean(info.end?.anchor)))))?.end?.anchor ?? null;
    // Claude goes back by the kept turn's point alone (`resumeSessionAt`), as Claude Code's own rewind restores the
    // conversation to before the message picked and resumes from there (`--resume-session-at <message id>`, CLI 2.1.340):
    // a turn stopped before its CLI reported a reply has no point of its own, and needs none. Codex reverts the withdrawn
    // turn by its own id (`thread/revert`, `drop`), so without it the session goes. Antigravity forks its session at the kept
    // turn's last message (`session/fork`), whatever was withdrawn.
    if (keep && (was.anchor || agent === 'claude' || agent === 'antigravity')) d.rewind[agent] = { keep, drop: was.anchor ?? '' };
    else {
      delete d.rewind[agent];
      leave(agent);
    }
  };
  for (const record of records) {
    if (record.type === 'session') opened.add(record.turn);
    if (hidden(record, d.withdrawn)) {
      if (record.type === 'turn') {
        goneTurns.set(record.turn, { rec: record, anchor: null });
        // Its agent's session may have left the rewound turns for good, whatever became of this one: no Redo from here on.
        d.restore = null;
        d.used.add(record.agent);
        if (record.cause !== 'agent' && record.cause !== 'import') choose(record);
      } else if (record.type === 'turn-end') {
        const was = goneTurns.get(record.turn);
        if (was) {
          // What a withdrawn turn is dropped from: its first Codex turn where it ran in two (Send now, `first`).
          was.anchor = record.first ?? record.anchor ?? null;
          was.refused = record.status === 'failed' && (record.error?.category === 'session-archived' || record.error?.category === 'session-busy');
        }
      }
      continue;
    }
    switch (record.type) {
      case 'selection':
      case 'turn': {
        const { agent } = record;
        d.used.add(agent);
        if (record.type === 'selection' || (record.cause !== 'agent' && record.cause !== 'import')) choose(record);
        if (record.type === 'selection') break;
        const info: TurnInfo = { rec: record, end: null, text: null, ...(record.brief === 'none' && (d.noteRefusals[agent] ?? 0) > 1 ? { noteHeld: true } : {}) };
        if (d.rewind[agent]) {
          if (record.session === 'resume') info.rewound = d.rewind[agent];
          delete d.rewind[agent];
        }
        // The point a side chat's fork of its source's session starts from (`forkAt`), which its first turn takes as any
        // turn takes the point a withdrawal left (`rewind`).
        if (record.type === 'turn' && record.cause === 'import' && record.forkAt) d.rewind[agent] = record.forkAt;
        d.plan = null;
        d.restore = null;
        d.turns.push(info);
        byId.set(record.turn, info);
        d.lastTurn[agent] = record;
        // A clear-context turn only leaves the prior session once its prepared fresh thread actually starts (`session`);
        // if `thread/prepareApprovedPlan` fails before `thread.started`, the prior session stays intact.
        if (record.session === 'new') {
          if (record.clearContext) pendingClear.set(agent, record.turn);
          else {
            pendingClear.delete(agent);
            leave(agent);
          }
        } else {
          pendingClear.delete(agent);
        }
        break;
      }
      case 'session': {
        if (pendingClear.get(record.agent) === record.turn) {
          pendingClear.delete(record.agent);
          leave(record.agent);
        }
        stateOf(d, record.agent).session = record.id;
        // Antigravity's fork at a kept message has opened: a session as any other, without the withdrawn turn.
        if (record.agent === 'antigravity') delete byId.get(record.turn)?.rewound;
        if (record.own) d.own[record.agent] = record.own;
        if (record.unresumable) d.unresumable.add(record.id);
        break;
      }
      case 'message': {
        const info = record.role === 'user' && record.turn ? byId.get(record.turn) : undefined;
        if (info && !record.steer && info.text === null) {
          info.text = record.text;
          info.images = record.images;
          openers.set(record.turn!, record.id);
          if (isCompact(record) && !isNative(info.rec.agent)) info.compacts = true;
        } else if (info) {
          info.added = true;
          sentIn.set(record.turn!, [...sentIn.get(record.turn!) ?? [], record.id]);
        }
        if (record.turn && record.role === 'assistant' && !refuses(record)) {
          worked.add(record.turn);
          sentIn.delete(record.turn);
        }
        if (record.turn && refuses(record)) {
          const message = record.hook ? record.hook.message : 'prompt';
          // An older log's line quotes the message.
          if (!record.hook) d.refusedNotes.add(record.id);
          const opener = openers.get(record.turn);
          if (message === undefined || message === 'prompt') stopped.add(record.turn);
          if (message !== undefined && message !== 'prompt') d.refusedNotes.add(message!);
          else if (message === 'prompt' || !worked.has(record.turn)) {
            barred.add(record.turn);
            // A Continue where the session was gone (`engine.ts`, `sessionGone`) gave the message that found it so, in its note.
            const before = byId.get(record.turn)?.rec.cause === 'continue' ? d.turns.at(-2) : undefined;
            const own = opener ?? (before?.end?.error?.category === 'session-gone' ? openers.get(before.rec.turn) : undefined);
            if (own) d.refusedNotes.add(own);
          }
          if (message === undefined) {
            for (const id of sentIn.get(record.turn) ?? []) d.refusedNotes.add(id);
            sentIn.delete(record.turn);
          }
        }
        break;
      }
      case 'step':
        worked.add(record.turn);
        sentIn.delete(record.turn);
        if (record.kind === 'plan' && !record.sub) {
          const steps = (record.input as { steps?: PlanStep[] } | null)?.steps ?? [];
          d.plan = steps.some(step => step.status !== 'done') ? steps : null;
        }
        break;
      case 'turn-end': {
        const info = byId.get(record.turn);
        if (!info) break;
        info.end = record;
        if (!isNative(info.rec.agent) && record.status !== 'completed' && !opened.has(record.turn)) info.unsent = true;
        if (pendingClear.get(info.rec.agent) === record.turn) {
          pendingClear.delete(info.rec.agent);
          break;
        }
        const state = stateOf(d, info.rec.agent);
        if (record.status === 'completed') d.plan = null;
        const gave = { mode: info.rec.access, approvalPolicy: info.rec.approval, model: info.rec.model, effort: info.rec.effort };
        const prior = d.held[info.rec.agent];
        d.held[info.rec.agent] = record.status === 'completed' || !prior ? gave : {
          ...(gave.mode === 'read' || gave.approvalPolicy !== 'cli' ? gave : prior), model: gave.model ?? prior.model, effort: gave.effort ?? prior.effort,
        };
        if (record.status === 'failed' && record.error?.category === 'session-gone') {
          leave(info.rec.agent);
          delete d.rewind[info.rec.agent];
        } else {
          state.totals = record.totals;
          if (record.context) state.context = record.context;
          if (record.cache) state.cache = record.cache;
          if (record.spend) state.spend = record.spend;
        }
        // A turn begun on a session taken back to a kept point that did not complete (Stop, Quit, a failure). Claude's: where
        // Claude Code wrote a reply on the new branch (`anchor`), it wrote the turn's message before it, and its own resume
        // goes on from that branch's last entry, as it does after any cut turn, so the session is kept as it stands; with no
        // reply, the turn may never have reached the session, whose own resume would then go on from the withdrawn turn, so
        // the next turn goes back to the same point and is given this one as missed (`decide`). Either way the session
        // stays. Codex's thread stays too: reverted before the turn's session was reported (`opened`), it goes on from there;
        // with none reported, it may hold the withdrawn turn still, which the next turn reverts. Antigravity's, whose fork
        // never opened (`session` above), is as it was: the next turn forks it at the same point.
        if (info.rewound && record.status !== 'completed' && !(record.status === 'failed' && record.error?.category === 'session-gone')) {
          if (info.rec.agent === 'codex') { if (!opened.has(record.turn) && !record.anchor) d.rewind.codex = info.rewound; }
          else if (info.rec.agent === 'antigravity') d.rewind.antigravity = info.rewound;
          else if (info.rec.agent !== 'claude') leave(info.rec.agent);
          else if (!record.anchor) d.rewind.claude = info.rewound;
        }
        // The note went with the turn's own message, and was refused with it: the next turn is given it again.
        const noted = info.rec.brief !== 'none';
        if (noted && barred.has(record.turn)) {
          d.noteRefusals[info.rec.agent] = (d.noteRefusals[info.rec.agent] ?? 0) + 1;
          if (worked.has(record.turn)) info.unnoted = true;
        } else if (record.status === 'completed' && !stopped.has(record.turn)) delete d.noteRefusals[info.rec.agent];
        // A CLI refuses a message before anything of the turn, so one with the agent's work in it had a later one refused.
        // A new thread whose note was refused holds nothing of the chat.
        if (stopped.has(record.turn) && !worked.has(record.turn)) {
          info.refused = true;
          if (info.rec.session === 'new' && noted) leave(info.rec.agent);
        }
        break;
      }
      case 'rewind':
        if (d.withdrawn.has(record.turn)) withdrawTurn(record.turn, record.by);
        break;
      case 'notes':
        d.notes = record.text;
        break;
      case 'note-edit':
        if (typeof record.text === 'string') d.edits[record.agent] = record.text;
        else delete d.edits[record.agent];
        break;
      case 'brief': {
        const info = byId.get(record.turn);
        if (info) delete d.edits[info.rec.agent];
        break;
      }
      case 'restore':
        d.restore = record;
        break;
      case 'rewind-undo':
        if (d.restore?.rewind === record.rewind) d.restore = null;
        break;
      case 'checkout':
        for (const agent of Object.keys(d.agents)) if (agent !== 'codex' || (record.project && !record.moved)) leave(agent);
        break;
      case 'sessions-deleted':
        for (const agent of Object.keys(d.agents)) leave(agent);
        d.rewind = {};
        break;
    }
  }
  if (withdraw !== null) withdrawTurn(withdraw);
  d.pins = pinsOf(records, untold(d));
  return d;
}

/**
 * Whether a turn's CLI has said its session holds the chat to that turn's end: the turn completed, no message of the
 * person's was added while it ran, and it was a send, a Continue, a switch at a limit or an import, each a turn given what
 * its session lacked ("Missed": a review or a turn the agent began itself delivers nothing missed).
 */
export const settledTurn = (info: TurnInfo): boolean =>
  info.end?.status === 'completed' && !info.added && !info.refused && !info.unnoted && ['send', 'continue', 'limit', 'import'].includes(info.rec.cause);

/**
 * What of the chat's processes and sessions the log does not say (`engine.ts` `reach`): `borrowed`, sessions the chat holds
 * only to fork, never to resume in place (a side chat's main chat's session); `live`, the agent whose live process of the
 * chat `give` would hand the turn as it is, on its own session (`keeps`); `fork`, a side chat's first turn, which forks its
 * chat's session as it starts (`engine.ts` `forksAtStart`): it goes on from its chat's conversation, not from the import
 * turn that names that session (`forkTurns`), and is given what of that conversation the fork lacks, as its chat's own
 * next turn on that session would be (`decide`).
 */
export interface Reach { borrowed?: ReadonlySet<string>; live?: ReadonlySet<Agent>; fork?: boolean }

/** A side chat's import turn, which names its chat's session for its first turn to fork (`chat-branch-service.ts`). */
const sideImport = (info: TurnInfo): boolean => info.rec.cause === 'import' && (info.rec as { earlier?: number }).earlier === undefined;

/** The turns a session goes on from, less those its CLI refused and those that only compacted it: for a fork (`Reach.fork`), its chat's and its own, without the import turn. */
const forkTurns = (d: Pick<Derived, 'turns'>, fork: boolean | undefined): TurnInfo[] => d.turns.filter(info => !info.refused && !info.compacts && !(fork && sideImport(info)));

type Found = { session: SessionMode; why: string; brief: BriefKind; sessionId: string | null; noteHeld?: true };
/**
 * Which session the agent's next turn uses, and what it is given. Where the person's hook refused two messages running that
 * a note went with, it is likely the note's own words it refuses: the next goes without, which the chat says (`noteHeld`,
 * `engine.ts` `begin`), or no message would ever pass. A note the person edited since goes.
 */
export function sessionFor(d: Derived, selection: Selection, reach: Reach = {}): Found {
  const found = sessionOf(d, selection, reach);
  return found.brief !== 'none' && (d.noteRefusals[selection.agent] ?? 0) > 1 && d.edits[selection.agent] === undefined ? { ...found, brief: 'none', noteHeld: true } : found;
}

function sessionOf(d: Derived, selection: Selection, reach: Reach): Found {
  const state = stateOf(d, selection.agent);
  if (isTranscript(state.session)) return { session: 'resume', why: 'same-agent', brief: 'none', sessionId: state.session };
  if (!state.session || reach.borrowed?.has(state.session)) return { session: 'new', why: 'no-session', brief: forkTurns(d, false).length ? 'full' : 'none', sessionId: null };
  // An ACP session its agent cannot open again (`unresumable`): only its own live process goes on in it, on the agent's
  // own next turn that the process takes as it is (`Reach.live`); otherwise (a return, a process that has ended or that
  // the turn would end) a new session, given the whole note, never a resume that its agent would refuse.
  if (d.unresumable.has(state.session) && !(d.turns.at(-1)?.rec.agent === selection.agent && reach.live?.has(selection.agent))) {
    return { session: 'new', why: 'no-resume', brief: 'full', sessionId: null };
  }
  // A change of provider starts a fresh session (like giving back a CLI's own settings): where the agent's last turn
  // ran on another provider than its next would (`providerChanged`), a new session starts with the full switch note.
  // Codex resumes a thread begun on a provider defined for one process only where that provider is defined (Codex
  // 0.167.0 `app-server/src/config_manager.rs:584-594`).
  if (providerChanged(d.lastTurn[selection.agent], selection)) return { session: 'new', why: 'provider', brief: 'full', sessionId: null };
  // A change of account ends the agent's process (`engine.ts`, `keeps`) and never its session, which every CLI resumes on any
  // account: where the resume is refused (a session kept with the other account; OpenAI refusing a Codex thread's reasoning,
  // `invalid_encrypted_content`), the turn goes on in a new session with the note (`engine.ts`, `sessionGone`).
  // A Codex thread whose own settings are not known, where this turn gives them back ("Back to the CLI's own"): a new
  // session, whose start names them; on its own agent's turn and on a return alike.
  if (selection.agent === 'codex' && !d.own.codex && Object.values(toGiveBack(
    { mode: selection.access, approvalPolicy: selection.approval, model: selection.model, effort: selection.effort }, d.held.codex ?? null,
  )).some(Boolean)) {
    return { session: 'new', why: 'own-settings', brief: 'full', sessionId: null };
  }
  const last = forkTurns(d, reach.fork).at(-1);
  // With every turn so far refused by the person's hook, the session holds nothing and lacks nothing.
  if (last ? last.rec.agent === selection.agent : d.turns.length > 0 && !reach.fork) {
    return { session: 'resume', why: 'same-agent', brief: last && (isNative(selection.agent) ? !settledTurn(last) : last.unsent || last.unnoted) ? 'delta' : 'none', sessionId: state.session };
  }
  // A return after another agent: the agent's own session, resumed, warm or cold and whatever its model or effort, told
  // what it missed (`decide`): a switch never starts a new chat's session where the agent's own can go on.
  return { session: 'resume', why: 'return', brief: 'delta', sessionId: state.session };
}

export const carriedRecord = (record: LogRecord): boolean =>
  (record.type === 'message' && !record.displayOnly && !isCompact(record) && (!record.autoReview || record.autoReview.approved === true))
  || (record.type === 'step' && record.kind !== 'plan' && record.kind !== 'reasoning' && !record.sub) || record.type === 'answer';

/** `turns`: the chat's, for those whose note never reached the session (`TurnInfo.unnoted`) and those it was held back from (`noteHeld`). */
export function lackedBy(records: LogRecord[], record: OwnRecord, fork = false, turns: readonly TurnInfo[] = []): Set<number> {
  const infos = new Map(turns.map(info => [info.rec.turn, info]));
  const own = record.messages;
  const shells = new Set(own.filter(item => item.shell).map(item => item.text));
  const ranHeld = new Set<string>();
  const inputs = own.filter(item => item.role === 'user' && !item.shell).map(item => ({ text: item.text.trim(), images: item.images ?? 0 })).filter(item => item.text || item.images);
  const used = new Set<number>();
  const sent = (text: string | undefined, at: 'whole' | 'start' = 'whole', images?: number): boolean => {
    const words = text?.trim() ?? '';
    if (!words && !images) return false;
    const found = inputs.findIndex((input, index) => !used.has(index) && (images === undefined || input.images === images)
      && (words ? input.text === words || (at === 'start' ? input.text.startsWith(`${words}\n\n`) : input.text.endsWith(`\n\n${words}`)) : !input.text));
    if (found >= 0) used.add(found);
    return found >= 0;
  };
  const replies = new Map<string, number>();
  for (const item of own) if (item.role === 'assistant' && item.text.trim()) replies.set(item.text.trim(), (replies.get(item.text.trim()) ?? 0) + 1);
  const replied = (text: string): boolean => {
    const left = replies.get(text.trim()) ?? 0;
    if (left > 0) replies.set(text.trim(), left - 1);
    return left > 0;
  };
  const byTurn = new Map<string, LogRecord[]>();
  for (const item of records) {
    const turn = (item as { turn?: unknown }).turn;
    if (item.type === 'turn' || typeof turn !== 'string') continue;
    if (!byTurn.has(turn)) byTurn.set(turn, []);
    byTurn.get(turn)!.push(item);
  }
  const held = new Set<string>();
  const openers = new Set<number>();
  // A side chat's parent's records are numbered below its own, from below 0 (`sideBefore`): a fork judges them too.
  let before = fork ? -Infinity : 0;
  const compacted = record.compactedAt === null ? NaN : Date.parse(record.compactedAt);
  const times = (turn: Of<'turn'>) => [turn, ...(byTurn.get(turn.turn) ?? [])].map(item => Date.parse(item.at) <= compacted);
  for (const turn of records.filter((item): item is Of<'turn'> => item.type === 'turn')) {
    const ownItems = byTurn.get(turn.turn) ?? [];
    const sides = Number.isNaN(compacted) ? [] : times(turn);
    if (sides.length && sides.every(Boolean)) continue;
    const spans = sides.some(Boolean);
    const note = ownItems.find((item): item is Of<'brief'> => item.type === 'brief');
    const opener = ownItems.find((item): item is Of<'message'> => item.type === 'message' && item.role === 'user' && !item.steer);
    // What a `!` message (by its record, `shell`) gave the session: Codex's items of the commands the person ran in the
    // turn, each of them; Claude Code's own message of the command (`claude.ts`, `shellTurn`).
    const ran = ownItems.filter((item): item is Of<'step'> => item.type === 'step' && (item.input as { user?: unknown } | null)?.user === true);
    if (turn.agent === 'codex' && ran.length >= ownItems.filter(item => item.type === 'message' && item.shell).length && ran.length && ran.every(step => shells.has(step.id))) ranHeld.add(turn.turn);
    if (turn.agent === 'claude' && opener?.shell && sent(`<bash-input>${opener.text.slice(1).trim()}</bash-input>`)) ranHeld.add(turn.turn);
    const input = spans || sent(note?.text, 'start')
      || (opener?.shell ? ranHeld.has(turn.turn) : opener?.text.trim() ? sent(opener.text) : sent('', 'whole', opener?.images?.length ?? 0))
      || (turn.clearContext ? sent('Implement the plan.') : false) || sent(turn.words);
    const reply = ownItems.filter((item): item is Of<'message'> => item.type === 'message' && item.role === 'assistant').map(item => replied(item.text)).some(Boolean);
    if (!input && !reply) continue;
    held.add(turn.turn);
    if (opener) openers.add(opener.seq);
    const info = infos.get(turn.turn);
    if ((note && !info?.unnoted) || info?.noteHeld || turn.clearContext) before = turn.seq;
  }
  if (!Number.isNaN(compacted)) for (const item of records) if (Date.parse(item.at) <= compacted) before = Math.max(before, item.seq + 1);
  const lacked = new Set<number>();
  for (const item of records) {
    // A side chat's parent's record (`earlier`; `src/engine.ts`, `sideBefore`) is never one its session lacks: the session
    // took the parent's conversation by its fork or in its first note. Its first turn's fork (`fork`) holds only what the
    // parent's session held, and lacks the rest, as that session would.
    if (!carriedRecord(item) || item.seq < before || (!fork && (item as { earlier?: number }).earlier !== undefined)) continue;
    const turn = (item as { turn?: unknown }).turn;
    const added = item.type === 'message' && item.role === 'user' && !openers.has(item.seq) && Boolean(item.text.trim() || item.images?.length);
    if (added && item.shell ? !ranHeld.has(String(turn)) : added ? !sent(item.text, 'whole', item.images?.length ?? 0) : typeof turn === 'string' && !held.has(turn)) lacked.add(item.seq);
  }
  return lacked;
}

export function splitTurnPatch(patch: string): { inside: string; skipped: string[] } {
  const sections = patch.split(/^(?=diff --git )/m).filter(Boolean);
  const kept: string[] = [];
  const skipped: string[] = [];
  for (const section of sections) {
    const head = section.slice(0, (section.indexOf('\n') + 1 || section.length + 1) - 1);
    const quotedMatch = /^diff --git ("(?:[^"\\]|\\.)*")/.exec(head);
    let left = /^diff --git (a\/.*?) b\//.exec(head)?.[1] ?? null;
    if (quotedMatch) { try { left = JSON.parse(quotedMatch[1]) as string; } catch { left = null; } }
    const name = left?.startsWith('a/') ? left.slice(2) : null;
    if (name && path.isAbsolute(name)) { if (!skipped.includes(name)) skipped.push(name); } else kept.push(section);
  }
  return { inside: kept.join(''), skipped };
}

const sanitizedSteps = new WeakSet<LogRecord>();
export const wasSanitized = (record: LogRecord): boolean => sanitizedSteps.has(record);

export function keptRecord(record: LogRecord): LogRecord {
  if (record.type !== 'step' || record.output === null) return record;
  const sanitized = sanitizeStepOutput(record.output) ?? '';
  const dirty = sanitized !== record.output;
  if (sanitized.length <= KEPT_OUTPUT) {
    if (!dirty) return record;
    const kept: LogRecord = { ...record, output: Buffer.from(sanitized, 'utf16le').toString('utf16le') };
    sanitizedSteps.add(kept);
    return kept;
  }
  // The head and tail returned by cutOutput can retain the entire string in V8. Copy just their UTF-16 code units.
  const output = Buffer.from(cutOutput(sanitized, KEPT_OUTPUT), 'utf16le').toString('utf16le');
  const kept: LogRecord = { ...record, output, outputLength: sanitized.length };
  if (dirty) sanitizedSteps.add(kept);
  return kept;
}

/**
 * `unread`: `lacked` is what the log says the session may lack (`unheldSince`): `failed`, its own record could not be read;
 * `acp`, an ACP agent's, whose record Poly never reads.
 */
export type Choice = Found & { lacked?: Set<number>; unread?: 'failed' | 'acp' };

/**
 * What a resumed session may lack by the chat's log alone, where its own record shows nothing (`decide`): the records of
 * every turn since the agent's last turn whose CLI said the session holds the chat to its end (`settledTurn`), or since
 * the turn that began the session, whichever agent ran them. An ACP agent's session, whose record Poly never reads, is
 * taken to hold every turn it was sent (its own next turn is given no note), so for it the turns since the last of those.
 */
export function unheldSince(d: Pick<Derived, 'turns'>, records: LogRecord[], agent: Agent, fork = false): Set<number> {
  const native = isNative(agent);
  const since = new Set<string>();
  const turns = forkTurns(d, fork);
  for (let index = turns.length - 1; index >= 0; index--) {
    const info = turns[index];
    if (info.rec.agent === agent && (native ? settledTurn(info) : !info.unsent && !info.unnoted)) break;
    since.add(info.rec.turn);
    if (info.rec.agent === agent && (info.noteHeld || (info.rec.session === 'new' && !info.unnoted))) break;
  }
  return new Set(records.filter(record => {
    const turn = (record as { turn?: unknown }).turn;
    return carriedRecord(record) && (fork || (record as { earlier?: number }).earlier === undefined) && typeof turn === 'string' && since.has(turn);
  }).map(record => record.seq));
}

export function decide(d: Derived, records: LogRecord[], selection: Selection, own: OwnRead | undefined, reach: Reach = {}): Choice {
  const found = sessionFor(d, selection, reach);
  if (found.brief !== 'delta' || !found.sessionId || own === undefined) return found;
  // A record that could not be read, or that gave no message, shows nothing of what the session holds. It is no sign the
  // CLI lost the session: only the CLI's own words at the resume say that (`session-gone`, `sessionGone`). So the session
  // is resumed, given what it may lack by the log (`unheldSince`).
  const unread = 'unreadable' in own ? (isNative(selection.agent) ? 'failed' as const : 'acp' as const) : undefined;
  // A session the turn takes back to a kept point (`Derived.rewind`: Claude's `resumeSessionAt`, Codex's `thread/revert`)
  // holds nothing after that point, whatever its record holds beyond it (a withdrawn turn, or an edited message's turn cut
  // before any reply): what it lacks is read up to the kept turn's end, and every record after that is given.
  const point = d.rewind[selection.agent]?.keep;
  const kept = point ? d.turns.findLast(info => info.rec.agent === selection.agent && info.end?.anchor === point)?.end?.seq : undefined;
  const upTo = kept === undefined ? records : records.filter(record => record.seq <= kept);
  const lacked = unread ? unheldSince(d, records, selection.agent, reach.fork) : lackedBy(upTo, own as OwnRecord, reach.fork, d.turns);
  if (kept !== undefined) {
    for (const record of records) if (record.seq > kept && carriedRecord(record) && (reach.fork || (record as { earlier?: number }).earlier === undefined)) lacked.add(record.seq);
  }
  return { ...found, brief: lacked.size ? 'delta' : 'none', lacked, ...(unread ? { unread } : {}) };
}

const REQUEST_KINDS: Record<string, string> = {
  'item/commandExecution/requestApproval': 'Run a command',
  'item/fileChange/requestApproval': 'Change files',
  'item/permissions/requestApproval': 'More access',
};

export function asked(ask: Record<string, unknown>): string {
  const input = ask.input && typeof ask.input === 'object' ? ask.input as Record<string, unknown> : {};
  const kind = String(ask.kind ?? '');
  const what = REQUEST_KINDS[kind] ?? (typeof ask.connector === 'string' ? `Use ${ask.connector}` : `Use ${kind || 'a tool'}`);
  const detail = [ask.command, input.command, input.file_path, input.notebook_path, input.url, input.pattern, ask.title, ask.reason]
    .find(value => typeof value === 'string' && value.trim());
  return `${what}${detail ? `: ${String(detail)}` : ''}`.slice(0, 1000);
}

export function checkSelection(selection: Selection, known: (agent: Agent) => boolean): void {
  if (typeof selection.agent !== 'string' || !known(selection.agent)) throw invalid('Choose one of the agents Poly can run.');
  if (selection.model !== null && (typeof selection.model !== 'string' || !selection.model.trim() || selection.model.length > 200)) {
    throw invalid('A model is a name of at most 200 characters, or null for the CLI\'s own default.');
  }
  if (selection.effort !== null && !isEffort(selection.agent, selection.effort)) throw invalid('Choose a supported effort, or null for the CLI\'s own default.');
  if (selection.access !== 'read' && selection.access !== 'edit') throw invalid('Choose read or edit access.');
  if (!isApproval(selection.approval)) throw invalid('Choose cli, manual, edits, auto or full approval, or profile:<id> for a Codex permission profile.');
  const options = selection.options;
  if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).length > 50
    || !Object.entries(options).every(([id, value]) => id.length <= 200 && typeof value === 'string' && value.length <= 1000))) {
    throw invalid('An agent\'s options are its selectors\' ids, each with the value chosen.');
  }
  const { speed, plan } = selection;
  if (speed !== undefined && speed !== null && (typeof speed !== 'string' || !speed.trim() || speed.length > 200)) {
    throw invalid('A speed is a name of at most 200 characters, or null for the CLI\'s own.');
  }
  if (plan !== undefined && typeof plan !== 'boolean') throw invalid('Plan mode is on or off.');
}

export function ownWords(title: string): string {
  const end = title.startsWith('<poly-note>') ? '</poly-note>'
    : /^A note (?:compiled by|from) Poly\b/.test(title) ? 'The message for this turn follows.' : null;
  if (end === null) return title;
  const at = title.lastIndexOf(end);
  return at < 0 ? '' : title.slice(at + end.length).trim();
}
