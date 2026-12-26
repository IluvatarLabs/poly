// One running turn: translates adapter events (from the worker protocol in `src/worker-types.ts`) into log
// records and live state (`RecordBody`, `LiveTurn`). Completed items are persisted; text and output in progress
// stay live. Each agent's events are handled by its own reader: Claude SDK messages, Codex items, or ACP
// session updates.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import { codexSourceReads } from './final-sidebar/sources.ts';
import path from 'node:path';
import { acpContext, contextReading } from './context-state.ts';
import { checkRelative } from '../server/explorer.ts';
import type {
  Agent, CacheReading, ErrorCategory, FileChange, LiveTurn, OwnSettings, PlanProgress, PlanStep, RecordBody, ReplyQuestion, ReviewFinding, Spend, StepKind, TurnErrorDetail,
  TurnStatus, Usage,
} from './contract.ts';
import { claudeWindow, classifyError, diagnose } from './providers.ts';
import { codexAsyncQuestions } from './questions.ts';
import { turnUsage } from './usage.ts';
import type { ClaudeBlock, ClaudeMessage, EventItem, ProviderEvent, RunMetadata } from './worker-types.ts';

import { boundedText } from './final-conversation/text.ts';
import { ClaudeTurnPatch } from './final-conversation/claude-patch.ts';
const conversationPatches = new WeakMap<Turn, string>();
const claudePatches = new WeakMap<Turn, ClaudeTurnPatch>();
function keepClaudePatch(turn: Turn, cwd: string, agent: Agent, event: ProviderEvent, append: (body: RecordBody) => void): void {
  if (agent !== 'claude' || event.type !== 'user' || event.sub || event.parent_tool_use_id || !event.tool_use_result) return;
  let capture = claudePatches.get(turn);
  if (!capture) { capture = new ClaudeTurnPatch(cwd); claudePatches.set(turn, capture); }
  try {
    const patch = capture.update(event.tool_use_result);
    if (patch !== null) conversationPatches.set(turn, patch);
  } catch (error) {
    conversationPatches.delete(turn);
    append({ type: 'message', id: randomUUID(), turn: turn.live.id, role: 'notice', agent, displayOnly: true, text: `Turn patch unavailable: ${(error as Error).message}` });
  }
}
// A turn's hook runs, shown as Codex shows them (`tui/src/history_cell/hook_cell.rs`, `chatwidget/hook_lifecycle.rs`):
// - a run at work is on `turn.live.hooks` until it completes, for the turn's progress line (`public/conversation.js`
//   `phaseIn`), and is never a line of the turn;
// - a run that completed and said nothing is only counted: held until the turn's end and written there as one record
//   (event, name, source, status and output, identical runs once with their number), avoiding log bloat when user hooks
//   fire on every tool call;
// - a Codex run that blocked, failed or stopped, or said something to the person, is its own record, written where it
//   ran, as Codex keeps it in its history, and counted from there. So is a Claude run that
//   refused or stopped the person's message, or errored, but for PreToolUse's, whose tool call fails with the hook's
//   words; Claude's others are only counted.
type ConversationHookRun = import('./contract.ts').ConversationHookRun;
const conversationHooks = new WeakMap<Turn, { agent: Agent; runs: ConversationHookRun[] }>();
function keepConversationHook(turn: Turn, agent: Agent, event: ProviderEvent, write: (body: RecordBody) => void): boolean {
  if (event.type !== 'conversation.hook' || !event.hook) return false;
  const hook = event.hook;
  const current = turn.live.hooks ?? [];
  const others = current.filter(item => item.id !== hook.id);
  if (hook.status === 'running') {
    turn.live.hooks = [...others, { ...hook, at: new Date().toISOString() }];
    return true;
  }
  if (others.length !== current.length) turn.live.hooks = others.length ? others : undefined;
  const { event: name, name: handler, status, source, output, message } = hook;
  if (agent === 'codex' ? status !== 'completed' || output : status === 'blocked' || status === 'stopped' || (status === 'error' && name !== 'PreToolUse')) {
    write({ type: 'message', id: randomUUID(), turn: turn.live.id, agent, role: 'notice', text: '', displayOnly: true,
      hook: { id: hook.id, event: name, name: handler, status, ...(source ? { source } : {}), output, ...(message !== undefined ? { message } : {}) } });
    return true;
  }
  const run: ConversationHookRun = { event: name, name: handler, status, ...(source ? { source } : {}), ...(output ? { output } : {}) };
  const held = conversationHooks.get(turn) ?? { agent, runs: [] };
  const same = held.runs.find(item => item.event === run.event && item.name === run.name && item.status === run.status && item.source === run.source && item.output === run.output);
  if (same) same.count = (same.count ?? 1) + 1;
  else held.runs.push(run);
  conversationHooks.set(turn, held);
  return true;
}
/**
 * An ACP agent's turn patch, for Undo and Reapply as Claude's and Codex's (`ClaudeTurnPatch`, Codex's `turn/diff/updated`):
 * each file a tool call of the turn changed (its `diff` blocks' paths and its `locations`, for a call of kind edit, delete
 * or move, or one that carries a diff), as it was at the turn's first sight of it and as it is once the call ends, read from
 * the disk. The protocol gives a call's old and new text, but as the agent chooses: pi-acp the whole file
 * (`session.ts` `tool_execution_end`), OpenCode the edit's own strings and none for a written file (`acp/tool.ts`
 * `diffContent`). An update can come after the agent has written, so a first sight that already holds the change is
 * taken back by the call's diff where one names it (the whole file, or the new text found once in the file), and where none
 * does, the patch is unavailable for the turn rather than wrong. Files are named as Claude's patch names them: relative to
 * the folder inside it, else by their own path.
 */
const requireDiff = createRequire(import.meta.url);
type AcpDiffLib = {
  createTwoFilesPatch(
    a: string,
    b: string,
    before: string,
    after: string,
    oldHeader?: string,
    newHeader?: string,
    options?: { headerOptions?: unknown; maxEditLength?: number },
  ): string | undefined;
  FILE_HEADERS_ONLY: unknown;
};
let acpDiffLib: AcpDiffLib | null = null;
/**
 * Longest old and new text together (characters) an inline step diff (`acpUpdateDiff`) is made for: the diff library's
 * work grows with both texts' length. Over this, the inline preview diff is omitted (the step keeps its line counts).
 */
const ACP_DIFF_TEXT_MAX = 200_000;
/**
 * Most edit operations (lines added and removed) an inline step diff (`acpUpdateDiff`) is made for: Myers' work grows
 * with it squared, so a large rewrite spends seconds on a preview patch. Over this, jsdiff stops early.
 */
const ACP_DIFF_EDIT_MAX = 1000;
/** Maximum file size in bytes captured in `AcpTurnPatch` for Undo / Reapply (4 MB, matching `ClaudeTurnPatch`). */
const ACP_PATCH_MAX = 4 * 1024 * 1024;
/**
 * O(N) unified patch for a brand-new (`sign: '+'`) or deleted (`sign: '-'`) file, matching `jsdiff`'s
 * `createTwoFilesPatch(..., { headerOptions: FILE_HEADERS_ONLY })` header and hunk format identically without Myers diff.
 */
function wholeFilePatch(oldName: string, newName: string, text: string, sign: '+' | '-'): string {
  return `--- ${oldName}\n+++ ${newName}\n${text ? wholeFileHunk(text, sign) : ''}`;
}
/** One hunk that adds or removes every line of `text`. */
function wholeFileHunk(text: string, sign: '+' | '-'): string {
  const endsWithNewline = text.endsWith('\n');
  const lines = text.split('\n');
  if (endsWithNewline) lines.pop();
  const range = sign === '+' ? `-0,0 +1,${lines.length}` : `-1,${lines.length} +0,0`;
  const body = lines.map(line => `${sign}${line}`).join('\n');
  return `@@ ${range} @@\n${body}\n${endsWithNewline ? '' : '\\ No newline at end of file\n'}`;
}
class AcpTurnPatch {
  private files = new Map<string, { name: string; before: string | null; after: string | null; by: string; diff: string | null }>();
  private failed: string | null = null;
  private readonly cwd: string;
  private readonly real: string;
  constructor(cwd: string) {
    this.cwd = cwd;
    try { this.real = fs.realpathSync(cwd); } catch { this.real = cwd; }
  }
  /** The file's text now, null where there is none; a file too large or not text fails the patch. */
  private read(absolute: string): string | null {
    let stat: fs.Stats;
    try { stat = fs.statSync(absolute); } catch { return null; }
    if (!stat.isFile()) throw new Error(`${absolute} is not a file.`);
    if (stat.size > ACP_PATCH_MAX) throw new Error(`${path.basename(absolute)} is larger than 4 MB.`);
    const buffer = fs.readFileSync(absolute);
    if (buffer.includes(0)) throw new Error(`${path.basename(absolute)} is not text.`);
    return buffer.toString('utf8');
  }
  private nameOf(absolute: string): string {
    let dir = path.dirname(absolute);
    try { dir = fs.realpathSync(dir); } catch { /* A folder not made yet: named as given. */ }
    const inside = path.relative(this.real, path.join(dir, path.basename(absolute)));
    const outside = inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside);
    if (outside) return absolute;
    checkRelative(inside);
    return inside;
  }
  /** A call's first sight of its files: each read as it is now, where the turn has not seen it yet. */
  seen(call: string, paths: string[]): void {
    if (this.failed) return;
    try {
      for (const raw of paths) {
        const absolute = path.resolve(this.cwd, raw);
        if (this.files.has(absolute)) continue;
        this.files.set(absolute, { name: this.nameOf(absolute), before: this.read(absolute), after: null, by: call, diff: null });
      }
    } catch (error) { this.failed = (error as Error).message; }
  }
  /** Computes one file's cached git-format unified diff for Undo / Reapply (full fidelity up to `ACP_PATCH_MAX`). */
  private diffOf(file: { name: string; before: string | null; after: string | null }): string | null {
    if (file.before === file.after) return null;
    const a = JSON.stringify(`a/${file.name}`), b = JSON.stringify(`b/${file.name}`);
    const head = `diff --git ${a} ${b}\n${file.before === null ? 'new file mode 100644\n' : file.after === null ? 'deleted file mode 100644\n' : ''}`;
    if (file.before === null) return head + wholeFilePatch('/dev/null', b, file.after ?? '', '+');
    if (file.after === null) return head + wholeFilePatch(a, '/dev/null', file.before, '-');
    acpDiffLib ||= requireDiff('./final-conversation/diff.cjs') as AcpDiffLib;
    const body = acpDiffLib.createTwoFilesPatch(a, b, file.before, file.after, undefined, undefined, { headerOptions: acpDiffLib.FILE_HEADERS_ONLY });
    return head + (body ?? '');
  }
  /** A call ended: only its touched files are re-read and re-diffed, taking back a first sight made after the write. */
  done(call: string, paths: string[], diffs: { path: string; oldText: string | null; newText: string }[]): { patch: string | null; error: string | null } {
    if (!this.failed) {
      try {
        const touched = new Set<string>();
        for (const raw of paths) {
          const absolute = path.resolve(this.cwd, raw);
          if (!this.files.has(absolute)) this.files.set(absolute, { name: this.nameOf(absolute), before: undefined as unknown as null, after: null, by: call, diff: null });
          const file = this.files.get(absolute)!;
          const after = this.read(absolute);
          const own = diffs.filter(diff => path.resolve(this.cwd, diff.path) === absolute);
          const unsure = file.by === call && (file.before === (undefined as unknown as null) || (file.before === after && own.some(diff => diff.oldText !== diff.newText)));
          if (unsure) {
            const whole = own.find(diff => diff.newText === after);
            if (whole) file.before = whole.oldText;
            else if (after !== null && own.length === 1 && own[0].oldText !== null && own[0].newText && after.split(own[0].newText).length === 2) {
              file.before = after.replace(own[0].newText, () => own[0].oldText as string);
            } else throw new Error(`Poly could not read ${file.name} as it was before the agent changed it.`);
          }
          file.after = after;
          touched.add(absolute);
        }
        for (const absolute of touched) {
          const file = this.files.get(absolute)!;
          file.diff = this.diffOf(file);
        }
      } catch (error) { this.failed = (error as Error).message; }
    }
    if (this.failed) return { patch: null, error: this.failed };
    const parts: string[] = [];
    for (const file of this.files.values()) {
      if (file.diff !== null) parts.push(file.diff);
    }
    return { patch: parts.length ? parts.join('\n') : null, error: null };
  }
}
const acpPatches = new WeakMap<Turn, { capture: AcpTurnPatch; told: boolean; calls?: Map<string, string[]> }>();

// Under 500 MB and 2% free where the CLIs keep their temporary files.
function diskFull(): boolean {
  try { const disk = fs.statfsSync(os.tmpdir()); return disk.bavail * disk.bsize < 500e6 && disk.bavail < disk.blocks / 50; } catch { return false; }
}

