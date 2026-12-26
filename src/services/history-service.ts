// Multi-harness History service (Claude Code, Codex, Antigravity, and ACP agents exposing `session/list`):
// session listing, preview, open-in-tab, continue/import, delete, archive, reveal log, and resume command generation.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PolyError, type Agent, type AgentInfo, type ChatSummary, type HistoryList, type HistoryListParams, type HistorySession, type LogRecord, type RecordBody } from '../contract.ts';
import type { AcpLaunch, HistoryAgentAsk } from '../importer.ts';
import type { IndexRow, Scope } from '../session-index.ts';
import type { ChatLog, LogHit, SearchedLog } from '../chat-logs.ts';
import { scanLogReadOnly, typeOf } from '../log.ts';
import { revealInFileManager } from '../platform/index.ts';
import { shellWord } from '../remote.ts';
import { refusedPaths } from '../../server/explorer.ts';
import {
  foldersOf, invalid, ofSession, quoted, sessionSide,
  type ChatEntry, type HistoryAgent, type Meta, type Of, type Proc, type StoredProject,
} from './engine-types.ts';
import { derive, ownWords, providerOf, stateOf } from './log-derive.ts';
import { raised, type ReaderPool } from './reader-pool.ts';

// A CLI session continued in Poly is taken to run on the provider its CLI runs on now (`ranOn`, `log-derive.ts`
// `sessionFor`), so that its first turn resumes it, as a turn with no change of provider does.
const ranOnNow = (agent: Agent): { ranOn: string | null } => ({ ranOn: providerOf({ agent, model: null }) });

export interface HistoryHost {
  reader: ReaderPool;
  entries: Map<string, ChatEntry>;
  procs: Set<Proc>;
  holderFor: (folder: string, real?: string | null) => StoredProject | undefined;
  holderResolver: () => (folder: string, real?: string | null) => StoredProject | undefined;
  idOf: (project: StoredProject) => string;
  projectOf: (entry: ChatEntry) => string;
  title: (entry: ChatEntry) => string;
  cwd: (entry: ChatEntry) => string;
  name: (agent: Agent) => string;
  summary: (entry: ChatEntry) => ChatSummary;
  listedEntry: (entry: ChatEntry) => boolean;
  unsent: (entry: ChatEntry) => boolean;
  addProject: (folder: string) => unknown;
  newChat: (folder: string, worktree: null) => ChatEntry;
  setMeta: (entry: ChatEntry, patch: Partial<Meta>) => void;
  append: (entry: ChatEntry, body: RecordBody) => void;
  writeImported: (entry: ChatEntry, turn: string, agent: Agent, read: { messages: { role: 'user' | 'assistant'; text: string }[] }) => void;
  discardChat: (id: string) => Promise<void>;
  retire: (proc: Proc) => void;
  holdingWords: (entry: ChatEntry, agent?: Agent) => string | null;
  load: (entry: ChatEntry) => Promise<LogRecord[]>;
  program: (agent: Agent) => string | null;
  agentLaunch: (agent: Agent) => { known: boolean; bin: string | null; args: string[] };
  /** An ACP agent's `AgentInfo` as Settings has it (its `resume` line, its `session` methods), else null. */
  agentInfo: (agent: Agent) => AgentInfo | null;
  /** The data folder, whose `cache/history.db` is History's index (`session-index.ts`). */
  root: string;
  /** The installed agents History lists, by id. */
  installed: () => Agent[];
  /** Each project folder and the project holding it (`ProjectService.holding`). */
  projectFolders: () => [string, StoredProject][];
}

/**
 * The sessions each chat log holds, read from the logs themselves, as `chat-logs.ts` `heldIn` gives them from the index:
 * `[id, agent, at]` by log, a session's agent and time those of its last record with a time. A log not read is left out.
 */
