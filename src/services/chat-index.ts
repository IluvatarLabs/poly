// One validation pass over a chat. Keep line addresses and facts for the live state and navigation, never the
// transcript. Like Orca's transcript reader, a window stops at a complete record, even if that record alone is large.
import { isCompact } from '../brief.ts';
import type { Agent, Checkpoint, ConversationNavigation, FileChange, LogRecord, RecordPage, RecordRange } from '../contract.ts';
import { logStamp, numberedLine, readLogAt, readLogAtAsync, scanLogAsync, scanLogFrom } from '../log.ts';
import { invalid, isNative, ofSession, type ChatEntry, type Of } from './engine-types.ts';
import { asRead, keptRecord, pinsOf, refuses, withdrawnOf } from './log-derive.ts';

const WINDOW_BYTES = 1024 * 1024;

const CALL_SIG_FIELDS: readonly (readonly [string, number])[] = [
  ['command', 240],
  ['cmd', 240],
  ['file_path', 160],
  ['notebook_path', 160],
  ['path', 160],
  ['pattern', 120],
  ['query', 120],
  ['url', 160],
  ['glob', 120],
  ['description', 120],
  ['old_string', 80],
  ['new_string', 80],
];
const CALL_SIG_SKIP_KEYS = new Set(['content', 'new_string', 'old_string']);

/**
 * Compact, O(1) bounded signature for same-turn retry detection: never calls `JSON.stringify` on full step inputs
 * (which can hold megabytes of `Write`/`Edit` file contents).
 */
function stepCallSignature(record: Pick<Of<'step'>, 'kind' | 'title' | 'input' | 'files'>): string {
  if (record.kind === 'reasoning' || record.kind === 'plan' || record.kind === 'agent') return '';
  let inputPart = '';
  const raw = record.input;
  if (typeof raw === 'string') {
    inputPart = raw.slice(0, 240);
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const picked: string[] = [];
    for (const [key, max] of CALL_SIG_FIELDS) {
      const val = obj[key];
      if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
        picked.push(`${key}=${String(val).slice(0, max)}`);
      }
    }
    if (picked.length) {
      inputPart = picked.join('|');
    } else {
      const parts: string[] = [];
      let left = 240;
      let seen = 0;
      for (const key in obj) {
        if (!Object.hasOwn(obj, key)) continue;
        if (seen >= 16 || left <= 0) break;
        seen += 1;
        if (CALL_SIG_SKIP_KEYS.has(key)) continue;
        const val = obj[key];
        if (typeof val !== 'string' && typeof val !== 'number' && typeof val !== 'boolean') continue;
        const piece = `${key}=${String(val).slice(0, Math.min(80, left))}`.slice(0, left);
        parts.push(piece);
        left -= piece.length + 1;
      }
      inputPart = parts.join('|');
    }
  } else if (Array.isArray(raw)) {
    const parts: string[] = [];
    let left = 240;
    for (let index = 0; index < raw.length && index < 8 && left > 0; index += 1) {
      const val = raw[index];
      if (typeof val !== 'string' && typeof val !== 'number' && typeof val !== 'boolean') continue;
      const piece = String(val).slice(0, Math.min(80, left));
      parts.push(piece);
      left -= piece.length + 1;
    }
    inputPart = parts.join(',');
  } else if (typeof raw === 'number' || typeof raw === 'boolean') {
    inputPart = String(raw).slice(0, 240);
  }
  const filesPart = record.files?.length
    ? record.files.slice(0, 8).map(file => file.to || file.path).filter(Boolean).join(',').slice(0, 240)
    : '';
  // Detach slices so even a running turn's signatures never retain a whole tool input.
  return Buffer.from(`${record.kind}:${record.title}:${inputPart}${filesPart ? `|files=${filesPart}` : ''}`, 'utf16le').toString('utf16le');
}

/** Trace facts accumulated during the same scan as the rolling index. Each source points to its turn,
 * even when the step itself is not kept. A finished turn needs counts, never call inputs or outputs. */
interface TurnTrace {
  turn: string;
  agent?: Agent;
  calls?: Set<string>;
  retries?: number;
  reads?: Set<string>;
  errors?: Set<string>;
  subagents?: Map<string, string>;
  reasoningCount?: number;
  failed?: boolean;
  tokens?: number;
  briefSources?: Set<number>;
}