function keepConversationPatch(turn: Turn, event: ProviderEvent): boolean {
  if (event.type !== 'conversation.patch' || typeof event.text !== 'string') return false;
  conversationPatches.set(turn, event.text);
  return true;
}
function finishConversationPatch(turn: Turn, cwd: string, append: (record: RecordBody) => void): void {
  const hooks = conversationHooks.get(turn);
  conversationHooks.delete(turn);
  if (hooks) append({ type: 'message', id: randomUUID(), turn: turn.live.id, agent: hooks.agent, role: 'notice', text: '', hooks: hooks.runs, displayOnly: true });
  const patch = conversationPatches.get(turn);
  conversationPatches.delete(turn);
  if (patch?.trim()) append({ type: 'meta', turnPatch: { turn: turn.live.id, patch, cwd, undone: false } });
}
function timedCommand(step: Omit<OpenStep, 'output'>): Omit<OpenStep, 'output'> {
  return step.kind === 'command' ? { ...step, since: step.since ?? Date.now() } : step;
}
const now = () => new Date().toISOString();
/** How much of a running step's output is kept live (its tail); the persisted record keeps the CLI's full output. */
const LIVE_OUTPUT = 16_000;
/** Default Claude prompt cache lifetime when no reading provides one. */
const UNKNOWN_TTL_MS = 300_000;

/** A step's output: at most 16,000 characters, the first 60 % and the last 40 %, with a line saying what was left out. */
export function cutOutput(text: string, max = 16_000): string {
  return boundedText(text, max, `\n[… ${text.length - max} characters left out …]\n`, 'characters');
}

/** The error categories of the contract, from `classifyError`'s words. */
export function category(classified: string): ErrorCategory {
  return ({
    quota: 'limit', installation: 'not-installed', interrupted: 'interrupted',
    'session-gone': 'session-gone', 'session-archived': 'session-archived', 'session-busy': 'session-busy',
  } as Record<string, ErrorCategory>)[classified] ?? 'other';
}

/**
 * Identifies errors that belong in the `limit` category (plan limit or exhausted balance): Claude's `billing_error`
 * or `rate_limit` assistant error, or HTTP 402 (`api_error_status`); Codex's `usageLimitExceeded` or
 * `httpConnectionFailed` with HTTP 402. Errors without these structured markers fall back to text classification.
 */
const CLAUDE_LIMITS = ['billing_error', 'rate_limit'];
function codexLimit(error: unknown): boolean {
  const info = (error as { codexErrorInfo?: unknown } | null | undefined)?.codexErrorInfo;
  return info === 'usageLimitExceeded' || (info as { httpConnectionFailed?: { httpStatusCode?: unknown } } | null | undefined)?.httpConnectionFailed?.httpStatusCode === 402;
}

/**
 * Extracts a Codex error's variant name from `codexErrorInfo` (either a string or a single-key object such as
 * `{ "httpConnectionFailed": { "httpStatusCode": 502 } }`).
 */
const codexCode = (info: unknown): string | undefined => (typeof info === 'string' && info ? info
  : info && typeof info === 'object' ? Object.keys(info)[0] : undefined);
/** The HTTP status a Codex error's kind carries (`httpConnectionFailed`, `responseTooManyFailedAttempts`, … `{ httpStatusCode }`;
 *  `unauthorized`, a 401), or null. */
const codexStatus = (info: unknown): number | null => {
  if (info === 'unauthorized') return 401;
  const status = info && typeof info === 'object' ? (Object.values(info)[0] as { httpStatusCode?: unknown } | null)?.httpStatusCode : null;
  return typeof status === 'number' ? status : null;
};
/**
 * Parses Codex's retry attempt counts from its notice (`"Reconnecting... {n}/{max}"`); Codex sends no retry delay.
 */
const RECONNECTING = /^Reconnecting(?:\.\.\.)?\s+(\d+)\/(\d+)$/;

// ---- Tool helpers (lineCounts, fileChanges) --------------------------------------------------------------

const lineCount = (value: unknown): number => {
  const text = String(value ?? '');
  return text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0;
};

// Lines two texts share in order (their longest common subsequence), skipped when that would be slow.
function sharedLines(a: string[], b: string[]): number {
  if (!a.length || !b.length || a.length * b.length > 1_000_000) return 0;
  let row = new Uint32Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    const next = new Uint32Array(b.length + 1);
    for (let j = 1; j <= b.length; j++) next[j] = a[i - 1] === b[j - 1] ? row[j - 1] + 1 : Math.max(row[j], next[j - 1]);
    row = next;
  }
  return row[b.length];
}

/**
 * Lines removed and added when one text replaces another; common head and tail lines are set aside first. Not `exact`:
 * every line between them counts as changed, cheap enough for each update of a streaming call (`acpFileList`).
 */
function lineCounts(before: unknown, after: unknown, exact = true): { added: number; removed: number } {
  const split = (value: unknown) => (String(value ?? '') ? String(value ?? '').split('\n') : []);
  const a = split(before);
  const b = split(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const kept = exact ? sharedLines(a.slice(head, a.length - tail), b.slice(head, b.length - tail)) : 0;
  return { added: b.length - head - tail - kept, removed: a.length - head - tail - kept };
}

type Input = Record<string, unknown>;

function editCounts(name: string, input: Input): { added: number; removed?: number } | null {
  if (name === 'Edit' && (typeof input.old_string === 'string' || typeof input.new_string === 'string')) return lineCounts(input.old_string, input.new_string);
  if (name === 'MultiEdit' && Array.isArray(input.edits)) {
    return input.edits.reduce<{ added: number; removed: number }>((sum, edit: { old_string?: unknown; new_string?: unknown }) => {
      const counts = lineCounts(edit?.old_string, edit?.new_string);
      return { added: sum.added + counts.added, removed: sum.removed + counts.removed };
    }, { added: 0, removed: 0 });
  }
  if (name === 'Write' && typeof input.content === 'string') return { added: lineCount(input.content) };
  return null;
}

function autoReviewRecord(event: ProviderEvent, turn: string, agent: Agent): RecordBody | null {
  return event.autoReview ? { type: 'message', id: `review-${event.autoReview.id}`, turn, agent,
    role: 'notice', text: `Auto-review: ${event.autoReview.status}`, displayOnly: true, autoReview: event.autoReview } : null;
}

function diffCounts(diff: unknown, kind: string): { added: number; removed: number } | null {
  const text = String(diff ?? '');
  if (!text) return null;
  const rows = text.split('\n');
  if (!rows.some(row => row.startsWith('@@'))) {
    if (kind === 'add') return { added: lineCount(text), removed: 0 };
    return kind === 'delete' ? { added: 0, removed: lineCount(text) } : null;
  }
  let added = 0;
  let removed = 0;
  for (const row of rows) {
    if (row.startsWith('+') && !row.startsWith('+++')) added++;
    else if (row.startsWith('-') && !row.startsWith('---')) removed++;
  }
  return { added, removed };
}

function acpUpdateDiff(before: string, after: string): string | undefined {
  if (before.length + after.length > ACP_DIFF_TEXT_MAX) return undefined;
  try {
    acpDiffLib ||= requireDiff('./final-conversation/diff.cjs') as AcpDiffLib;
    const patch = acpDiffLib.createTwoFilesPatch('a', 'b', before, after, undefined, undefined, { maxEditLength: ACP_DIFF_EDIT_MAX });
    if (patch === undefined) return undefined;
    const hunk = patch.indexOf('@@');
    if (hunk < 0) return undefined;
    const text = patch.slice(hunk);
    return text.length <= DIFF_MAX ? text : undefined;
  } catch {
    return undefined;
  }
}

/** Maximum unified diff length kept per file on a step; longer diffs are omitted. */
const DIFF_MAX = 16_000;

/**
 * Formats one file's change as a unified diff. Codex provides updates as unified diffs and added/deleted files as full
 * contents; the latter are wrapped as a single hunk adding or removing every line. Diffs exceeding `DIFF_MAX` are omitted.
 */
function unifiedDiff(diff: string, kind: FileChange['kind']): string | undefined {
  if (!diff) return undefined;
  const text = kind === 'update' ? diff : wholeFileHunk(diff, kind === 'add' ? '+' : '-');
  return text.length <= DIFF_MAX ? text : undefined;
}

/**
 * Parses review findings from Codex's formatted review text: after a "Review comment:" or "Full review comments:"
 * heading, each `- {title} — {path}:{start}-{end}` item followed by two-space-indented body lines.
 */
function reviewFindings(text: string): ReviewFinding[] {
  const lines = text.split('\n');
  const heading = lines.findLastIndex(line => line === 'Review comment:' || line === 'Full review comments:');
  if (heading === -1) return [];
  const found: (ReviewFinding & { lines: string[] })[] = [];
  for (const line of lines.slice(heading + 1)) {
    const head = /^- (.*) — (.+):(\d+)-(\d+)$/.exec(line);
    if (head) found.push({ title: head[1], body: '', path: head[2], start: Number(head[3]), end: Number(head[4]), lines: [] });
    else if (line.startsWith('  ') && found.length) found[found.length - 1].lines.push(line.slice(2));
  }
  return found.map(({ lines: body, ...finding }) => ({ ...finding, body: body.join('\n') }));
}

/** Normalizes Codex file changes into path, kind, destination path, line counts, and unified diff (`unifiedDiff`). */
export function fileChanges(changes: unknown): FileChange[] {
  if (!Array.isArray(changes)) return [];
  // Preserve every file change reported by Codex.
  return changes.map((change: Input | null): FileChange => {
    const kindValue = change?.kind as string | { type?: string; move_path?: string } | undefined;
    const raw = String(typeof kindValue === 'string' ? kindValue : kindValue?.type || change?.type || '').toLowerCase();
    const kind = ['add', 'added', 'create', 'created'].includes(raw) ? 'add' : ['delete', 'deleted', 'remove', 'removed'].includes(raw) ? 'delete' : 'update';
    const moved = (typeof kindValue === 'object' ? kindValue?.move_path : undefined) || change?.move_path;
    const counts = typeof change?.diff === 'string' ? diffCounts(change.diff, kind) : null;
    const diff = typeof change?.diff === 'string' ? unifiedDiff(change.diff, kind) : undefined;
    return { path: String(change?.path || change?.file || ''), kind, ...(moved ? { to: String(moved) } : {}), ...(counts || {}), ...(diff ? { diff } : {}) };
  }).filter(change => change.path);
}

// ---- The turn -------------------------------------------------------------------------------------------------------

/**
 * A step that has started and not finished. `sub`: the sub-agent whose step it is. `server`: a Codex MCP
 * call's server, kept with its record. `since`: when a timed step began in Unix milliseconds (Codex's `startedAtMs`
 * or when a Claude thinking block began streaming), used to compute its recorded `ms`.
 */
export interface OpenStep { id: string; kind: StepKind; title: string; input: unknown; output: string; files: FileChange[]; sub?: string; server?: string; since?: number }

/**
 * A sub-agent itself, tracked as a step of kind `agent` from start until end (which may outlive the turn that
 * started it; its record is written under that turn's id). The chat keeps these across turns (`TurnOptions.subs`).
 */
export interface OpenSub {
  /** The turn that started it. */
  turn: string;
  agent: Agent;
  /** Parent process agent owning live tracking when `agent` is a cross-harness child (absent when equal to `agent`). */
  owner?: Agent;
  step: OpenStep;
  /** Runs on after its tool result: backgrounded Claude sub-agents and all Codex sub-agents. */
  background: boolean;
  /** Claude: the tool call that started it, until its task names its own id. */
  tool: string | null;
  /** It was in a list of the agent's background work: when it leaves that list, it has ended. */
  listed: boolean;
  /** Claude: in-flight file-edit tool calls of this sub-agent, keyed by tool_use_id, until their result decides success. */
  pendingFiles?: Map<string, { tool: string; files: FileChange[] }>;
}

/** A sub-agent's state, as the CLI names it, as its step's status: done, failed, or anything else that ends it. */
const SUB_STATUS: Record<string, 'ok' | 'failed' | 'interrupted'> = {
  done: 'ok', completed: 'ok', failed: 'failed', stopped: 'interrupted', killed: 'interrupted', interrupted: 'interrupted',
  cancelled: 'interrupted', canceled: 'interrupted', error: 'failed',
};
const FINAL = new Set(Object.keys(SUB_STATUS));

/**
 * A step belonging to a sub-agent, which outlives the turn it started in and is written once when it ends by
 * whichever turn hears its completion. `turn`: the turn that started the sub-agent.
 */
export interface SubStep extends OpenStep { agent: Agent; turn: string }

/** Builds the completion record for a sub-agent step. `state`: how its CLI last named its final status. */
export function subRecord(sub: OpenSub, state: string, output: string | null): RecordBody {
  const { id, kind, title, input: given, files, since } = sub.step;
  // Carry over CLI-reported duration, token, and tool counts onto the step record itself rather than keeping them in `input`.
  const { ms: counted, tokens, tools, ...input } = given && typeof given === 'object' && !Array.isArray(given) ? given as Record<string, unknown> : { ms: undefined, tokens: undefined, tools: undefined };
  const ms = typeof counted === 'number' ? counted : typeof since === 'number' ? Math.max(0, Date.now() - since) : undefined;
  return {
    type: 'step', id, turn: sub.turn, agent: sub.agent, kind, title, input: given && typeof given === 'object' && !Array.isArray(given) ? input : given,
    output, status: SUB_STATUS[state] ?? 'ok', exitCode: null, files,
    ...(ms !== undefined ? { ms } : {}), ...(typeof tokens === 'number' ? { tokens } : {}), ...(typeof tools === 'number' ? { tools } : {}),
  };
}

/**
 * Writes a sub-agent's completion record once; an id already ended is ignored. Shared by turns and the engine when
 * a CLI exits without reporting an explicit end.
 */
export function endSub(work: Pick<TurnOptions, 'subs' | 'ended'>, id: string, state: string, output: string | null, append: (body: RecordBody) => void): void {
  const sub = work.subs.get(id);
  work.subs.delete(id);
  if (!sub || work.ended.has(id)) return;
  work.ended.add(id);
  append(subRecord(sub, state, output));
}

/** The steps of an agent's sub-agents still open when its process has gone: they ended with it, and are written so, once. */
export function closeSubSteps(steps: Map<string, SubStep>, agent: Agent, append: (body: RecordBody) => void): void {
  for (const [id, step] of [...steps]) {
    if (step.agent !== agent) continue;
    steps.delete(id);
    append({
      type: 'step', id, turn: step.turn, agent, kind: step.kind, title: step.title, input: step.input, output: step.output,
      status: 'interrupted', exitCode: null, files: step.files, ...(step.sub ? { sub: step.sub } : {}),
    });
  }
}

export interface TurnOptions {
  id: string;
  agent: Agent;
  /** The agent's name, for the notices this turn writes. */
  name: string;
  /** The chat's folder (its worktree's, else its project's), which step paths are made relative to. */
  project: string;
  /** The session's counters before this turn: null for a new session, nulls where they are unknown (`src/usage.ts`). */
  baseline: Usage | null;
  /** The chat's sub-agents that have not ended, by id, shared by its turns (`OpenSub`). */
  subs: Map<string, OpenSub>;
  /** The chat's sub-agents' own steps still running, by id, shared by its turns (`SubStep`). */
  subSteps: Map<string, SubStep>;
  /** The chat's sub-agents whose end is written (`endSub`). */
  ended: Set<string>;
  /** Appends one record of this chat. */
  append(body: RecordBody): void;
  /** The live state moved. */
  moved(): void;
}

const FILE_TOOLS = ['Edit', 'MultiEdit', 'Write', 'NotebookEdit'];
/** Claude Code's tool that starts a sub-agent: `Agent`, `Task` before it was renamed. */
const AGENT_TOOLS = ['Agent', 'Task'];
/** A Claude tool call's kind as a step's: the conversation's, and a sub-agent's (`src/claude.ts`, `subagentSteps`). */
export const claudeKind = (name: string): 'command' | 'file-change' | 'tool' => (name === 'Bash' ? 'command' : FILE_TOOLS.includes(name) ? 'file-change' : 'tool');
/**
 * An ACP tool call's kind as a step's (`tool-calls.mdx`, "kinds"): a `search` is one as Codex's web search is, which the
 * chat's Sources counts by its query (`src/engine.ts`, `extras`); a `read` and a `fetch` stay tools, the files a read names
 * kept as the step's reads (`sourceReads`) and a fetch's address among the searches, as Sources lists Claude's.
 */
/** The ACP steps whose input came from the agent's own `rawInput`, not one made up for a call announced without it. */
const acpGiven = new WeakSet<OpenStep>();
const ACP_KINDS: Record<string, StepKind> = { execute: 'command', edit: 'file-change', delete: 'file-change', move: 'file-change', search: 'search' };
/** One diff block of an ACP tool call's content, as the agent sent it (`content.mdx`): its path and the texts it names. */
interface AcpDiffItem { path: string; oldText: unknown; newText: unknown }
/** The diff blocks of an ACP tool call's content. ACP resends a call's whole content on every update, so these are read
 *  whole each time and compared with the last report before any diff is made (`Turn.acpFiles`). */
function acpDiffItems(content: { type?: string; path?: unknown; oldText?: unknown; newText?: unknown }[]): AcpDiffItem[] {
  return content.filter(item => item.type === 'diff' && typeof item.path === 'string')
    .map(item => ({ path: String(item.path), oldText: item.oldText, newText: item.newText }));
}
/** The text of ACP content: a block, or a tool call's list of `content` entries (`content.mdx`). */
function acpText(content: unknown): string {
  if (Array.isArray(content)) return content.map(acpText).filter(Boolean).join('\n');
  const block = content && typeof content === 'object' ? content as { type?: string; text?: unknown; content?: unknown } : null;
  if (block?.type === 'text' && typeof block.text === 'string') return block.text;
  if (block?.type === 'content') return acpText(block.content);
  return '';
}
const MIN_BASE64_LEN = 1024;
const DATA_URI_HEAD = /^data:([^;,]{1,128});base64,/i;

function isBase64Char(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
    || (code >= 48 && code <= 57) || code === 43 || code === 47 || code === 61
    || code === 10 || code === 13;
}

/** Returns decoded byte length if `text.slice(start)` is >= `MIN_BASE64_LEN` base64 chars, else null (O(N), zero regex stack). */
function base64PayloadBytes(text: string, start = 0): number | null {
  if (text.length - start < MIN_BASE64_LEN) return null;
  let nonWs = 0;
  let pad = 0;
  for (let i = start; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (!isBase64Char(c)) return null;
    if (c !== 10 && c !== 13) {
      nonWs += 1;
      pad = c === 61 ? pad + 1 : 0;
    }
  }
  return Math.max(0, Math.floor((nonWs * 3) / 4) - Math.min(pad, 2));
}

function summarizeDataUri(text: string): string | null {
  if (text.length < MIN_BASE64_LEN + 13) return null;
  const first = text.charCodeAt(0);
  if (first !== 100 && first !== 68) return null;
  const head = DATA_URI_HEAD.exec(text.slice(0, 160));
  if (!head) return null;
  const bytes = base64PayloadBytes(text, head[0].length);
  return bytes === null ? null : `[data: ${head[1]}, ${formatMediaBytes(bytes)}]`;
}

function base64ByteLength(data: string): number {
  let nonWs = 0;
  let pad = 0;
  for (let i = 0; i < data.length; i++) {
    const c = data.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) continue;
    nonWs += 1;
    pad = c === 61 ? pad + 1 : 0;
  }
  return Math.max(0, Math.floor((nonWs * 3) / 4) - Math.min(pad, 2));
}

function formatMediaBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function summarizeMediaBlock(part: Record<string, unknown>): string | null {
  const type = part.type;
  if (type === 'image' || type === 'document' || type === 'audio') {
    const source = part.source && typeof part.source === 'object' ? part.source as Record<string, unknown> : null;
    if (source?.type === 'base64' && typeof source.data === 'string') {
      const media = typeof source.media_type === 'string' && source.media_type ? source.media_type : null;
      const size = formatMediaBytes(base64ByteLength(source.data));
      return media ? `[${type}: ${media}, ${size}]` : `[${type}: ${size}]`;
    }
    if (source?.type === 'url' && typeof source.url === 'string' && source.url) {
      return `[${type}: ${source.url}]`;
    }
    if (typeof part.data === 'string') {
      const media = (typeof part.mimeType === 'string' && part.mimeType) || (typeof part.media_type === 'string' && part.media_type) || null;
      const size = formatMediaBytes(base64ByteLength(part.data));
      return media ? `[${type}: ${media}, ${size}]` : `[${type}: ${size}]`;
    }
  }
  if (type === 'resource') {
    const res = part.resource && typeof part.resource === 'object' ? part.resource as Record<string, unknown> : null;
    if (res && typeof res.blob === 'string') {
      const media = typeof res.mimeType === 'string' && res.mimeType ? res.mimeType : null;
      const size = formatMediaBytes(base64ByteLength(res.blob));
      return media ? `[resource: ${media}, ${size}]` : `[resource: ${size}]`;
    }
  }
  return null;
}

function scrubOutputValue(this: unknown, key: string, value: unknown): unknown {
  if (typeof value === 'string') {
    const uri = summarizeDataUri(value);
    if (uri !== null) return uri;
    if (key === 'data' || key === 'blob' || key === 'base64') {
      const bytes = base64PayloadBytes(value);
      if (bytes !== null) {
        const holder = this && typeof this === 'object' ? this as Record<string, unknown> : null;
        const media = (typeof holder?.media_type === 'string' && holder.media_type)
          || (typeof holder?.mimeType === 'string' && holder.mimeType)
          || (typeof holder?.mime_type === 'string' && holder.mime_type) || null;
        const size = formatMediaBytes(bytes);
        return media ? `[base64: ${media}, ${size}]` : `[base64: ${size}]`;
      }
    }
    return value;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const summary = summarizeMediaBlock(value as Record<string, unknown>);
    if (summary !== null) return summary;
  }
  return value;
}

/** A tool result's text, as a step's output is read from it: the conversation's, and a sub-agent's. Base64 media blocks are summarized instead of dumped raw. */
export const resultText = (content: unknown): string => {
  if (typeof content === 'string') {
    return summarizeDataUri(content) ?? content;
  }
  if (Array.isArray(content) && content.every(part => part && typeof part === 'object' && !Array.isArray(part))) {
    const parts: string[] = [];
    for (const part of content as Record<string, unknown>[]) {
      if (part.type === 'text') {
        const text = typeof part.text === 'string' ? part.text : '';
        parts.push(summarizeDataUri(text) ?? text);
      } else {
        const media = summarizeMediaBlock(part);
        if (media === null) {
          parts.length = 0;
          break;
        }
        parts.push(media);
      }
    }
    if (parts.length === content.length) return parts.join('\n');
  } else if (content && typeof content === 'object' && !Array.isArray(content)) {
    const media = summarizeMediaBlock(content as Record<string, unknown>);
    if (media !== null) return media;
  }
  return JSON.stringify(content ?? '', scrubOutputValue);
};

/** Maximum characters kept for the current task label on compact progress summaries (`planProgressOf`). */
const PLAN_CURRENT_MAX = 80;
function trimPlanCurrent(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  return clean.length > PLAN_CURRENT_MAX ? `${clean.slice(0, PLAN_CURRENT_MAX - 1).trimEnd()}…` : clean;
}

/**
 * Compact progress summary of an active/unfinished task list (`PlanStep[]`), for sidebar rows and ⌘K.
 * Returns `null` when there are no steps or every step is already `done`.
 */
export function planProgressOf(plan: readonly PlanStep[] | null | undefined): PlanProgress | null {
  if (!Array.isArray(plan) || !plan.length) return null;
  const total = plan.length;
  let done = 0;
  let active: string | null = null;
  let pending: string | null = null;
  for (const step of plan) {
    if (!step) continue;
    if (step.status === 'done') {
      done += 1;
    } else if (step.status === 'active') {
      if (active === null) active = trimPlanCurrent(step.text);
    } else if (pending === null) {
      pending = trimPlanCurrent(step.text);
    }
  }
  if (done >= total) return null;
  return { done, total, current: active ?? pending };
}

/** Error recorded when Poly stops while a turn is running (written on shutdown or on next startup for unfinished turns). */
export const POLY_STOPPED: { category: ErrorCategory; message: string } = { category: 'restart', message: 'Poly stopped while this turn ran.' };

export class Turn {
  readonly live: LiveTurn;
  private readonly o: TurnOptions;
  private readonly open = new Map<string, OpenStep>();
  private readonly declined = new Set<string>();
  private readonly compactions = new Set<string>();
  /** Whether the agent reported its session in this turn. */
  sessionSeen = false;
  /** The user stopped this turn, or Poly is closing. Set by the engine. */
  stopped = false;
  /** Poly is closing, and the user had not stopped this turn. Set by the engine. */
  closing = false;
  /**
   * Send now: the waiting messages the person asked Claude Code to send at once, until each is taken (or the turn ends).
   * Meanwhile the cut Claude Code makes for them is no failure: the tool it cut was interrupted, and its result for the cut
   * neither ends the turn nor fails it. Set by the engine, each with Claude Code's answer once it came (`asked` until).
   */
  readonly sendingNow = new Map<string, 'asked' | 'stopped' | 'delivering'>();
  /** The CLI's result for the interrupt has arrived after Stop: the turn stays stopped. */
  private cut = false;
  private session: string | null = null;
  private terminal = false;
  /** A stop cut a sub-agent this turn started while it still worked: the CLI's success before it no longer stands. */
  private heldCut = false;
  private limitSeen = false;
  /** Rate limit model and reset timestamp when reported by the CLI. */
  private limitDetail: { model?: string; resetsAt?: string } = {};
  private replied = false;
  /** Whether the person's own hook refused or stopped a message of this turn (Claude). */
  private refused = false;
  /** The message an ACP agent's text is of, where it names them (`messageId`). */
  private messageOf: string | null = null;
  private errorWritten = false;
  /** Structured agent error with the CLI's error kind (`code`) and Codex's `additionalDetails` (`details`) when provided. */
  private agentError: { message: string; category: string; code?: string; details?: string } | null = null;
  /**
   * The HTTP status the CLI said its provider refused with, where it said one: Claude Code's `api_error_status`, Codex's
   * `codexErrorInfo` `httpStatusCode` (its `unauthorized` a 401). For the engine alone, which reads from it and the error's
   * words what the turn says of its key (`src/final-machines/keys.ts` `keyFault`); written in no record.
   */
  private http: number | null = null;
  private failure: { message: string; category: string } | null = null;
  private totals: Usage | null = null;
  private cache: CacheReading | null = null;
  private effectiveModel: string | null = null;
  private effectiveEffort: string | null = null;
  /** The session's running cost/token figure as last reported by the CLI in this turn; never summed across turns. */
  private spend: Spend | null = null;
  /**
   * Position of this turn in its native session for `turn-end`: Claude's last main-thread assistant message `uuid`
   * (for `resumeSessionAt`), or Codex's turn id (for `thread/revert`). Null if none was reported.
   */
  private anchor: string | null = null;
  /**
   * Codex's first turn id in this turn, where Send now made it run on in a second one (`codex.ts` `joinNotes`): what
   * `thread/revert` drops from, so that withdrawing this turn takes both from the thread; `anchor` is then the last.
   */
  private first: string | null = null;
  /** Claude's currently streaming thinking blocks: each block's stream index, step id, and start timestamp. */
  private readonly thinking: { index: number | null; id: string; since: number }[] = [];
  /** An ACP agent's thought being written (`agent_thought_chunk`): its step id, start and whole text so far. */
  private thought: { id: string; since: number; text: string } | null = null;
  /** Completed Codex review text and parsed findings, held until the matching assistant reply claims them. */
  private reviewed: { text: string; findings: ReviewFinding[] } | null = null;
  /** The diff files last made for each ACP tool call, by id, with the content they were made from (`acpFiles`). */
  private readonly acpDiffs = new Map<string, { items: AcpDiffItem[]; files: FileChange[] }>();

