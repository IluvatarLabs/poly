// Sub-agent tracking, messaging, transcript reading, and Claude standalone sub-agent session service for `PolyEngine`.
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  antigravitySubagentInfo,
  messageAntigravitySubagent,
  readAntigravitySubagent,
  type OfflineSubagentHandle,
} from '../acp.ts';
import { readAcpSession } from '../acp-sessions.ts';
import { readClaudeSubagent } from '../claude.ts';
import { readCodexSubagent } from '../codex.ts';
import {
  PolyError,
  type Agent,
  type AgentInfo,
  type BackgroundTask,
  type ChatSummary,
  type LogRecord,
  type PendingRequest,
  type RecordBody,
  type Selection,
  type SubagentRecord,
} from '../contract.ts';
import { Turn } from '../turn.ts';
import type { ApprovalAnswer, ApprovalAsk, TaskInfo } from '../worker-types.ts';
import type { ChatIndex } from './chat-index.ts';
import {
  invalid,
  isDirectory,
  subagentSide,
  type ChatEntry,
  type Meta,
  type Of,
  type Proc,
} from './engine-types.ts';
import { derive, keptRecord, providerOf, stateOf } from './log-derive.ts';
import type { ReaderPool } from './reader-pool.ts';

/** Synthetic toolCallId prefixes that are never real persisted OpenCode/Kilo session ids. */
const SYNTHETIC_TOOL_CALL_ID = /^(?:call_|toolu_|tooluse_|tool_|fc_|tc_|function_call_|chatcmpl-)/i;
const isRealOcSubagentId = (id: string): boolean =>
  Boolean(id) && id.length <= 200 && !/\s/.test(id) && !SYNTHETIC_TOOL_CALL_ID.test(id);

export interface OfflineSubagentRecord {
  chatId: string;
  subId: string;
  title: string;
  cwd: string;
  startedAt: string;
  handle: OfflineSubagentHandle;
}

export interface OfflineAskHolder {
  turn: Turn;
  replies: Map<string, (answer: ApprovalAnswer) => void>;
}

export interface SubagentServiceHost {
  entries: Map<string, ChatEntry>;
  procs: Set<Proc>;
  readerPool: ReaderPool;
  readTimeoutMs: number;
  isClosed: () => boolean;
  holds: (entry: ChatEntry) => boolean;
  entry: (chatId: string) => ChatEntry;
  cwd: (entry: ChatEntry) => string;
  attachments: (entry: ChatEntry) => string;
  imageFile: (entry: ChatEntry, file: unknown) => string;
  facts: (entry: ChatEntry) => Promise<LogRecord[]>;
  chatIndex: (entry: ChatEntry) => Promise<ChatIndex>;
  tasks: (entry: ChatEntry) => BackgroundTask[];
  infos: () => AgentInfo[];
  program: (agent: Agent) => string | null;
  name: (agent: Agent) => string;
  summary: (entry: ChatEntry) => ChatSummary;
  newChat: (project: string, worktree: ChatEntry['worktree']) => ChatEntry;
  setMeta: (entry: ChatEntry, patch: Partial<Meta>) => void;
  append: (entry: ChatEntry, record: RecordBody) => void;
  touched: (entry: ChatEntry, live?: boolean) => void;
  writeIn: <T>(chatId: string, fn: () => Promise<T>) => Promise<T>;
  control: (chatId: string, op: 'message-subagent' | 'subagent', options: Record<string, unknown>, agent?: Agent) => Promise<unknown>;
  pending: (agent: Agent, kind: 'approval', ask: ApprovalAsk, id: string) => PendingRequest;
  syncChildWaiting: (entry: ChatEntry) => void;
  clearKilledForUserTurn: () => Promise<void>;
  formatResumeCommand: (agent: Agent, sessionId: string, cwd: string | null) => string;
  writeImported: (entry: ChatEntry, turn: string, agent: Agent, imported: { messages: []; records: SubagentRecord[] }) => void;
}

export class SubagentService {
  private readonly host: SubagentServiceHost;
  private readonly offlineSubs = new Map<string, OfflineSubagentRecord>();
  private readonly offlineSubLocks = new Map<string, Promise<void>>();
  private readonly offlineAsks = new Map<string, OfflineAskHolder>();
  private readonly bringing = new Map<string, Promise<void>>();

  constructor(host: SubagentServiceHost) {
    this.host = host;
  }

  hasOfflineWork(chatId: string): boolean {
    return [...this.offlineSubs.values()].some(item => item.chatId === chatId);
  }