function traceStep(trace: TurnTrace, step: Of<'step'>) {
  if (step.sub && step.kind !== 'agent') return;
  const input = step.input as Record<string, unknown> | null;
  if (step.kind === 'reasoning') trace.reasoningCount = (trace.reasoningCount ?? 0) + 1;
  else if (step.kind === 'agent') {
    const name = String(step.title || input?.description || input?.type || 'Sub-agent').trim();
    (trace.subagents ??= new Map()).set(step.id, name);
  } else {
    const sig = stepCallSignature(step);
    if (sig) {
      const calls = trace.calls ??= new Set();
      if (calls.has(sig)) trace.retries = (trace.retries ?? 0) + 1;
      else calls.add(sig);
    }
  }
  if (step.status === 'failed') {
    trace.failed = true;
    const first = (text: string) => text.trimStart().slice(0, 80).split('\n')[0].trimEnd();
    const cmd = typeof input?.command === 'string' ? first(input.command) : '';
    const error = [step.title, cmd || first(step.output || ''), Number.isInteger(step.exitCode) ? `exit ${step.exitCode}` : ''].filter(Boolean).join(': ');
    if (error) (trace.errors ??= new Set()).add(Buffer.from(error, 'utf16le').toString('utf16le'));
  }
  if (step.status !== 'ok') return;
  for (const path of step.sourceReads ?? []) if (path) (trace.reads ??= new Set()).add(path);
  if (step.kind === 'image' || /^(Read|NotebookRead|read_file)$/.test(step.title)) {
    const path = input?.file_path ?? input?.notebook_path ?? input?.path;
    if (typeof path === 'string' && path) (trace.reads ??= new Set()).add(path);
  }
}

/** The records a switch note names, for Trace View's switch links. A note copied into a fork or Compare chat names the
 * chat it was written in (its record file) and that chat's record numbers, so it links nothing in the copy. */
function briefSourceSeqs(text: string, chatId: string): Iterable<number> {
  const files = [...text.matchAll(/[\\/]records[\\/]([^\\/\s]+)\.jsonl\b/g)].map(match => match[1]);
  if (files.length && !files.includes(chatId)) return [];
  const refs = new Set<number>();
  for (const match of text.matchAll(/<message\b[^>]*\brecord="(\d+)"[^>]*>/g)) {
    if (!/\blog="parent"/.test(match[0])) refs.add(Number(match[1]));
  }
  const body = text.search(/\n<(?:conversation|work-done(?:\s[^>]*)?|unfinished-task|files-the-request-names|workspace-now|full-record)>\n/);
  const header = body < 0 ? text : text.slice(0, body);
  const pins = /^<pinned-context>\n([\s\S]*?)\n<\/pinned-context>$/m.exec(header);
  if (pins) for (const match of pins[1].matchAll(/^- \[record (\d+), (?:user|assistant|step)\]:/gm)) refs.add(Number(match[1]));
  return refs;
}

// Only the inputs read by derive, sources and sub-agents. A step's input, output and file diffs can each exceed
// the whole page budget. In particular a shell command with no source activity needs no state at all.
function stepFact(step: Of<'step'>): Of<'step'> | null {
  const { kind, agent, title } = step;
  const raw = step.input as Record<string, unknown> | null;
  const input: Record<string, unknown> = {};
  const take = (...fields: string[]) => {
    for (const key of fields) if (typeof raw?.[key] === 'string' || typeof raw?.[key] === 'number') input[key] = raw[key];
  };
  if (kind === 'agent') take('type', 'path', 'task', 'tools', 'tokens');
  if (kind === 'plan' && !step.sub) input.steps = raw?.steps;
  if (kind === 'search') take('query', 'pattern');
  if (kind === 'tool' && agent === 'claude' && title === 'WebSearch') take('query');
  if (kind === 'tool' && !isNative(agent)) take('url');
  if (step.status === 'ok') {
    if (kind === 'image') take('path');
    if (agent === 'claude' && !raw?.shortened && (title === 'Read' || title === 'NotebookRead')) take('file_path', 'notebook_path');
  }
  const server = kind === 'tool' && (agent === 'codex' || (agent === 'claude' && title.startsWith('mcp__')));
  if (kind !== 'agent' && !server && !step.sourceReads?.length && !step.files?.length && !Object.keys(input).length) return null;
  return { ...step, input, output: null, files: (step.files ?? []).map(({ path, kind, to }) => ({ path, kind, to })) };
}

/** A card's three lines, cut at a word if possible, never between halves of a surrogate pair. Copy the result so
 * a 300-character preview cannot keep the original string's backing store. */