async function heldInLogs(files: string[]): Promise<Record<string, [string, string, string | null][]>> {
  const found: Record<string, [string, string, string | null][]> = {};
  for (const file of files) {
    const byId = new Map<string, [string, string, string | null]>();
    try {
      await scanLogReadOnly(file, line => {
        // A fork opened by Remote Control belongs to the chat too (`remote-fork`), never an orphaned session.
        const kind = typeOf(line);
        if (kind !== 'session' && kind !== 'remote-fork') return true;
        let record: Of<'session' | 'remote-fork'>;
        try { record = JSON.parse(line.toString('utf8')); } catch { return true; }
        if (typeof record.id !== 'string' || typeof record.agent !== 'string') return true;
        const at = typeof record.at === 'string' ? record.at : null;
        const before = byId.get(record.id);
        byId.set(record.id, at === null && before ? before : [record.id, record.agent, at ?? before?.[2] ?? null]);
        return true;
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).syscall) continue;
      throw error;
    }
    if (byId.size) found[file] = [...byId.values()];
  }
  return found;
}

const CORE_HISTORY = new Set<Agent>(['claude', 'codex', 'antigravity']);
// The CLIs' names as History shows them (`public/final-sidebar/history.js` `CLI_NAMES`), which its search finds them by.
const CLI_NAMES: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };
// How long a page waits on an agent's index being brought up to date before it answers with the rows so far.
const LIST_WAIT = 250;
/** Claude Code's and Codex's own resume lines; every other agent's is its `AgentInfo.resume` (`providers.ts` `HARNESSES`). */
const TERMINAL_RESUME: Record<string, string> = {
  claude: 'claude --resume {session}',
  codex: 'codex resume {session}',
};

export class HistoryService {
  private readonly host: HistoryHost;
  private held: Map<string, string> | null = null;
  private heldRead: Promise<Map<string, string>> | null = null;
  private heldFacts: Map<string, { agent: Agent; at: string }> | null = null;
  /** The sessions chats came to hold in this run: a read of their logs goes by what the disk has of them so far. */
  private readonly tracked = new Map<string, { chat: string; agent: Agent; at: string }>();

  constructor(host: HistoryHost) {
    this.host = host;
  }

  private acpFor(agent: Agent): AcpLaunch | null {
    if (CORE_HISTORY.has(agent)) return null;
    const launch = this.host.agentLaunch(agent);
    return launch.bin ? { bin: launch.bin, args: launch.args } : null;
  }

  /** The agent's own line resuming a session in a terminal, `{session}` where its id goes; null where it has none. */
  private resumeLine(agent: Agent): string | null {
    return Object.hasOwn(TERMINAL_RESUME, agent) ? TERMINAL_RESUME[agent] : this.host.agentInfo(agent)?.resume ?? null;
  }

  canResumeInTerminal(agent: Agent): boolean {
    return this.resumeLine(agent) !== null;
  }

  trackSession(id: string, chatId: string, agent: Agent, at: string): void {
    this.held?.set(id, chatId);
    this.heldFacts?.set(id, { agent, at });
    this.tracked.set(id, { chat: chatId, agent, at });
  }

  invalidateHeld(): void {
    this.held = null;
    this.heldRead = null;
    this.heldFacts = null;
  }

  private get db(): string { return path.join(this.host.root, 'cache', 'history.db'); }

  /** Sessions deleted or archived here: their agents' index is read again at the next listing, not up to 2 s later. */
  forget(agents: Iterable<Agent>): Promise<void> {
    return Promise.all([...new Set(agents)].map(agent => this.host.reader.read('historyStale', this.db, agent))).then(() => undefined);
  }

  /** Every chat's log at the size the engine last wrote it, which the index reads only where that changed (`chat-logs.ts`). */
  private logs(): ChatLog[] {
    return [...this.host.entries.values()].map(entry => ({ file: entry.file, size: entry.size }));
  }

