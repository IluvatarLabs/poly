// Forking, side conversations, conflict forking, fresh-context continuation, and imported turn writing.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  PolyError, type Agent, type BranchChatInput, type BranchPoint, type ChatSummary, type LogRecord,
  type RecordBody, type Selection, type SideChat, type Worktree,
} from '../contract.ts';
import { classifyError } from '../providers.ts';
import { createWorktree, notCopied } from '../worktree.ts';
import {
  IMAGE_NAME, invalid, ofSession, type ChatEntry, type Meta, type Of, type Proc, type Run,
} from './engine-types.ts';
import { agentRecordFilter, derive, shown, stateOf, withdrawnOf, type Derived } from './log-derive.ts';
import { raised, type ReaderPool } from './reader-pool.ts';
import type { SettingsService } from './settings-service.ts';
import { codexModel } from '../final-machines/provider-catalogue.ts';

/** The provider a Codex thread runs on, from the chat's last Codex turn: the maker its record names (`ranOn`), else the one
 *  its model carries; null for Codex's own default. A fork is made on it (`codex.ts` `forkThread`). */
const threadProvider = (last: Of<'turn'> | undefined): string | null => (last ? last.ranOn ?? codexModel(last.model).provider : null);

export interface ChatBranchHost {
  reader: ReaderPool;
  settings: SettingsService;
  entries: Map<string, ChatEntry>;
  procs: Set<Proc>;
  entry: (chatId: string) => ChatEntry;
  unarchivedEntry: (chatId: string) => ChatEntry;
  cwd: (entry: ChatEntry) => string;
  title: (entry: ChatEntry) => string;
  summary: (entry: ChatEntry) => ChatSummary;
  load: (entry: ChatEntry) => LogRecord[];
  facts: (entry: ChatEntry) => LogRecord[];
  selectedAgent: (entry: ChatEntry) => Agent | null;
  wholeRecords: (entry: ChatEntry) => LogRecord[];
  pick: (d: Derived, input: Partial<Selection>) => Selection;
  append: (entry: ChatEntry, body: RecordBody) => void;
  appendMany: (entry: ChatEntry, bodies: RecordBody[]) => void;
  setMeta: (entry: ChatEntry, patch: Partial<Meta>) => void;
  newChat: (folder: string, worktree: Worktree | null, chat?: string) => ChatEntry;
  notice: (entry: ChatEntry, text: string) => void;
  attachments: (entry: ChatEntry) => string;
  audio: (chatId: string, file: string) => { type: string; data: Buffer };
  worktreeRoot: () => string;
  runSetup: (entry: ChatEntry, script: string) => void;
  stopRun: (entry: ChatEntry, run: Run) => void;
  retire: (proc: Proc) => void;
  touched: (entry: ChatEntry) => void;
  index: () => void;
  writeIn: <T>(chatId: string | null, write: () => Promise<T> | T) => Promise<T>;
  deleteChat: (chatId: string, options?: { stop?: boolean }) => Promise<unknown>;
  discardChat: (id: string) => Promise<void>;
}

const SKIP_FORK_RECORD_TYPES = new Set<LogRecord['type']>([
  'chat', 'meta', 'checkout', 'session', 'remote-fork', 'rewind', 'selection', 'restore', 'rewind-undo', 'note-edit',
]);

/**
 * Copies standing records into a forked chat as they stand, as before Trace View. Only Trace View's pins are remapped
 * through the new log's sequence numbers (capturing `entry.lastSeq + 1` before each append so automatic `META_SPAN`
 * meta writes never skew `seqMap`), with any pins/unpins recorded after `afterSeq` that reference copied records. A side
 * chat's pin of its parent's record (`parent`), which names no record copied, stays behind, as the parent's own pins do.
 */