  constructor(options: TurnOptions) {
    this.o = options;
    const at = now();
    this.live = {
      id: options.id, agent: options.agent, startedAt: at, phase: 'starting', lastEventAt: at, steerable: false, text: null,
      steps: [], requests: [], usage: null, context: null, model: null,
    };
  }

  private moved(phase?: string): void {
    this.live.lastEventAt = now();
    if (phase) this.live.phase = phase;
    this.o.moved();
  }

  private message(role: 'assistant' | 'error' | 'notice', text: string, extra: { id?: string; partial?: true; questions?: ReplyQuestion[]; plan?: true; findings?: ReviewFinding[]; displayOnly?: true; agentEnd?: true } = {}): void {
    const { id = randomUUID(), ...rest } = extra;
    this.o.append({ type: 'message', id, turn: this.o.id, role, agent: this.o.agent, text, ...rest });
    if (role === 'assistant') this.replied = true;
  }

  /**
   * The engine stops this turn at its CLI's first retry of a request its provider refused for the key (Claude Code's
   * `api_retry` with HTTP 401, `src/engine.ts` `keyRetry`), so that the provider's next key takes over at once: it ends
   * failed for its key, with that status, not stopped by the user. The CLI's retry carries no words of the provider's.
   */
  keyCut(status: number): void {
    this.http = status;
    this.reportError(`The provider refused the key (HTTP ${status}).`, 'other', { code: 'authentication_failed' });
  }

  private reportError(text: string, classified: string, detail: { code?: string; details?: string } = {}): void {
    // What an agent says as Poly ends its turn for a failure of Poly's own is that end, not why.
    if (this.failure) return;
    this.agentError ||= { message: text, category: classified, ...(detail.code ? { code: detail.code } : {}), ...(detail.details ? { details: detail.details } : {}) };
    if (this.errorWritten) return;
    this.errorWritten = true;
    this.message('error', cutOutput(text));
  }

  // `own`: initial thread settings reported by Codex when starting a thread, persisted on its session record.
  // `unresumable`: an ACP agent that cannot open the session again in another process (`acp.ts` `runAcp`).
  private sessionIs(id: string, own?: OwnSettings, unresumable = false): void {
    if (!id || id === this.session) return;
    this.session = id;
    this.sessionSeen = true;
    this.o.append({ type: 'session', turn: this.o.id, agent: this.o.agent, id, ...(own ? { own } : {}), ...(unresumable ? { unresumable: true as const } : {}) });
    if (this.live.phase === 'starting') this.live.phase = 'working';
  }

  // A path inside the chat's folder is written relative to it.
  private relative(file: unknown): string {
    const value = typeof file === 'string' ? file : '';
    if (!path.isAbsolute(value)) return value;
    const inside = path.relative(this.o.project, value);
    return inside && !inside.startsWith('..') && !path.isAbsolute(inside) ? inside : value;
  }

  private files(list: FileChange[]): FileChange[] {
    return list.map(file => ({ ...file, path: this.relative(file.path), ...(file.to ? { to: this.relative(file.to) } : {}) }));
  }

  // Currently running steps: this turn's, its sub-agents' own steps, and active sub-agents it started.
  private showSteps(): void {
    const subs = [...this.o.subs.values()].filter(sub => sub.turn === this.o.id).map(sub => sub.step);
    const steps = [...this.o.subSteps.values()].filter(step => step.turn === this.o.id);
    this.live.steps = [...this.open.values(), ...steps, ...subs].map(({ id, kind, title, input, output, sub }) => ({ id, kind, title, input, output, ...(sub ? { sub } : {}) }));
  }

  // A sub-agent's own step is the chat's, not this turn's: it stays open at this turn's end (`end`), and moves no phase.
  private start(step: Omit<OpenStep, 'output'>): void {
    if (this.open.has(step.id) || this.o.subSteps.has(step.id)) return;
    step = timedCommand(step);
    if (step.sub) this.o.subSteps.set(step.id, { ...step, output: '', agent: this.o.agent, turn: this.o.subs.get(step.sub)?.turn ?? this.o.id });
    else this.open.set(step.id, { ...step, output: '' });
    this.showSteps();
    this.moved(step.sub ? undefined : step.kind === 'reasoning' ? 'reasoning' : 'tool');
  }

  // A sub-agent's step belongs to the turn that started the sub-agent, which may already have ended. Steps with
  // `since` record elapsed milliseconds to `at` (Codex's `completedAtMs`) or now.
  private finish(id: string, outcome: { output: string | null; status: 'ok' | 'failed' | 'declined' | 'interrupted' | 'background'; exitCode?: number | null; files?: FileChange[]; at?: number }, fallback?: Omit<OpenStep, 'output'>): void {
    const shared = this.o.subSteps.get(id);
    const step = this.open.get(id) ?? shared ?? (fallback ? { ...fallback, output: '' } : undefined);
    if (!step) return;
    this.open.delete(id);
    this.o.subSteps.delete(id);
    const ms = step.since === undefined ? undefined : Math.max(0, (outcome.at ?? Date.now()) - step.since);
    this.o.append({
      type: 'step', id: step.id, turn: shared?.turn ?? (step.sub ? this.o.subs.get(step.sub)?.turn ?? this.o.id : this.o.id), agent: this.o.agent,
      kind: step.kind, title: step.title, input: step.input, output: outcome.output, status: outcome.status,
      exitCode: outcome.exitCode ?? null, files: outcome.files ?? step.files, ...(step.sub ? { sub: step.sub } : {}), ...(step.server ? { server: step.server } : {}),
      ...((fallback?.sourceReads || step.sourceReads)?.length ? { sourceReads: fallback?.sourceReads || step.sourceReads } : {}),
      ...(ms === undefined ? {} : { ms }),
    });
    this.showSteps();
    this.moved(step.sub ? undefined : 'working');
  }

  /**
   * Completes a reasoning step with its full CLI text. Empty reasoning (e.g. omitted Claude thinking or Codex reasoning
   * without summary) writes no record and clears any open placeholder step.
   */
  private reasoned(id: string, title: string, text: string, at?: number, since?: number): void {
    if (text.trim()) {
      this.finish(id, { output: text, status: 'ok', at }, { id, kind: 'reasoning', title, input: null, files: [], ...(since === undefined ? {} : { since }) });
      return;
    }
    if (!this.open.delete(id)) return;
    this.showSteps();
    this.moved('working');
  }

  // Streaming output delta (such as Codex's `item.delta`), keeping the tail live up to `LIVE_OUTPUT`.
  private delta(id: string, text: string): void {
    const step = this.open.get(id) ?? this.o.subSteps.get(id);
    if (!step || !text) return;
    step.output = (step.output + text).slice(-LIVE_OUTPUT);
    this.showSteps();
    this.moved();
  }

  // Starts tracking a sub-agent until it ends; an id already ended stays ended.
  private subStarted(id: string, step: Omit<OpenStep, 'id' | 'output' | 'files'>, how: { background: boolean; tool: string | null; agent?: Agent }): void {
    const agent = how.agent ?? this.o.agent;
    // Record start timestamp for computing duration when the sub-agent ends (`subRecord`).
    if (!this.o.subs.has(id) && !this.o.ended.has(id)) {
      this.o.subs.set(id, {
        turn: this.o.id, agent, ...(agent !== this.o.agent ? { owner: this.o.agent } : {}),
        step: { id, since: Date.now(), ...step, output: '', files: [] }, listed: false,
        background: how.background, tool: how.tool,
      });
    }
    this.showSteps();
    this.moved();
  }

  // A sub-agent ended, as its CLI's own end event says, with its state and what it reported: the one writer of its end
  // (`src/worker-types.ts`, `tasks`). One never seen starting is written all the same; none is written twice (`endSub`).
  private subEnded(id: string, state: string, output: string | null, seen?: Omit<OpenStep, 'id' | 'output' | 'files'>, agent?: Agent): void {
    const effective = agent ?? this.o.agent;
    if (!this.o.subs.has(id) && seen && !this.o.ended.has(id)) {
      this.o.subs.set(id, {
        turn: this.o.id, agent: effective, ...(effective !== this.o.agent ? { owner: this.o.agent } : {}),
        step: { id, ...seen, output: '', files: [] }, background: true, tool: null, listed: false,
      });
    }
    endSub(this.o, id, state, output, this.o.append);
    this.showSteps();
    this.moved();
  }

  private plan(steps: unknown): void {
    const reported = (Array.isArray(steps) ? steps : []) as { text?: unknown; status?: unknown }[];
    // Keep every non-empty plan step as reported by Codex or Claude's TodoWrite.
    const plan: PlanStep[] = reported.filter(step => typeof step?.text === 'string' && step.text.trim()).map(step => ({
      text: String(step.text).trim(),
      status: step.status === 'done' || step.status === 'active' ? step.status : 'pending',
    }));
    this.live.plan = plan.some(step => step.status !== 'done') ? plan : null;
    this.o.append({
      type: 'step', id: randomUUID(), turn: this.o.id, agent: this.o.agent, kind: 'plan', title: 'plan', input: { steps: plan },
      output: null, status: 'ok', exitCode: null, files: [],
    });
  }

  private compacted(id: string, text: string): void {
    if (this.compactions.has(id)) return;
    this.compactions.add(id);
    this.message('notice', text);
    this.moved('working');
  }

  /** A request the user denied: the step it belonged to is written `declined`. */
  decline(id: string): void {
    this.declined.add(id);
  }

  /** What the worker said when its adapter failed. */
  fail(message: string, classified: string): void {
    this.failure ||= { message, category: classified };
  }

  metadata(metadata: RunMetadata): void {
    // Adapters report 'unknown' when a model is unspecified; persist null instead. Update `live.model` as soon as the
    // CLI reports the effective model.
    if (metadata.effectiveModel && metadata.effectiveModel !== 'unknown') this.effectiveModel = this.live.model = metadata.effectiveModel;
    if (metadata.effectiveEffort !== undefined) this.effectiveEffort = metadata.effectiveEffort ?? null;
    if (metadata.usage) {
      const counted = turnUsage(this.o.agent, metadata.usage, this.o.baseline);
      if (counted) {
        this.live.usage = counted.usage;
        this.totals = counted.totals;
      }
    }
    // Claude's `total_cost_usd` is the session's running total (read latest rather than summing), with `costBasis: 'unknown'`
    // marking unpriced models; Codex reports `total.totalTokens` for the thread.
    if (typeof metadata.costUSD === 'number' && Number.isFinite(metadata.costUSD)) {
      const models = (metadata.usage as { modelUsage?: Record<string, { costBasis?: unknown } | null> } | undefined)?.modelUsage ?? {};
      const unpriced = Object.entries(models).find(([, model]) => model?.costBasis === 'unknown')?.[0] ?? null;
      this.spend = { cost: { amount: metadata.costUSD, currency: 'USD' }, unpriced, tokens: null };
    }
    const total = (metadata.usage as { total?: { totalTokens?: unknown } | null } | undefined)?.total?.totalTokens;
    if (this.o.agent === 'codex' && typeof total === 'number' && Number.isFinite(total)) this.spend = { cost: null, unpriced: null, tokens: total };
    const at = now();
    const reading = contextReading(this.o.agent, metadata, at);
    if (reading) {
      const known = this.live.context;
      this.live.context = {
        used: reading.used ?? reading.lastRequestInput ?? known?.used ?? null, window: reading.capacity ?? known?.window ?? null,
        // The CLI's own context usage percentage, as reported by the adapter.
        percent: reading.percent ?? known?.percent ?? null, sense: reading.sense ?? known?.sense ?? null,
      };
      // Claude's cache reading is updated once per main-agent request.
      if (this.o.agent === 'claude' && reading.source === 'claude-last-request-input') this.cache = { ttlMs: reading.cacheTtlMs ?? UNKNOWN_TTL_MS, readAt: at };
    }
    this.moved();
  }