  /**
   * Which chat holds each session, from the `session` (and `remote-fork`) records of every chat's log, read through
   * the index once a run (`chat-logs.ts`, a log read again only where it grew), then kept as such records are written
   * (`trackSession`), one of this run by that whatever the read found. Where the index cannot be read or
   * written (a full disk), from the logs themselves (`heldInLogs`), as before the index: History, Import, Resume and a
   * chat's deletion with its sessions all go by it.
   */
  heldSessions(): Promise<Map<string, string>> {
    if (!this.heldRead) {
      const held = new Map<string, string>();
      const facts = new Map<string, { agent: Agent; at: string }>();
      this.held = held;
      this.heldFacts = facts;
      const logs = [...this.host.entries.values()].map(entry => [entry.file, entry.id] as const);
      const fromIndex = this.host.reader.read('chatHeld', this.db, this.logs()).catch((error: unknown) => {
        console.error('Poly could not read its chats\' sessions from History\'s index, so it reads the chat logs:', (error as Error)?.message ?? error);
        return heldInLogs(logs.map(([file]) => file));
      });
      const read: Promise<Map<string, string>> = fromIndex.then(byFile => {
        for (const [file, chat] of logs) {
          for (const [id, agent, at] of byFile[file] ?? []) {
            held.set(id, chat);
            if (at !== null) facts.set(id, { agent: agent as Agent, at });
          }
        }
        for (const [id, { chat, agent, at }] of this.tracked) {
          if (!this.host.entries.has(chat)) continue;
          held.set(id, chat);
          facts.set(id, { agent, at });
        }
        return held;
      }, error => {
        // A failed read is not kept: the next asks again.
        if (this.heldRead === read) this.invalidateHeld();
        throw error;
      });
      this.heldRead = read;
    }
    return this.heldRead;
  }

  /** ⌘K's search of the chats' messages (`chats` newest first), from the index of their logs (`chat-logs.ts` `searchIn`). */
  searchChats(chats: SearchedLog[], query: string, limit: number): Promise<LogHit[]> {
    return this.host.reader.read('chatSearch', this.db, this.logs(), chats, query, limit);
  }

  // `folderless`: also a Claude session whose folder is unknown, named with folder '' (History's "Folder unknown"), for
  // what needs none: its preview, its log, its deletion and archive, which Claude's own functions find by its ID alone.
  checkSession(session: unknown, { folderless = false }: { folderless?: boolean } = {}): { agent: HistoryAgent; id: string; folder: string } {
    const given = session as { agent?: unknown; id?: unknown; folder?: unknown } | null;
    if (!given || typeof given !== 'object' || typeof given.agent !== 'string' || !this.host.agentLaunch(given.agent).known || typeof given.id !== 'string' || !given.id || given.id.length > 200) {
      throw invalid('Name a known agent session.');
    }
    if (folderless && given.agent === 'claude' && given.folder === '') return { agent: given.agent, id: given.id, folder: '' };
    if (typeof given.folder !== 'string' || !path.isAbsolute(given.folder)) throw invalid('Give the session\'s folder as an absolute path.');
    return { agent: given.agent, id: given.id, folder: given.folder };
  }