export function copyForkRecords(
  entry: ChatEntry,
  records: LogRecord[],
  all: LogRecord[],
  afterSeq: number,
  append: (entry: ChatEntry, body: RecordBody) => void,
): void {
  const seqMap = new Map<number, number>();
  const copiedPins = new Set<string>();
  const appendOne = (oldSeq: number, body: RecordBody) => {
    const nextSeq = entry.lastSeq + 1;
    append(entry, body);
    seqMap.set(oldSeq, nextSeq);
  };
  for (const record of records) {
    if (SKIP_FORK_RECORD_TYPES.has(record.type)) continue;
    const { seq: oldSeq, at: _at, ...body } = record;
    if (body.type === 'brief-pin') {
      const mapped = body.parent ? undefined : seqMap.get(body.recordSeq);
      if (!mapped) continue;
      appendOne(oldSeq, { ...body, recordSeq: mapped });
      copiedPins.add(body.id);
      continue;
    }
    if (body.type === 'brief-unpin') {
      if (!copiedPins.has(body.id)) continue;
      appendOne(oldSeq, body);
      copiedPins.delete(body.id);
      continue;
    }
    appendOne(oldSeq, body);
  }
  for (const record of all) {
    if (record.seq <= afterSeq) continue;
    if (record.type === 'brief-pin') {
      const mapped = record.parent ? undefined : seqMap.get(record.recordSeq);
      if (!mapped) continue;
      const { seq: oldSeq, at: _at, ...body } = record;
      appendOne(oldSeq, { ...body, recordSeq: mapped });
      copiedPins.add(body.id);
    } else if (record.type === 'brief-unpin' && copiedPins.has(record.id)) {
      const { seq: oldSeq, at: _at, ...body } = record;
      appendOne(oldSeq, body);
      copiedPins.delete(body.id);
    }
  }
}

export class ChatBranchService {
  private readonly host: ChatBranchHost;

  constructor(host: ChatBranchHost) {
    this.host = host;
  }

  sidesEntries(chatId: string): ChatEntry[] {
    return [...this.host.entries.values()].filter(entry => entry.meta.sideParent === chatId);
  }

  /** A new side chat's number, given once (`Meta.sideNumber`): one past its parent's others, so a delete renumbers none. */
  private nextSide(parent: ChatEntry): number {
    const sides = this.sidesEntries(parent.id);
    return Math.max(sides.length, ...sides.map(side => side.meta.sideNumber ?? 0)) + 1;
  }

  sidesOf(entry: ChatEntry): SideChat[] {
    return this.sidesEntries(entry.id)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(side => ({
        id: side.id,
        agent: side.run?.agent ?? this.host.selectedAgent(side) ?? side.agent ?? null,
        title: this.host.title(side),
        status: side.run ? 'running' : 'idle',
        at: side.updatedAt,
      }));
  }

  sideForked(entry: ChatEntry): boolean {
    const records = this.host.facts(entry);
    const imported = new Set(records.flatMap(record => (record.type === 'turn' && record.cause === 'import' ? [record.turn] : [])));
    return records.some(record => record.type === 'session' && !imported.has(record.turn));
  }

  async closeSideConversation(chatId: string): Promise<void> {
    const entry = this.host.entry(chatId);
    if (!entry.meta.sideParent) throw invalid('This is not a side chat.');
    if (entry.run) this.host.stopRun(entry, entry.run);
    const procs = [...this.host.procs].filter(proc => proc.chat === chatId);
    for (const proc of procs) this.host.retire(proc);
    await Promise.all(procs.map(proc => proc.done));
    await this.host.deleteChat(chatId, { stop: true });
  }

  /**
   * Promotes a side chat into a standalone main chat in its project without stopping any running turn or copying its
   * parent's log: clears `sideParent`/`sideNumber`, keeps `promotedFrom` (and `sideSeq`) so later harness switches and
   * unforked first turns still read or fork the parent cleanly, locks in any inherited `followed` working tree so `cwd`
   * stays identical after detaching, and records `forkedFrom` lineage.
   */
  async promoteSideChat(chatId: string): Promise<ChatSummary> {
    const entry = this.host.entry(chatId);
    const parentId = entry.meta.sideParent;
    if (!parentId || ofSession(entry) || entry.meta.subagent) {
      throw invalid('Only a side chat can be moved to a main chat.');
    }
    const parent = this.host.entries.get(parentId);
    if (entry.meta.archived || parent?.meta.archived) {
      throw invalid('Unarchive its parent chat before moving this side chat to a main chat.');
    }
    // Preserve the exact folder the side chat currently runs in (if it was inheriting its parent's `followed` tree).
    const resolvedCwd = this.host.cwd(entry);
    const ownFolder = entry.worktree?.path ?? entry.project;
    const lockFollowed = entry.meta.followed === undefined && resolvedCwd !== ownFolder
      ? { followed: { folder: resolvedCwd } }
      : {};
    // Leave `title` unset when empty so the first prompt sent in the promoted chat (or CLI auto-title) names it naturally.
    const patch: Partial<Meta> = {
      sideParent: undefined,
      sideNumber: undefined,
      promotedFrom: parentId,
      ...(entry.meta.projectId === undefined && parent?.meta.projectId !== undefined ? { projectId: parent.meta.projectId } : {}),
      ...(!entry.meta.forkedFrom ? {
        forkedFrom: {
          chat: parentId,
          title: parent ? this.host.title(parent) : 'Main chat',
          forked: Boolean(parent?.meta.forkedFrom),
        },
      } : {}),
      ...lockFollowed,
    };
    this.host.setMeta(entry, patch);
    this.host.touched(entry);
    if (parent) this.host.touched(parent);
    this.host.index();
    return this.host.summary(entry);
  }

