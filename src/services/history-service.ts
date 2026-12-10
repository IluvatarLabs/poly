// Multi-harness History service (Claude Code, Codex, Antigravity, and ACP agents exposing `session/list`):
// session listing, preview, open-in-tab, continue/import, delete, archive, reveal log, and resume command generation.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PolyError, type Agent, type ChatSummary, type HistorySession, type LogRecord, type RecordBody } from '../contract.ts';
import type { AcpLaunch, Calls } from '../importer.ts';
import { decodeLog } from '../log.ts';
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
  load: (entry: ChatEntry) => LogRecord[];
  program: (agent: Agent) => string | null;
  agentLaunch: (agent: Agent) => { known: boolean; bin: string | null; args: string[] };
}

const CORE_HISTORY = new Set<Agent>(['claude', 'codex', 'antigravity']);
const TERMINAL_RESUME: Record<string, string> = {
  claude: 'claude --resume',
  codex: 'codex resume',
  antigravity: 'agy --resume',
  opencode: 'opencode --session',
  kilo: 'kilo --session',
};

export class HistoryService {
  private readonly host: HistoryHost;
  private held: Map<string, string> | null = null;
  private heldRead: Promise<Map<string, string>> | null = null;
  private heldFacts: Map<string, { agent: Agent; at: string }> | null = null;
  private readonly listed = new Map<string, Awaited<ReturnType<Calls['history']>>>();

  constructor(host: HistoryHost) {
    this.host = host;
  }

  private acpFor(agent: Agent): AcpLaunch | null {
    if (CORE_HISTORY.has(agent)) return null;
    const launch = this.host.agentLaunch(agent);
    return launch.bin ? { bin: launch.bin, args: launch.args } : null;
  }

  canResumeInTerminal(agent: Agent): boolean {
    return Object.hasOwn(TERMINAL_RESUME, agent);
  }

  trackSession(id: string, chatId: string, agent: Agent, at: string): void {
    this.held?.set(id, chatId);
    this.heldFacts?.set(id, { agent, at });
    this.host.reader.invalidateReadCache(`history:${agent}:`);
  }

  invalidateHeld(): void {
    this.held = null;
    this.heldRead = null;
    this.heldFacts = null;
  }

  removeListedIds(ids: ReadonlySet<string>): void {
    for (const listing of this.listed.values()) {
      listing.sessions = listing.sessions.filter(item => !ids.has(item.id));
    }
  }

  heldSessions(): Promise<Map<string, string>> {
    if (!this.heldRead) {
      const held = new Map<string, string>();
      const facts = new Map<string, { agent: Agent; at: string }>();
      this.held = held;
      this.heldFacts = facts;
      const logs = [...this.host.entries.values()].map(entry => [entry.file, entry.id] as const);
      this.heldRead = (async () => {
        for (const [file, chat] of logs) {
          let bytes: Buffer;
          try { bytes = await fs.promises.readFile(file); } catch { continue; }
          for (const line of decodeLog(bytes).toString('utf8').split('\n')) {
            // A fork opened by Remote Control belongs to the chat too (`remote-fork`), never an orphaned session.
            if (!line.startsWith('{"type":"session"') && !line.startsWith('{"type":"remote-fork"')) continue;
            try {
              const record = JSON.parse(line) as Of<'session' | 'remote-fork'> & { at?: unknown };
              held.set(record.id, chat);
              if (typeof record.at === 'string') facts.set(record.id, { agent: record.agent, at: record.at });
            } catch { /* Not a whole record. */ }
          }
        }
        return held;
      })();
    }
    return this.heldRead;
  }

  // `folderless`: also a Claude session whose folder is unknown, named with folder '' (History's "Folder unknown"), for
  // what needs none: its preview, its log, and its deletion, which Claude's own functions find by its ID alone.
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