  event(event: ProviderEvent): void {
    if (!event || typeof event !== 'object') return;
    if (keepConversationPatch(this, event)) return;
    keepClaudePatch(this, this.o.project, this.o.agent, event, this.o.append);
    if (keepConversationHook(this, this.o.agent, event, this.o.append)) {
      if (this.o.agent === 'claude' && ['blocked', 'stopped'].includes(event.hook?.status ?? '')) this.refused = true;
      this.moved();
      return;
    }
    // Clear retry state once any non-retry main-thread event arrives (sub-agent events do not clear it, nor an ACP session's own
    // facts: Mistral Vibe gives its context reading after each retry).
    const retrying = event.type === 'turn.retry' || event.retry !== undefined || (event.type === 'system' && event.subtype === 'api_retry')
      || ['session_info_update', 'usage_update'].includes(String((event.item as { sessionUpdate?: unknown } | undefined)?.sessionUpdate));
    if (this.live.retry && !retrying && !event.sub) this.live.retry = null;
    switch (event.type) {
      case 'relay.auto-review': {
        const record = autoReviewRecord(event, this.o.id, this.o.agent);
        if (record) this.o.append(record);
        this.moved();
        return;
      }
      case 'relay.progress':
        this.moved(event.phase || undefined);
        return;
      case 'relay.plan':
        this.plan(event.steps);
        this.moved();
        return;
      // A turn Claude Code started that asked the model nothing (only a form it put to the person, `claude.ts` `endTurn`):
      // it ran to its end, with no result to say so.
      case 'relay.no-request':
        if (!this.failure && !this.agentError) this.terminal = true;
        return;
      case 'relay.notice':
        this.message('notice', cutOutput(String(event.text ?? '')), { ...(event.displayOnly ? { displayOnly: true as const } : {}), ...(event.agentEnd ? { agentEnd: true as const } : {}) });
        this.moved();
        return;
      // A message sent from another device via Remote Control, or injected into the session by a plugin, channel, or another chat.
      case 'relay.remote-message':
        this.o.append({ type: 'message', id: String(event.id || randomUUID()), turn: this.o.id, role: 'user', agent: this.o.agent, text: String(event.text ?? ''), ...(event.from ? { from: event.from } : { origin: 'remote' as const }) });
        this.moved();
        return;
      // A request the CLI withdrew: its card closes, and the chat records why, as far as can be told (`reason`, the
      // engine's `requestClosed`): answered on another device only where Remote Control is on; else the MCP server's form
      // or link withdrawn by its server, or timed out (`server`), or any other request withdrawn by the CLI.
      case 'relay.request-closed': {
        const at = this.live.requests.findIndex(request => request.id === String(event.id ?? ''));
        if (at >= 0) {
          const [request] = this.live.requests.splice(at, 1);
          const questions = request.kind === 'question' && Array.isArray(request.ask.questions) ? request.ask.questions as { question?: unknown }[] : [];
          const asked = questions.map(question => String(question?.question ?? '')).filter(Boolean).join(' / ') || String(request.title ?? request.ask.kind ?? 'A request');
          const answered = event.reason === 'elsewhere' ? 'Answered on another device'
            : event.server ? `Withdrawn by ${event.server}, or timed out` : `Withdrawn by ${this.o.name}`;
          this.o.append({ type: 'answer', turn: this.o.id, agent: request.agent, kind: request.kind, asked, answered });
        }
        this.moved();
        return;
      }
      // Send now, in Codex: it ended its turn for the waiting messages, which go on in a turn of its own within this one
      // (`codex.ts` `joinNotes`). As the end of a stopped turn leaves them (`end`): the reply so far stays, cut, and the
      // steps it left open were interrupted, as Codex's screen leaves them (`finalize_turn`).
      case 'relay.cut':
        if (this.live.text?.text) this.message('assistant', this.live.text.text, { id: this.live.text.id, partial: true });
        this.live.text = null;
        for (const [id, step] of [...this.open]) {
          if (step.kind === 'reasoning' && !step.output.trim()) this.open.delete(id);
          else this.finish(id, { output: step.output, status: 'interrupted' });
        }
        this.moved('working');
        return;
      // A `!` command the person typed in a Claude chat, run by the worker (`claude.ts`, `shellTurn`), drawn as the turn's
      // command step, the person's (`user`), as Codex's own `thread/shellCommand` item is (`codexStep`).
      case 'relay.command': {
        const id = String(event.id ?? '');
        if (!id) return;
        if (event.stage === 'started') this.start({ id, kind: 'command', title: 'command_execution', input: { command: String(event.command ?? ''), user: true }, files: [], since: Date.now() });
        else if (event.stage === 'output') this.delta(id, String(event.delta ?? ''));
        // The turn's place in Claude's session: its last message there, which a withdrawal of the next turn resumes at
        // (`resumeSessionAt`), as an assistant message's uuid is for a turn with a reply.
        else if (event.stage === 'kept') { if (typeof event.anchor === 'string' && event.anchor) this.anchor = event.anchor; }
        else {
          this.finish(id, { output: String(event.output ?? ''), status: event.outcome ?? 'ok', exitCode: event.exitCode ?? null });
          // Stopped, the command is what Stop cut: Claude Code's results for the messages given after it are no success.
          if (event.outcome === 'interrupted') this.cut = true;
        }
        return;
      }
      // Stopped from another device: end the turn as interrupted rather than failed.
      case 'relay.stopped-elsewhere':
        this.stopped = true;
        this.message('notice', 'Stopped from another device.');
        this.moved();
        return;
      case 'relay.delta': {
        const id = String(event.id ?? 'reply');
        if (this.live.text?.id !== id) this.live.text = { id, text: '' };
        this.live.text.text += String(event.text ?? '');
        this.moved('responding');
        return;
      }
      case 'relay.compaction':
        if (event.stage === 'complete') this.compacted(String(event.id), `${this.o.name} compacted its context.`);
        else this.moved('compacting');
        return;
    }
    if (this.o.agent === 'claude') this.claude(event);
    else if (this.o.agent === 'codex') this.codex(event);
    else this.acp(event);
  }

  // Codex events. Events carrying `sub` belong to a sub-agent thread: they never set the chat's session or end its
  // turn, and their items are tracked as the sub-agent's own steps.
  private codex(event: ProviderEvent): void {
    const sub = typeof event.sub === 'string' && event.sub ? event.sub : undefined;
    if (!sub) {
      if (event.type === 'thread.started' && event.thread_id) this.sessionIs(event.thread_id, event.own);
      // Capture the turn id reported by Codex when the turn starts (the first and the last, `first`).
      if (event.type === 'turn.started' && typeof event.id === 'string' && event.id) {
        this.first ??= event.id;
        this.anchor = event.id;
      }
      if (event.type === 'turn.completed') this.terminal = true;
      // Codex `TurnError`: preserve its error kind and `additionalDetails`.
      if (event.type === 'turn.failed') {
        const error = event.error as { message?: string; codexErrorInfo?: unknown; additionalDetails?: unknown } | undefined;
        this.http ??= codexStatus(error?.codexErrorInfo);
        this.reportError(error?.message || JSON.stringify(event.error ?? event), codexLimit(event.error) ? 'quota' : classifyError(event.error ?? event.message), {
          code: codexCode(error?.codexErrorInfo), ...(typeof error?.additionalDetails === 'string' ? { details: error.additionalDetails } : {}),
        });
      }
      // Codex `error` notification with `willRetry`: track the automatic retry while the turn continues.
      if (event.type === 'turn.retry') {
        const error = event.error as { message?: unknown; codexErrorInfo?: unknown } | null | undefined;
        const counts = RECONNECTING.exec(String(error?.message ?? '').trim());
        this.live.retry = { attempt: counts ? Number(counts[1]) : null, max: counts ? Number(counts[2]) : null, at: null, code: codexCode(error?.codexErrorInfo) ?? null };
      }
    }
    if (event.type === 'item.delta') {
      this.delta(String(event.id ?? ''), String(event.delta ?? ''));
      return;
    }
    const item = event.item;
    if (!item || (event.type !== 'item.started' && event.type !== 'item.completed')) {
      this.moved();
      return;
    }
    const completed = event.type === 'item.completed';
    const id = String(item.id || randomUUID());
    // Sub-agent lifecycle event with Codex's name, path, model, and effort.
    if (item.type === 'sub_agent' && item.agent?.id) {
      const agent = item.agent;
      const task = typeof agent.task === 'string' && agent.task.trim() ? agent.task : null;
      const seen = { kind: 'agent' as const, title: agent.name || agent.path || agent.id, input: { path: agent.path ?? null, model: agent.model ?? null, effort: agent.effort ?? null, task } };
      if (agent.state && FINAL.has(agent.state)) {
        // Merge final token/tool counts and task description from the sub-agent thread so the finished row matches the live one.
        const open = this.o.subs.get(agent.id);
        if (open) {
          const before = open.step.input as Record<string, unknown> | null ?? {};
          open.step.input = {
            ...before, ...(typeof agent.tokens === 'number' ? { tokens: agent.tokens } : {}), ...(typeof agent.tools === 'number' ? { tools: agent.tools } : {}),
            ...(task && !before.task ? { task } : {}),
          };
        }
        this.subEnded(agent.id, agent.state, null, seen);
      }
      else this.subStarted(agent.id, seen, { background: true, tool: null });
      return;
    }
    if (item.type === 'agent_message') {
      // A sub-agent's messages are read when it is opened (`subagent`).
      if (sub) return;
      if (!completed) {
        if (this.live.text?.id !== id) this.live.text = { id, text: String(item.text ?? '') };
        this.moved('responding');
        return;
      }
      const questions = codexAsyncQuestions(item.questions).map((question): ReplyQuestion => ({
        title: question.question, options: question.options.length ? question.options.map(option => option.label) : null,
      }));
      const text = typeof item.text === 'string' ? item.text : this.live.text?.id === id ? this.live.text.text : '';
      if (this.live.text?.id === id) this.live.text = null;
      // Attach parsed review findings to the assistant reply matching the completed review text (`exited_review_mode`).
      const findings = this.reviewed?.text === text ? this.reviewed.findings : undefined;
      if (findings) this.reviewed = null;
      this.message('assistant', text, { id, ...(questions.length ? { questions } : {}), ...(findings ? { findings } : {}) });
      this.moved('working');
      return;
    }
    // Review completion: capture text and findings before Codex emits it as the turn's assistant reply.
    if (item.type === 'exited_review_mode') {
      if (!sub && completed) this.reviewed = { text: String(item.text ?? ''), findings: reviewFindings(String(item.text ?? '')) };
      this.moved();
      return;
    }
    // Codex's proposed plan item (Markdown): written on completion as an assistant message flagged `plan` so the UI renders
    // the plan card; streamed deltas appear as in-progress reply text.
    if (item.type === 'plan') {
      if (sub) return;
      if (!completed) {
        this.moved('responding');
        return;
      }
      const text = typeof item.text === 'string' && item.text ? item.text : this.live.text?.id === id ? this.live.text.text : '';
      if (this.live.text?.id === id) this.live.text = null;
      if (text.trim()) this.message('assistant', text, { id, plan: true });
      this.moved('working');
      return;
    }
    // Codex reasoning completes with its full summary, timed from its start timestamp.
    if (item.type === 'reasoning' && completed) {
      if (!sub) this.reasoned(id, 'reasoning', String(item.text ?? ''), item.at);
      return;
    }
    const step = this.codexStep(id, item, sub);
    if (!step) {
      this.moved();
      return;
    }
    if (!completed) {
      if (step.kind === 'command' && typeof item.at === 'number') step.since = item.at;
      this.start(step);
      return;
    }
    const status = item.status === 'interrupted' ? 'interrupted' : item.status === 'declined' ? 'declined'
      : item.status === 'failed' || item.error || (typeof item.exit_code === 'number' && item.exit_code !== 0) ? 'failed' : 'ok';
    const output = item.type === 'command_execution' ? String(item.aggregated_output ?? '')
      : item.type === 'mcp_tool_call' ? resultText(item.result) : null;
    this.finish(id, { output, status, exitCode: typeof item.exit_code === 'number' ? item.exit_code : null, files: step.files, at: item.at }, step);
  }

  private codexStep(id: string, item: EventItem, sub: string | undefined): Omit<OpenStep, 'output'> | null {
    const under = sub ? { sub } : {};
    if (item.type === 'command_execution') {
      const command = Array.isArray(item.command) ? item.command.join(' ') : String(item.command ?? '');
      // A `!` shell command run directly by the user (`source: 'userShell'`).
      const user = (item as { source?: unknown }).source === 'userShell';
      return { id, kind: 'command', title: 'command_execution', input: { command, ...(user ? { user } : {}) }, files: [], ...under, ...codexSourceReads(item) };
    }
    if (item.type === 'file_change') return { id, kind: 'file-change', title: 'file_change', input: null, files: this.files(fileChanges(item.changes)), ...under };
    // Preserve the MCP server name alongside the tool name.
    if (item.type === 'mcp_tool_call') return { id, kind: 'tool', title: item.tool || 'mcp_tool_call', input: null, files: [], ...(item.server ? { server: item.server } : {}), ...under };
    // Codex web search and image view steps.
    if (item.type === 'web_search') return { id, kind: 'search', title: 'web_search', input: { query: String(item.text ?? '') }, files: [], ...under };
    if (item.type === 'image_view') return { id, kind: 'image', title: 'image_view', input: { path: String(item.text ?? '') }, files: [], ...under };
    // Codex reasoning step, timed from `startedAtMs`, with summary text arriving via `item.delta`.
    if (item.type === 'reasoning') return { id, kind: 'reasoning', title: 'reasoning', input: null, files: [], since: item.at ?? Date.now(), ...under };
    return null;
  }