  async closeSidesOf(chatId: string): Promise<void> {
    for (const entry of [...this.host.entries.values()]) {
      if (entry.meta.sideParent !== chatId) continue;
      try { await this.closeSideConversation(entry.id); } catch (error) { console.error(`Poly could not close side chat ${entry.id}:`, (error as Error).message); }
    }
  }

  writeImported(entry: ChatEntry, turn: string, agent: Agent, read: { messages: { role: 'user' | 'assistant'; text: string }[] }): void {
    type Imported = { type: 'message'; role: 'user' | 'assistant'; text: string }
      | { type: 'step'; kind: Of<'step'>['kind']; title: string; input: unknown; output: string | null; status: Of<'step'>['status']; exitCode: number | null; files: Of<'step'>['files']; server?: string };
    const records = (read as { records?: Imported[] }).records;
    // Written at once, one fsync for all of them (`appendMany`): a long session has hundreds of thousands.
    const bodies: RecordBody[] = [];
    if (!Array.isArray(records)) {
      for (const message of read.messages) bodies.push({ type: 'message', id: randomUUID(), turn, role: message.role, agent, text: message.text });
    } else {
      for (const record of records) {
        if (record.type === 'message') bodies.push({ type: 'message', id: randomUUID(), turn, role: record.role, agent, text: record.text });
        else if (record.type === 'step') {
          bodies.push({
            type: 'step', id: randomUUID(), turn, agent, kind: record.kind, title: record.title, input: record.input, output: record.output,
            status: record.status, exitCode: record.exitCode, files: Array.isArray(record.files) ? record.files : [], ...(record.server ? { server: record.server } : {}),
          } as RecordBody);
        }
      }
    }
    this.host.appendMany(entry, bodies);
  }

  private async importConversationFork(source: ChatEntry, agent: Agent, session: string, side = false): Promise<ChatSummary> {
    const read = side ? { messages: [] } : (await this.host.reader.read('continueRead', agent, session, this.host.cwd(source))).read;
    if ('error' in read) throw raised(read.error);
    const entry = this.host.newChat(source.project, source.worktree ? { ...source.worktree, owner: source.worktree.owner ?? source.id } : null);
    const turn = randomUUID();
    const d = derive(this.host.load(source));
    const selection = this.host.pick(d, { agent });
    // A side chat forks the session at its first turn; where the source withdrew a turn its session still holds (a send
    // cancelled, a message edited), the fork starts where the source's own next turn resumes it (`forkAt`), so the
    // withdrawn message reaches no agent through it.
    const forkAt = side ? d.rewind[agent] : undefined;
    // The session forked ran on the provider of its source's last turn of that agent (`ranOn`, absent where that record has
    // none), so that the fork's first turn starts a new session where the provider changed since, as its source's own next
    // turn would (`sessionFor`).
    const last = d.lastTurn[agent];
    this.host.append(entry, { type: 'turn', turn, cause: 'import', session: 'resume', why: 'import', brief: 'none', requestId: null, ...selection, ...(forkAt ? { forkAt } : {}),
      ...(last && Object.hasOwn(last, 'ranOn') ? { ranOn: last.ranOn ?? null } : {}) });
    this.writeImported(entry, turn, agent, read);
    this.host.append(entry, { type: 'session', turn, agent, id: session });
    this.host.append(entry, { type: 'turn-end', turn, status: 'completed', error: null, usage: null, totals: null, context: null, cache: null, effectiveModel: null, effectiveEffort: null });
    this.host.append(entry, { type: 'selection', ...selection });
    // A side chat is named as any chat is, from its own first message or its CLI's title (`src/engine.ts`, `open`); a fork goes on
    // with its source's conversation, and keeps its source's name.
    this.host.setMeta(entry, { ...(source.meta.projectId !== undefined ? { projectId: source.meta.projectId } : {}), ...(side ? this.sideOf(source) : { title: { text: `${this.host.title(source).slice(0, 180)} (fork)`, by: 'owner' } }) });
    return this.host.summary(entry);
  }