  async stopOfflineWork(chatId: string): Promise<void> {
    const offline = [...this.offlineSubs.values()].filter(item => item.chatId === chatId);
    for (const item of offline) item.handle.close();
    await Promise.all(offline.map(item => item.handle.done));
  }

  offlineCount(chatId: string, liveWork: BackgroundTask[]): number {
    return [...this.offlineSubs.values()].filter(item => item.chatId === chatId && !liveWork.some(task => task.id === item.subId)).length;
  }

  openCodexSubagents(entry: ChatEntry): Map<string, TaskInfo> {
    const open = new Map<string, TaskInfo>();
    for (const proc of this.host.procs) {
      if (proc.chat !== entry.id || proc.agent !== 'codex' || proc.exiting) continue;
      for (const task of proc.tasks) {
        if (task.kind === 'agent' && task.canMessage === true) open.set(task.id, task);
      }
    }
    return open;
  }

  offlineTasks(chatId: string, liveIds: ReadonlySet<string>): BackgroundTask[] {
    const waitingSubs = new Set(
      (this.offlineAsks.get(chatId)?.turn.live.requests ?? [])
        .map(request => request.sub?.id)
        .filter((id): id is string => Boolean(id)),
    );
    const out: BackgroundTask[] = [];
    for (const item of this.offlineSubs.values()) {
      if (item.chatId !== chatId || liveIds.has(item.subId)) continue;
      out.push({
        id: item.subId,
        kind: 'agent',
        agent: 'antigravity',
        title: item.title,
        cwd: item.cwd,
        sub: null,
        state: waitingSubs.has(item.subId) ? 'waiting' : 'running',
        stoppable: true,
        output: false,
        startedAt: item.startedAt,
        endedAt: null,
        canMessage: true,
      });
    }
    return out;
  }

  offlineRequests(chatId: string): PendingRequest[] {
    return this.offlineAsks.get(chatId)?.turn.live.requests ?? [];
  }

  offlineHolder(chatId: string): OfflineAskHolder | undefined {
    return this.offlineAsks.get(chatId);
  }

  clearOfflineReply(chatId: string, requestId: string): void {
    const offline = this.offlineAsks.get(chatId);
    if (!offline) return;
    offline.replies.delete(requestId);
    if (!offline.turn.live.requests.length) this.offlineAsks.delete(chatId);
  }

  stopOfflineTask(entry: ChatEntry, taskId: string): boolean {
    const offline = this.offlineSubs.get(`${entry.id}\0${taskId}`);
    if (!offline) return false;
    offline.handle.stop();
    this.host.touched(entry);
    return true;
  }

  stopMatchingOfflineTasks(entry: ChatEntry, options: { sub?: string; agents?: boolean; via?: Agent }): boolean {
    let stopped = false;
    for (const item of this.offlineSubs.values()) {
      if (item.chatId !== entry.id) continue;
      const matches = typeof options.sub === 'string'
        ? options.sub === item.subId
        : options.agents === true && (!options.via || options.via === 'antigravity');
      if (!matches) continue;
      item.handle.stop();
      stopped = true;
    }
    if (stopped) this.host.touched(entry);
    return stopped;
  }

  closeAll(): Promise<void>[] {
    const offline = [...this.offlineSubs.values()];
    for (const sub of offline) sub.handle.close();
    return offline.map(sub => sub.handle.done);
  }

  private offlineAsk(entry: ChatEntry, request: ApprovalAsk, asked: Set<string>): Promise<ApprovalAnswer> {
    let held = this.offlineAsks.get(entry.id);
    if (!held) {
      const turn = new Turn({
        id: entry.lastTurn ?? randomUUID(), agent: 'antigravity', name: this.host.name('antigravity'),
        project: this.host.cwd(entry), baseline: null,
        subs: entry.subs, subSteps: entry.subSteps, ended: entry.ended,
        append: record => { this.host.append(entry, record); },
        moved: () => this.host.touched(entry, true),
      });
      this.offlineAsks.set(entry.id, held = { turn, replies: new Map() });
    }
    const id = randomUUID();
    asked.add(id);
    return new Promise(resolve => {
      held.replies.set(id, resolve);
      held.turn.live.requests.push(this.host.pending('antigravity', 'approval', request, id));
      this.host.touched(entry);
      this.host.syncChildWaiting(entry);
    });
  }

