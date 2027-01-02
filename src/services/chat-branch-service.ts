// Forking, side conversations, conflict forking, fresh-context continuation, and imported turn writing.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  PolyError, type Agent, type BranchChatInput, type BranchPoint, type ChatSummary, type ForkedChat, type LogRecord,
  type RecordBody, type Selection, type SideChat, type Worktree,
} from '../contract.ts';
import { drawnOrder } from '../brief.ts';
import { classifyError } from '../providers.ts';
import { onDisk, parseLine, scanLogAsync, typeOf, written } from '../log.ts';
import { sanitizeStepLine, sanitizeStepOutput, streamFilteredLog } from '../final-conversation/step-sanitize.ts';
import { createWorktree } from '../worktree.ts';
import { readEnvironment } from '../final-projects/environments.ts';
import {
  IMAGE_NAME, invalid, ofSession, type ChatEntry, type Meta, type Of, type Proc, type Run,
} from './engine-types.ts';
import { agentRecordFilter, asRead, carried, checkouts, derive, refuses, shown, stateOf, untold, type Derived, type TurnInfo } from './log-derive.ts';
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
  connectionOf: (entry: ChatEntry) => string | null;
  /** Whether a project is in the sidebar; null, no project, always is. */
  hasProject: (id: string | null) => boolean;
  title: (entry: ChatEntry) => string;
  summary: (entry: ChatEntry) => ChatSummary;
  load: (entry: ChatEntry) => Promise<LogRecord[]>;
  facts: (entry: ChatEntry) => Promise<LogRecord[]>;
  selectedAgent: (entry: ChatEntry) => Promise<Agent | null>;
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

/** Whether a record is the refusal, by the person's hook, of a message a fork keeps: it may come after the point forked at. */
const refusesOf = (kept: Set<LogRecord>, record: LogRecord): boolean => record.type === 'message' && refuses(record) && (typeof record.hook?.message !== 'string'
  || record.hook.message === 'prompt' || [...kept].some(item => item.type === 'message' && item.id === record.hook!.message));

const FORK_FLUSH_BYTES = 256 * 1024;

interface ForkCopyState {
  seqMap: Map<number, number>;
  turns: Set<string>;
  copiedPins: Set<string>;
}

function appendForkRecord(
  entry: ChatEntry,
  record: LogRecord,
  state: ForkCopyState,
  append: (entry: ChatEntry, body: RecordBody) => void,
  now: Map<string, string>,
  drop: ReadonlySet<string>,
): boolean {
  if (SKIP_FORK_RECORD_TYPES.has(record.type)) return false;
  const { seq: oldSeq, at: _at, ...body } = record;
  const appendOne = (nextBody: RecordBody) => {
    const nextSeq = entry.lastSeq + 1;
    append(entry, nextBody);
    state.seqMap.set(oldSeq, nextSeq);
  };
  if (body.type === 'turn') state.turns.add(body.turn);
  if (body.type === 'step') body.output = sanitizeStepOutput(body.output);
  if (body.type === 'turn-trees') {
    body.trees = drop.has(body.trees[0]?.folder ?? '')
      ? []
      : body.trees.filter(one => !drop.has(one.folder)).map(one => ({ ...one, folder: now.get(one.folder) ?? one.folder }));
  }
  if (body.type === 'brief-pin') {
    const mapped = body.parent ? undefined : state.seqMap.get(body.recordSeq);
    if (!mapped) return false;
    appendOne({ ...body, recordSeq: mapped });
    state.copiedPins.add(body.id);
    return true;
  }
  if (body.type === 'brief-unpin') {
    if (!state.copiedPins.has(body.id)) return false;
    appendOne(body);
    state.copiedPins.delete(body.id);
    return true;
  }
  appendOne(body);
  return true;
}