  /**
   * A side chat's meta: its chat and its number. Its record holds only its own; a note to an agent of it reads its chat's
   * conversation up to where its session took it (`src/engine.ts`, `conversation`, `markFork`), so that a switch carries
   * it, and nothing of its chat's is copied into it.
   */
  private sideOf(source: ChatEntry): Pick<Meta, 'sideParent' | 'sideNumber'> {
    return { sideParent: source.id, sideNumber: this.nextSide(source) };
  }

  async createSideConversation(chatId: string, chosen?: Agent): Promise<ChatSummary> {
    const source = this.host.unarchivedEntry(chatId);
    if (source.meta.sideParent) throw invalid('/side works only in the main chat');
    const all = this.host.wholeRecords(source);
    const d = derive(all);
    const own = source.run?.agent ?? source.agent;
    const agent = chosen ?? own ?? d.selection?.agent ?? null;
    if (!agent || !this.host.settings.known(agent)) throw invalid('Choose an agent Poly knows.');
    if (!d.turns.length) throw invalid('/side is unavailable until the current chat has started');
    // A side chat on the chat's own agent forks its session at its first turn: Claude's and Codex's own fork, an ACP agent's
    // `session/fork` where its last `initialize` offered it (`AgentInfo.session`, `acp.ts` `runAcp`).
    const forks = agent === 'claude' || agent === 'codex' || this.host.settings.agents().find(info => info.id === agent)?.session?.fork === true;
    const session = agent === own && forks ? stateOf(d, agent).session : null;
    const made = session ? await this.importConversationFork(source, agent, session, true) : this.sideAnew(source, agent, d);
    this.host.touched(source);
    return made;
  }

  /** A side chat on another agent, or where the chat has no session to fork: its first turn a new session given the note. */
  private sideAnew(source: ChatEntry, agent: Agent, d: Derived): ChatSummary {
    const entry = this.host.newChat(source.project, source.worktree ? { ...source.worktree, owner: source.worktree.owner ?? source.id } : null);
    this.host.append(entry, { type: 'selection', ...this.host.pick(d, { agent }) });
    this.host.setMeta(entry, { ...(source.meta.projectId !== undefined ? { projectId: source.meta.projectId } : {}), ...this.sideOf(source) });
    return this.host.summary(entry);
  }

  async forkConflictedConversation(chatId: string): Promise<ChatSummary> {
    const entry = this.host.entry(chatId);
    if (entry.run) throw new PolyError('running', 'Wait for the turn to finish.');
    const records = this.host.load(entry);
    const end = records.findLast(record => record.type === 'turn-end');
    const session = stateOf(derive(records), 'codex').session;
    if (entry.agent !== 'codex' || !session || end?.type !== 'turn-end' || !end.error?.message.includes(`thread ${session} already has an active writer`)) {
      throw invalid('This chat has no reported Codex writer conflict.');
    }
    // Forked where the chat's next turn would resume its thread (`Derived.rewind`): a turn it withdrew is not copied; on the
    // provider the thread runs on (`threadProvider`).
    const d = derive(records);
    const id = await (await import('../codex.ts')).forkThread(session, this.host.cwd(entry), d.rewind.codex?.keep, threadProvider(d.lastTurn.codex));
    return this.importConversationFork(entry, 'codex', id);
  }

  async continueChat(chatId: string, input: BranchChatInput): Promise<ChatSummary & { draft: string; reference: string; agent: Agent }> {
    return this.host.writeIn(chatId, async () => {
      const source = this.host.entry(chatId);
      const whole = this.host.wholeRecords(source);
      const withdrawn = withdrawnOf(whole);
      const records = shown(whole, withdrawn);
      if (!records.some(r => r.type === 'message' && r.role === 'user')) throw invalid('There is no conversation to continue.');
      const filter = agentRecordFilter(source, whole, withdrawn);
      const entry = await this.branchDestination(source, input.worktree === true);
      try {
        const directory = this.host.attachments(entry);
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        const context = path.join(directory, 'prior-conversation.jsonl');
        this.copyHistoryAttachments(source, entry, records);
        const fd = fs.openSync(context, 'wx', 0o600);
        try {
          for (const record of records) {
            const kept = filter(record);
            if (kept) fs.writeFileSync(fd, JSON.stringify(kept) + '\n');
          }
        } finally { fs.closeSync(fd); }
        const selection = this.host.pick(derive(records), {});
        const reference = `References prior conversation: ${this.host.title(source)}\nPrevious context is saved at ${context}.`;
        const draft = `${reference} Read it when needed to continue this work.`;
        this.host.append(entry, { type: 'selection', ...selection });
        this.host.setMeta(entry, { title: { text: `${this.host.title(source).slice(0, 185)} (continued)`, by: 'owner' } });
        return { ...this.host.summary(entry), draft, reference, agent: selection.agent };
      } catch (error) {
        await this.host.discardChat(entry.id);
        throw error;
      }
    });
  }