function preview(text: string): string {
  const words = text.trim();
  const space = words.slice(0, 301).search(/\s\S*$/);
  const end = space >= 200 ? space : /[\uD800-\uDBFF]/.test(words[299]) ? 299 : 300;
  const result = words.length <= 300 ? words : `${words.slice(0, end).trimEnd()}…`;
  return Buffer.from(result, 'utf16le').toString('utf16le');
}

type Fact = LogRecord & { preview?: string; recall?: boolean; asks?: boolean };
function fact(record: LogRecord): Fact | null {
  switch (record.type) {
    case 'step': return stepFact(record);
    case 'message': {
      const { type, seq, at, id, requestId, turn, role, agent, steer, images, imageNames, generated, displayOnly, autoReview, findings, continued, hook } = record;
      const text = record.text.startsWith('Turn ended by Auto-review.') || record.text === 'Usage limits reset' || isCompact(record) || refuses(record) ? record.text : '';
      return { type, seq, at, id, requestId, turn, role, agent, steer, images, imageNames, generated, displayOnly, autoReview, findings, continued, text,
        ...(hook ? { hook: { ...hook, output: '' } } : {}),
        recall: role === 'user' && !steer && !record.from && !!record.text.trim(), asks: !!record.questions?.length, plan: record.plan,
        preview: role === 'user' ? preview(asRead(record.from?.text ?? record.text)) : role === 'assistant' && !displayOnly ? preview(record.text) : undefined };
    }
    case 'brief': case 'notes': return { ...record, text: '' };
    case 'turn': return record.words === undefined ? record : { ...record, words: preview(record.words) };
    // `note-edit`: whose edit stands, for `ChatState.pinState` (`edited`) and Remote Control's held note (`lackedSince`).
    case 'chat': case 'checkout': case 'turn-end': case 'selection': case 'session': case 'sessions-deleted':
    case 'brief-unpin': case 'remote-fork': case 'rewind': case 'rewind-undo': case 'restore': case 'note-edit': return record;
    default: return null;
  }
}

// Changes needs paths, counts and Git refs. Do not ship the edit payload, output or other metadata with them.
function changeRecord(record: LogRecord): LogRecord {
  const file = ({ path, to, kind, added, removed }: FileChange) => ({ path, to, kind, added, removed });
  if (record.type === 'step') return { ...record, files: (record.files ?? []).map(file), input: null, output: null };
  if (record.type === 'meta' && record.turnFiles) {
    const { type, seq, at, turnFiles } = record;
    return { type, seq, at, turnFiles: { ...turnFiles, files: turnFiles.files.map(file) } };
  }
  return record;
}

/** Legacy side chats copied the parent's turns before their first selection. Their usage is the parent's alone. */
export function sideRecords(entry: ChatEntry, records: LogRecord[], own = records.find(record => record.type === 'selection')?.seq): LogRecord[] {
  if (!own || entry.meta.sideOwnHistory || ((!entry.meta.sideParent || ofSession(entry)) && !entry.meta.promotedFrom)) return records;
  return records.map(record => (record.seq < own && record.type === 'turn-end' && (record.totals || record.context || record.cache || record.spend)
    ? { ...record, totals: null, context: null, cache: null, spend: null } : record));
}

/** Lightweight per-turn checkpoint metadata maintained incrementally during indexing. */
interface CheckpointTurn {
  turn: string;
  cause: Of<'turn'>['cause'];
  agent: Agent;
  at: string;
  epoch: number;
  seenOwn: boolean;
  foundPrompt: boolean;
  promptId: string | null;
  promptText: string | null;
  hasTrees: boolean;
  hadTurnTrees: boolean;
  gitFiles?: number;
  stepFiles?: Set<string>;
}

/** A chat index's estimated heap footprint: offsets and traces by
 * record, the facts kept by fact, and what any index holds. Within about half of what V8 retains, either way. */
const RECORD_BYTES = 64;
const FACT_BYTES = 700;
const INDEX_BYTES = 64 * 1024;