  private dropOfflineAsks(entry: ChatEntry, asked: Set<string>): void {
    const held = this.offlineAsks.get(entry.id);
    if (!held) return;
    held.turn.live.requests = held.turn.live.requests.filter(request => !asked.has(request.id));
    for (const id of asked) held.replies.delete(id);
    if (!held.turn.live.requests.length) this.offlineAsks.delete(entry.id);
    this.host.syncChildWaiting(entry);
  }

  /**
   * A user's message to a sub-agent, through its CLI's own means: Codex's sub-agent thread, Antigravity's live/offline
   * sub-agent conversation or OpenCode's running sub-agent.
   */
  async messageSubagent(chatId: string, subId: string, text: string, images: string[] = []): Promise<void> {
    const words = typeof text === 'string' ? text : '';
    const files = Array.isArray(images) ? images : [];
    if (!words.trim() && !files.length) throw invalid('Write a message.');
    if (subId.startsWith('cli:')) throw invalid('This cross-harness sub-agent takes no follow-up messages.');
    await this.host.clearKilledForUserTurn();
    const entry = this.host.entry(chatId);
    const { agent, name, session } = await this.subagentOf(entry, subId);
    if (agent === 'claude') throw invalid('A Claude Code sub-agent is messaged in its own session.');
    if (agent !== 'codex' && agent !== 'antigravity' && agent !== 'opencode') throw invalid(`${this.host.name(agent)} takes no message for its sub-agents.`);
    const paths = files.map(file => this.host.imageFile(entry, file));
    if (agent === 'antigravity') {
      const key = `${chatId}\0${subId}`;
      const prev = this.offlineSubLocks.get(key) ?? Promise.resolve();
      let release!: () => void;
      const mine = new Promise<void>(resolve => { release = resolve; });
      const chain = prev.then(() => mine);
      this.offlineSubLocks.set(key, chain);
      await prev;
      try {
        await this.host.writeIn(chatId, async () => {
          let existing = this.offlineSubs.get(key);
          const sameSession = session !== null && stateOf(derive(await this.host.facts(entry)), 'antigravity').session === session;
          const live = !existing && sameSession && [...this.host.procs].some(proc => proc.chat === chatId && proc.agent === 'antigravity' && !proc.exiting && !proc.closing && proc.child.connected);
          if (live) {
            await this.host.control(chatId, 'message-subagent', { arg: subId, value: words, ...(paths.length ? { images: paths } : {}) }, 'antigravity');
            return;
          }
          if (existing) {
            if (existing.handle.stopping) {
              await existing.handle.done;
              existing = undefined;
            } else {
              try {
                await existing.handle.prompt(words, paths);
                this.host.touched(entry);
                return;
              } catch (error) {
                if (!existing.handle.stopping && (error as Error).message !== 'The sub-agent process is closing; send again.') throw error;
                await existing.handle.done;
                existing = undefined;
              }
            }
          }
          if (this.host.isClosed() || !this.host.holds(entry) || entry.meta.archived) return;
          const info = this.host.infos().find(item => item.id === 'antigravity');
          const bin = this.host.program('antigravity') || info?.command;
          if (!bin) throw new PolyError('not-installed', 'Antigravity\'s command was not found on the login shell\'s PATH.');
          const selection = derive(await this.host.facts(entry)).selection;
          const asked = new Set<string>();
          const subWorkspace = session ? antigravitySubagentInfo(session, subId)?.workspace : null;
          const subCwd = subWorkspace && isDirectory(subWorkspace) ? subWorkspace : this.host.cwd(entry);
          let handle: OfflineSubagentHandle;
          try {
            handle = await messageAntigravitySubagent(bin, info?.args ?? ['acp'], subCwd, subId, words, paths, {
              approvalPolicy: selection?.approval,
              mode: selection?.access,
              plan: selection?.plan === true,
              ask: request => this.offlineAsk(entry, request, asked),
            });
          } catch (error) {
            this.dropOfflineAsks(entry, asked);
            throw error;
          }
          if (this.host.isClosed() || !this.host.holds(entry) || entry.meta.archived) {
            handle.close();
            this.dropOfflineAsks(entry, asked);
            return;
          }
          this.offlineSubs.set(key, { chatId, subId, title: name || subId.slice(0, 8), cwd: subCwd, startedAt: new Date().toISOString(), handle });
          this.host.touched(entry);
          void handle.done.finally(() => {
            if (this.offlineSubs.get(key)?.handle === handle) this.offlineSubs.delete(key);
            this.dropOfflineAsks(entry, asked);
            if (!this.host.isClosed()) this.host.touched(entry);
          });
        });
      } finally {
        release();
        if (this.offlineSubLocks.get(key) === chain) this.offlineSubLocks.delete(key);
      }
      return;
    }
    await this.host.writeIn(chatId, () => this.host.control(chatId, 'message-subagent', { arg: subId, value: words, ...(paths.length ? { images: paths } : {}) }, agent));
  }

