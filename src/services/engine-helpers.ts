// Pure, stateless helpers extracted from `src/engine.ts`: Sources/Auto-review derivation, limit runs, Codex goal
// formatting, switch-note pin/basis helpers, and legacy side-chat log probes.
import { pinFits } from '../brief.ts';
import type {
  Agent, AutoReview, BriefPin, BriefPreview, ChatSources, ChatState, ComposeGoal, ComposeGoalInput, EndedSubagent,
  LogRecord, McpServer, ReviewFinding, SourceFileActivity,
} from '../contract.ts';
import { parseLine, scanLog, typeOf } from '../log.ts';
import type { WorkerConfig } from '../worker-types.ts';
import { isNative, type EngineWorkerConfig, type Of } from './engine-types.ts';
import { carriedRecord, claudeServerName, shown, untold, type Derived, type TurnInfo } from './log-derive.ts';

/** An agent's MCP server among a chat's, begun where it is not yet there. */
export function serverIn(servers: Map<string, McpServer>, agent: Agent, name: string): McpServer {
  const key = `${agent}\0${agent === 'claude' ? claudeServerName(name) : name}`;
  const found = servers.get(key) ?? { name, agent, status: null, calls: 0 };
  servers.set(key, found);
  return found;
}

export interface ExtrasBase {
  agySessions: string[];
  subagents: Map<string, EndedSubagent>;
  files: ChatSources['files'];
  searches: string[];
  servers: Map<string, McpServer>;
  activity: SourceFileActivity[];
}

export interface ChatDerivedCache {
  records: LogRecord[];
  seq: number;
  length: number;
  derived: Derived;
  ended: TurnInfo | undefined;
  reviewed: { turn: string; findings: ReviewFinding[] } | null;
  automaticReviews: NonNullable<ChatState['automaticReviews']>;
  extrasBase: ExtrasBase;
}

export function automaticReviewsOf(records: LogRecord[]): NonNullable<ChatState['automaticReviews']> {
  const items = new Map<string, AutoReview>();
  let revision = 0;
  let ended: string | null = null;
  for (const record of records) if (record.type === 'message') {
    if (record.autoReview) { items.set(record.autoReview.id, record.autoReview); revision = record.seq; }
    if (record.text.startsWith('Turn ended by Auto-review.')) { ended = record.text; revision = record.seq; }
  }
  return { items: [...items.values()], revision, ended };
}

export function sourceFilesOf(records: LogRecord[]): SourceFileActivity[] {
  const files = new Map<string, SourceFileActivity>();
  const add = (file: unknown, activity: SourceFileActivity['activity']) => {
    if (typeof file !== 'string' || !file || file.includes('\0')) return;
    files.set(`${activity}\0${file}`, { path: file, activity });
  };
  for (const record of records) {
    if (record.type !== 'step' || record.status !== 'ok') continue;
    for (const file of record.sourceReads || []) add(file, 'read');
    for (const file of record.files || []) add(file.to || file.path, file.kind === 'add' ? 'created' : file.kind === 'delete' ? 'deleted' : 'changed');
    const input = record.input as Record<string, unknown> | null;
    if (input && !input.shortened && record.agent === 'claude' && ['Read', 'NotebookRead'].includes(record.title)) {
      add(input.file_path || input.notebook_path, 'read');
    }
    if (record.kind === 'image' && input) add(input.path, 'read');
  }
  return [...files.values()];
}

/**
 * What the chat's Sources panel shows, counted from its log as it is read: its sub-agents that ended,
 * from their `agent` steps; the images attached to its messages, by the names they had; each MCP server its agent
 * called (Claude's `mcp__{server}__{tool}` tools, Codex's calls by the server the step keeps, or by the tool's name in
 * a step written before it kept one) and each its CLI reported in this run, with its state; and each web search's query.
 * The CLIs' built-in tools are not sources. This part is the log's alone, cached with it (`chatDerived`); `extras` lays
 * the live state over it.
 */