export class ChatIndex {
  private readonly file: string;
  private readonly starts: number[] = [];
  private readonly ends: number[] = [];
  private version!: string;
  /** The log file read (device and inode), to tell its growth from its replacement. */
  private dev = 0;
  private ino = 0;
  /** The last record's time, which with its number names the line read last (`extend`). */
  private lastAt = '';
  private bytes: number;
  private selection?: number;
  private readonly worked = new Set<string>();
  // Each turn's record, and the turn of each step, message and turn record (`sources`), which a pin names
  // (`brief-pin` `sourceTurn`). Trace View's facts in them (`traceRecord`) are kept only once a request with Trace View on
  // asked for them (`traced`, `navigation`): a chat never opened in Trace View is indexed as before Trace View.
  private readonly traces = new Map<string, TurnTrace>();
  private readonly sources: (TurnTrace | undefined)[] = [];
  private traced: boolean;
  private tracing: Promise<void> | null = null;
  private changes?: { turn: string; seqs: number[] };
  private patchSeq = 0;
  private hereEpoch = 0;
  private followedFolder: string | null = null;
  private readonly checkpointTurns = new Map<string, CheckpointTurn>();
  readonly facts: Fact[] = [];

  private constructor(file: string, trace: boolean) {
    this.file = file;
    this.traced = trace;
    this.bytes = 0;
  }