  // Claude Code sub-agent task lifecycle messages: links the spawned task id and tracks background execution.
  private claudeTask(event: ProviderEvent): void {
    const task = event as unknown as { subtype?: string; task_id?: unknown; tool_use_id?: unknown; task_type?: unknown; is_backgrounded?: unknown; status?: unknown; summary?: unknown; usage?: { total_tokens?: unknown; tool_uses?: unknown; duration_ms?: unknown }; patch?: { is_backgrounded?: unknown }; tasks?: { task_id?: unknown }[] };
    // A sub-agent in the foreground that Claude Code moves to the background (Send now: `background_tasks_changed` lists
    // it, then `task_updated` `patch.is_backgrounded`, both before its tool's placeholder result) runs on past that
    // result, and ends with its task, as one started in the background does.
    if (task.subtype === 'background_tasks_changed') {
      for (const listed of Array.isArray(task.tasks) ? task.tasks : []) {
        const sub = typeof listed?.task_id === 'string' ? this.o.subs.get(listed.task_id) : undefined;
        if (sub) sub.background = true;
      }
      return;
    }
    const id = typeof task.task_id === 'string' ? task.task_id : '';
    if (!id) return;
    if (task.subtype === 'task_updated') {
      const sub = this.o.subs.get(id);
      if (sub && task.patch?.is_backgrounded === true) sub.background = true;
      return;
    }
    if (task.subtype === 'task_started' && task.task_type === 'local_agent' && typeof task.tool_use_id === 'string') {
      const sub = this.o.subs.get(task.tool_use_id);
      if (!sub || sub.tool !== task.tool_use_id) return;
      this.o.subs.delete(task.tool_use_id);
      sub.step.id = id;
      sub.background = task.is_backgrounded === true;
      this.o.subs.set(id, sub);
      this.showSteps();
      this.moved();
    }
    if (task.subtype === 'task_notification' && typeof task.status === 'string' && this.o.subs.has(id)) {
      // Record tool uses, tokens, and duration reported by Claude Code on sub-agent completion.
      const usage = task.usage;
      const sub = this.o.subs.get(id)!;
      if (this.stopped && sub.turn === this.o.id && SUB_STATUS[task.status] === 'interrupted') this.heldCut = true;
      if (usage && typeof usage === 'object') {
        sub.step.input = {
          ...(sub.step.input && typeof sub.step.input === 'object' ? sub.step.input as Record<string, unknown> : {}),
          ...(typeof usage.total_tokens === 'number' ? { tokens: usage.total_tokens } : {}), ...(typeof usage.tool_uses === 'number' ? { tools: usage.tool_uses } : {}),
          ...(typeof usage.duration_ms === 'number' ? { ms: usage.duration_ms } : {}),
        };
      }
      this.subEnded(id, task.status, typeof task.summary === 'string' ? task.summary : null);
    }
  }

  private claude(event: ProviderEvent): void {
    // The session is the one the main loop reports when it starts and when it ends a turn.
    if (event.session_id && ((event.type === 'system' && event.subtype === 'init') || event.type === 'result')) this.sessionIs(event.session_id);
    // Sub-agent messages stay inside their tool step; details are read on demand when opened.
    const main = !event.parent_tool_use_id;
    const claude = typeof event.message === 'object' ? event.message as ClaudeMessage : undefined;
    const blocks: ClaudeBlock[] = Array.isArray(claude?.content) ? claude.content : [];
    if (event.type === 'rate_limit_event' && event.rate_limit_info?.status === 'rejected') {
      this.limitSeen = true;
      // Record the scoped model and reset timestamp for the rejected rate-limit window.
      const info = event.rate_limit_info as { rateLimitType?: unknown; resetsAt?: unknown };
      const scope = typeof info.rateLimitType === 'string' ? claudeWindow(info.rateLimitType).scope : null;
      this.limitDetail = {
        ...(scope && this.live.model ? { model: this.live.model } : {}),
        ...(typeof info.resetsAt === 'number' ? { resetsAt: new Date(info.resetsAt * 1000).toISOString() } : {}),
      };
    }
    // Claude Code API retry notice: track attempt count, scheduled retry time, and error kind.
    if (event.type === 'system' && event.subtype === 'api_retry') {
      const retry = event as unknown as { attempt?: unknown; max_retries?: unknown; retry_delay_ms?: unknown; error?: unknown };
      const delay = typeof retry.retry_delay_ms === 'number' && Number.isFinite(retry.retry_delay_ms) ? retry.retry_delay_ms : null;
      this.live.retry = {
        attempt: typeof retry.attempt === 'number' ? retry.attempt : null, max: typeof retry.max_retries === 'number' ? retry.max_retries : null,
        at: delay === null ? null : new Date(Date.now() + delay).toISOString(), code: typeof retry.error === 'string' ? retry.error : null,
      };
      this.moved();
      return;
    }
    if (event.type === 'system' && event.subtype === 'permission_denied' && event.tool_use_id) this.declined.add(event.tool_use_id);
    if (event.type === 'system' && (event.subtype === 'task_started' || event.subtype === 'task_notification' || event.subtype === 'task_updated' || event.subtype === 'background_tasks_changed')) {
      this.claudeTask(event);
      return;
    }
    if (event.type === 'system' && event.subtype === 'compact_boundary') {
      const meta = event.compact_metadata;
      const before = typeof meta?.pre_tokens === 'number' ? `, from ${meta.pre_tokens} tokens` : '';
      this.compacted(String(event.uuid || randomUUID()), `Claude compacted its context${meta?.trigger === 'manual' ? ' on request' : ''}${before}.`);
      return;
    }
    if (event.type === 'stream_event' && main && event.event?.type === 'content_block_delta' && event.event.delta?.type === 'text_delta') {
      this.live.text ??= { id: randomUUID(), text: '' };
      this.live.text.text += event.event.delta.text ?? '';
      this.moved('responding');
      return;
    }
    // Claude streaming thinking blocks: open a reasoning step once thinking text begins and complete it when the assistant
    // message arrives. Track each block so multiple thinking blocks in one message never strand earlier open step ids.
    const own = main && !event.agent_id;
    const streamIndex = typeof (event.event as { index?: unknown } | undefined)?.index === 'number'
      ? (event.event as { index: number }).index : null;
    if (event.type === 'stream_event' && own && event.event?.type === 'content_block_start' && event.event.content_block?.type === 'thinking') {
      this.thinking.push({ index: streamIndex, id: randomUUID(), since: Date.now() });
    }
    if (event.type === 'stream_event' && own && event.event?.type === 'content_block_delta' && event.event.delta?.type === 'thinking_delta' && this.thinking.length) {
      const slot = (streamIndex !== null ? this.thinking.findLast(item => item.index === streamIndex) : undefined) ?? this.thinking.at(-1);
      if (slot) {
        const { id, since } = slot;
        const text = event.event.delta.thinking ?? '';
        if (text && !this.open.has(id)) this.start({ id, kind: 'reasoning', title: 'thinking', input: null, files: [], since });
        this.delta(id, text);
      }
    }
    if (event.type === 'assistant' && !main) {
      const sub = this.claudeSub(event);
      if (sub) {
        for (const block of blocks.filter(item => item.type === 'tool_use' && item.id)) {
          const name = String(block.name);
          const input = (block.input && typeof block.input === 'object' ? block.input : {}) as Input;
          const files = this.claudeFiles(name, input);
          if (files.length) {
            sub.pendingFiles ??= new Map();
            sub.pendingFiles.set(String(block.id), { tool: name, files });
          }
        }
      }
      return;
    }
    if (event.type === 'assistant' && main) {
      // Record the last main-thread assistant message uuid as the turn anchor.
      if (own && typeof event.uuid === 'string' && event.uuid) this.anchor = event.uuid;
      // Complete each streamed thinking block (or clear steps promoted to narration by `withNarration`) carried by this assistant message.
      if (own) {
        const takeThinking = (at: number) => {
          const found = this.thinking.findIndex(item => item.index === at);
          return found >= 0 ? this.thinking.splice(found, 1)[0] : this.thinking.shift();
        };
        for (let at = 0; at < blocks.length; at += 1) {
          const block = blocks[at];
          if (block.type === 'thinking') {
            const open = takeThinking(at);
            this.reasoned(open?.id ?? randomUUID(), 'thinking', block.thinking ?? '', undefined, open?.since);
          } else if (block.type === 'text' && block.thinking) {
            // Words to the person that streamed as thinking (`session-records.ts`, `withNarration`): the step they opened goes.
            const open = takeThinking(at);
            if (open) this.reasoned(open.id, 'thinking', '');
          }
        }
      }
      const text = blocks.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n');
      if (event.error) {
        // Preserve Claude Code's structured error kind (`SDKAssistantMessageError`).
        // A provider's HTTP 402, which Claude Code gives the kind `unknown` (DeepSeek's "Insufficient Balance", Anthropic's
        // `billing_error` at 402), is the end of a balance: a limit (`api_error_status`, on the message as on the result).
        const status = (event as { api_error_status?: unknown }).api_error_status;
        if (typeof status === 'number') this.http ??= status;
        this.reportError(text || String(event.error), CLAUDE_LIMITS.includes(String(event.error)) || status === 402 ? 'quota' : classifyError(`${String(event.error)} ${text}`), { code: String(event.error) });
        this.live.text = null;
      } else if (text) {
        this.message('assistant', text, { id: this.live.text?.id });
        this.live.text = null;
      }
      for (const block of blocks.filter(item => item.type === 'tool_use' && item.id)) {
        const name = String(block.name);
        const input = (block.input && typeof block.input === 'object' ? block.input : {}) as Input;
        // Track spawned sub-agent by its type and task description.
        if (AGENT_TOOLS.includes(name)) {
          const type = typeof input.subagent_type === 'string' ? input.subagent_type : null;
          const task = typeof input.description === 'string' ? input.description : null;
          this.subStarted(String(block.id), { kind: 'agent', title: type ?? name, input: { type, task } }, { background: input.run_in_background === true, tool: String(block.id) });
          continue;
        }
        this.start({ id: String(block.id), kind: claudeKind(name), title: name, input: block.input ?? null, files: this.claudeFiles(name, input) });
      }
      this.moved();
      return;
    }
    if (event.type === 'user' && !main) {
      const sub = this.claudeSub(event);
      if (sub?.pendingFiles?.size) {
        for (const block of blocks.filter(item => item.type === 'tool_result' && item.tool_use_id)) {
          const id = String(block.tool_use_id);
          const pending = sub.pendingFiles.get(id);
          if (!pending) continue;
          sub.pendingFiles.delete(id);
          if (block.is_error || this.declined.has(id)) continue;
          const output = resultText(block.content);
          const files = pending.tool === 'Write'
            ? pending.files.map(file => ({ ...file, kind: /\bcreated\b/i.test(output) ? 'add' as const : 'update' as const }))
            : pending.files;
          for (const file of files) {
            const existing = sub.step.files.find(item => item.path === file.path);
            if (!existing) sub.step.files.push({ ...file, at: new Date().toISOString() });
            else {
              if (file.kind === 'add') existing.kind = 'add';
              if (typeof file.added === 'number') existing.added = (existing.added ?? 0) + file.added;
              if (typeof file.removed === 'number') existing.removed = (existing.removed ?? 0) + file.removed;
            }
          }
        }
      }
      return;
    }
    if (event.type === 'user' && main) {
      const results = blocks.filter(item => item.type === 'tool_result' && item.tool_use_id);
      // A web fetch or search Claude Code moved to the background to give the model a message sent now: its result says
      // so (`tool_use_result: { detachedToolCall: true }`), the call runs on, and no second result for it follows
      // (`sdk.d.ts`, `SDKUserMessage.tool_use_result`), so its step reads as moved to the background, not finished.
      const detached = results.length === 1 && (event.tool_use_result as { detachedToolCall?: unknown } | undefined)?.detachedToolCall === true;
      for (const block of results) {
        const id = String(block.tool_use_id);
        const output = resultText(block.content);
        if (detached && this.open.has(id)) {
          this.finish(id, { output, status: 'background' });
          continue;
        }
        // A sub-agent in the foreground ends with its tool's result; one in the background runs on, and ends with its task.
        const sub = [...this.o.subs.values()].find(item => item.tool === id);
        if (sub) {
          if (!sub.background) this.subEnded(sub.step.id, block.is_error ? (this.stopped || this.sendingNow.size ? 'stopped' : 'failed') : 'done', output);
          continue;
        }
        const step = this.open.get(id);
        // Claude's Write tool indicates in its result text whether the file was created or updated.
        const files = step?.title === 'Write' ? step.files.map(file => ({ ...file, kind: /\bcreated\b/i.test(output) ? 'add' as const : 'update' as const })) : undefined;
        // After a Stop, Claude rejects the in-flight tool as interrupted; mark that step interrupted.
        // The same applies after Send now, whose interrupt cuts the tool for the message sent.
        if (block.is_error && (this.stopped || this.sendingNow.size) && !this.declined.has(id)) this.finish(id, { output: step?.output ?? '', status: 'interrupted' });
        else this.finish(id, { output, status: this.declined.has(id) ? 'declined' : block.is_error ? 'failed' : 'ok', ...(files ? { files } : {}) });
      }
      return;
    }
    if (event.type === 'result') {
      // The CLI's own result for a user-stopped turn is the interrupt itself, not an agent error, and nothing after it
      // completes the turn; a success before any interrupt result stands.
      if (this.stopped && event.subtype === 'error_during_execution') this.cut = true;
      // Send now: Claude Code's result for the cut it made for the message sent (`error_during_execution`, its terminal
      // reason `aborted_tools` or `aborted_streaming`, `sdk.d.ts` `TerminalReason`) is no error and no end; the turn goes on
      // to that message and ends with the CLI's next result.
      const forSend = !this.stopped && this.sendingNow.size > 0 && /^aborted_/.test(String(event.terminal_reason ?? ''));
      this.terminal = !forSend && !this.cut && event.subtype === 'success' && !event.is_error;
      if (!this.terminal && !this.cut && !forSend) {
        const status = (event as { api_error_status?: unknown }).api_error_status;
        if (typeof status === 'number') this.http ??= status;
        // `[ede_diagnostic] …` is Claude Code's own mark of a turn it ended with no reason it can name, as on a full disk.
        const errors = event.errors?.filter(line => !line.startsWith('[ede_diagnostic]')) ?? [];
        const unnamed = errors.length < (event.errors?.length ?? 0) && `Claude Code stopped mid-turn without saying why.${diskFull() ? ' The disk is full.' : ''}`;
        if (unnamed) console.error(`Claude Code ended a turn: ${event.errors!.join('; ')}`);
        const text = event.result || errors.join('\n') || unnamed || event.subtype || 'Claude could not complete this turn.';
        this.reportError(text, classifyError(event.result || errors.join(' ')));
      // The result of a message a hook refused or stopped repeats the hook's words, already said, and a refused message.
      } else if (this.terminal && event.result && !this.replied && !this.refused) {
        this.message('assistant', event.result);
      }
      // Tool calls refused by Claude Code's own rules, hooks, or reviewer; the turn continues.
      const denied = [...new Set((event.permission_denials || []).map(denial => denial.tool_name).filter(Boolean))];
      if (denied.length) this.message('notice', `Claude was not allowed to use ${denied.join(', ')}, so ${denied.length === 1 ? 'that call' : 'those calls'} did not run.`);
    }
    this.moved();
  }

