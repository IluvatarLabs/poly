// One validation pass over a chat. Keep line addresses and facts for the live state and navigation, never the
// transcript. Like Orca's transcript reader, a window stops at a complete record, even if that record alone is large.
import fs from 'node:fs';
import type { ConversationNavigation, FileChange, LogRecord, RecordPage, RecordRange } from '../contract.ts';
import { numberedLine, readLogAt, scanLog } from '../log.ts';
import { invalid, isNative, ofSession, type ChatEntry, type Of } from './engine-types.ts';
import { keptRecord, withdrawnOf } from './log-derive.ts';

const WINDOW_BYTES = 1024 * 1024;
export const logVersion = (file: string) => {
  const s = fs.statSync(file);
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
};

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
      const { type, seq, at, id, turn, role, agent, steer, images, imageNames, generated, displayOnly, autoReview, findings, continued } = record;
      const text = record.text.startsWith('Turn ended by Auto-review.') || record.text === 'Usage limits reset' ? record.text : '';
      return { type, seq, at, id, turn, role, agent, steer, images, imageNames, generated, displayOnly, autoReview, findings, continued, text,
        recall: role === 'user' && !steer && !record.from && !!record.text.trim(), asks: !!record.questions?.length, plan: record.plan,
        preview: role === 'user' ? preview(record.from?.text ?? record.text) : role === 'assistant' && !displayOnly ? preview(record.text) : undefined };
    }
    case 'brief': case 'notes': return { ...record, text: '' };
    case 'turn': return record.words === undefined ? record : { ...record, words: preview(record.words) };
    case 'chat': case 'checkout': case 'turn-end': case 'selection': case 'session': case 'sessions-deleted':
    case 'remote-fork': case 'rewind': case 'rewind-undo': case 'restore': return record;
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
  if (!own || ((!entry.meta.sideParent || ofSession(entry)) && !entry.meta.promotedFrom)) return records;
  return records.map(record => (record.seq < own && record.type === 'turn-end' && (record.totals || record.context || record.cache || record.spend)
    ? { ...record, totals: null, context: null, cache: null, spend: null } : record));
}

export class ChatIndex {
  private readonly file: string;
  private readonly starts: number[] = [];
  private readonly ends: number[] = [];
  private version: string;
  private bytes: number;
  private selection?: number;
  private readonly worked = new Set<string>();
  private changes?: { turn: string; seqs: number[] };
  private patchSeq = 0;
  readonly facts: Fact[] = [];

  constructor(entry: ChatEntry) {
    this.file = entry.file;
    this.bytes = scanLog(this.file, 'all', (line, end) => {
      this.add(entry, numberedLine(this.file, line, this.ends.length + 1), end - line.length - 1, end);
      return true;
    });
    if (entry.lastSeq !== this.ends.length) throw new Error(`The chat log ${this.file} changed length while it was open.`);
    this.version = logVersion(this.file);
  }

  current(entry: ChatEntry): boolean {
    return entry.lastSeq === this.ends.length && entry.file === this.file && this.version === logVersion(this.file);
  }

  private add(entry: ChatEntry, record: LogRecord, start: number, end: number): void {
    this.starts.push(start);
    this.ends.push(end);
    if ((record.type === 'step' || (record.type === 'message' && record.role === 'assistant')) && record.turn) this.worked.add(record.turn);
    if (record.type === 'rewind' || record.type === 'rewind-undo' || (record.type === 'meta' && record.turnPatch)) this.patchSeq = record.seq;
    if (record.type === 'turn' && record.cause !== 'import') this.changes = { turn: record.turn, seqs: [record.seq] };
    if (this.changes && ((record.type === 'step' && record.kind === 'file-change' && record.turn === this.changes.turn)
      || (record.type === 'meta' && record.turnFiles?.turn === this.changes.turn))) this.changes.seqs.push(record.seq);
    if (record.type === 'selection' && !this.selection) {
      this.selection = record.seq;
      const normalized = sideRecords(entry, this.facts, record.seq);
      if (normalized !== this.facts) normalized.forEach((r, i) => { this.facts[i] = r; });
    }
    const kept = fact(record);
    if (kept) this.facts.push(kept);
  }