export function extrasBaseOf(records: LogRecord[]): ExtrasBase {
  const subagents = new Map<string, EndedSubagent>();
  const files: ChatSources['files'] = [];
  const searches: string[] = [];
  const servers = new Map<string, McpServer>();
  const query = (input: unknown) => {
    const text = (input as { query?: unknown } | null)?.query;
    if (typeof text === 'string' && text.trim()) searches.push(text.trim());
  };
  const agySessions = new Set<string>();
  for (const record of records) {
    if (record.type === 'session' && record.agent === 'antigravity' && record.id) {
      agySessions.add(record.id);
    }
    if (record.type === 'message' && record.role === 'user' && record.images?.length) {
      record.images.forEach((file, index) => files.push({ file, name: record.imageNames?.[index] || file }));
    }
    if (record.type !== 'step') continue;
    if (record.kind === 'agent') {
      subagents.delete(record.id);
      // Its kind, task, counts and time as its CLI reported them (`src/turn.ts`, `subRecord`).
      const input = record.input && typeof record.input === 'object' ? record.input as Record<string, unknown> : {};
      const text = (value: unknown) => (typeof value === 'string' && value ? value : null);
      const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
      const ms = count((record as { ms?: unknown }).ms);
      subagents.set(record.id, {
        id: record.id, agent: record.agent, name: record.title,
        state: record.status === 'ok' ? 'done' : record.status === 'failed' ? 'failed' : 'stopped',
        startedAt: ms === null ? null : new Date(Date.parse(record.at) - ms).toISOString(), endedAt: record.at,
        type: text(input.type) ?? text(input.path), task: text(input.task),
        tokens: count(record.tokens) ?? count(input.tokens),
        tools: count(record.tools) ?? count(input.tools),
        latest: null, canMessage: record.agent === 'antigravity' && !record.id.startsWith('cli:'),
      });
    } else if (record.kind === 'search' && record.agent === 'codex') {
      query(record.input);
    } else if (record.kind === 'tool' && record.agent === 'claude') {
      if (record.title === 'WebSearch') query(record.input);
      // Claude Code's own reading of its tools' names: `mcp`, the server, then the tool.
      const [prefix, name] = record.title.split('__');
      if (prefix === 'mcp' && name) serverIn(servers, 'claude', name).calls++;
    } else if (record.kind === 'tool' && record.agent === 'codex') {
      serverIn(servers, 'codex', record.server ?? record.title).calls++;
    } else if (record.kind === 'search' && !isNative(record.agent)) {
      // An ACP agent's `search` call (`turn.ts` `ACP_KINDS`): its query, or the pattern of a search of the files.
      const input = record.input as { query?: unknown; pattern?: unknown } | null;
      query({ query: typeof input?.query === 'string' ? input.query : input?.pattern });
    } else if (record.kind === 'tool' && !isNative(record.agent)) {
      // An ACP agent's `fetch` keeps its address in its input (`url`), listed as Claude's searches are.
      const url = (record.input as { url?: unknown } | null)?.url;
      if (typeof url === 'string' && url.trim()) searches.push(url.trim());
    }
  }
  return { agySessions: [...agySessions], subagents, files, searches, servers, activity: sourceFilesOf(records) };
}

/** The chat's current run of turns ended at a usage limit: back to the last turn that completed, the last first. */
export function limitRun(turns: TurnInfo[]): TurnInfo[] {
  const run: TurnInfo[] = [];
  for (let at = turns.length - 1; at >= 0 && turns[at].end?.status !== 'completed'; at--) {
    if (turns[at].end?.status === 'failed' && turns[at].end?.error?.category === 'limit') run.push(turns[at]);
  }
  return run;
}

/**
 * What Codex's screen says of a goal after `/goal` ("Objective:", "Time used:", "Tokens used:", "Token budget:", and its
 * "Commands:" line for the goal's state; "Goal cleared"; "No goal is currently set."; Codex 0.173's strings). How the
 * time and counts are written is Poly's.
 */
export function goalWords(input: ComposeGoalInput, result: { goal?: ComposeGoal | null; cleared?: boolean }): string {
  if (input.action === 'clear') return result.cleared === false ? 'This thread does not currently have a goal.' : 'Goal cleared';
  const goal = result.goal;
  if (!goal) return 'No goal is currently set.';
  const seconds = Math.max(0, Math.round(goal.timeUsedSeconds));
  const [hours, minutes] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60];
  const time = hours ? `${hours}h ${minutes}m` : minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
  const commands = goal.status === 'active' ? '/goal edit, /goal pause, /goal clear'
    : ['paused', 'blocked', 'usageLimited'].includes(goal.status) ? '/goal edit, /goal resume, /goal clear' : '/goal edit, /goal clear';
  return [
    `Objective: ${goal.objective}`, `Time used: ${time}`, `Tokens used: ${goal.tokensUsed.toLocaleString('en-US')}`,
    ...(goal.tokenBudget === null ? [] : [`Token budget: ${goal.tokenBudget.toLocaleString('en-US')}`]), `Commands: ${commands}`,
  ].join('\n');
}