  /** Returns the CLI's own command to resume a sub-agent's own session in a terminal. */
  async subagentResumeCommand(chatId: string, subId: string): Promise<{ command: string; cwd: string }> {
    const entry = this.host.entry(chatId);
    if (subId.startsWith('cli:')) {
      throw new PolyError('unavailable', 'This cross-harness sub-agent has no interactive session to resume.');
    }
    const { agent } = await this.subagentOf(entry, subId);
    if (agent !== 'codex' && agent !== 'antigravity' && agent !== 'opencode' && agent !== 'kilo') {
      throw new PolyError('unavailable', `A ${this.host.name(agent)} sub-agent has no session of its own to resume.`);
    }
    if ((agent === 'opencode' || agent === 'kilo') && !isRealOcSubagentId(subId)) {
      throw new PolyError('unavailable', `This ${this.host.name(agent)} sub-agent has no session of its own to resume.`);
    }
    const cwd = this.host.cwd(entry);
    return { command: this.host.formatResumeCommand(agent, subId, null), cwd };
  }

  /** Reads a sub-agent's conversation, either via the live worker or from the CLI's own store on disk. */
  async subagent(chatId: string, subId: string): Promise<{ records: SubagentRecord[]; session: string | null }> {
    if (typeof subId !== 'string' || !subId) throw invalid('Name the sub-agent to read.');
    const entry = this.host.entry(chatId);
    const { agent, session, owner } = await this.subagentOf(entry, subId);
    const own = this.subagentSessionOf(chatId, subId)?.id ?? null;
    if (subId.startsWith('cli:')) {
      const liveOwner = [...this.host.procs].find(proc => proc.chat === entry.id && !proc.exiting && proc.child.connected
        && (proc.tasks.some(task => task.id === subId) || (owner !== undefined && proc.agent === owner)));
      if (liveOwner) {
        try {
          const value = await this.host.control(chatId, 'subagent', { arg: subId }, liveOwner.agent);
          if (Array.isArray(value) && value.length) return { records: value as SubagentRecord[], session: own };
        } catch { /* Fall through to recorded step. */ }
      }
      const index = await this.host.chatIndex(entry);
      const fact = index.facts.findLast(record => record.type === 'step' && record.kind === 'agent' && record.id === subId);
      const step = fact ? keptRecord(await index.one(fact.seq)) as Of<'step'> : undefined;
      const fallback: SubagentRecord[] = [];
      const input = step?.input && typeof step.input === 'object' ? step.input as Record<string, unknown> : null;
      if (typeof input?.task === 'string' && input.task.trim()) fallback.push({ type: 'message', role: 'user', text: input.task, at: step?.at ?? null });
      if (typeof step?.output === 'string' && step.output.trim()) fallback.push({ type: 'message', role: 'assistant', text: step.output, at: step?.at ?? null });
      return { records: fallback, session: own };
    }
    const live = [...this.host.procs].some(proc => proc.chat === entry.id && proc.agent === agent && !proc.exiting && proc.child.connected);
    if (live && session !== null && stateOf(derive(await this.host.facts(entry)), agent).session === session) {
      const value = await this.host.control(chatId, 'subagent', { arg: subId }, agent);
      return { records: Array.isArray(value) ? value as SubagentRecord[] : [], session: own };
    }
    if (agent === 'claude') {
      if (session === null) throw new PolyError('not-found', 'Claude\'s session for this sub-agent is not in the chat\'s record.');
      return { records: await readClaudeSubagent(session, subId, this.host.cwd(entry)), session: own };
    }
    if (agent === 'codex') return { records: await readCodexSubagent(subId, this.host.cwd(entry)), session: own };
    if (agent === 'antigravity') return { records: await readAntigravitySubagent(subId, this.host.cwd(entry)), session: own };
    if (agent === 'opencode' || agent === 'kilo') {
      const index = await this.host.chatIndex(entry);
      const fact = index.facts.findLast(record => record.type === 'step' && record.kind === 'agent' && record.id === subId);
      const step = fact ? keptRecord(await index.one(fact.seq)) as Of<'step'> : undefined;
      const fallback: SubagentRecord[] = [];
      const input = step?.input && typeof step.input === 'object' ? step.input as Record<string, unknown> : null;
      if (typeof input?.task === 'string' && input.task.trim()) fallback.push({ type: 'message', role: 'user', text: input.task, at: step?.at ?? null });
      if (typeof step?.output === 'string' && step.output.trim()) fallback.push({ type: 'message', role: 'assistant', text: step.output, at: step?.at ?? null });
      if (!isRealOcSubagentId(subId)) {
        if (fallback.length) return { records: fallback, session: own };
        throw new PolyError('not-found', `This ${this.host.name(agent)} sub-agent has no saved session to read.`);
      }
      const info = this.host.infos().find(item => item.id === agent);
      const bin = this.host.program(agent) || info?.command;
      if (!bin) throw new PolyError('not-installed', `${this.host.name(agent)}'s command was not found on the login shell's PATH.`);
      try {
        const loaded = await readAcpSession(agent, bin, info ? [...info.args] : [], subId, this.host.cwd(entry));
        return { records: loaded.records.length ? loaded.records : fallback, session: own };
      } catch (error) {
        if (fallback.length) return { records: fallback, session: own };
        throw error;
      }
    }
    throw new PolyError('not-found', `${this.host.name(agent)}'s sub-agents can be read only while its process runs.`);
  }