  /**
   * Builds a chat index asynchronously without blocking the event loop (`scanLogAsync`). If records append while
   * scanning, catches up incrementally via `extend()` (or retries cleanly if the file was replaced/expanded mid-scan).
   */
  static async build(entry: ChatEntry, trace = false): Promise<ChatIndex> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const index = new ChatIndex(entry.file, trace);
      const { bytes, dev, ino } = await scanLogAsync(entry.file, (line, end) => {
        index.add(entry, numberedLine(entry.file, line, index.ends.length + 1), end - line.length - 1, end);
        return true;
      });
      index.bytes = bytes;
      index.dev = dev;
      index.ino = ino;
      if (index.ends.length < entry.lastSeq) {
        if (index.extend(entry)) return index;
        continue;
      }
      if (entry.lastSeq !== index.ends.length) {
        throw new Error(`The chat log ${entry.file} changed length while it was open.`);
      }
      index.stamp();
      return index;
    }
    throw new Error(`The chat log ${entry.file} changed length while it was open.`);
  }

  private stamp(): void {
    const { version, dev, ino } = logStamp(this.file);
    this.version = version;
    this.dev = dev;
    this.ino = ino;
  }

  current(entry: ChatEntry): boolean {
    return entry.lastSeq === this.ends.length && entry.file === this.file && this.version === logStamp(this.file).version;
  }

  /** About how much of the heap this index holds, for the engine's budget of kept indexes (`engine.ts` `chatIndex`). */
  get weight(): number {
    return INDEX_BYTES + this.ends.length * RECORD_BYTES + this.facts.length * FACT_BYTES;
  }

  /**
   * Reads on from where this index last read, where the log has only grown since: the same file, plain, its last line
   * read still ending where it did (its number and time), and the lines after it numbered on to the chat's last
   * (`entry.lastSeq`). Each new line goes through the same `add` as a whole read, so the index is the one a whole read
   * makes. False, with nothing changed, where the log must be read whole: cut, replaced, rewritten, expanded from gzip,
   * a line out of order, or not the length the chat says.
   */
  extend(entry: ChatEntry): boolean {
    const last = this.ends.length;
    if (entry.file !== this.file || entry.lastSeq < last) return false;
    const ends = `"seq":${last},"at":${JSON.stringify(this.lastAt)}}`;
    const lines: { record: LogRecord; start: number; end: number }[] = [];
    let size: number | null;
    try {
      size = scanLogFrom(this.file, this.bytes, {
        dev: this.dev, ino: this.ino,
        last: tail => !last || tail.toString('latin1', 0, tail.length - 1).endsWith(ends),
      }, (line, end) => {
        lines.push({ record: numberedLine(this.file, line, last + lines.length + 1), start: end - line.length - 1, end });
        return true;
      });
    } catch {
      return false;
    }
    if (size === null || last + lines.length !== entry.lastSeq) return false;
    for (const { record, start, end } of lines) this.add(entry, record, start, end);
    this.bytes = size;
    this.stamp();
    return true;
  }

  private add(entry: ChatEntry, record: LogRecord, start: number, end: number): void {
    this.starts.push(start);
    this.ends.push(end);
    this.lastAt = record.at;
    if ((record.type === 'step' || (record.type === 'message' && record.role === 'assistant')) && record.turn) this.worked.add(record.turn);
    if (record.type === 'rewind' || record.type === 'restore' || record.type === 'rewind-undo' || (record.type === 'meta' && record.turnPatch)) this.patchSeq = record.seq;
    if (record.type === 'turn' && record.cause !== 'import') this.changes = { turn: record.turn, seqs: [record.seq] };
    if (this.changes && ((record.type === 'step' && record.kind === 'file-change' && record.turn === this.changes.turn)
      || (record.type === 'meta' && record.turnFiles?.turn === this.changes.turn))) this.changes.seqs.push(record.seq);
    if (record.type === 'selection' && !this.selection) {
      this.selection = record.seq;
      const normalized = sideRecords(entry, this.facts, record.seq);
      if (normalized !== this.facts) normalized.forEach((r, i) => { this.facts[i] = r; });
    }
    if (record.type === 'checkout') {
      this.hereEpoch += 1;
    } else if (record.type === 'meta') {
      if (record.followed !== undefined && (record.followed?.folder ?? null) !== this.followedFolder) {
        this.hereEpoch += 1;
        this.followedFolder = record.followed?.folder ?? null;
      }
      if (record.turnFiles) {
        const cp = this.checkpointTurns.get(record.turnFiles.turn);
        if (cp) {
          cp.gitFiles = record.turnFiles.files.length;
          cp.stepFiles = undefined;
        }
      }
    } else if (record.type === 'turn') {
      this.checkpointTurns.set(record.turn, {
        turn: record.turn,
        cause: record.cause,
        agent: record.agent,
        at: record.at,
        epoch: this.hereEpoch,
        seenOwn: false,
        foundPrompt: false,
        promptId: null,
        promptText: null,
        hasTrees: false,
        hadTurnTrees: false,
      });
    } else if (record.type === 'turn-trees') {
      const cp = this.checkpointTurns.get(record.turn);
      if (cp) {
        cp.hadTurnTrees = true;
        if (record.trees.length) cp.hasTrees = true;
      }
    } else if ((record.type === 'message' || record.type === 'step') && record.turn) {
      const cp = this.checkpointTurns.get(record.turn);
      if (cp) {
        const isFirstOwn = !cp.seenOwn;
        cp.seenOwn = true;
        if (!cp.foundPrompt && record.type === 'message' && record.role === 'user' && !record.steer) {
          cp.foundPrompt = true;
          if (cp.cause === 'send' || isFirstOwn) {
            cp.promptId = record.id;
            const head = asRead(record.text).slice(0, 200);
            const nl = head.indexOf('\n');
            const line = nl < 0 ? head : head.slice(0, nl);
            cp.promptText = Buffer.from(line, 'utf16le').toString('utf16le');
          }
        }
        if (record.type === 'step' && cp.gitFiles === undefined && record.files?.length && (record.status === 'ok' || record.kind === 'agent')) {
          const seen = cp.stepFiles ??= new Set();
          for (const file of record.files) seen.add(file.to || file.path);
        }
      }
    }
    if ('turn' in record && record.turn) {
      let trace = this.traces.get(record.turn);
      if (!trace) this.traces.set(record.turn, trace = { turn: record.turn });
      if (record.type === 'step' || record.type === 'message' || record.type === 'turn') this.sources[record.seq] = trace;
      if (this.traced) this.traceRecord(entry, trace, record);
    }
    // A side chat's pin of its parent's record names no record of this log (`parent`).
    const kept = record.type === 'brief-pin' ? { ...record, sourceTurn: record.parent ? undefined : this.sources[record.recordSeq]?.turn } : fact(record);
    if (kept) this.facts.push(kept);
  }

  /** Trace View's facts of one record of `trace`'s turn, taken in log order. A switch note links only records before it. */
  private traceRecord(entry: ChatEntry, trace: TurnTrace, record: LogRecord): void {
    if (record.type === 'turn') trace.agent = record.agent;
    if (record.type === 'step') traceStep(trace, record);
    if (record.type === 'brief') {
      const refs = trace.briefSources ??= new Set();
      for (const seq of briefSourceSeqs(record.text, entry.id)) if (seq < record.seq && this.sources[seq] && this.sources[seq] !== trace) refs.add(seq);
    }
    if (record.type === 'turn-end') {
      delete trace.calls;
      if (record.status === 'failed') {
        trace.failed = true;
        if (record.error?.message) (trace.errors ??= new Set()).add(record.error.message.slice(0, 80).split('\n')[0]);
      }
      const usage = record.usage;
      if (usage) {
        const nums = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite].filter((v): v is number => Number.isFinite(v));
        if (nums.length) trace.tokens = nums.reduce((sum, n) => sum + n, 0);
      }
    }
  }

  /** The first request with Trace View on: Trace View's facts of every record so far, read asynchronously once from the
   * log without blocking the event loop; from then on each append adds its own (`add`). */
  async ensureTraced(entry: ChatEntry): Promise<void> {
    if (this.traced) return;
    if (this.tracing) return this.tracing;
    const run = (async () => {
      const target = this.ends.length;
      let seq = 0;
      await scanLogAsync(this.file, line => {
        if (seq >= target) return false;
        seq += 1;
        const record = numberedLine(this.file, line, seq);
        if ('turn' in record && record.turn) this.traceRecord(entry, this.traces.get(record.turn)!, record);
        return true;
      });
      if (this.ends.length > seq) {
        await this.readAsync(async get => {
          for (let at = seq + 1; at <= this.ends.length; at++) {
            const record = await get(at);
            if ('turn' in record && record.turn) this.traceRecord(entry, this.traces.get(record.turn)!, record);
          }
        });
      }
      this.traced = true;
    })().finally(() => {
      if (this.tracing === run) this.tracing = null;
    });
    this.tracing = run;
    return run;
  }

  /** Only after the append succeeded. A gzip's first append expands to precisely the indexed bytes. */
  appended(entry: ChatEntry, records: LogRecord[], lines?: string[]): void {
    for (const [i, record] of records.entries()) {
      const end = lines ? this.bytes + Buffer.byteLength(lines[i]) : entry.size;
      this.add(entry, record, this.bytes, end);
      this.bytes = end;
    }
    this.stamp();
  }

  private read<T>(visit: (get: (seq: number) => LogRecord) => T): T {
    return readLogAt(this.file, read => visit(seq => {
      const start = this.starts[seq - 1];
      return numberedLine(this.file, read(start, this.ends[seq - 1] - start - 1), seq);
    }));
  }

  private readAsync<T>(visit: (get: (seq: number) => Promise<LogRecord>) => Promise<T> | T): Promise<T> {
    return readLogAtAsync(this.file, read => visit(async seq => {
      const start = this.starts[seq - 1];
      return numberedLine(this.file, await read(start, this.ends[seq - 1] - start - 1), seq);
    }));
  }

  one(seq: number): Promise<LogRecord> {
    return this.readAsync(get => get(seq));
  }

  oneSync(seq: number): LogRecord {
    return this.read(get => get(seq));
  }

  async prompt(turn: string): Promise<Of<'message'> | null> {
    const row = this.facts.find(r => r.type === 'message' && r.turn === turn && r.role === 'user' && !r.steer);
    return row ? await this.one(row.seq) as Of<'message'> : null;
  }

  checkpoints(ready: boolean): Checkpoint[] {
    const withdrawn = withdrawnOf(this.facts);
    const out: Checkpoint[] = [];
    for (const cp of this.checkpointTurns.values()) {
      if (cp.cause === 'import' || withdrawn.has(cp.turn)) continue;
      const files = cp.gitFiles !== undefined
        ? cp.gitFiles
        : (cp.hasTrees || (!cp.hadTurnTrees && cp.epoch === this.hereEpoch))
          ? (cp.stepFiles?.size ?? 0)
          : 0;
      out.push({
        turn: cp.turn,
        message: cp.promptId,
        text: cp.promptText !== null ? cp.promptText : (cp.cause === 'continue' ? 'Continue' : ''),
        at: cp.at,
        agent: cp.agent,
        files,
        ready,
      });
    }
    return out;
  }

  hasNotice(text: string, withdrawn: Set<string>, records: LogRecord[] = this.facts): boolean {
    return this.read(get => records.some(r => r.type === 'message' && r.role === 'notice' && !(r.turn && withdrawn.has(r.turn))
      && (get((r as { earlier?: number }).earlier ?? r.seq) as Of<'message'>).text === text));
  }

  private first(entry: ChatEntry, window: boolean): number {
    if (entry.meta.sideOwnHistory) return 1;
    const side = entry.meta.sideParent && (!ofSession(entry) || entry.meta.subagent);
    if (window && side) return this.selection ?? this.ends.length + 1;
    return entry.meta.promotedFrom ? this.selection ?? 1 : 1;
  }

  /** Mirror cards.js's reply and plan offers across page boundaries, without keeping their contents. */
  windowState(entry: ChatEntry, withdrawn: Set<string>) {
    const first = this.first(entry, true);
    const cardSeqs: { reply?: number; plan?: number } = {};
    let plan: Of<'message'> | undefined;
    for (const r of this.facts) {
      if (r.seq < first || ('turn' in r && r.turn && withdrawn.has(r.turn))) continue;
      if (r.type === 'turn' || (r.type === 'message' && r.role === 'user')) {
        if (r.type === 'message') delete cardSeqs.reply;
        delete cardSeqs.plan;
        plan = undefined;
      } else if (r.type === 'message' && r.role === 'assistant') {
        if (r.asks) cardSeqs.reply = r.seq;
        if (r.plan) { plan = r; delete cardSeqs.plan; }
      } else if (plan && r.type === 'turn-end' && r.turn === plan.turn && r.status === 'completed') cardSeqs.plan = plan.seq;
    }
    const changesSeq = this.changes?.seqs.at(-1) ?? 0;
    return { cardSeqs, patchSeq: this.patchSeq >= first ? this.patchSeq : 0, changesSeq: changesSeq >= first ? changesSeq : 0 };
  }

  async page(entry: ChatEntry, range: RecordRange): Promise<RecordPage> {
    const { after, before, limit = 200, window = false, messageId, turnId, briefs, prompts, history, changes } = range;
    const whole = (value: number) => Number.isSafeInteger(value) && value >= 0;
    if (!whole(limit) || limit < 1) throw invalid('A limit is a whole number of at least 1.');
    if (after !== undefined && before !== undefined) throw invalid('Give after or before, not both.');
    if (after !== undefined && !whole(after)) throw invalid('after is a record number.');
    if (before !== undefined && !whole(before)) throw invalid('before is a record number.');
    const firstSeq = this.first(entry, window);
    const imported = window && this.facts.find(record => record.seq >= firstSeq && record.type === 'turn' && record.cause === 'import');
    const info = window ? { firstSeq, ...(imported && imported.type === 'turn' ? { importedTurn: imported.turn } : {}),
      ...(prompts !== undefined ? { worked: this.worked.has(prompts) } : {}) } : {};
    const last = this.ends.length;
    let end = before === undefined ? last : Math.min(last, before - 1);
    if (window && (messageId !== undefined || turnId !== undefined)) {
      const target = this.facts.find(r => r.seq >= firstSeq && (messageId !== undefined
        ? (r.type === 'message' && r.id === messageId) || (r.type === 'turn' && r.cause === 'continue' && `continue-${r.turn}` === messageId)
        : r.type === 'turn' && r.turn === turnId));
      if (!target) return { records: [], more: false, ...info };
      end = target.seq;
    }
    const start = after === undefined ? firstSeq : Math.max(firstSeq, after + 1);
    let matches: number[] | undefined;
    if (window && changes === 'last') {
      matches = this.changes && this.changes.seqs[0] >= firstSeq ? this.changes.seqs.filter(seq => seq >= start && seq <= end) : [];
    } else if (window && (history || briefs !== undefined || prompts !== undefined)) {
      matches = [];
      for (const r of this.facts) {
        if (r.seq < start || r.seq > end) continue;
        if (history) {
          if (r.recall) matches.push(r.seq);
        } else if ('turn' in r && r.turn === (briefs ?? prompts) &&
          (r.type === 'turn' || (briefs !== undefined ? r.type === 'brief' : r.type === 'turn-end' || (r.type === 'message' && r.role === 'user')))) matches.push(r.seq);
      }
    }
    const forward = after !== undefined || (!!matches && !history);
    const count = matches?.length ?? Math.max(0, end - start + 1);
    const records: LogRecord[] = [];
    if (count) await this.readAsync(async get => {
      let bytes = 2;
      for (let i = 0; i < count && i < limit; i++) {
        const seq = matches ? matches[forward ? i : count - i - 1] : forward ? start + i : end - i;
        const record = window && changes === 'last' ? changeRecord(await get(seq)) : keptRecord(await get(seq));
        if (window) {
          bytes += Buffer.byteLength(JSON.stringify(record)) + (records.length ? 1 : 0);
          if (records.length && bytes > WINDOW_BYTES) break;
        }
        records.push(record);
      }
    });
    if (!forward) records.reverse();
    return { records: sideRecords(entry, records, this.selection), more: records.length < count, ...info };
  }

  /** The old API returns whole prompt text, read only for the user rows it includes. The rolling rail needs
   * just its card previews, including each imported prompt where requested by an agent session. */
  async navigation(entry: ChatEntry, window: boolean, all: boolean, trace = false): Promise<ConversationNavigation[]> {
    const withdrawn = window ? withdrawnOf(this.facts) : new Set(this.facts.filter(r => r.type === 'rewind').map(r => r.turn));
    const first = window ? this.first(entry, true) : 1;
    const rows: ConversationNavigation[] = [];
    const byTurn = new Map<string, ConversationNavigation>();
    // Trace View's facts, only while it is on (`trace`): the rail's own read stays as it was before Trace View. Side
    // chats request every imported prompt; their per-prompt cards need no turn-wide trace data.
    const traced = trace && !all;
    if (traced) await this.ensureTraced(entry);
    const switches = new Map<string, Agent>();
    // Trace View's rows of turns with no typed message whose `turn-end` has come (`turnOnly`).
    const ended = new Set<string>();
    let previous: Agent | undefined;
    let keyed = false;
    for (const r of this.facts) {
      if (r.seq < first || ('turn' in r && r.turn && withdrawn.has(r.turn))) continue;
      const continued = window && all && !keyed && r.type === 'turn' && r.cause === 'continue' && typeof r.words === 'string';
      keyed = r.type === 'message' && !!r.continued;
      if (!('turn' in r) || !r.turn) continue;
      if (traced && r.type === 'turn') {
        if (previous && r.cause !== 'import' && (previous !== r.agent || r.why === 'provider')) switches.set(r.turn, previous);
        previous = r.agent;
        // Trace View counts every turn but an import: one with no message typed (a switch at a limit, a plain Continue)
        // has a row of its own, which its first user message, if one comes, makes that message's row.
        if (r.cause !== 'import' && !byTurn.has(r.turn)) {
          const row: ConversationNavigation = { turn: r.turn, message: '', text: '', files: [], images: [], seq: r.seq, turnOnly: true };
          byTurn.set(r.turn, row);
          rows.push(row);
        }
      }
      const held = byTurn.get(r.turn);
      if (held?.turnOnly && r.type === 'message' && r.role === 'user') {
        held.message = r.id;
        held.text = r.preview!;
        held.seq = r.seq;
        delete held.turnOnly;
      } else if ((r.type === 'message' && r.role === 'user' && (!held || (window && all))) || continued) {
        const message = r.type === 'message' ? r.id : `continue-${r.turn}`;
        const text = r.type === 'turn' ? r.words! : r.preview!;
        const row = { turn: r.turn, message, text, files: [], images: [], seq: r.seq };
        byTurn.set(r.turn, row);
        rows.push(row);
      }
      const row = byTurn.get(r.turn);
      if (!row) continue;
      // A row of no message is found by its turn's end (`public/conversation.js` `entryHasSeq`), or, while it runs, its last record.
      if (row.turnOnly && !ended.has(r.turn)) {
        row.seq = r.seq;
        if (r.type === 'turn-end') ended.add(r.turn);
      }
      if (r.type === 'step' && (r.status === 'ok' || r.kind === 'agent')) for (const file of r.files ?? []) {
        if (!row.files.includes(file.to || file.path)) row.files.push(file.to || file.path);
      }
      if (r.type === 'message' && (r.role === 'assistant' || r.generated)) row.images.push(...(r.images || []));
      if (r.type === 'message' && r.role === 'assistant' && r.preview) row.reply = r.preview;
    }
    // A side chat's pin of its parent's record marks none of its own turns (`parent`).
    const pinned = traced ? new Set(pinsOf(this.facts, withdrawn).flatMap(pin => (pin.parent ? [] : [this.sources[pin.recordSeq]?.turn]))) : null;
    if (pinned) for (const row of rows) {
      const t = this.traces.get(row.turn);
      if (!t) continue;
      row.agent = t.agent;
      row.switchedFrom = switches.get(row.turn);
      row.switched = !!row.switchedFrom;
      row.failed = !!t.failed;
      row.retries = t.retries ?? 0;
      row.reads = [...t.reads ?? []];
      row.errors = [...t.errors ?? []];
      row.subagents = Array.from(t.subagents ?? [], ([id, name]) => ({ id, name }));
      row.reasoningCount = t.reasoningCount ?? 0;
      row.tokens = t.tokens ?? null;
      row.pinned = pinned.has(row.turn);
      if (t.briefSources) {
        const turns = new Set<string>();
        for (const seq of t.briefSources) {
          const source = this.sources[seq];
          if (seq >= first && source && !withdrawn.has(source.turn)) turns.add(source.turn);
        }
        row.briefTurns = [...turns];
      }
    }
    if (window || !rows.length) return rows;
    return this.readAsync(async get => {
      const out: ConversationNavigation[] = [];
      for (const { seq, ...row } of rows) {
        if (row.turnOnly) {
          out.push(row);
          continue;
        }
        const prompt = await get(seq!) as Of<'message'>;
        out.push({ ...row, text: prompt.from?.text ?? prompt.text });
      }
      return out;
    });
  }
}