function appendForkTail(
  entry: ChatEntry,
  all: LogRecord[],
  afterSeq: number,
  state: ForkCopyState,
  append: (entry: ChatEntry, body: RecordBody) => void,
  now: Map<string, string>,
  drop: ReadonlySet<string>,
): void {
  const inDrop = (file: string) => [...drop].some(folder => file === folder || file.startsWith(`${folder}${path.sep}`));
  const appendOne = (oldSeq: number, body: RecordBody) => {
    const nextSeq = entry.lastSeq + 1;
    append(entry, body);
    state.seqMap.set(oldSeq, nextSeq);
  };
  for (const record of all) {
    // What a copied turn changed, logged once it had ended.
    if (record.type === 'meta' && record.turnFiles && state.turns.has(record.turnFiles.turn)) {
      const { files, trees, ...rest } = record.turnFiles;
      const keptFiles = drop.size ? files.filter(file => !inDrop(file.path) && !(file.to && inDrop(file.to))) : files;
      const keptTrees = trees ? trees.filter(tree => !drop.has(tree.folder)).map(tree => ({ ...tree, folder: now.get(tree.folder) ?? tree.folder })) : undefined;
      if (keptFiles.length || keptTrees?.length) {
        append(entry, { type: 'meta', turnFiles: { ...rest, files: keptFiles.map(file => ({ ...file, path: carried(file.path, now), ...(file.to ? { to: carried(file.to, now) } : {}) })),
          ...(keptTrees ? { trees: keptTrees } : {}) } });
      }
    }
    if (record.seq <= afterSeq) continue;
    if (record.type === 'brief-pin') {
      const mapped = record.parent ? undefined : state.seqMap.get(record.recordSeq);
      if (!mapped) continue;
      const { seq: oldSeq, at: _at, ...body } = record;
      appendOne(oldSeq, { ...body, recordSeq: mapped });
      state.copiedPins.add(body.id);
    } else if (record.type === 'brief-unpin' && state.copiedPins.has(record.id)) {
      const { seq: oldSeq, at: _at, ...body } = record;
      appendOne(oldSeq, body);
      state.copiedPins.delete(body.id);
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

  async sidesOf(entry: ChatEntry): Promise<SideChat[]> {
    const sides = this.sidesEntries(entry.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const status = { working: 'running', stuck: 'running', 'needs-you': 'waiting', failed: 'idle', idle: 'idle' } as const;
    return Promise.all(sides.map(async side => {
      const { state, since } = this.host.summary(side);
      return {
        id: side.id,
        agent: side.run?.agent ?? await this.host.selectedAgent(side) ?? side.agent ?? null,
        title: this.host.title(side),
        status: state === 'failed' && since ? 'running' : status[state],
        at: side.updatedAt,
      };
    }));
  }

  sideForkedFrom(records: readonly LogRecord[]): boolean {
    const imported = new Set(records.flatMap(record => (record.type === 'turn' && record.cause === 'import' ? [record.turn] : [])));
    return records.some(record => record.type === 'session' && !imported.has(record.turn));
  }

  async sideForked(entry: ChatEntry): Promise<boolean> {
    return this.sideForkedFrom(await this.host.facts(entry));
  }

  private async closeSideConversation(chatId: string): Promise<void> {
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
    const origin = entry.meta.sideOwnHistory ? undefined : (entry.meta.promotedFrom ?? parentId);
    // Leave `title` unset when empty so the first prompt sent in the promoted chat (or CLI auto-title) names it naturally.
    const patch: Partial<Meta> = {
      sideParent: undefined,
      sideNumber: undefined,
      ...(origin ? { promotedFrom: origin } : {}),
      ...(entry.meta.ownProject ? {
        projectId: [entry.meta.ownProject.id, entry.meta.projectId, parent?.meta.projectId].find(id => id !== undefined && this.host.hasProject(id)) ?? null,
        ownProject: null,
      } : entry.meta.projectId === undefined && parent?.meta.projectId !== undefined ? { projectId: parent.meta.projectId } : {}),
      ...(!entry.meta.forkedFrom && origin ? {
        forkedFrom: {
          chat: origin,
          title: (origin === parentId ? parent : this.host.entries.get(origin)) ? this.host.title((origin === parentId ? parent : this.host.entries.get(origin))!) : 'Main chat',
          forked: Boolean((origin === parentId ? parent : this.host.entries.get(origin))?.meta.forkedFrom),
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

  /**
   * Attaches a standalone main chat (or reassigns an existing side chat) as a side chat of another main chat on the
   * same machine without stopping running turns or splicing the new parent's history into a standalone chat's log. It is
   * listed in the parent's project; its agent keeps its own project's folders (`ownProject`).
   */
  async attachSideChat(chatId: string, parentId: string): Promise<ChatSummary> {
    const entry = this.host.entry(chatId);
    const parent = this.host.entries.get(parentId);
    if (!parent) throw invalid('Choose an existing main chat.');
    if (entry.id === parent.id) throw invalid('A chat cannot be its own side chat.');
    if (ofSession(entry) || entry.meta.subagent) throw invalid('Only a regular chat can become a side chat.');
    if (parent.meta.sideParent || ofSession(parent) || parent.meta.subagent) throw invalid('Choose a main chat as the parent.');
    if (entry.meta.archived || parent.meta.archived) throw invalid('Unarchive both chats before attaching a side chat.');
    if (this.host.connectionOf(entry) !== this.host.connectionOf(parent)) throw invalid('Both chats must be on the same machine.');
    if (this.sidesEntries(entry.id).length > 0) throw invalid('Move or delete this chat’s side chats first.');
    if (entry.meta.sideParent === parent.id) return this.host.summary(entry);
    const previousParent = entry.meta.sideParent ? this.host.entries.get(entry.meta.sideParent) : undefined;
    const resolvedCwd = this.host.cwd(entry);
    const parentCwd = this.host.cwd(parent);
    const ownFolder = entry.worktree?.path ?? entry.project;
    const lockFollowed = entry.meta.followed === undefined && (resolvedCwd !== ownFolder || resolvedCwd !== parentCwd)
      ? { followed: { folder: resolvedCwd } }
      : {};
    const origin = entry.meta.sideOwnHistory ? undefined : (entry.meta.promotedFrom ?? entry.meta.sideParent);
    const sameOrigin = origin === parent.id;
    const projectIdOf = (of: ChatEntry) => (of.meta.projectId !== undefined ? of.meta.projectId : this.host.summary(of).project);
    const [parentProjectId, own] = [projectIdOf(parent), entry.meta.ownProject ? entry.meta.ownProject.id : projectIdOf(entry)];
    const patch: Partial<Meta> = {
      sideParent: parent.id,
      sideNumber: this.nextSide(parent),
      projectId: parentProjectId,
      ownProject: own === parentProjectId ? null : { id: own },
      promotedFrom: origin && !sameOrigin ? origin : undefined,
      ...(origin ? {} : { sideOwnHistory: true, sideSeq: undefined }),
      ...lockFollowed,
    };
    this.host.setMeta(entry, patch);
    this.host.touched(entry);
    this.host.touched(parent);
    if (previousParent) this.host.touched(previousParent);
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
    // Written at once (`appendMany`): a long session has hundreds of thousands.
    const bodies: RecordBody[] = [];
    if (!Array.isArray(records)) {
      for (const message of read.messages) bodies.push({ type: 'message', id: randomUUID(), turn, role: message.role, agent, text: message.text });
    } else {
      for (const record of records) {
        if (record.type === 'message') bodies.push({ type: 'message', id: randomUUID(), turn, role: record.role, agent, text: record.text });
        else if (record.type === 'step') {
          bodies.push({
            type: 'step', id: randomUUID(), turn, agent, kind: record.kind, title: record.title, input: record.input, output: sanitizeStepOutput(record.output),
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
    const d = derive(await this.host.load(source));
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
    const all = await this.host.facts(source);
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
    const records = await this.host.load(entry);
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
      const all = await this.host.load(source);
      const withdrawn = untold(derive(all));
      const records = shown(all, withdrawn);
      if (!records.some(r => r.type === 'message' && r.role === 'user')) throw invalid('There is no conversation to continue.');
      const filter = agentRecordFilter(source, all, withdrawn);
      const entry = await this.branchDestination(source, input.worktree === true);
      try {
        const directory = this.host.attachments(entry);
        const context = path.join(directory, 'prior-conversation.jsonl');
        await onDisk(() => fs.promises.mkdir(directory, { recursive: true, mode: 0o700 }));
        await this.copyHistoryAttachments(source, entry, records);
        let index = 0;
        await streamFilteredLog(source.file, context, line => {
          if (index >= all.length) return 'stop';
          const record = all[index++];
          const kept = filter(record);
          if (!kept) return null;
          return kept === record ? sanitizeStepLine(line) : Buffer.from(JSON.stringify(kept));
        }, { flag: 'wx', mode: 0o600 });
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

  private async copyImages(source: ChatEntry, target: ChatEntry, images: string[]): Promise<void> {
    const folder = this.host.attachments(target);
    for (const image of new Set(images)) {
      if (!IMAGE_NAME.test(image)) throw invalid('Invalid image in the source chat.');
      await onDisk(async () => {
        await fs.promises.mkdir(folder, { recursive: true, mode: 0o700 });
        await fs.promises.copyFile(path.join(this.host.attachments(source), image), path.join(folder, image));
      });
    }
  }

  private async copyHistoryAttachments(source: ChatEntry, target: ChatEntry, records: LogRecord[]): Promise<void> {
    const messages = records.filter((r): r is Of<'message'> => r.type === 'message');
    await this.copyImages(source, target, messages.flatMap(r => r.images ?? []));
    const folder = this.host.attachments(target);
    for (const file of new Set(messages.flatMap(r => r.audio ?? []))) {
      const audio = this.host.audio(source.id, file);
      await onDisk(async () => {
        await fs.promises.mkdir(folder, { recursive: true, mode: 0o700 });
        await fs.promises.writeFile(path.join(folder, file), audio.data, { mode: 0o600 });
      });
    }
  }

  /** The session the turn's own agent CLI can fork there, and the point in it (none: its end); null where it cannot. */
  private forkable(all: LogRecord[], d: Derived, turn: TurnInfo): { session: string; anchor?: string } | null {
    if (turn.end?.status !== 'completed' || turn.rewound) return null;
    const { agent } = turn.rec, { seq, anchor } = turn.end;
    // A fork's copied turns keep their source's points, which the fork's own session, recorded after them, does not have.
    const then = stateOf(derive(shown(all.filter(r => r.seq <= seq), d.withdrawn)), agent).session;
    if (then && anchor && (agent === 'claude' || agent === 'codex' || agent === 'antigravity')) return { session: then, anchor };
    // A session that still holds a turn the chat withdrew (`Derived.rewind`) is not the chat's to its end.
    const now = turn === d.turns.at(-1) && !d.rewind[agent] ? stateOf(d, agent).session : null;
    return now ? { session: now } : null;
  }

  async branchPoints(chatId: string): Promise<BranchPoint[]> {
    const all = await this.host.load(this.host.entry(chatId));
    const words = new Map<string, string>();
    for (const r of all) {
      if (r.type === 'message' && r.role === 'user' && r.turn && !words.has(r.turn)) words.set(r.turn, r.from?.text ?? r.text);
    }
    return derive(all).turns.filter(t => t.end?.status === 'completed').map(t => ({
      turn: t.rec.turn, agent: t.rec.agent, at: t.rec.at, text: asRead((words.get(t.rec.turn) ?? t.rec.words ?? '').trim()).slice(0, 300),
    }));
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
    if (made.fetchWarning) this.host.notice(entry, made.fetchWarning);
    const environment = readEnvironment(source.project);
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

  private async copyRecordsToFork(source: ChatEntry, entry: ChatEntry, records: LogRecord[], all: LogRecord[], afterSeq: number): Promise<void> {
    // The folders the source's turns ran in, each by the fork's own in its place: a rewind of the fork never reaches the
    // folder the source works in where the fork has a worktree of its own, nor any followed worktree the fork does not inherit.
    const now = checkouts(all);
    const own = (chat: ChatEntry) => chat.worktree?.path ?? chat.project;
    const sourceOwn = own(source);
    const entryOwn = own(entry);
    const sourceCwd = this.host.cwd(source);
    const followed = new Set<string>();
    for (const record of all) {
      if (record.type === 'turn-trees') for (const { folder } of record.trees) if (!now.has(folder)) now.set(folder, folder);
      if (record.type === 'meta' && record.followed?.folder) followed.add(record.followed.folder);
    }
    if (source.meta.followed?.folder) followed.add(source.meta.followed.folder);
    const drop = new Set<string>();
    if (entryOwn !== sourceOwn) {
      // A worktree fork branched from `sourceCwd` (even if that was a followed worktree): remap `sourceCwd` to `entryOwn`,
      // and drop any other historical followed worktree so the fork never rewinds it.
      now.set(sourceCwd, sourceOwn);
      for (const folder of followed) if (folder !== sourceCwd && folder !== sourceOwn) drop.add(folder);
    } else {
      // A non-worktree fork stays in `sourceOwn` and does not inherit `followed`: drop every followed worktree so the fork
      // neither rewinds the source's live worktree nor applies its branch snapshots to `sourceOwn`.
      if (sourceCwd !== entryOwn) drop.add(sourceCwd);
      for (const folder of followed) if (folder !== entryOwn) drop.add(folder);
    }
    for (const [folder, at] of now) if (at === sourceOwn) now.set(folder, entryOwn);
    const state: ForkCopyState = { seqMap: new Map(), turns: new Set(), copiedPins: new Set() };
    const append = (target: ChatEntry, body: RecordBody) => this.host.append(target, body);
    const keptSeqs = new Set(records.map(record => record.seq));
    const maxSeq = records.at(-1)?.seq ?? 0;
    if (keptSeqs.size > 0) {
      let lineNo = 0;
      let buffered = 0;
      await scanLogAsync(source.file, async line => {
        const seq = ++lineNo;
        if (seq > maxSeq) return false;
        if (!keptSeqs.has(seq)) return true;
        const kind = typeOf(line);
        if (kind && SKIP_FORK_RECORD_TYPES.has(kind as LogRecord['type'])) return true;
        const before = entry.size;
        if (appendForkRecord(entry, parseLine(source.file, line, seq), state, append, now, drop)) {
          buffered += Math.max(0, entry.size - before);
          if (buffered >= FORK_FLUSH_BYTES) {
            buffered = 0;
            const err = await written(entry.file);
            if (err) throw err;
          }
        }
        return true;
      });
    }
    appendForkTail(entry, all, afterSeq, state, append, now, drop);
    const err = await written(entry.file);
    if (err) throw err;
  }

  /**
   * A new chat with this one's conversation up to a turn (`turn`) or a message (`message`: a reply with it, the user's own
   * before it, given back for the new chat's box with its images copied there). At a turn's end, on its own agent, where
   * that agent's CLI can fork the session there, a fork of that session; else the records are copied, and the first send
   * opens a new session with the switch note.
   */
  async forkChat(chatId: string, input: BranchChatInput): Promise<ForkedChat> {
    if (input.agent !== undefined && (typeof input.agent !== 'string' || !this.host.settings.known(input.agent))) throw invalid('Choose an agent Poly knows.');
    // The last turn's files are in its log first: the fork takes them too.
    await this.host.entry(chatId).listing;
    return this.host.writeIn(chatId, async () => {
      const source = this.host.entry(chatId);
      const all = await this.host.load(source);
      const d = derive(all);
      // The turn the fork ends with (none: it starts empty), and, where it ends inside that turn, the records kept of it.
      let point = input.turn ? d.turns.find(t => t.rec.turn === input.turn && t.end) : d.turns.findLast(t => t.end?.status === 'completed');
      let part: Set<LogRecord> | null = null;
      let last = Infinity;
      let prompt: ForkedChat['prompt'];
      if (input.message) {
        const message = all.find((r): r is Of<'message'> => r.type === 'message' && r.id === input.message);
        // A Continue's own words, drawn as a message (`public/conversation.js` `turnsOf`), are on its turn.
        const at = d.turns.findIndex(t => (message ? t.rec.turn === message.turn : `continue-${t.rec.turn}` === input.message));
        const turn = d.turns[at];
        if (!turn) throw invalid('Choose a message of this chat.');
        // The turn's messages and steps, as the page draws them; a sub-agent's steps, logged late, are no part of the order.
        const drawn = drawnOrder(all.filter(r => 'turn' in r && r.turn === turn.rec.turn && !(r.type === 'step' && r.sub)));
        const told = drawn.filter(r => r.type === 'step' || (r.type === 'message' && (r.role === 'user' || r.role === 'assistant')));
        const own = !message || message.role === 'user';
        if (own) prompt = message ? { text: message.from?.text ?? message.text, images: message.images ?? [], imageNames: message.imageNames ?? [] } : { text: turn.rec.words ?? '', images: [], imageNames: [] };
        if (own && (!message || told[0] === message)) point = d.turns.slice(0, at).findLast(t => t.end);
        else {
          point = turn;
          if (own || told.at(-1) !== message || !turn.end) {
            part = new Set(drawn.slice(0, drawn.indexOf(message as LogRecord) + (own ? 0 : 1)));
            last = (message as Of<'message'>).seq;
          }
        }
      } else if (!point) throw invalid('Choose a finished reply to fork from.');
      if (point && !part) last = (point.end as Of<'turn-end'>).seq;
      const id = point?.rec.turn;
      const records = shown(all.filter(r => (part && 'turn' in r && r.turn === id ? part.has(r) || refusesOf(part, r) : point !== undefined && r.seq <= last)), d.withdrawn);
      const agent = input.agent ?? point?.rec.agent ?? d.selection?.agent;
      const from = point && !part && agent === point.rec.agent ? this.forkable(all, d, point) : null;
      const entry = (from && point ? await this.forkSession(source, all, records, last, point, from, input.worktree === true) : null)
        ?? await this.forkCopy(source, all, records, last, agent, input.worktree === true, part ? id : undefined);
      if (!prompt) return this.host.summary(entry);
      try { await this.copyImages(source, entry, prompt.images); } catch (error) { await this.host.discardChat(entry.id); throw error; }
      return { ...this.host.summary(entry), prompt };
    });
  }

  /** A fork without a session: `records` on `agent`; `open`, the turn they cut short, ended there. */
  private async forkCopy(source: ChatEntry, all: LogRecord[], records: LogRecord[], last: number, agent: Agent | undefined, worktree: boolean, open?: string): Promise<ChatEntry> {
    const entry = await this.branchDestination(source, worktree);
    try {
      await this.copyHistoryAttachments(source, entry, records);
      await this.copyRecordsToFork(source, entry, records, all, last);
      if (open) this.host.append(entry, { type: 'turn-end', turn: open, status: 'completed', error: null, usage: null, totals: null, context: null, cache: null, effectiveModel: null, effectiveEffort: null });
      this.host.append(entry, { type: 'selection', ...this.host.pick(derive(records), { agent }) });
      // Forked before the chat's first message, it is a new chat with that message in its box.
      if (records.some(r => r.type === 'turn')) this.host.setMeta(entry, this.forkedOf(source));
      return entry;
    } catch (error) {
      await this.host.discardChat(entry.id);
      throw error;
    }
  }

  /** A fork of the turn's session by its CLI; null where the CLI no longer has that session. */
  private async forkSession(source: ChatEntry, all: LogRecord[], records: LogRecord[], last: number, turn: TurnInfo, from: { session: string; anchor?: string }, worktree: boolean): Promise<ChatEntry | null> {
    const { turn: id, agent } = turn.rec;
    const d = derive(records);
    const early = worktree ? await this.branchDestination(source, true) : null;
    let forked: string | null;
    try {
      forked = await this.forkUnarchived(agent, from.session, this.host.cwd(source), early ? this.host.cwd(early) : this.host.cwd(source), from.anchor,
        agent === 'codex' ? threadProvider(d.lastTurn.codex) : null);
    } catch (error) {
      if (early) await this.host.discardChat(early.id);
      if (classifyError((error as Error).message) === 'session-gone') return null;
      throw new PolyError('unavailable', `Fork failed: ${(error as Error).message}. No source session was changed.`);
    }
    const entry = early ?? await this.branchDestination(source, false);
    try {
      await this.copyHistoryAttachments(source, entry, records);
      await this.copyRecordsToFork(source, entry, records, all, last);
      // Native fork succeeded (Claude, Codex, or ACP `session/fork`); when an ACP agent does not advertise
      // `sessionCapabilities.fork`, `forked` is null so the first turn opens a new session with the switch note.
      if (forked) {
        this.host.append(entry, { type: 'session', turn: id, agent, id: forked, ...(d.own[agent] ? { own: d.own[agent] } : {}) });
      }
      this.host.append(entry, { type: 'selection', ...this.host.pick(d, { agent }) });
      this.host.setMeta(entry, this.forkedOf(source));
      return entry;
    } catch (error) {
      await this.host.discardChat(entry.id);
      const words = (error as Error).message;
      if (classifyError(words) === 'session-archived') throw new PolyError('unavailable', `This chat's Codex thread is archived in Codex. Unarchive it in the chat ("Unarchive and resume"), then fork again. Codex said: ${words}`);
      throw new PolyError('unavailable', `Fork failed: ${words}. No source session was changed.`);
    }
  }
}