  /** Finds the open Claude sub-agent that owns a sub-agent event (`agent_id`, `sub`, or `parent_tool_use_id`). */
  private claudeSub(event: ProviderEvent): OpenSub | undefined {
    if (typeof event.agent_id === 'string' && this.o.subs.has(event.agent_id)) return this.o.subs.get(event.agent_id);
    if (typeof event.sub === 'string' && this.o.subs.has(event.sub)) return this.o.subs.get(event.sub);
    const parent = typeof event.parent_tool_use_id === 'string' ? event.parent_tool_use_id : '';
    if (!parent) return undefined;
    return this.o.subs.get(parent) ?? [...this.o.subs.values()].find(item => item.tool === parent);
  }

  private claudeFiles(name: string, input: Input): FileChange[] {
    if (!FILE_TOOLS.includes(name)) return [];
    const file = this.relative(name === 'NotebookEdit' ? input.notebook_path : input.file_path);
    if (!file) return [];
    const counts = name === 'NotebookEdit' ? null : editCounts(name, input);
    return [{ path: file, kind: 'update', ...(counts || {}) }];
  }

  // The reply so far, written whole when the agent turns to a tool, or where the adapter says it ended (`replyEnded`,
  // Antigravity's): ACP streams a reply and never says it is complete.
  private flushText(): void {
    if (this.live.text?.text) this.message('assistant', this.live.text.text, { id: this.live.text.id });
    this.live.text = null;
  }

  /**
   * The reply an ACP agent is writing now, by the id its record will have (`flushText`, `end`), for a message the person
   * sent into the turn, which arrived during it (`src/engine.ts`, `taken`). Antigravity goes on writing that reply and
   * reads the message once it ends, so the reply is never cut there: it stays whole and the message is told after it
   * (`during`). Null for Claude and Codex, which this leaves as they were, and where no words have come.
   */
  replyInFlight(): string | null {
    return this.o.agent !== 'claude' && this.o.agent !== 'codex' && this.live.text?.text ? this.live.text.id : null;
  }

  /**
   * The ACP thought being written ends where anything else of the reply comes: a reasoning step with its whole text, as
   * Claude's thinking is written (`reasoned`), so that "Thought for …" draws it.
   */
  private endThought(): void {
    const open = this.thought;
    if (!open) return;
    this.thought = null;
    this.reasoned(open.id, 'thinking', open.text, undefined, open.since);
  }