/**
 * Legacy side chats were given "<parent's title> (side chat)" as if the user had named them
 * (`ChatBranchService` then wrote `by: 'owner'`). That placeholder is read as no name, so the side chat is named by its
 * own first message (`sideFirst`); a user's own rename is kept. The parent's title then is not known now (it may have
 * been renamed or titled by its CLI since), so the placeholder is recognized by its suffix.
 */
export function sidePlaceholder(meta: Of<'meta'> | undefined): boolean {
  return Boolean(meta?.sideParent && !meta.sideParent.startsWith('session:') && meta.title?.by === 'owner' && meta.title.text.endsWith(' (side chat)'));
}

/**
 * The session a Claude process started with `config` opens, as `claude.ts` takes it at the start alone: the one resumed
 * (`resumed`), where in it (`resumeSessionAt`, from `rewind`), and whether it is forked (`forkSession`, a side chat's).
 */
export function startsOn(config: Pick<WorkerConfig, 'sessionId' | 'rewind' | 'side'>): string {
  return JSON.stringify([config.sessionId ?? null, config.rewind?.keep ?? null, config.rewind?.drop ?? null, Boolean(config.side && config.sessionId)]);
}

/** What of a turn's start decides the session it opens and whether a live process takes it (`startFields`, `bareTakes`). */
export type StartFields = Pick<EngineWorkerConfig, 'provider' | 'sessionId' | 'rewind' | 'side' | 'folders' | 'claudeChrome' | 'modelProvider'>;

/**
 * What the note a turn to `agent` would carry is built from (`noteText`, `brief`), but for Git and the turn's own words:
 * the records a note reads (those it carries, and each turn and its end, which its opening names), the turns withdrawn,
 * the person's notes and edit of the next note. Remote Control's process is started only with a note read from what still
 * stands (`remoteControl`).
 */
export function noteBasis(all: LogRecord[], d: Derived, agent: Agent): string {
  const read = shown(all, untold(d)).filter(record => carriedRecord(record) || record.type === 'turn' || record.type === 'turn-end');
  return JSON.stringify([read.length, read.at(-1)?.seq ?? null, [...d.withdrawn].sort(), d.notes, d.pins.map(pin => pin.id), d.edits[agent] ?? null]);
}

/** Pins with whether a note carries each (`pinFits`), as the note reckons it. */
export const fitted = (pins: BriefPin[]): BriefPin[] => {
  const fits = pinFits(pins);
  return pins.map((pin, index) => ({ ...pin, fits: fits[index] }));
};

/** The ids of the pins a generated note carries (`noteText`): none on a same-agent resume. */
export const carriedPins = (pins: BriefPin[], why: string): string[] => {
  if (why === 'same-agent') return [];
  const fits = pinFits(pins);
  return pins.filter((_, index) => fits[index]).map(pin => pin.id);
};

/** A note preview's pins, only where the chat has any: a preview without pins is as before Trace View. */
export const previewPins = (d: Derived): Pick<BriefPreview, 'pins'> => (d.pins.length ? { pins: fitted(d.pins) } : {});

/** The last of a side chat's parent's records its agent is given, by its number in the parent's log (`sideBefore`). */
export const lastEarlier = (records: LogRecord[]): number => Math.max(...records.map(record => (record as { earlier?: number }).earlier ?? -Infinity));

/**
 * The records of a side chat's parent that only the parent's own sessions and screen read, which its agent is not given
 * (`sideBefore`). Its pins and unpins are given: a side chat's note carries the parent's pins, as it does its notes.
 */
export const PARENT_ONLY = new Set<LogRecord['type']>(['chat', 'meta', 'checkout', 'session', 'rewind', 'selection', 'restore', 'rewind-undo', 'note-edit', 'turn-trees']);

/** A side chat's own first message: the first user message after its first `selection` record (`open`). */
export function sideFirst(file: string): string | undefined {
  let past = false;
  let text: string | undefined;
  scanLog(file, 'start', line => {
    const type = typeOf(line);
    if (!past) {
      past = type === 'selection';
      return true;
    }
    if (type !== 'message') return true;
    const record = parseLine(file, line);
    if (record.type !== 'message' || record.role !== 'user') return true;
    text = record.from?.text ?? record.text;
    return false;
  });
  return text;
}