  /** The sub-agent's agent, name and turn, from the chat's log, and that agent's session as it was when that turn ran. */
  async subagentOf(entry: ChatEntry, subId: string): Promise<{ agent: Agent; turn: string; name: string; session: string | null; owner?: Agent }> {
    const records = await this.host.facts(entry);
    const open = entry.subs.get(subId);
    const step = open ? undefined : records.findLast((record): record is Of<'step'> => record.type === 'step' && record.kind === 'agent' && record.id === subId);
    const agent = open?.agent ?? step?.agent;
    const turn = open?.turn ?? step?.turn;
    if (agent === undefined || turn === undefined || turn === null) {
      for (const proc of this.host.procs) {
        if (proc.chat !== entry.id || proc.exiting) continue;
        const liveTask = proc.tasks.find(task => task.kind === 'agent' && (task.id === subId || task.pendingId === subId));
        if (liveTask) {
          const openForTask = entry.subs.get(liveTask.id);
          const taskAgent = liveTask.agent ?? proc.agent;
          return {
            agent: taskAgent,
            owner: proc.agent,
            turn: openForTask?.turn ?? (entry.run?.agent === proc.agent ? entry.run.id : entry.lastTurn ?? ''),
            name: liveTask.title,
            session: stateOf(derive(records), proc.agent).session,
          };
        }
      }
      const agySessions = [...new Set(records.filter((r): r is Of<'session'> => r.type === 'session' && r.agent === 'antigravity').map(r => r.id))].reverse();
      for (const sessionId of agySessions) {
        const meta = antigravitySubagentInfo(sessionId, subId);
        if (meta) return { agent: 'antigravity', turn: '', name: meta.role || meta.typeName || subId, session: sessionId };
      }
      throw new PolyError('not-found', 'There is no such sub-agent in this chat.');
    }
    const owner = open?.owner ?? (subId.startsWith('cli:')
      ? records.find((record): record is Of<'turn'> => record.type === 'turn' && record.turn === turn)?.agent
      : undefined);
    const sessionAgent = owner ?? agent;
    let session: string | null = null;
    for (const record of records) {
      if (record.type === 'turn' && record.agent === sessionAgent && record.session === 'new') session = null;
      if (record.type === 'session' && record.agent === sessionAgent) session = record.id;
      if (record.type === 'turn-end' && record.turn === turn) break;
    }
    const name = this.host.tasks(entry).find(task => task.id === subId || task.pendingId === subId)?.title ?? step?.title ?? '';
    return { agent, turn, name, session, ...(owner ? { owner } : {}) };
  }

  subagentSessionOf(chatId: string, subId: string): ChatEntry | undefined {
    return [...this.host.entries.values()].find(entry => entry.meta.sideParent === subagentSide(chatId, subId));
  }

  transcriptFile(entry: ChatEntry): string {
    return path.join(this.host.attachments(entry), 'subagent.jsonl');
  }