  async historySessions(agent: HistoryAgent, options: { kept?: boolean; fresh?: boolean } = {}): Promise<HistorySession[]> {
    const launch = this.host.agentLaunch(agent);
    if (!launch.known) throw invalid(`Unknown agent "${agent}".`);
    const acp = this.acpFor(agent);
    if (!CORE_HISTORY.has(agent) && !acp && options?.kept !== true) return [];
    let listing = this.listed.get(agent) ?? { sessions: [], looks: {} };
    let held: Map<string, string>;
    if (options?.kept === true) held = await this.heldSessions();
    else {
      [held, listing] = await Promise.all([
        this.heldSessions(),
        this.host.reader.cachedRead(`history:${agent}`, () => this.host.reader.read('history', agent, { fresh: options?.fresh === true, acp }), { fresh: options?.fresh === true }),
      ]);
      this.listed.set(agent, listing);
    }
    // The projects' folders resolved once for the whole listing, and each session folder's project found once.
    const holderFor = this.host.holderResolver();
    const answer = listing.sessions.map((session): HistorySession => {
      // A session whose folder is unknown (Claude's, `listAllSessions`) has no folder to look at, nor a project.
      const look = session.folder === null ? undefined : listing.looks[session.folder] as { real?: string | null; main?: string | null } | undefined;
      const gone = look !== undefined && look.real === null;
      const holder = session.folder === null ? undefined : holderFor(session.folder, look?.real ?? null) ?? (look?.main ? holderFor(look.main) : undefined);
      const chat = held.get(session.id) ?? null;
      const holding = chat !== null && !ofSession(this.host.entries.get(chat) ?? { meta: {} }) ? chat : null;
      return { ...session, title: ownWords(session.title), project: holder ? this.host.idOf(holder) : null, chat: holding, gone };
    });
    if (options?.kept !== true) return answer;
    const listed = new Set(answer.map(session => session.id));
    return [...answer, ...this.heldListed(agent, held).filter(session => !listed.has(session.id))];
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

  private listedSession(session: { agent: HistoryAgent; id: string }): (HistorySession & { log?: string | null }) | undefined {
    return this.listed.get(session.agent)?.sessions.find(item => item.id === session.id) as (HistorySession & { log?: string | null }) | undefined;
  }

  async deleteSession(session: { agent: HistoryAgent; id: string; folder: string }): Promise<void> {
    const { agent, id, folder } = this.checkSession(session, { folderless: true });
    if (!CORE_HISTORY.has(agent)) throw invalid(`Poly cannot delete ${this.host.name(agent)} sessions. Delete them from ${this.host.name(agent)} directly.`);
    const live = new Set([...this.host.procs].filter(proc => proc.agent === agent && !proc.exiting).map(proc => proc.chat));
    const holders = [...this.host.entries.values()].filter(entry => (entry.run?.agent === agent || live.has(entry.id)) && stateOf(derive(this.host.load(entry)), agent).session === id);
    const runningEntry = holders.find(entry => entry.run?.agent === agent);
    if (runningEntry) throw new PolyError('running', `This session is running a turn in "${this.host.title(runningEntry)}". Stop it before deleting the session.`);
    const idle = [...this.host.procs].filter(proc => proc.agent === agent && !proc.run && holders.some(entry => entry.id === proc.chat));
    for (const proc of idle) this.host.retire(proc);
    await Promise.all(idle.map(proc => proc.done));
    this.host.reader.invalidateReadCache('history:');
    await this.host.reader.read('deleteSession', agent, id, folder, agent === 'antigravity' ? this.host.program('antigravity') : undefined);
    this.host.reader.invalidateReadCache('history:');
    this.removeListedIds(new Set([id]));
  }

  async archiveSession(session: { agent: HistoryAgent; id: string; folder: string }, archived: boolean): Promise<void> {
    const { agent, id } = this.checkSession(session);
    if (agent !== 'codex') throw invalid(`${this.host.name(agent)} has no archive for its sessions.`);
    if (typeof archived !== 'boolean') throw invalid('A session is archived or not.');
    this.host.reader.invalidateReadCache('history:');
    await this.host.reader.read('archiveSession', agent, id, archived);
    this.host.reader.invalidateReadCache('history:');
    for (const listing of this.listed.values()) {
      const found = listing.sessions.find(item => item.id === id) as { archived?: boolean } | undefined;
      if (found) found.archived = archived;
    }
  }

  async revealSessionLog(session: { agent: HistoryAgent; id: string; folder: string }): Promise<void> {
    const { agent, id } = this.checkSession(session, { folderless: true });
    const log = this.listedSession({ agent, id })?.log;
    if (typeof log !== 'string' || !path.isAbsolute(log) || !fs.existsSync(log)) throw new PolyError('not-found', "This session's file was not found. Refresh History.");
    try {
      await revealInFileManager(log);
    } catch {
      throw new PolyError('unavailable', 'Finder could not show the file.');
    }
  }

  async historyPreview(session: { agent: HistoryAgent; id: string; folder: string }): Promise<{ lastMessage: string | null; lastReply: string | null }> {
    const { agent, id, folder } = this.checkSession(session, { folderless: true });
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
    const title = read.title?.trim() || this.listedSession({ agent, id })?.title?.trim() || '';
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
    const title = read.title?.trim() || this.listedSession({ agent, id })?.title?.trim() || '';
    this.host.setMeta(entry, { sideParent: key, title: { text: title.slice(0, 200) || `${this.host.name(agent)} session`, by: 'agent' } });
    return this.host.summary(entry);
  }

  formatResumeCommand(agent: HistoryAgent, id: string, folder: string | null): string {
    const cli = TERMINAL_RESUME[agent];
    if (!cli) throw invalid(`${this.host.name(agent)} has no command-line resume command.`);
    const resume = `${cli} ${shellWord(id)}`;
    return folder === null ? resume : `cd ${quoted(folder)} && ${resume}`;
  }

  historyResumeCommand(session: { agent: HistoryAgent; id: string; folder: string }): { command: string } {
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