  /** Only after the append succeeded. A gzip's first append expands to precisely the indexed bytes. */
  appended(entry: ChatEntry, records: LogRecord[], lines?: string[]): void {
    for (const [i, record] of records.entries()) {
      const end = lines ? this.bytes + Buffer.byteLength(lines[i]) : entry.size;
      this.add(entry, record, this.bytes, end);
      this.bytes = end;
    }
    this.version = logVersion(this.file);
  }

  private read<T>(visit: (get: (seq: number) => LogRecord) => T): T {
    return readLogAt(this.file, read => visit(seq => {
      const start = this.starts[seq - 1];
      return numberedLine(this.file, read(start, this.ends[seq - 1] - start - 1), seq);
    }));
  }

  one(seq: number): LogRecord {
    return this.read(get => get(seq));
  }

  prompt(turn: string): Of<'message'> | null {
    const row = this.facts.find(r => r.type === 'message' && r.turn === turn && r.role === 'user' && !r.steer);
    return row ? this.one(row.seq) as Of<'message'> : null;
  }

  hasNotice(text: string, withdrawn: Set<string>, records: LogRecord[] = this.facts): boolean {
    return this.read(get => records.some(r => r.type === 'message' && r.role === 'notice' && !(r.turn && withdrawn.has(r.turn))
      && (get((r as { earlier?: number }).earlier ?? r.seq) as Of<'message'>).text === text));
  }

  private first(entry: ChatEntry, window: boolean): number {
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

  page(entry: ChatEntry, range: RecordRange): RecordPage {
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
    if (count) this.read(get => {
      let bytes = 2;
      for (let i = 0; i < count && i < limit; i++) {
        const seq = matches ? matches[forward ? i : count - i - 1] : forward ? start + i : end - i;
        const record = window && changes === 'last' ? changeRecord(get(seq)) : keptRecord(get(seq));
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
  navigation(entry: ChatEntry, window: boolean, all: boolean): ConversationNavigation[] {
    const withdrawn = window ? withdrawnOf(this.facts) : new Set(this.facts.filter(r => r.type === 'rewind').map(r => r.turn));
    const first = window ? this.first(entry, true) : 1;
    const rows: ConversationNavigation[] = [];
    const byTurn = new Map<string, ConversationNavigation>();
    let keyed = false;
    for (const r of this.facts) {
      if (r.seq < first || ('turn' in r && r.turn && withdrawn.has(r.turn))) continue;
      const continued = window && all && !keyed && r.type === 'turn' && r.cause === 'continue' && typeof r.words === 'string';
      keyed = r.type === 'message' && !!r.continued;
      if (!('turn' in r) || !r.turn) continue;
      if ((r.type === 'message' && r.role === 'user' && (!byTurn.has(r.turn) || (window && all))) || continued) {
        const message = r.type === 'message' ? r.id : `continue-${r.turn}`;
        const text = r.type === 'turn' ? r.words! : r.preview!;
        const row = { turn: r.turn, message, text, files: [], images: [], seq: r.seq };
        byTurn.set(r.turn, row);
        rows.push(row);
      }
      const row = byTurn.get(r.turn);
      if (!row) continue;
      if (r.type === 'step' && (r.status === 'ok' || r.kind === 'agent')) for (const file of r.files ?? []) {
        if (!row.files.includes(file.to || file.path)) row.files.push(file.to || file.path);
      }
      if (r.type === 'message' && (r.role === 'assistant' || r.generated)) row.images.push(...(r.images || []));
      if (r.type === 'message' && r.role === 'assistant' && r.preview) row.reply = r.preview;
    }
    if (window || !rows.length) return rows;
    return this.read(get => rows.map(({ seq, ...row }) => {
      const prompt = get(seq!) as Of<'message'>;
      return { ...row, text: prompt.from?.text ?? prompt.text };
    }));
  }
}