  private copyHistoryAttachments(source: ChatEntry, target: ChatEntry, records: LogRecord[]): void {
    const folder = this.host.attachments(target);
    const copied = new Set<string>();
    for (const record of records) {
      if (record.type !== 'message') continue;
      for (const image of record.images ?? []) {
        if (!IMAGE_NAME.test(image)) throw invalid('Invalid image in the source chat.');
        if (copied.has(image)) continue;
        fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
        fs.copyFileSync(path.join(this.host.attachments(source), image), path.join(folder, image));
        copied.add(image);
      }
      for (const file of record.audio ?? []) {
        if (copied.has(file)) continue;
        const audio = this.host.audio(source.id, file);
        fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(folder, file), audio.data, { mode: 0o600 });
        copied.add(file);
      }
    }
  }

  branchPoints(chatId: string): BranchPoint[] {
    const entry = this.host.entry(chatId);
    const all = this.host.load(entry);
    const d = derive(all);
    return d.turns.filter(t => t.end?.status === 'completed').map(t => {
      const isNativeAgent = t.rec.agent === 'claude' || t.rec.agent === 'codex';
      const atTip = !t.rewound && t === d.turns.at(-1);
      const native = isNativeAgent
        ? !t.rewound && Boolean(t.end?.anchor || t === d.turns.at(-1))
        : atTip && Boolean(stateOf(d, t.rec.agent).session);
      return {
        turn: t.rec.turn, agent: t.rec.agent, native,
        text: all.filter(r => r.type === 'message' && r.turn === t.rec.turn && r.role === 'assistant').map(r => (r as Of<'message'>).text).join('\n').slice(0, 300) || t.text || t.rec.at,
      };
    });
  }

  async branchDestination(source: ChatEntry, worktree: boolean): Promise<ChatEntry> {
    const id = randomUUID();
    if (!worktree) {
      const entry = this.host.newChat(source.project, source.worktree ? { ...source.worktree, owner: source.worktree.owner ?? source.id } : null, id);
      if (source.meta.projectId !== undefined) this.host.setMeta(entry, { projectId: source.meta.projectId });
      return entry;
    }
    const made = await createWorktree(this.host.cwd(source), id, this.host.worktreeRoot(), { fetch: this.host.settings.current.upstreamRefresh });
    const entry = this.host.newChat(source.project, made.worktree, id);
    if (source.meta.projectId !== undefined) this.host.setMeta(entry, { projectId: source.meta.projectId });
    if (made.refused.length) this.host.notice(entry, notCopied(made.refused));
    if (made.fetchWarning) this.host.notice(entry, made.fetchWarning);
    const environment = await (await import('../final-projects/environments.ts')).readEnvironment(source.project);
    if (environment?.setup.trim()) this.host.runSetup(entry, environment.setup);
    return entry;
  }

  private acpFor(agent: Agent): { bin: string; args: string[] } | null {
    if (agent === 'claude' || agent === 'codex') return null;
    const info = this.host.settings.infos.find(item => item.id === agent);
    return info?.command ? { bin: info.command, args: [...info.args] } : null;
  }

  private async forkUnarchived(agent: Agent, session: string, from: string, to: string, anchor: string | undefined, provider: string | null): Promise<string | null> {
    const acp = this.acpFor(agent);
    try {
      return await this.host.reader.read('forkNative', agent, session, from, to, anchor, provider, acp);
    } catch (error) {
      if (agent !== 'codex' || classifyError((error as Error).message) !== 'session-archived') throw error;
      await this.host.reader.read('archiveSession', 'codex', session, false);
      return this.host.reader.read('forkNative', 'codex', session, from, to, anchor, provider);
    }
  }

  private forkedOf(source: ChatEntry): Partial<Meta> {
    return {
      title: { text: this.host.title(source).slice(0, 200), by: 'owner' },
      forkedFrom: { chat: source.id, title: this.host.title(source), forked: Boolean(source.meta.forkedFrom) },
      ...(source.meta.projectId !== undefined ? { projectId: source.meta.projectId } : {}),
    };
  }

  private copyRecordsToFork(entry: ChatEntry, records: LogRecord[], all: LogRecord[], afterSeq: number): void {
    copyForkRecords(entry, records, all, afterSeq, (target, body) => this.host.append(target, body));
  }

  async forkChat(chatId: string, input: BranchChatInput): Promise<ChatSummary> {
    if (input.agent !== undefined && (typeof input.agent !== 'string' || !this.host.settings.known(input.agent))) throw invalid('Choose an agent Poly knows.');
    const into = input.agent;
    if (into !== undefined) {
      const source = this.host.entry(chatId);
      const all = this.host.wholeRecords(source);
      const d = derive(all);
      const done = d.turns.filter(t => t.end?.status === 'completed');
      const point = input.turn ? done.find(t => t.rec.turn === input.turn) : done.at(-1);
      if (!point) throw invalid('Choose a completed reply to fork from.');
      if (into !== point.rec.agent) {
        return this.host.writeIn(chatId, async () => {
          const end = point.end as Of<'turn-end'>;
          const records = shown(all.filter(r => r.seq <= end.seq), d.withdrawn);
          const entry = await this.branchDestination(source, input.worktree === true);
          this.copyHistoryAttachments(source, entry, records);
          this.copyRecordsToFork(entry, records, all, end.seq);
          this.host.append(entry, { type: 'selection', ...this.host.pick(derive(records), { agent: into }) });
          this.host.setMeta(entry, this.forkedOf(source));
          return this.host.summary(entry);
        });
      }
    }
    return this.host.writeIn(chatId, async () => {
      const source = this.host.entry(chatId);
      const points = this.branchPoints(chatId).filter(p => p.native);
      const point = input.turn ? points.find(p => p.turn === input.turn) : points.at(-1);
      if (!point) throw invalid('Choose a completed native reply with a recorded fork point.');
      const all = this.host.wholeRecords(source);
      const end = all.find(r => r.type === 'turn-end' && r.turn === point.turn) as Of<'turn-end'>;
      const records = shown(all.filter(r => r.seq <= end.seq), withdrawnOf(all));
      const d = derive(records);
      const session = d.agents[point.agent]?.session;
      if (!session) throw invalid('That reply has no native session to fork.');
      const worktree = input.worktree === true;
      const early = worktree ? await this.branchDestination(source, true) : null;
      let forked: string | null;
      try {
        forked = await this.forkUnarchived(point.agent, session, this.host.cwd(source), early ? this.host.cwd(early) : this.host.cwd(source), end.anchor ?? undefined,
          point.agent === 'codex' ? threadProvider(d.lastTurn.codex) : null);
      } catch (error) {
        if (early) await this.host.discardChat(early.id);
        throw new PolyError('unavailable', `Fork failed: ${(error as Error).message}. No source session was changed.`);
      }
      const entry = early ?? await this.branchDestination(source, false);
      try {
        this.copyHistoryAttachments(source, entry, records);
        this.copyRecordsToFork(entry, records, all, end.seq);
        // Native fork succeeded (Claude, Codex, or ACP `session/fork`); when an ACP agent does not advertise
        // `sessionCapabilities.fork`, `forked` is null so the first turn opens a new session with the switch note.
        if (forked) {
          this.host.append(entry, { type: 'session', turn: point.turn, agent: point.agent, id: forked, ...(d.own[point.agent] ? { own: d.own[point.agent] } : {}) });
        }
        this.host.append(entry, { type: 'selection', ...this.host.pick(d, { agent: point.agent }) });
        this.host.setMeta(entry, this.forkedOf(source));
        return this.host.summary(entry);
      } catch (error) {
        await this.host.discardChat(entry.id);
        const words = (error as Error).message;
        if (classifyError(words) === 'session-archived') throw new PolyError('unavailable', `This chat's Codex thread is archived in Codex. Unarchive it in the chat ("Unarchive and resume"), then fork again. Codex said: ${words}`);
        throw new PolyError('unavailable', `Fork failed: ${words}. No source session was changed.`);
      }
    });
  }
}