  // ACP agent session updates (`type: 'acp'`, update in `item`). The prompt result carries the stop reason: only
  // `end_turn` completes the turn; any other stop reason fails the turn.
  private acp(event: ProviderEvent): void {
    if (event.retry !== undefined) {
      this.live.retry = event.retry;
      this.moved();
      return;
    }
    // Only the adapter's own report says the turn's message went to the session (`acp.ts` `turn`), never an update of the agent's.
    if (typeof event.session_id === 'string' && event.session_id && !event.item) this.sessionIs(event.session_id, undefined, event.unresumable === true);
    const kind = (event.item as { sessionUpdate?: unknown } | undefined)?.sessionUpdate;
    if (kind !== 'agent_thought_chunk' && kind !== 'usage_update' && kind !== 'config_option_update' && kind !== 'current_mode_update'
      && kind !== 'available_commands_update' && kind !== 'session_info_update') this.endThought();
    // Antigravity, OpenCode and Kilo name each message they write (`messageId`): another one's words are a reply of their own,
    // never joined to the last (a limit's notice after half an answer, the answer to a message sent mid-reply), and
    // Antigravity's last named is the turn's place in its session (`anchor`), which its `session/fork` goes back to
    // (`acp.ts` `runAcp`).
    const named = (event.item as { messageId?: unknown } | undefined)?.messageId;
    if (typeof named === 'string' && named && named !== this.messageOf) {
      this.flushText();
      this.messageOf = named;
      if (this.o.agent === 'antigravity') this.anchor = named;
    }
    if (typeof event.result === 'string') {
      if (event.usage) {
        const read = turnUsage(this.o.agent, event.usage, this.o.baseline);
        if (read) {
          this.live.usage = read.usage;
          if (read.totals) this.totals = read.totals;
        }
      }
      this.terminal = event.result === 'end_turn';
      this.moved();
      return;
    }
    const update = (event.item ?? {}) as unknown as Record<string, unknown>;
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const raw = acpText(update.content);
        const text = this.live.text ? raw : raw.replace(/^\n+/, '');
        if (!text) break;
        this.live.text ??= { id: randomUUID(), text: '' };
        this.live.text.text += text;
        this.moved('responding');
        return;
      }
      case 'agent_thought_chunk': {
        const text = acpText(update.content);
        if (!text) {
          this.moved('reasoning');
          return;
        }
        this.thought ??= { id: randomUUID(), since: Date.now(), text: '' };
        this.thought.text += text;
        if (!this.open.has(this.thought.id)) this.start({ id: this.thought.id, kind: 'reasoning', title: 'thinking', input: null, files: [], since: this.thought.since });
        this.delta(this.thought.id, text);
        return;
      }
      case 'tool_call':
      case 'tool_call_update':
        this.acpTool(update);
        return;
      case 'subagent': {
        const id = typeof update.id === 'string' ? update.id : '';
        if (!id) break;
        const subAgent = typeof update.agent === 'string' && update.agent.trim() ? update.agent.trim() as Agent : undefined;
        const task = typeof update.task === 'string' && update.task.trim() ? update.task.trim() : null;
        const type = typeof update.type === 'string' && update.type.trim() ? update.type.trim() : null;
        const model = typeof update.model === 'string' && update.model.trim() ? update.model.trim() : null;
        const name = typeof update.name === 'string' && update.name.trim() ? update.name.trim() : (type || id);
        const parsedSince = typeof update.startedAt === 'number' ? update.startedAt
          : typeof update.startedAt === 'string' && update.startedAt.trim() ? Date.parse(update.startedAt) : Number.NaN;
        const since = Number.isFinite(parsedSince) ? parsedSince : undefined;
        const seen = { kind: 'agent' as const, title: name, input: { type, model, task }, ...(since !== undefined ? { since } : {}) };
        const state = typeof update.state === 'string' ? update.state : '';
        if (state && FINAL.has(state)) {
          const open = this.o.subs.get(id);
          if (open) {
            const before = open.step.input as Record<string, unknown> | null ?? {};
            open.step.input = {
              ...before,
              ...(typeof update.tokens === 'number' ? { tokens: update.tokens } : {}),
              ...(typeof update.tools === 'number' ? { tools: update.tools } : {}),
              ...(model && !before.model ? { model } : {}),
              ...(task && !before.task ? { task } : {}),
            };
          }
          this.subEnded(id, state, typeof update.output === 'string' ? update.output : null, seen, subAgent);
        } else {
          this.subStarted(id, seen, { background: true, tool: null, agent: subAgent });
        }
        return;
      }
      case 'plan': {
        const entries = Array.isArray(update.entries) ? update.entries as { content?: unknown; status?: unknown }[] : [];
        this.plan(entries.map(entry => ({ text: entry.content, status: entry.status === 'completed' ? 'done' : entry.status === 'in_progress' ? 'active' : 'pending' })));
        break;
      }
      // Session context usage (`used` of `size` tokens) and cumulative cost when reported by the ACP agent.
      case 'usage_update': {
        // Antigravity's reply ends here (`replyEnded`, `src/acp.ts`): written whole now, so that what follows, such as its
        // answer to a message sent while it wrote this one, is a reply of its own and never joined to it.
        if (event.replyEnded) this.flushText();
        // Its share of the window used, computed from its counts (`acpContext`): the protocol gives no figure of its own.
        const { context, spend } = acpContext(update);
        if (context) this.live.context = context;
        if (spend) this.spend = spend;
        break;
      }
      case 'compaction_update':
        if (update.status === 'completed') {
          this.compacted(String(update.compactionId ?? update.id ?? randomUUID()), `${this.o.name} compacted its context.`);
          return;
        }
        this.moved(update.status === 'failed' || update.status === 'cancelled' ? 'working' : 'compacting');
        return;
      // OpenCode's wait before it asks its provider again (`opencode/retry`; null once the next request starts).
      case 'session_info_update': {
        const meta = update._meta as { 'opencode/retry'?: { attempt?: unknown; nextRetryAt?: unknown; error?: { type?: unknown } } | null } | undefined;
        if (meta?.['opencode/retry'] === undefined) break;
        const retry = meta['opencode/retry'];
        this.live.retry = retry && {
          attempt: typeof retry.attempt === 'number' ? retry.attempt : null, max: null, at: typeof retry.nextRetryAt === 'string' ? retry.nextRetryAt : null,
          code: typeof retry.error?.type === 'string' ? retry.error.type : null,
        };
        break;
      }
    }
    this.moved();
  }

  // An ACP tool call, from its first report to its end (`tool-calls.mdx`): its name, its input and its output as the
  // agent reports them, and the files a diff names.
  private acpTool(update: Record<string, unknown>): void {
    const id = typeof update.toolCallId === 'string' ? update.toolCallId : '';
    if (!id) return;
    const raw = update.rawInput && typeof update.rawInput === 'object' ? update.rawInput as Input : null;
    const content = Array.isArray(update.content) ? update.content as { type?: string; path?: unknown; oldText?: unknown; newText?: unknown }[] : [];
    // ACP sends a call's content in full on every update: its diff blocks are read whole here, and their files made
    // once per distinct report, cheaply while it streams and whole as it ends (`acpFiles`).
    const items = acpDiffItems(content);
    const ending = update.status === 'completed' || update.status === 'failed';
    // The files the call changes, for the turn's patch (`AcpTurnPatch`): read at first sight, again as it ends.
    const changing = items.length > 0 || ['edit', 'delete', 'move'].includes(String(update.kind ?? this.open.get(id)?.title ?? ''))
      || this.open.get(id)?.kind === 'file-change';
    const named = [...new Set([
      ...items.map(item => item.path),
      ...(Array.isArray(update.locations) ? (update.locations as { path?: unknown }[]).filter(item => typeof item.path === 'string').map(item => String(item.path)) : []),
    ])];
    let patch = acpPatches.get(this);
    if (changing && named.length) {
      if (!patch) { patch = { capture: new AcpTurnPatch(this.o.project), told: false }; acpPatches.set(this, patch); }
      patch.calls ??= new Map();
      patch.calls.set(id, [...new Set([...(patch.calls.get(id) ?? []), ...named])]);
      if (!ending) patch.capture.seen(id, named);
    }
    let step = this.open.get(id);
    const inputOf = (name: string, kind: StepKind) => {
      const command = raw && (
        typeof raw.command === 'string' ? raw.command
          : Array.isArray(raw.command) ? raw.command.join(' ')
          : typeof raw.CommandLine === 'string' ? raw.CommandLine
          : typeof raw.command_line === 'string' ? raw.command_line
          : typeof raw.commandLine === 'string' ? raw.commandLine
          : null
      );
      return kind === 'command' ? { command: command ?? String(update.title ?? name) } : update.rawInput ?? null;
    };
    const located = Array.isArray(update.locations) ? (update.locations as { path?: unknown }[]).filter(item => typeof item.path === 'string').map((item): FileChange => ({ path: this.relative(item.path), kind: 'update' })) : [];
    // A read's files are the step's reads, for Sources (`sourceFiles`); a fetch's address goes with its input (`url`).
    const reads = update.kind === 'read' ? located.map(file => file.path) : [];
    const given = Boolean(raw && Object.keys(raw).length);
    if (!step) {
      this.flushText();
      const name = typeof update.name === 'string' && update.name ? update.name : String(update.title ?? 'tool');
      const kind = ACP_KINDS[String(update.kind ?? '')] ?? 'tool';
      const files = kind === 'file-change' && items.length ? this.acpFiles(id, items, ending) : [];
      this.start({ id, kind, title: name, input: inputOf(name, kind), files: kind === 'file-change' ? (files.length ? files : located) : [], ...(reads.length ? { sourceReads: reads } : {}) });
      step = this.open.get(id);
      if (!step) return;
      if (given) acpGiven.add(step);
    } else {
      // A call may be announced before its kind is known (CodeBuddy's "other", Grok's none): the first report naming it does.
      const known = ACP_KINDS[String(update.kind ?? '')];
      if (known && step.kind === 'tool') {
        step.kind = known;
        if (known === 'command' && raw) step.input = inputOf(step.title, known);
      }
      // A command its agent gives as the call's title alone, after announcing it by its tool's name (pi-acp's "bash").
      if (step.kind === 'command' && !given && !acpGiven.has(step) && typeof update.title === 'string' && update.title) step.input = { command: update.title };
      if (step.kind === 'file-change' && (items.length || ending)) {
        const files = this.acpFiles(id, items, ending);
        if (files.length) step.files = files;
      }
      // OpenCode 2.x announces a call with `rawInput` `{}` and no locations, and gives them in the update that starts it
      // (probe of 2.5.1): the first update carrying them fills the step, its address and its reads for Sources included.
      if (given && !acpGiven.has(step)) {
        step.input = inputOf(step.title, step.kind);
        acpGiven.add(step);
        this.showSteps();
      }
      const held = step as OpenStep & { sourceReads?: string[] };
      if (reads.length && !held.sourceReads?.length) held.sourceReads = reads;
      if (located.length && step.kind === 'file-change' && !step.files.length) step.files = located;
    }
    const text = acpText(content);
    // ACP sends tool call content in full on each update; use it as step output when no `rawOutput` is provided. A terminal an agent
    // runs itself is told in pieces, by Zed's `_meta` (pi-acp: `terminal_output`, then `terminal_exit`).
    const terminal = update._meta as { terminal_output?: { data?: unknown } | null; terminal_exit?: { exit_code?: unknown } | null } | null | undefined;
    const piece = typeof terminal?.terminal_output?.data === 'string' ? terminal.terminal_output.data : '';
    if (text || piece) {
      step.output = text || step.output + piece;
      this.showSteps();
    }
    if (!ending) {
      this.moved();
      return;
    }
    const rawOut = update.rawOutput && typeof update.rawOutput === 'object' && !Array.isArray(update.rawOutput)
      ? update.rawOutput as Record<string, unknown> : null;
    const combined = rawOut && [rawOut.combinedOutput, rawOut.combined_output, rawOut.output, rawOut.text].find(v => typeof v === 'string') as string | undefined;
    const streams = rawOut ? [rawOut.stdout, rawOut.stderr].filter((v): v is string => typeof v === 'string' && v.length > 0).join('\n') : '';
    const rawText = combined || streams || undefined;
    const code = rawOut ? rawOut.exitCode ?? rawOut.exit_code ?? (rawOut.metadata as { exit?: unknown } | null | undefined)?.exit : terminal?.terminal_exit?.exit_code;
    const exitCode = typeof code === 'number' ? code : null;
    const output = update.rawOutput === undefined || update.rawOutput === null ? step.output || null
      : typeof update.rawOutput === 'string' ? (update.rawOutput || step.output || null)
      : rawText ? rawText
      : step.output ? step.output
      : rawOut && (combined !== undefined || typeof rawOut.stdout === 'string' || typeof rawOut.stderr === 'string' || !Object.keys(rawOut).length) ? null
      : typeof rawOut?.message === 'string' ? rawOut.message : resultText(update.rawOutput);
    this.finish(id, { output, exitCode, status: this.declined.has(id) ? 'declined' : update.status === 'failed' ? 'failed' : 'ok' });
    const paths = patch?.calls?.get(id);
    if (patch && paths?.length) {
      patch.calls!.delete(id);
      const whole = content.filter(item => item.type === 'diff' && typeof item.path === 'string' && typeof item.newText === 'string')
        .map(item => ({ path: String(item.path), oldText: typeof item.oldText === 'string' ? item.oldText : null, newText: String(item.newText) }));
      const made = patch.capture.done(id, paths, whole);
      if (made.patch !== null) conversationPatches.set(this, made.patch);
      else conversationPatches.delete(this);
      if (made.error) {
        conversationPatches.delete(this);
        if (!patch.told) {
          patch.told = true;
          this.o.append({ type: 'message', id: randomUUID(), turn: this.live.id, role: 'notice', agent: this.o.agent, displayOnly: true, text: `Turn patch unavailable: ${made.error}` });
        }
      }
    }
  }

  /**
   * A tool call's diff files, by id, from the content it last reported: ACP resends that content in full on every
   * update, so an unchanged report is not recomputed. While the call streams, its files carry cheap line counts only
   * (`lineCounts`); as it ends, its whole diff and LCS counts are made, once.
   */
  private acpFiles(id: string, items: AcpDiffItem[], ending: boolean): FileChange[] {
    const memo = this.acpDiffs.get(id);
    if (!ending) {
      // The same report as last time (path and texts unchanged): its files stand.
      if (memo && memo.items.length === items.length
        && memo.items.every((was, at) => was.path === items[at].path && was.oldText === items[at].oldText && was.newText === items[at].newText)) return memo.files;
      const files = this.acpFileList(items, false);
      this.acpDiffs.set(id, { items, files });
      return files;
    }
    // The call ended: its whole diff and LCS counts, from this report or the last one that carried the content.
    const files = this.acpFileList(items.length ? items : memo?.items ?? [], true);
    this.acpDiffs.delete(id);
    return files;
  }

  /** One report's diff files: while streaming, cheap counts only; as the call ends, its whole diff and LCS counts. */
  private acpFileList(items: AcpDiffItem[], full: boolean): FileChange[] {
    return items.map(item => {
      const kind: FileChange['kind'] = item.oldText === null || item.oldText === undefined ? 'add' : 'update';
      if (!full) return { path: this.relative(item.path), kind, ...lineCounts(item.oldText, item.newText, false) };
      const diff = kind === 'add' && typeof item.newText === 'string'
        ? unifiedDiff(item.newText, 'add')
        : kind === 'update' && typeof item.oldText === 'string' && typeof item.newText === 'string'
          ? acpUpdateDiff(item.oldText, item.newText)
          : undefined;
      return { path: this.relative(item.path), kind, ...lineCounts(item.oldText, item.newText), ...(diff ? { diff } : {}) };
    });
  }

  /**
   * Finalizes the turn when the agent finishes (`over`) or its process exits: flushes any partial text, marks open
   * steps interrupted, writes any error record, and appends `turn-end`. The CLI's own result (or ACP stop reason)
   * decides whether the turn completed. Background sub-agents remain open beyond the turn.
   */
  end({ over, exit, signal, diagnostic }: { over: boolean; exit: number | null; signal: string | null; diagnostic: string }): { status: TurnStatus; error: ({ category: ErrorCategory; message: string } & TurnErrorDetail) | null; http: number | null } {
    const stopped = this.stopped;
    // An ACP thought still being written ends with the turn, whole.
    this.endThought();
    // A Stop that arrives after the CLI reported success does not undo it, unless it cut a sub-agent this turn started
    // that still worked, its reply having only said the sub-agent was launched: one Claude Code reported stopped then
    // (`heldCut`), or one still open here, cut without its end being told (its CLI killed). Cut, as by Quit, the turn
    // ends stopped and can be resumed. Claude Code's in the background run on past Stop (`claude.ts`, `perTaskStopAffordance`).
    const held = stopped && (this.heldCut || [...this.o.subs.values()].some(sub => sub.turn === this.o.id && !(this.o.agent === 'claude' && sub.background)));
    const succeeded = this.terminal && !this.failure && !held;
    // The CLI interrupted the turn on its own (for example, Codex after a refusal that ends the turn).
    const cut = !succeeded && !stopped && !this.agentError && this.failure?.category === 'interrupted';
    const status: TurnStatus = succeeded && (stopped || over || exit === 0) ? 'completed' : stopped || cut ? 'interrupted' : 'failed';
    const failureText = status === 'failed' ? (this.agentError?.message ?? this.failure?.message ?? '').trim() : '';
    // Avoid duplicating a fatal ACP reply notice (e.g. `⚠ UNAUTHENTICATED ...`) as both a partial assistant reply and an error.
    if (this.live.text?.text && (!failureText || this.live.text.text.trim() !== failureText)) {
      this.message('assistant', this.live.text.text, { id: this.live.text.id, ...(status === 'completed' ? {} : { partial: true as const }) });
    }
    this.live.text = null;
    // Open steps of this turn were interrupted; sub-agent steps belong to the chat and stay open until they end.
    // Drop empty reasoning steps that never produced text.
    for (const [id, step] of [...this.open]) {
      if (step.kind === 'reasoning' && !step.output.trim()) this.open.delete(id);
      else this.finish(id, { output: step.output, status: 'interrupted' });
    }
    // A sub-agent in the foreground ends with its turn.
    for (const sub of [...this.o.subs.values()].filter(item => item.turn === this.o.id && !item.background)) endSub(this.o, sub.step.id, 'stopped', null, this.o.append);
    let error: ({ category: ErrorCategory; message: string } & TurnErrorDetail) | null = null;
    if (status === 'interrupted') error = this.closing ? POLY_STOPPED : { category: 'interrupted', message: cut ? cutOutput(this.failure?.message ?? '', 2000) : 'Stopped by the user.' };
    if (status === 'failed') {
      const message = this.agentError?.message ?? this.failure?.message
        ?? (diagnostic.trim() || `${this.o.name} stopped without finishing its turn (exit ${exit ?? signal ?? 'unknown'}).`);
      // A rate-limit notice classifies a failed turn as `limit` without failing a turn by itself. Include the CLI's
      // error code and diagnosis alongside the error message.
      const code = this.agentError?.code;
      error = {
        category: this.limitSeen ? 'limit' : category(this.agentError?.category ?? this.failure?.category ?? classifyError(message)), message: cutOutput(message, 2000),
        ...(code ? { code } : {}), diagnosis: diagnose(message, this.agentError?.details ?? null),
        ...(this.limitSeen ? this.limitDetail : {}),
      };
      // At a limit no event dated, its reset only where the agent's own words say when (`resetInWords`).
      const said = error.category === 'limit' && !error.resetsAt ? resetInWords(message, Date.now()) : null;
      if (said) error.resetsAt = said;
      if (!this.errorWritten) {
        this.errorWritten = true;
        this.message('error', cutOutput(message));
      }
    }
    finishConversationPatch(this, this.o.project, this.o.append);
    this.o.append({
      type: 'turn-end', turn: this.o.id, status, error, usage: this.live.usage, totals: this.totals, context: this.live.context,
      cache: this.o.agent === 'claude' ? this.cache : null, effectiveModel: this.effectiveModel, effectiveEffort: this.effectiveEffort,
      spend: this.spend, ...(this.anchor ? { anchor: this.anchor } : {}), ...(this.first && this.first !== this.anchor ? { first: this.first } : {}),
    });
    return { status, error, http: status === 'failed' ? this.http : null };
  }
}

/**
 * When a limit resets, by an agent's own words alone (UTC ISO 8601), in the forms its messages were seen in: "resets in 3
 * hours" or "… 20 minutes" (Z.ai through Pi) and "Resets in 67h56m38s" (Antigravity), from `now`; "reset at 2026-12-10 03:00:00" only where the words name its zone
 * (`Z`, `UTC`, `GMT`, `+08:00`): OpenCode passes the provider's words on as they are (`packages/ai/test/provider-error.test.ts`,
 * Z.ai's codes 1308 and 1310), and the zone of a time they do not name is unknown. Anything else: null.
 */
function resetInWords(text: string, now: number): string | null {
  // "in 67h56m38s" read whole; more after it ("3h 20m") leaves the time unread rather than early.
  const joined = /\bresets? in (?=\d)(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?(?!\w|\.\d|,? ?(?:and )?\d)/i.exec(text);
  if (joined) {
    const ms = (Number(joined[1] ?? 0) * 3600 + Number(joined[2] ?? 0) * 60 + Number(joined[3] ?? 0)) * 1000;
    return ms > 0 && ms <= 45 * 86_400_000 ? new Date(now + ms).toISOString() : null;
  }
  // "in 2 hours 30 minutes" / "in 4 hours and 59 minutes" read whole; any other unit after the first (seconds, days)
  // leaves the time unread rather than early.
  const after = /\bresets? in (\d+(?:\.\d+)?) ?(hours?|hrs?|minutes?|mins?)\b(?:,? (?:and )?(\d+) ?(\w+))?/i.exec(text);
  if (after) {
    const hours = /^h/i.test(after[2]);
    let ms = Number(after[1]) * (hours ? 3_600_000 : 60_000);
    if (after[3] !== undefined) {
      if (!hours || !/^(?:minutes?|mins?)$/i.test(after[4])) return null;
      ms += Number(after[3]) * 60_000;
    }
    return ms > 0 && ms <= 45 * 86_400_000 ? new Date(now + ms).toISOString() : null;
  }
  // The zone: `Z`, `UTC` or `GMT` alone, a bare offset with both hours and minutes (`+08:00`, `+0800`, `-05:00`), or a
  // 1- or 2-digit offset immediately prefixed with `UTC`/`GMT` (`UTC+8`, `GMT-5`, `UTC+08:00`); never bare numbers
  // (`-10 credits`), truncated offsets (`+08:5`), or `UTC` with its offset dropped.
  const at = /\breset at (\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?) ?(?:(Z|UTC|GMT)(?! ?[+-]\d)\b|(?:UTC|GMT)([+-])(\d{1,2})(?::?(\d{2}))?(?!:|\d)|([+-])(\d{2}):?(\d{2})(?!:|\d))/i.exec(text);
  if (!at) return null;
  const sign = at[4] ?? at[7];
  const hours = at[5] ?? at[8];
  const minutes = at[6] ?? at[9];
  if (!at[3] && (Number(hours) > 14 || Number(minutes ?? 0) > 59)) return null;
  const zone = at[3] ? 'Z' : `${sign}${hours.padStart(2, '0')}:${minutes ?? '00'}`;
  const time = Date.parse(`${at[1]}T${at[2].length === 5 ? `${at[2]}:00` : at[2]}${zone}`);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}