  /** Creates or returns the standalone session a Claude Code sub-agent continues in on first user message. */
  async subagentSession(chatId: string, subId: string): Promise<ChatSummary> {
    if (typeof subId !== 'string' || !subId) throw invalid('Name the sub-agent.');
    if (subId.startsWith('cli:')) throw invalid('This cross-harness sub-agent has no interactive session.');
    const parent = this.host.entry(chatId);
    const { agent, name, session } = await this.subagentOf(parent, subId);
    if (agent !== 'claude') throw invalid(`${this.host.name(agent)} takes a message for its sub-agent in the sub-agent itself.`);
    if (session === null) throw new PolyError('not-found', 'Claude\'s session for this sub-agent is not in the chat\'s record.');
    const found = this.subagentSessionOf(chatId, subId);
    if (found) return this.host.summary(found);
    const liveTask = parent.subs.has(subId) ? this.host.tasks(parent).find(task => task.id === subId) ?? null : null;
    const facts = await this.host.readerPool.read('subagentTranscript', session, subId, this.host.cwd(parent)).catch(error => {
      if (!liveTask) throw error;
      return { type: liveTask.type ?? null, task: liveTask.task ?? null, model: null, effort: null, folder: null };
    });
    const again = this.subagentSessionOf(chatId, subId);
    if (again) return this.host.summary(again);
    const entry = this.host.newChat(facts.folder ?? this.host.cwd(parent), null);
    this.host.setMeta(entry, {
      sideParent: subagentSide(chatId, subId), subagent: { chat: chatId, id: subId, type: facts.type },
      title: { text: ([facts.type, facts.task].filter(Boolean).join(': ') || name.trim() || 'Sub-agent').slice(0, 200), by: 'agent' },
    });
    this.host.touched(parent);
    return this.host.summary(entry);
  }

  /** Brings a finished Claude Code sub-agent's transcript into its standalone session before its first turn. */
  async bringSubagent(entry: ChatEntry): Promise<void> {
    const sub = entry.meta.subagent!;
    if ((await this.host.facts(entry)).some(record => record.type === 'session')) return;
    const parent = this.host.entries.get(sub.chat);
    if (parent?.subs.has(sub.id)) throw new PolyError('running', 'The sub-agent is still working. Your message goes when it has finished.');
    const under = this.bringing.get(entry.id) ?? (async () => {
      if (!parent) throw new PolyError('not-found', 'The chat this sub-agent belongs to was deleted.');
      const { agent, turn: started, session } = await this.subagentOf(parent, sub.id);
      if (session === null) throw new PolyError('not-found', 'Claude\'s session for this sub-agent is not in the chat\'s record.');
      const file = this.transcriptFile(entry);
      const folder = this.host.cwd(parent);
      const facts = await this.host.readerPool.readWithin(this.host.readTimeoutMs, 'subagentTranscript', session, sub.id, folder, file);
      const records = await readClaudeSubagent(session, sub.id, folder);
      if (!this.host.holds(entry) || (await this.host.facts(entry)).some(record => record.type === 'session')) return;
      if (facts.type && entry.meta.subagent && entry.meta.subagent.type !== facts.type) {
        this.host.setMeta(entry, { subagent: { ...entry.meta.subagent, type: facts.type } });
      }
      const parentFacts = await this.host.facts(parent);
      const now = derive(parentFacts).selection;
      const by = now?.agent === agent ? now : parentFacts.find((record): record is Of<'turn'> => record.type === 'turn' && record.turn === started);
      const selection: Selection = {
        agent, model: facts.model, effort: facts.effort, access: by?.access ?? 'edit', approval: by?.approval ?? 'cli',
        ...(by?.plan ? { plan: true } : {}), ...(by?.speed ? { speed: by.speed } : {}),
      };
      const turn = randomUUID();
      this.host.append(entry, { type: 'turn', turn, cause: 'import', session: 'resume', why: 'import', brief: 'none', requestId: null, ...selection, ranOn: providerOf(selection) });
      this.host.writeImported(entry, turn, agent, { messages: [], records: records.filter(record => record.type === 'step' || record.role !== 'notice') });
      this.host.append(entry, { type: 'session', turn, agent, id: file });
      this.host.append(entry, { type: 'turn-end', turn, status: 'completed', error: null, usage: null, totals: null, context: null, cache: null, effectiveModel: null, effectiveEffort: null });
      this.host.append(entry, { type: 'selection', ...selection });
    })().finally(() => { this.bringing.delete(entry.id); });
    this.bringing.set(entry.id, under);
    return under;
  }
}