  historyChats(): ChatSummary[] {
    return [...this.host.entries.values()]
      .filter(entry => this.host.listedEntry(entry) && !this.host.unsent(entry) && !ofSession(entry))
      .map(entry => ({ ...this.host.summary(entry), size: entry.size }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** The sessions the listed Poly chats hold (⌘K's lookup of a session ID), from their own logs; nothing is listed. */
  async historySessions(agent: HistoryAgent): Promise<HistorySession[]> {
    if (!this.host.agentLaunch(agent).known) throw invalid(`Unknown agent "${agent}".`);
    return this.heldListed(agent, await this.heldSessions());
  }

  /**
   * One page of History's CLI sessions from this machine's index (`importer.ts` `historyList`), each agent's rows brought
   * up to date first: filtered, scoped and sorted as History shows them, those the listed Poly chats hold apart (`held`),
   * each row with its project and holding chat. `version` names the answer: asked again with it, an answer that would be
   * the same is only `{ version, unchanged }` (Orca's `session-list-fingerprint.ts`), so History asks every few seconds
   * and a machine over SSH sends a few bytes.
   */
  async historyList(params: HistoryListParams): Promise<HistoryList> {
    const held = await this.heldSessions();
    const listed = new Set([...this.host.entries.values()].filter(entry => this.host.listedEntry(entry) && !this.host.unsent(entry) && !ofSession(entry)).map(entry => entry.id));
    const holding = [...held].filter(([, chat]) => listed.has(chat)).map(([id]) => id);
    const words = params.q.toLowerCase().split(/\s+/).filter(Boolean);
    // The projects' folders as `worktree.ts` `holderFinder` matches them: as given, and real.
    const candidates = this.host.projectFolders().flatMap(([folder, project]) => {
      const resolved = path.resolve(folder);
      let real = resolved;
      try { real = fs.realpathSync(folder); } catch { /* Gone. */ }
      return [...new Set([resolved, real])].map(root => ({ root, id: this.host.idOf(project), name: project.name.toLowerCase() }));
    });
    const inside = (folder: string, root: string) => folder === root || folder.startsWith(`${root}/`);
    let scope: Scope = { kind: 'all' };
    if (params.scope === 'none') scope = { kind: 'none' };
    else if (params.scope === 'folder') scope = params.folder ? { kind: 'folder', folder: params.folder.replace(/\/+$/, '') } : { kind: 'none' };
    else if (params.scope === 'project') {
      const roots = candidates.filter(item => item.id === params.project).map(item => item.root);
      // A folder of another project inside this one's is that project's (the deepest holds it).
      const except = candidates.filter(item => item.id !== params.project && roots.some(root => item.root !== root && inside(item.root, root))).map(item => item.root);
      scope = { kind: 'project', roots, except };
    }
    const agents: HistoryAgentAsk[] = this.host.installed().flatMap(agent => {
      const acp = this.acpFor(agent);
      return CORE_HISTORY.has(agent) || acp ? [{ id: agent, name: CLI_NAMES[agent] ?? this.host.name(agent), acp }] : [];
    });
    const reply = await this.host.reader.read('historyList', {
      db: this.db, agents, fresh: params.fresh, wait: params.wait ? LIST_WAIT : 0,
      query: {
        agents: agents.map(agent => agent.id), held: holding, words,
        wordRoots: words.map(word => candidates.filter(item => item.name.includes(word)).map(item => item.root)),
        sessions: params.sessions, scope, hiddenAgents: params.hiddenAgents, hiddenKinds: params.hiddenKinds, hideEmpty: params.hideEmpty,
        sort: params.sort, offset: params.offset, limit: params.limit,
      },
    });
    // Each folder's project found once for the page (`ProjectService.holderResolver`).
    const holderFor = this.host.holderResolver();
    const shape = ({ real: _real, there: _there, away: _away, words: _words, ...session }: IndexRow): HistorySession => {
      const look = session.folder === null ? undefined : reply.looks[session.folder] as { real?: string | null; main?: string | null } | undefined;
      const holder = session.folder === null ? undefined : holderFor(session.folder, look?.real ?? null) ?? (look?.main ? holderFor(look.main) : undefined);
      const chat = held.get(session.id) ?? null;
      const holds = chat !== null && !ofSession(this.host.entries.get(chat) ?? { meta: {} }) ? chat : null;
      return { ...session, title: ownWords(session.title), project: holder ? this.host.idOf(holder) : null, chat: holds, gone: look !== undefined && look.real === null };
    };
    const rows = reply.rows.map(shape);
    const answer = {
      // The project scope's rows, each the project's as `holderFor` finds it (a session a whole ID finds stays).
      rows: scope.kind === 'project' ? rows.filter(row => row.project === params.project || words.includes(row.id.toLowerCase())) : rows,
      held: reply.held.map(shape), children: reply.children.map(shape), next: reply.next, count: reply.count, more: reply.more,
      total: reply.total, kinds: reply.kinds, indexing: reply.indexing, failed: reply.failed,
    };
    // `syncing`, which agents are being brought up to date as it answers, is no part of what the version names.
    const version = createHash('sha256').update(JSON.stringify(answer)).digest('base64url').slice(0, 22);
    return params.version === version ? { version, unchanged: true, syncing: reply.syncing } : { ...answer, version, syncing: reply.syncing };
  }

  private heldListed(agent: HistoryAgent, held: Map<string, string>): HistorySession[] {
    const found: HistorySession[] = [];
    for (const [id, chat] of held) {
      const fact = this.heldFacts?.get(id);
      const entry = this.host.entries.get(chat);
      if (!fact || fact.agent !== agent || !entry || ofSession(entry)) continue;
      found.push({
        agent, id, title: this.host.title(entry), folder: this.host.cwd(entry), branch: null,
        createdAt: fact.at, updatedAt: fact.at, project: this.host.projectOf(entry), chat, gone: false,
      });
    }
    return found;
  }

  /** A session's row in this machine's index, or null where it has none. */
  private indexed(session: { agent: HistoryAgent; id: string }): Promise<IndexRow | null> {
    return this.host.reader.read('historyRow', this.db, session.agent, session.id);
  }

  async deleteSession(session: { agent: HistoryAgent; id: string; folder: string }): Promise<void> {
    const { agent, id, folder } = this.checkSession(session, { folderless: true });
    // An ACP agent's through its own `session/delete`, where its last `initialize` offered it (`AgentInfo.session`).
    const acp = CORE_HISTORY.has(agent) ? null : this.host.agentInfo(agent)?.session?.delete ? this.acpFor(agent) : null;
    if (!CORE_HISTORY.has(agent) && !acp) throw invalid(`${this.host.name(agent)} offers no way to delete its sessions. Delete them from ${this.host.name(agent)} directly.`);
    const live = new Set([...this.host.procs].filter(proc => proc.agent === agent && !proc.exiting).map(proc => proc.chat));
    const holders: ChatEntry[] = [];
    for (const entry of this.host.entries.values()) {
      if ((entry.run?.agent === agent || live.has(entry.id)) && stateOf(derive(await this.host.load(entry)), agent).session === id) holders.push(entry);
    }
    const runningEntry = holders.find(entry => entry.run?.agent === agent);
    if (runningEntry) throw new PolyError('running', `This session is running a turn in "${this.host.title(runningEntry)}". Stop it before deleting the session.`);
    const idle = [...this.host.procs].filter(proc => proc.agent === agent && !proc.run && holders.some(entry => entry.id === proc.chat));
    for (const proc of idle) this.host.retire(proc);
    await Promise.all(idle.map(proc => proc.done));
    await this.host.reader.read('deleteSession', agent, id, folder, agent === 'antigravity' ? this.host.program('antigravity') : undefined, acp);
    await this.forget([agent]);
  }

  async archiveSession(session: { agent: HistoryAgent; id: string; folder: string }, archived: boolean): Promise<void> {
    const { agent, id } = this.checkSession(session, { folderless: true });
    if (agent !== 'codex' && agent !== 'claude') throw invalid(`${this.host.name(agent)} has no archive for its sessions.`);
    if (typeof archived !== 'boolean') throw invalid('A session is archived or not.');
    await this.host.reader.read('archiveSession', agent, id, archived);
    await this.forget([agent]);
  }

  async revealSessionLog(session: { agent: HistoryAgent; id: string; folder: string }): Promise<void> {
    const { agent, id } = this.checkSession(session, { folderless: true });
    const log = (await this.indexed({ agent, id }))?.log;
    if (typeof log !== 'string' || !path.isAbsolute(log) || !fs.existsSync(log)) throw new PolyError('not-found', "This session's file was not found. Refresh History.");
    try {
      await revealInFileManager(log);
    } catch {
      throw new PolyError('unavailable', 'Finder could not show the file.');
    }
  }

  async historyPreview(session: { agent: HistoryAgent; id: string; folder: string }): Promise<{ lastMessage: string | null; lastReply: string | null }> {
    const { agent, id, folder } = this.checkSession(session, { folderless: true });
    // A very large session's from its end, without reading it whole (`importer.ts` `previewTail`).
    const log = (await this.indexed({ agent, id }))?.log;
    const tail = log ? await this.host.reader.read('previewTail', agent, log) : null;
    if (tail) return { lastMessage: tail.lastMessage, lastReply: tail.lastReply === null ? null : tail.lastReply.slice(0, 400) };
    const { messages } = await this.host.reader.read('readSession', agent, id, folder, this.acpFor(agent));
    const lastReply = messages.findLast(message => message.role === 'assistant')?.text ?? null;
    return { lastMessage: messages.findLast(message => message.role === 'user')?.text ?? null, lastReply: lastReply === null ? null : lastReply.slice(0, 400) };
  }

  async continueSession(session: { agent: HistoryAgent; id: string; folder: string }): Promise<ChatSummary> {
    const { agent, id, folder } = this.checkSession(session);
    const taken = 'A chat in Poly already continues this session.';
    const sessionTab = async (): Promise<ChatEntry | null> => {
      const chat = this.host.entries.get((await this.heldSessions()).get(id) ?? '');
      if (!chat) return null;
      if (!ofSession(chat)) throw invalid(taken);
      if (chat.run) throw new PolyError('running', 'This session is running a turn in its tab. Stop it before continuing it in Poly.');
      return chat;
    };
    await sessionTab();
    const { real, linked, read, ...more } = await this.host.reader.read('continueRead', agent, id, folder, this.acpFor(agent));
    if (real === null) throw new PolyError('unavailable', `There is no folder at ${folder}.`);
    const main = (more as { main?: string | null }).main ?? null;
    let holder = this.host.holderFor(real);
    if (!holder) {
      if (refusedPaths([folder, real]).length) throw invalid(`${folder} is in a CLI's own session store, which Poly leaves to its CLI.`);
      if (linked && !main) throw invalid(`${folder} is a Git worktree of another folder. Continue the session in the project that holds that folder.`);
    }
    if ('error' in read) throw raised(read.error);
    const tab = await sessionTab();
    if (tab) {
      const procs = [...this.host.procs].filter(proc => proc.chat === tab.id);
      for (const proc of procs) this.host.retire(proc);
      await Promise.all(procs.map(proc => proc.done));
      if (tab.run) throw new PolyError('running', 'This session is running a turn in its tab. Stop it before continuing it in Poly.');
    }
    if (!holder) {
      this.host.addProject(linked && main ? main : real);
      holder = this.host.holderFor(real);
    }
    const entry = this.host.newChat(real, null);
    if (holder && !foldersOf(holder).includes(real)) this.host.setMeta(entry, { projectId: this.host.idOf(holder) });
    const turn = randomUUID();
    this.host.append(entry, {
      type: 'turn', turn, cause: 'import', session: 'resume', why: 'import', brief: 'none', requestId: null,
      agent, model: null, effort: null, access: 'edit', approval: 'cli', ...ranOnNow(agent),
    });
    this.host.writeImported(entry, turn, agent, read);
    this.host.append(entry, { type: 'session', turn, agent, id });
    this.host.append(entry, {
      type: 'turn-end', turn, status: 'completed', error: null, usage: null, totals: null, context: null, cache: null, effectiveModel: null, effectiveEffort: null,
    });
    this.host.append(entry, { type: 'selection', agent, model: null, effort: null, access: 'edit', approval: 'cli' });
    const title = read.title?.trim() || (await this.indexed({ agent, id }))?.title?.trim() || '';
    if (title) this.host.setMeta(entry, { title: { text: title.slice(0, 200), by: 'agent' } });
    if (tab) await this.host.discardChat(tab.id);
    return this.host.summary(entry);
  }

  async openSession(session: { agent: HistoryAgent; id: string; folder: string }): Promise<ChatSummary> {
    const { agent, id, folder } = this.checkSession(session);
    const key = sessionSide(agent, id);
    const opened = () => [...this.host.entries.values()].find(entry => entry.meta.sideParent === key);
    const held = async (): Promise<ChatEntry | null> => {
      const chat = this.host.entries.get((await this.heldSessions()).get(id) ?? '') ?? null;
      if (chat && !ofSession(chat)) throw new PolyError('running', `"${this.host.title(chat)}" holds this session. Open that chat instead.`);
      return chat;
    };
    const found = opened() ?? await held();
    if (found) return this.host.summary(found);
    const { real, read } = await this.host.reader.read('continueRead', agent, id, folder, this.acpFor(agent));
    if (real === null) throw new PolyError('unavailable', `There is no folder at ${folder}.`);
    if ('error' in read) throw raised(read.error);
    const again = opened() ?? await held();
    if (again) return this.host.summary(again);
    const entry = this.host.newChat(real, null);
    const turn = randomUUID();
    this.host.append(entry, {
      type: 'turn', turn, cause: 'import', session: 'resume', why: 'import', brief: 'none', requestId: null,
      agent, model: null, effort: null, access: 'edit', approval: 'cli', ...ranOnNow(agent),
    });
    this.host.writeImported(entry, turn, agent, read);
    this.host.append(entry, { type: 'session', turn, agent, id });
    this.host.append(entry, {
      type: 'turn-end', turn, status: 'completed', error: null, usage: null, totals: null, context: null, cache: null, effectiveModel: null, effectiveEffort: null,
    });
    this.host.append(entry, { type: 'selection', agent, model: null, effort: null, access: 'edit', approval: 'cli' });
    const title = read.title?.trim() || (await this.indexed({ agent, id }))?.title?.trim() || '';
    this.host.setMeta(entry, { sideParent: key, title: { text: title.slice(0, 200) || `${this.host.name(agent)} session`, by: 'agent' } });
    return this.host.summary(entry);
  }

  formatResumeCommand(agent: HistoryAgent, id: string, folder: string | null): string {
    const line = this.resumeLine(agent);
    if (!line) throw invalid(`${this.host.name(agent)} has no command-line resume command.`);
    const resume = line.includes('{session}') ? line.split('{session}').join(shellWord(id)) : `${line} ${shellWord(id)}`;
    return folder === null ? resume : `cd ${quoted(folder)} && ${resume}`;
  }

  private historyResumeCommand(session: { agent: HistoryAgent; id: string; folder: string }): { command: string } {
    if (!session.agent || !this.canResumeInTerminal(session.agent) || !session.id || !session.folder) {
      throw invalid(session.agent && !this.canResumeInTerminal(session.agent)
        ? `${this.host.name(session.agent)} has no command-line resume command.`
        : 'A CLI session and its folder are required');
    }
    return { command: this.formatResumeCommand(session.agent, session.id, session.folder) };
  }

  async historyResume(session: { agent: HistoryAgent; id: string; folder: string }): Promise<{ command: string }> {
    const { agent, id, folder } = this.checkSession(session);
    const entry = this.host.entries.get((await this.heldSessions()).get(id) ?? '');
    if (entry) {
      const holding = this.host.holdingWords(entry, agent);
      if (holding) throw new PolyError('running', holding);
      const procs = [...this.host.procs].filter(proc => proc.chat === entry.id && proc.agent === agent && !proc.exiting && !proc.run);
      for (const proc of procs) this.host.retire(proc);
      await Promise.all(procs.map(proc => proc.done));
    }
    return this.historyResumeCommand({ agent, id, folder });
  }
}
