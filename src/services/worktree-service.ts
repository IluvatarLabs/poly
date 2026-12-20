// Worktree lifecycle, Trash-safe deletion, missing-folder recovery,
// automatic cleanup count, writeIn concurrency guards, managed review worktrees, projectTrees, and handoff.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PolyError, type ChatCheckout, type ChatSummary, type CreateChatOptions, type Engine, type EngineEvent,
  type HandoffInput, type LogRecord, type ManagedReviewWorktree, type ProjectTree, type PullRequestSummary, type RecordBody, type Remotes,
  type Terminals, type WorkFolder, type Worktree, type WorktreeStart, type WorktreeState,
} from '../contract.ts';
import { inspectPullRequest, listPullRequests } from '../final-checks/github.ts';
import { gitIn, refusal } from '../git.ts';
import { refusedPaths } from '../../server/explorer.ts';
import {
  CLEANUP, analyzeReviewWorktrees, createPrWorktree, createWorktree, finishRemoval, handOffToLocal, handOffToWorktree, inspectRecovery, isLinkedWorktree,
  notCopied, readHead, removeCheckout, restoreRecoveredWorktree, reviewWorktreeInfo, worktreeStartOf,
} from '../worktree.ts';
import * as worktreeModule from '../worktree.ts';
import {
  NEWBORN_MS, foldersOf, holdsWork, invalid, isDirectory, leftRunning, ofSession, primaryOf,
  type ChatEntry, type Meta, type Proc, type Run, type StoredProject,
} from './engine-types.ts';
import type { ProjectService } from './project-service.ts';
import type { SettingsService } from './settings-service.ts';

/** How long a move waits for a turn it stopped to end (`moveChatFolder`): past Stop's SIGKILL, 6 s after the interrupt. */
const TURN_STOP_MS = 10_000;

export interface WorktreeHost {
  root: string;
  remote: string | null;
  isClosed: () => boolean;
  settings: SettingsService;
  projects: ProjectService;
  entries: Map<string, ChatEntry>;
  procs: Set<Proc>;
  getTerminals: () => Terminals;
  getRemotes: () => Remotes;
  entry: (chatId: string) => ChatEntry;
  cwd: (entry: ChatEntry) => string;
  title: (entry: ChatEntry) => string;
  holds: (entry: ChatEntry) => boolean;
  load: (entry: ChatEntry) => LogRecord[];
  summary: (entry: ChatEntry) => ChatSummary;
  append: (entry: ChatEntry, body: RecordBody) => void;
  metaRecord: (entry: ChatEntry, tags?: boolean, queue?: boolean) => Extract<RecordBody, { type: 'meta' }>;
  setMeta: (entry: ChatEntry, patch: Partial<Meta>) => void;
  newChat: (folder: string, worktree: Worktree | null, chat?: string) => ChatEntry;
  notice: (entry: ChatEntry, text: string) => void;
  runSetup: (entry: ChatEntry, script: string) => void;
  stopRun: (entry: ChatEntry, run: Run) => void;
  retire: (proc: Proc) => void;
  hasOfflineWork: (chatId: string) => boolean;
  stopOfflineWork: (chatId: string) => Promise<void>;
  emit: (event: EngineEvent) => void;
  touched: (entry: ChatEntry) => void;
  markSummaryPending: (entry: ChatEntry) => void;
  savePrLink: (chatId: string, url: string) => void;
  index: () => void;
}

export class WorktreeService {
  private readonly host: WorktreeHost;
  private readonly removing = new Map<string, Promise<string | null> & { checkout?: (folder: string) => boolean }>();
  private readonly restoring = new Map<string, Promise<void>>();
  private readonly writes = new Map<string, Set<Promise<unknown>>>();
  private readonly making = new Set<string>();
  private countAsked: Set<string> | null = null;
  private counting = false;
  private readonly heads = new Map<string, ReturnType<typeof readHead>>();
  private readonly trees = new Map<string, { root: string; name: string; primary: boolean } | null>();
  /** The folder each chat's agent asked to move its chat to as its running turn ends (`moveAsked`, `afterTurn`). */
  private readonly asked = new Map<string, string>();

  constructor(host: WorktreeHost) {
    this.host = host;
  }

  worktreeRoot(): string {
    return this.host.settings.current.worktreeRoot || path.join(this.host.root, 'worktrees');
  }

  topOf(entry: Pick<ChatEntry, 'id' | 'worktree'>): string | null {
    if (!entry.worktree) return null;
    const parts = entry.worktree.path.split(path.sep);
    const at = parts.lastIndexOf(entry.worktree.owner || entry.id);
    return at > 0 && at + 1 < parts.length ? parts.slice(0, at + 2).join(path.sep) : null;
  }

  clearCaches(): void {
    this.heads.clear();
    this.trees.clear();
  }

  isRemoving(chatId: string): boolean {
    return this.removing.has(chatId);
  }

  isCheckoutGuarded(folder: string): boolean {
    return [...this.removing.values()].some(guard => guard.checkout?.(folder));
  }

  reviewRestoring(entry: ChatEntry): boolean {
    return this.restoring.has(entry.worktree?.owner || entry.id);
  }

  checkCheckout(chat: string, folder = this.host.cwd(this.host.entry(chat)), restoring = true): void {
    if (this.removing.get(chat)?.checkout || [...this.removing.values()].some(guard => guard.checkout?.(folder))) {
      throw new PolyError('unavailable', 'A chat handoff is in progress in this checkout. Try again when the move finishes.');
    }
    if (this.removing.has(chat) || (restoring && this.restoring.has(chat))) throw new PolyError('unavailable', CLEANUP);
  }

  guardTerminals(terminals: Terminals): Terminals {
    const open = terminals.open.bind(terminals), write = terminals.write.bind(terminals), restart = terminals.restart.bind(terminals);
    const restore = terminals.restore?.bind(terminals);
    terminals.open = (chat, options) => { this.checkCheckout(chat, options.cwd); return open(chat, options); };
    const check = (id: string) => {
      const terminal = terminals.info(id);
      if (!terminal.chat) return;
      this.checkCheckout(terminal.chat, terminal.cwd);
      if (terminal.lastCwd) this.checkCheckout(terminal.chat, terminal.lastCwd);
      this.checkCheckout(terminal.chat);
    };
    terminals.write = (id, data) => { check(id); write(id, data); };
    terminals.restart = id => { check(id); return restart(id); };
    if (restore) {
      terminals.restore = chat => {
        if (terminals.keptCount(chat) > 0) this.checkCheckout(chat);
        return restore(chat);
      };
    }
    return terminals;
  }

  async writeIn<T>(chatId: string | null, write: () => Promise<T> | T): Promise<T> {
    if (chatId === null) return write();
    this.checkCheckout(chatId);
    if (this.reviewRestoring(this.host.entry(chatId))) throw new PolyError('unavailable', CLEANUP);
    const work = Promise.resolve().then(write);
    const under = this.writes.get(chatId) ?? new Set<Promise<unknown>>();
    this.writes.set(chatId, under);
    under.add(work);
    try {
      return await work;
    } finally {
      under.delete(work);
      if (!under.size && this.writes.get(chatId) === under) this.writes.delete(chatId);
    }
  }

  checkout(entry: ChatEntry): ChatCheckout {
    const cwd = this.host.cwd(entry);
    // A working tree the chat's session moved to by itself (`engine.ts` `follow`; a side chat's, its main chat's: `cwd`
    // is then not the chat's own folder) is shown as the tree it is (`tree`, not primary), never as the chat's own
    // worktree, which is Poly's to hand off and remove.
    const followed = cwd !== (entry.worktree?.path ?? entry.project);
    const worktree = followed ? null : entry.worktree;
    const kind = worktree ? 'worktree' : 'local';
    if (!isDirectory(cwd)) return { kind, branch: null, commit: null, from: null, removed: Boolean(worktree), missing: true, folder: cwd, tree: null };
    const folder = (worktree ? this.topOf(entry) : null) ?? cwd;
    if (!this.heads.size) queueMicrotask(() => { this.heads.clear(); this.trees.clear(); });
    if (!this.heads.has(folder)) this.heads.set(folder, readHead(folder));
    const head = this.heads.get(folder) ?? null;
    const branch = head?.branch ?? null;
    const tree = this.treeAt(folder, branch);
    return {
      kind, branch, commit: branch ? null : head?.commit ?? null, from: !branch && worktree?.branch ? worktree.branch : null, removed: false, folder: cwd,
      tree: tree && this.host.projects.rootIsProject(entry, tree.root) ? { name: tree.name, primary: tree.primary } : tree,
    };
  }

  private treeAt(folder: string, branch: string | null): { root: string; name: string; primary: boolean } | null {
    if (this.trees.has(folder)) return this.trees.get(folder) ?? null;
    const tree = (worktreeModule as unknown as { treeOf?: (folder: string) => { top: string; linked: boolean } | null }).treeOf?.(folder) ?? null;
    const made = tree ? [...this.host.entries.values()].find(entry => entry.worktree && this.topOf(entry) === tree.top) : undefined;
    const found = tree ? { root: tree.top, name: this.treeNameOf(tree.top, branch, made ? this.host.title(made) : null), primary: !tree.linked } : null;
    this.trees.set(folder, found);
    return found;
  }

  private treeNameOf(top: string, branch: string | null, made: string | null): string {
    const name = (worktreeModule as unknown as { treeName?: (tree: { top: string; branch: string | null }, made?: string | null) => string }).treeName;
    return name ? name({ top, branch }, made) : branch ?? made ?? path.basename(top);
  }

  async worktreeStart(id: string): Promise<WorktreeStart> {
    const project = this.host.projects.project(id);
    if (project.connection) throw new PolyError('unavailable', 'This project is on another machine.');
    return worktreeStartOf(primaryOf(project));
  }

  async createChat(id: string, options: CreateChatOptions = {}): Promise<ChatSummary> {
    if (id === this.host.projects.standaloneId()) return this.host.projects.createStandaloneChat();
    const project = this.host.projects.project(id);
    if (project.connection) throw new PolyError('unavailable', 'This project is on another machine.');
    const carried = this.host.remote !== null ? options?.setup : undefined;
    if (carried !== undefined && (typeof carried !== 'string' || carried.length > 10_000)) throw invalid('A setup script is text of at most 10,000 characters.');
    const folder = primaryOf(project);
    const chat = randomUUID();
    const named = (entry: ChatEntry) => {
      if (this.host.projects.owning.get(folder) !== project) this.host.setMeta(entry, { projectId: this.host.projects.idOf(project) });
      return entry;
    };
    if (options?.worktree !== true) {
      if (typeof options?.folder === 'string' && options.folder.trim()) return this.createChatIn(id, options.folder.trim());
      return this.host.summary(named(this.host.newChat(folder, null, chat)));
    }
    const environment = (await import('../final-projects/environments.ts')).readEnvironment(folder);
    const script = environment?.setup ?? (this.host.remote !== null ? carried : project.setup) ?? '';
    this.making.add(chat);
    try {
      const { worktree, refused, fetchWarning } = await createWorktree(folder, chat, this.worktreeRoot(), {
        branch: options?.branch, carry: options?.carry, fetch: this.host.settings.current.upstreamRefresh,
      });
      const entry = named(this.host.newChat(folder, worktree, chat));
      if (refused.length) this.host.notice(entry, notCopied(refused));
      if (fetchWarning) this.host.notice(entry, fetchWarning);
      this.count(chat);
      if (script.trim() && options?.noSetup !== true) this.host.runSetup(entry, script);
      return this.host.summary(entry);
    } finally {
      this.making.delete(chat);
    }
  }

  async listProjectPrs(id: string, query = ''): Promise<PullRequestSummary[]> {
    const project = this.host.projects.project(id);
    if (project.connection) throw new PolyError('unavailable', 'This project is on another machine.');
    const folder = primaryOf(project);
    return listPullRequests({ id, name: project.name, path: folder }, query);
  }

  async createPrChat(id: string, prRef: string, options: { setup?: string; noSetup?: boolean } = {}): Promise<ChatSummary> {
    if (id === this.host.projects.standaloneId()) throw invalid('Choose a project repository to check out a pull request.');
    const project = this.host.projects.project(id);
    if (project.connection) throw new PolyError('unavailable', 'This project is on another machine.');
    const carried = this.host.remote !== null ? options?.setup : undefined;
    if (carried !== undefined && (typeof carried !== 'string' || carried.length > 10_000)) throw invalid('A setup script is text of at most 10,000 characters.');
    const folder = primaryOf(project);
    const pr = await inspectPullRequest({ id, name: project.name, path: folder }, prRef);
    const chat = randomUUID();
    const environment = (await import('../final-projects/environments.ts')).readEnvironment(folder);
    const script = environment?.setup ?? (this.host.remote !== null ? carried : project.setup) ?? '';
    this.making.add(chat);
    try {
      const { worktree, refused } = await createPrWorktree(folder, chat, this.worktreeRoot(), pr);
      const entry = this.host.newChat(folder, worktree, chat);
      if (this.host.projects.owning.get(folder) !== project) this.host.setMeta(entry, { projectId: this.host.projects.idOf(project) });
      const title = `PR #${pr.number}${pr.title ? `: ${pr.title}` : ''}`.slice(0, 200);
      this.host.setMeta(entry, { title: { text: title, by: 'owner' } });
      this.host.savePrLink(chat, pr.url);
      if (refused.length) this.host.notice(entry, notCopied(refused));
      this.count(chat);
      if (script.trim() && options?.noSetup !== true) this.host.runSetup(entry, script);
      this.host.markSummaryPending(entry);
      return this.host.summary(entry);
    } finally {
      this.making.delete(chat);
    }
  }

  async createDetachedReviewChat(entry: ChatEntry): Promise<ChatEntry> {
    if (!entry.worktree && this.host.cwd(entry) === entry.project) return this.host.newChat(entry.project, null);
    const id = randomUUID();
    this.making.add(id);
    try {
      const { worktree, refused } = await createWorktree(this.host.cwd(entry), id, this.worktreeRoot(), { carry: true });
      const review = this.host.newChat(entry.project, worktree, id);
      if (refused.length) this.host.notice(review, notCopied(refused));
      return review;
    } finally {
      this.making.delete(id);
    }
  }

  /** Surface worktree cleanups & refusals in the chat log, engine log, and window notice. */
  worktreeNotice(id: string, stopped: string | null): void {
    const entry = this.host.entries.get(id);
    const title = entry ? this.host.title(entry) || 'New chat' : null;
    const said = stopped === null ? 'Worktree cleaned up. Its folder is in the Trash, and Restore worktree brings its changes back.'
      : `Poly kept this chat's worktree: ${stopped}`;
    if (stopped === null) console.log(`Poly cleaned up the worktree of ${id}: its folder is in the Trash, its snapshot refs/poly/snapshots/${id}.`);
    else console.error(`Poly kept the worktree of ${id}: ${stopped}`);
    if (!entry) {
      if (stopped === null) this.host.emit({ type: 'chat', chat: id, project: '', notice: `A worktree with no chat (${id}) was cleaned up. Its folder is in the Trash.` });
      return;
    }
    if (!this.host.holds(entry)) return;
    this.host.notice(entry, said);
    this.host.emit({ type: 'chat', chat: entry.id, project: this.host.projects.projectOf(entry), notice: `“${title}”: ${stopped === null ? said : `worktree kept. ${stopped}`}` });
  }

  private sharedCheckout(top: string, id: string): boolean {
    return [...this.host.entries.values()].some(e => e.id !== id && !e.meta.archived && e.worktree && (e.worktree.path === top || e.worktree.path.startsWith(top + path.sep)));
  }

  private reviewContains(top: string): (folder: string) => boolean {
    return folder => {
      const relative = path.relative(top, folder);
      return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
    };
  }

  private reviewLinked(top: string): ChatEntry[] {
    const contains = this.reviewContains(top);
    // By the folder it works in and by its own: a chat following another tree still owns its worktree here.
    return [...this.host.entries.values()].filter(entry => contains(this.host.cwd(entry)) || contains(entry.worktree?.path ?? entry.project));
  }

  private reviewWorktreeCandidates(): { id: string; top: string; born: number }[] {
    const found = new Map(this.counted().map(item => [item.top, item]));
    for (const entry of this.host.entries.values()) {
      if (entry.worktree) continue;
      const worktree = this.host.load(entry).reduce<Worktree | null>((last, record) =>
        ((record.type === 'chat' || record.type === 'checkout') && record.worktree ? record.worktree : last), null);
      const top = worktree && this.topOf({ id: entry.id, worktree });
      if (top && isDirectory(top) && isLinkedWorktree(top)) found.set(top, { id: worktree!.owner || entry.id, top, born: 0 });
    }
    return [...found.values()];
  }

  async reviewWorktrees(): ReturnType<Engine['reviewWorktrees']> {
    const rows: ManagedReviewWorktree[] = [];
    const analyzable: { row: ManagedReviewWorktree; top: string; locked: boolean }[] = [];
    for (const item of this.reviewWorktreeCandidates()) {
      const chats = this.reviewLinked(item.top).map(entry => this.host.summary(entry));
      try {
        const { repository, branch, locked } = await reviewWorktreeInfo(item.top);
        const owner = this.host.entries.get(item.id);
        const holder = this.host.projects.holderFor(repository);
        const project = owner && this.host.projects.owning.has(owner.project) ? this.host.projects.projectOf(owner) : holder ? this.host.projects.idOf(holder) : null;
        const madeBy = owner ? { chat: owner.id, title: this.host.title(owner) } : null;
        const name = this.treeNameOf(item.top, branch, madeBy?.title ?? null);
        const row: ManagedReviewWorktree = { id: item.id, path: item.top, repository, branch, project, chats, name, madeBy };
        rows.push(row);
        analyzable.push({ row, top: item.top, locked });
      } catch (error) {
        rows.push({ id: item.id, path: item.top, repository: 'Unknown repository', branch: null, project: null, chats, error: (error as Error).message });
      }
    }
    if (analyzable.length) {
      const analyzed = await analyzeReviewWorktrees(analyzable.map(({ row }) => ({
        id: row.id,
        path: row.path,
        repository: row.repository,
        name: row.name || row.branch || path.basename(row.path),
      }))).catch(() => new Map());
      for (const { row, top, locked } of analyzable) {
        const info = analyzed.get(row.id);
        if (info?.uncommitted !== undefined) row.uncommitted = info.uncommitted;
        if (info?.merged !== undefined) row.merged = info.merged;
        if (info?.conflicts?.length) row.conflicts = info.conflicts;
        row.safeToDelete = Boolean(
          !row.error
          && !locked
          && info?.merged === true
          && info.uncommitted === 0
          && !this.reviewSharedProtection(top)
          && !this.removing.has(row.id)
          && !this.restoring.has(row.id)
          && !this.making.has(row.id)
          && !this.isCheckoutGuarded(top),
        );
      }
    }
    return rows;
  }

  async createReviewWorktreeChat(id: string): Promise<ChatSummary> {
    const item = this.reviewWorktreeCandidates().find(candidate => candidate.id === id);
    if (!item) throw invalid('This managed worktree is no longer available. Refresh the list.');
    if (!isDirectory(item.top) || !isLinkedWorktree(item.top)) throw new PolyError('unavailable', 'This worktree is no longer available. Refresh the list.');
    if (this.removing.has(id) || this.restoring.has(id) || this.isCheckoutGuarded(item.top)) throw new PolyError('unavailable', CLEANUP);
    let info: { repository: string; branch: string | null; locked: boolean };
    try { info = await reviewWorktreeInfo(item.top); }
    catch (error) { throw new PolyError('unavailable', (error as Error).message); }
    const owner = this.host.entries.get(id);
    const project = owner?.project || info.repository;
    if (!this.host.projects.owning.has(project)) this.host.projects.addProject(project);
    const folder = owner?.worktree?.path || item.top;
    return this.host.summary(this.host.newChat(project, { path: folder, branch: info.branch || '', owner: id }));
  }

  async deleteReviewWorktree(id: string, options?: { safeOnly?: boolean }): Promise<void> {
    const safeOnly = options?.safeOnly === true;
    const item = this.reviewWorktreeCandidates().find(candidate => candidate.id === id);
    if (!item) throw invalid('This managed worktree is no longer available. Refresh the list.');
    const checkout = this.reviewContains(item.top);
    const linked = this.reviewLinked(item.top);
    if (linked.some(entry => entry.meta.pinned)) throw invalid('Unpin its chats to delete this worktree.');
    const ids = new Set([id, ...linked.map(entry => entry.id)]);
    if ([...ids].some(key => this.removing.has(key) || this.restoring.has(key)) || this.isCheckoutGuarded(item.top)) throw new PolyError('unavailable', CLEANUP);
    let release = () => {};
    const guard = Object.assign(new Promise<string | null>(resolve => { release = () => resolve(null); }), { checkout });
    for (const key of ids) this.removing.set(key, guard);
    try {
      if (safeOnly) {
        const notSafe = () => new PolyError('conflict', 'This worktree is no longer clean and merged. Refresh the list.');
        if (this.making.has(id) || this.reviewSharedProtection(item.top)) throw notSafe();
        let info: { repository: string; branch: string | null; locked: boolean };
        try { info = await reviewWorktreeInfo(item.top); }
        catch { throw notSafe(); }
        if (info.locked) throw notSafe();
        const analyzed = await analyzeReviewWorktrees([{
          id,
          path: item.top,
          repository: info.repository,
          name: info.branch || path.basename(item.top),
        }]).catch(() => new Map());
        const state = analyzed.get(id);
        if (!state || state.uncommitted !== 0 || state.merged !== true) throw notSafe();
        if (this.making.has(id) || this.reviewSharedProtection(item.top)) throw notSafe();
      }
      for (const entry of linked) if (entry.run) this.host.stopRun(entry, entry.run);
      const ending = [...this.host.procs].filter(proc => ids.has(proc.chat));
      for (const proc of ending) this.host.retire(proc);
      const terminals = this.host.getTerminals();
      await Promise.all([...ending.map(proc => proc.done), ...linked.map(entry => this.host.stopOfflineWork(entry.id)), ...linked.map(entry => terminals.endFor(entry.id)),
        ...[...ids].flatMap(key => [...this.writes.get(key) ?? []].map(write => write.catch(() => {})))]);
      if (linked.some(entry => entry.meta.pinned)) throw invalid('Unpin its chats to delete this worktree.');
      const stopped = await this.removeConfiguredReviewCheckout(item.top, id, 'delete');
      if (stopped !== null) throw new PolyError('unavailable', stopped);
      for (const entry of linked) { this.host.setMeta(entry, { archived: true }); this.host.touched(entry); }
      this.host.index();
    } finally {
      for (const key of ids) if (this.removing.get(key) === guard) this.removing.delete(key);
      release();
    }
  }

  private reviewSharedProtection(top: string, except?: string): boolean {
    const terminals = this.host.getTerminals();
    return this.reviewLinked(top).some(entry => entry.id !== except && (entry.meta.pinned || entry.run !== null || this.host.summary(entry).waiting > 0
      || this.writes.get(entry.id)?.size || [...this.host.procs].some(proc => proc.chat === entry.id && holdsWork(proc)) || this.host.hasOfflineWork(entry.id) || terminals.list(entry.id).length > 0));
  }

  private async removeReviewCheckout(top: string, id: string, reason: 'archive' | 'delete' | 'cleanup', worktree: Worktree | null): Promise<string | null> {
    if (reason !== 'cleanup' && this.reviewLinked(top).some(other => other.id !== id && (!other.meta.archived || other.meta.pinned || other.run || this.writes.get(other.id)?.size))) return null;
    if (this.reviewSharedProtection(top, id)) return 'A linked chat still needs this worktree.';
    const ids = new Set(this.reviewLinked(top).map(entry => entry.id));
    const ending = [...this.host.procs].filter(proc => ids.has(proc.chat));
    for (const proc of ending) this.host.retire(proc);
    await Promise.all([...ending.map(proc => proc.done), ...[...ids].map(chatId => this.host.stopOfflineWork(chatId))]);
    if (this.reviewSharedProtection(top, id)) return 'A linked chat still needs this worktree.';
    return this.removeConfiguredReviewCheckout(top, worktree?.owner || id, reason, this.host.entries.get(id)?.project);
  }

  private async removeConfiguredReviewCheckout(top: string, id: string, reason: 'archive' | 'delete' | 'cleanup', source?: string): Promise<string | null> {
    const project = source ?? this.host.entries.get(id)?.project ?? (await reviewWorktreeInfo(top)).repository;
    await (await import('../final-projects/environments.ts')).cleanupEnvironment(project, top);
    return removeCheckout(top, path.dirname(top), id, reason);
  }

  // A turn, or a sub-agent at work after one (`leftRunning`): an agent at work in the chat's folder now.
  private atWork(entry: ChatEntry): boolean {
    return Boolean(entry.run) || [...this.host.procs].some(proc => proc.chat === entry.id && leftRunning(proc));
  }

  reviewIdle(folder: WorkFolder): void {
    const checkout = (dir: string): string => {
      const real = fs.realpathSync.native(dir);
      for (let at = real; ; at = path.dirname(at)) {
        if (fs.existsSync(path.join(at, '.git'))) return at;
        if (path.dirname(at) === at) return real;
      }
    };
    const target = checkout(folder.path);
    if ([...this.host.entries.values()].some(entry => this.atWork(entry) && checkout(this.host.cwd(entry)) === target)) throw new PolyError('running', 'An agent is working in this folder.');
  }

  async removeWorktree(id: string, reason: 'archive' | 'delete' | 'cleanup', given: string | null = null): Promise<string | null> {
    for (let earlier = this.removing.get(id) ?? this.restoring.get(id); earlier; earlier = this.removing.get(id) ?? this.restoring.get(id)) {
      await earlier.catch(() => {});
    }
    const entry = this.host.entries.get(id) ?? null;
    const worktree = entry && (entry.worktree ?? this.host.load(entry).reduce<Worktree | null>((last, record) =>
      ((record.type === 'chat' || record.type === 'checkout') && record.worktree ? record.worktree : last), null));
    const top = given ?? (worktree ? this.topOf({ id, worktree }) : null);
    if (top) for (const guard of new Set(this.removing.values())) if (guard.checkout?.(top)) await guard;
    const shared = top !== null && this.sharedCheckout(top, id);
    const terminals = this.host.getTerminals();
    const removal = Promise.resolve().then(async () => {
      if (entry) {
        const ending = [...this.host.procs].filter(proc => proc.chat === id);
        for (const proc of ending) this.host.retire(proc);
        const writing = [...this.writes.get(id) ?? []].map(write => write.catch(() => {}));
        await Promise.all([...ending.map(proc => proc.done), this.host.stopOfflineWork(id), terminals.endFor(id), ...writing]);
      }
      if (shared) return null;
      return top !== null && isDirectory(top) ? this.removeReviewCheckout(top, id, reason, worktree) : null;
    });
    this.removing.set(id, Object.assign(removal, { checkout: top && !shared ? this.reviewContains(top) : undefined }));
    try {
      return await removal;
    } catch (error) {
      return (error as Error).message;
    } finally {
      this.removing.delete(id);
      if (entry && this.host.holds(entry)) this.host.markSummaryPending(entry);
    }
  }

  count(made?: string): void {
    this.countAsked ??= new Set();
    if (made) this.countAsked.add(made);
    if (this.counting) return;
    this.counting = true;
    void (async () => {
      while (this.countAsked && !this.host.isClosed()) {
        const asked = this.countAsked;
        this.countAsked = null;
        try {
          await this.countOnce(asked);
        } catch (error) {
          console.error('Poly could not count the worktrees:', (error as Error).message);
        }
      }
      this.counting = false;
    })();
  }

  private async countOnce(asked: Set<string>): Promise<void> {
    if (!this.host.settings.current.autoDeleteWorktrees) return;
    const keep = this.host.settings.current.worktreesToKeep;
    const found = this.counted();
    if (found.length <= keep) return;
    const listed = found.filter(item => !this.spared(item, asked)).sort((a, b) => {
      const ownerless = (item: typeof a) => !this.host.entries.get(item.id)?.worktree;
      if (ownerless(a) !== ownerless(b)) return ownerless(a) ? -1 : 1;
      const order = ownerless(a) ? a.born - b.born : (this.host.entries.get(a.id)?.updatedAt ?? '').localeCompare(this.host.entries.get(b.id)?.updatedAt ?? '');
      return order || a.top.localeCompare(b.top);
    });
    for (const item of listed.slice(0, Math.max(0, listed.length - keep))) {
      if (this.host.isClosed()) return;
      if (this.spared(item, asked)) continue;
      const stopped = await this.removeWorktree(item.id, 'cleanup', item.top);
      this.worktreeNotice(item.id, stopped);
    }
  }

  private counted(): { id: string; top: string; born: number }[] {
    const found: { id: string; top: string; born: number }[] = [];
    const weigh = (id: string, container: string, tops: () => string[]) => {
      try {
        const stat = fs.lstatSync(container);
        if (!stat.isDirectory()) return;
        const listed = tops();
        if (listed.length === 1 && isDirectory(listed[0]) && isLinkedWorktree(listed[0]) && !found.some(item => item.top === listed[0])) {
          found.push({ id, top: listed[0], born: stat.birthtimeMs || stat.ctimeMs });
        }
      } catch {
        // Gone, or not readable: none.
      }
    };
    for (const entry of this.host.entries.values()) {
      const top = this.topOf(entry);
      if (top !== null) weigh(entry.worktree?.owner || entry.id, path.dirname(top), () => [top]);
    }
    const parent = path.join(this.host.root, 'worktrees');
    let names: string[];
    try { names = fs.readdirSync(parent); } catch { return found; }
    for (const id of names) {
      if (!/^[\w-]{1,100}$/.test(id) || this.host.entries.has(id)) continue;
      const container = path.join(parent, id);
      weigh(id, container, () => fs.readdirSync(container).filter(name => name !== '.removing' && fs.lstatSync(path.join(container, name)).isDirectory()).map(name => path.join(container, name)));
    }
    return found;
  }

  private spared(item: { id: string; top: string; born: number }, asked: Set<string>): boolean {
    const { id } = item;
    if (this.reviewSharedProtection(item.top)) return true;
    if (this.removing.has(id) || this.restoring.has(id) || this.making.has(id) || asked.has(id)) return true;
    const entry = this.host.entries.get(id);
    if (!entry?.worktree) return Date.now() - item.born < NEWBORN_MS;
    const terminals = this.host.getTerminals();
    return entry.meta.pinned || entry.run !== null || this.host.summary(entry).waiting > 0
      || [...this.host.procs].some(proc => proc.chat === id && holdsWork(proc)) || this.host.hasOfflineWork(id) || terminals.list(id).length > 0;
  }

  finishRemovals(): void {
    const parent = path.join(this.host.root, 'worktrees');
    let names: string[] = [];
    try { names = fs.readdirSync(parent); } catch { /* None made here. */ }
    const containers = new Map(names.filter(id => /^[\w-]{1,100}$/.test(id)).map(id => [path.join(parent, id), id]));
    for (const entry of this.host.entries.values()) {
      const top = this.topOf(entry);
      if (top !== null) containers.set(path.dirname(top), entry.worktree?.owner || entry.id);
    }
    for (const [container, id] of containers) {
      try {
        if (!fs.lstatSync(container).isDirectory() || !fs.lstatSync(path.join(container, '.removing')).isDirectory()) continue;
      } catch {
        continue;
      }
      finishRemoval(container, this.host.entries.get(id)?.project ?? null)
        .catch(error => console.error(`Poly could not finish removing the worktree of ${id}:`, (error as Error).message));
    }
  }

  async worktreeState(chatId: string): Promise<WorktreeState> {
    const entry = this.host.entry(chatId);
    const cwd = this.host.cwd(entry);
    if (isDirectory(cwd)) return { kind: entry.worktree ? 'available' : 'none' };
    const polyTop = entry.worktree ? this.topOf(entry) : null;
    const polySnapshotId = entry.worktree ? (entry.worktree.owner || entry.id) : null;
    const found = await inspectRecovery({ cwd, polyTop, polySnapshotId, candidates: this.host.projects.candidateRepos(entry) });
    return { ...found, folder: cwd };
  }

  async restoreWorktree(chatId: string): Promise<ChatSummary> {
    const entry = this.host.entry(chatId);
    const restoreId = entry.worktree ? (entry.worktree.owner || entry.id) : entry.id;
    for (;;) {
      const joined = this.restoring.get(restoreId);
      if (joined) {
        await joined;
        return this.host.summary(entry);
      }
      if (this.removing.has(restoreId)) throw new PolyError('unavailable', CLEANUP);
      const state = await this.worktreeState(chatId);
      if (this.restoring.has(restoreId) || this.removing.has(restoreId)) continue;
      if (state.kind === 'available' || state.kind === 'none') return this.host.summary(entry);
      if (state.kind === 'gone') throw new PolyError('unavailable', 'This chat’s working directory no longer exists.');
      if (state.kind !== 'restorable' || !state.recovery) throw new PolyError('unavailable', 'Couldn’t check worktree status.');
      const restore = restoreRecoveredWorktree(state.recovery, this.host.cwd(entry));
      this.restoring.set(restoreId, restore);
      try {
        await restore;
      } finally {
        this.restoring.delete(restoreId);
      }
      this.clearCaches();
      this.host.touched(entry);
      this.host.index();
      return this.host.summary(entry);
    }
  }

  /**
   * Move a chat to another folder. Its idle processes end, as for any change of folder, and
   * with them the work they hold (a running turn, background commands and sub-agents, Claude's scheduled wake-ups and
   * loops, Remote Control): as with archive or delete (`chatWork`), this is refused unless `stop` requests stopping
   * them. A running turn is stopped as Stop stops it (`stopRun`), and the move waits for it to end, as the next turn would
   * otherwise start in the old folder. Moved back into its own worktree, the chat has it again as its own (its cleanup
   * counts it), with the project folder it had there.
   */
  /** The folder a move of the chat names, real and checked as every move checks it; refused in words otherwise. */
  private moveTarget(entry: ChatEntry, given: string): { expanded: string; real: string } {
    const restoreId = entry.worktree ? (entry.worktree.owner || entry.id) : entry.id;
    if (this.removing.has(restoreId) || this.restoring.has(restoreId)) throw new PolyError('unavailable', CLEANUP);
    if (typeof given !== 'string' || !given.trim()) throw invalid('Choose a folder.');
    const raw = given.trim();
    const expanded = raw === '~' ? os.homedir() : raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
    if (!path.isAbsolute(expanded)) throw invalid('Give the folder as an absolute path.');
    let real: string;
    try { real = fs.realpathSync(expanded); } catch { throw new PolyError('unavailable', `There is no folder at ${raw}.`); }
    if (!isDirectory(real)) throw new PolyError('unavailable', `${raw} is not a folder.`);
    if (refusedPaths([expanded, real]).length) throw invalid(`${raw} is in a CLI’s own session store, which Poly leaves to its CLI.`);
    return { expanded, real };
  }

  /**
   * A chat's agent asks to move its own chat (`move_chat` of the `poly-chats` server, `mailbox-service.ts`), as Codex
   * hands a chat off at another chat's asking, but for the asking chat: to a folder or working tree of its project, the
   * check a new chat in a tree has (`createChatIn`). Its turn runs, and a move stops a turn, so the move is made as that
   * turn ends (`afterTurn`), the next turn going on there as after the person's move (`log-derive.ts` `checkout`: Codex
   * keeps its thread, others a new session given the switch note); at once if none runs. A later ask in the same turn
   * replaces an earlier one. Answers the agent in plain words.
   */
  async moveAsked(chatId: string, given: string): Promise<string> {
    const entry = this.host.entry(chatId);
    const { expanded, real } = this.moveTarget(entry, given);
    const project = this.host.projects.project(this.host.projects.projectOf(entry));
    if (this.host.projects.holderFor(expanded, real) !== project && !foldersOf(project).includes(real)) {
      throw invalid("That folder is not one of this project's folders or working trees.");
    }
    if (real === this.host.cwd(entry)) {
      this.asked.delete(chatId);
      return `This chat is in ${real} already.`;
    }
    if (!entry.run) {
      await this.moveChatFolder(chatId, real);
      return `This chat moved to ${real}.`;
    }
    this.asked.set(chatId, real);
    return `This chat moves to ${real} when this turn ends: its next turn goes on there with this conversation. Until then this turn's folder is ${this.host.cwd(entry)}.`;
  }

  /** A turn ended: the move its agent asked for (`moveAsked`) is made, said in the chat; none after the person's Stop. */
  afterTurn(entry: ChatEntry, stopped: boolean): void {
    const folder = this.asked.get(entry.id);
    if (folder === undefined) return;
    this.asked.delete(entry.id);
    if (stopped) {
      this.host.notice(entry, `Not moved to ${folder}, as the agent asked: its turn was stopped.`);
      return;
    }
    this.moveChatFolder(entry.id, folder).then(
      () => this.host.notice(entry, `Moved to ${folder}, as the agent asked.`),
      error => this.host.notice(entry, `Not moved to ${folder}, as the agent asked: ${(error as Error).message}`),
    );
  }

  async moveChatFolder(chatId: string, given: string, options: { stop?: boolean } = {}): Promise<ChatSummary> {
    const entry = this.host.entry(chatId);
    const { expanded, real } = this.moveTarget(entry, given);
    if (real === this.host.cwd(entry)) {
      this.clearCaches();
      this.host.touched(entry);
      return this.host.summary(entry);
    }
    const idle = [...this.host.procs].filter(item => item.chat === entry.id && !item.run);
    const remote = Boolean(entry.meta.remote?.on) && idle.some(proc => proc.agent === 'claude' && !proc.exiting);
    if ((entry.run || remote || idle.some(proc => !proc.exiting && holdsWork(proc)) || this.host.hasOfflineWork(entry.id)) && options.stop !== true) {
      throw new PolyError('running', 'Moving this chat will stop any ongoing work.');
    }
    const run = entry.run;
    if (run) {
      this.host.stopRun(entry, run);
      // Stop is the CLI's interrupt alone (`cancel`); the move ends the turn's process too, as it ends every other: closed,
      // then SIGTERM and SIGKILL 3 s apart (`retire`).
      if (run.proc) this.host.retire(run.proc);
      for (const until = Date.now() + TURN_STOP_MS; entry.run === run && Date.now() < until;) await new Promise(done => setTimeout(done, 50));
      if (entry.run) throw new PolyError('unavailable', 'The turn did not stop in time, so the chat stays in its folder. Try again.');
      if (!this.host.holds(entry)) throw new PolyError('not-found', 'This chat is gone.');
    }
    const ending = [...this.host.procs].filter(item => item.chat === entry.id && !item.run);
    // Remote Control turns off with the process it lives in, as on archive (`stopWork`).
    if (entry.meta.remote?.on) this.host.setMeta(entry, { remote: { on: false, url: null, state: null } });
    for (const proc of ending) this.host.retire(proc);
    await this.host.stopOfflineWork(entry.id);
    const isSide = Boolean(entry.meta.sideParent && !ofSession(entry));
    const destOwner = this.host.projects.owning.get(real) ?? this.host.projects.holderFor(expanded, real);
    const curOwner = entry.meta.projectId !== undefined ? null : this.host.projects.owning.get(entry.project);
    const own = this.ownWorktreeAt(entry, real);
    // The person's move decides the chat's folder: it no longer follows its session's own, nor a side chat its main
    // chat's (`engine.ts` `follow`, `following`), which the session's next report, from where it now works, settles again.
    if (entry.meta.followed !== null) this.host.setMeta(entry, { followed: null });
    this.host.append(entry, own ? { type: 'checkout', worktree: own.worktree, project: own.project, moved: true } : { type: 'checkout', worktree: null, project: real, moved: true });
    if (isSide) {
      // A side chat stays attached to its parent chat's project until promoted, even when moved into another project's folder.
      if (entry.meta.projectId === undefined) {
        const parent = this.host.entries.get(entry.meta.sideParent!);
        const parentOwn = parent && parent.meta.projectId === undefined ? this.host.projects.owning.get(parent.project) : undefined;
        const parentProjectId = parent?.meta.projectId !== undefined
          ? parent.meta.projectId
          : parentOwn ? this.host.projects.idOf(parentOwn) : curOwner ? this.host.projects.idOf(curOwner) : null;
        this.host.setMeta(entry, { projectId: parentProjectId });
      }
    } else if (entry.meta.projectId === undefined && !this.host.projects.owning.has(real)) {
      this.host.setMeta(entry, { projectId: destOwner ? this.host.projects.idOf(destOwner) : curOwner ? this.host.projects.idOf(curOwner) : null });
    }
    this.clearCaches();
    this.host.touched(entry);
    this.host.index();
    return this.host.summary(entry);
  }

  /**
   * The chat's own worktree whose folder is `real` (its `chat` or a `checkout` record set it, and no other chat owns it),
   * with the project folder the chat worked from while in it; null where it had none there.
   */
  private ownWorktreeAt(entry: ChatEntry, real: string): { worktree: Worktree; project: string } | null {
    let project: string | null = null;
    let found: { worktree: Worktree; project: string } | null = null;
    for (const record of this.host.load(entry)) {
      if (record.type === 'chat') project = record.project;
      else if (record.type !== 'checkout') continue;
      else if (record.moved && record.project) project = record.project;
      const worktree = record.worktree;
      if (!worktree || (worktree.owner ?? entry.id) !== entry.id || project === null) continue;
      let at: string;
      try { at = fs.realpathSync(worktree.path); } catch { continue; }
      if (at === real) found = { worktree, project };
    }
    return found;
  }

  async projectTrees(projectId: string): Promise<ProjectTree[]> {
    const project = this.host.projects.project(projectId);
    if (project.connection) throw new PolyError('unavailable', 'This project is on another machine.');
    const list = (worktreeModule as unknown as { workingTrees?: (folder: string, made: (top: string) => string | null) => Promise<ProjectTree[]> }).workingTrees;
    if (!list) throw new PolyError('unavailable', 'This build of Poly cannot do that yet.');
    const made = (top: string) => {
      const chat = [...this.host.entries.values()].find(entry => entry.worktree && this.topOf(entry) === top);
      return chat ? this.host.title(chat) : null;
    };
    const found = new Map<string, ProjectTree>();
    for (const folder of foldersOf(project)) {
      if (!isDirectory(folder)) continue;
      const trees = await list(folder, made).catch(() => [] as ProjectTree[]);
      for (const tree of trees) {
        if (tree.prunable || found.has(tree.top)) continue;
        found.set(tree.top, { ...tree, name: this.treeNameOf(tree.top, tree.branch, made(tree.top)) });
      }
    }
    return [...found.values()].sort((a, b) => Number(b.primary) - Number(a.primary));
  }

  async createChatIn(projectId: string, folder: string): Promise<ChatSummary> {
    const project = this.host.projects.project(projectId);
    if (project.connection) throw new PolyError('unavailable', 'This project is on another machine.');
    if (typeof folder !== 'string' || !path.isAbsolute(folder) || !isDirectory(folder)) throw invalid('Choose a folder that is there.');
    const real = fs.realpathSync(folder);
    if (this.host.projects.holderFor(real) !== project && !foldersOf(project).includes(real)) throw invalid("That folder is not one of this project's folders or working trees.");
    const entry = this.host.newChat(real, null);
    if (!foldersOf(project).includes(real) || this.host.projects.owning.get(real) !== project) this.host.setMeta(entry, { projectId: this.host.projects.idOf(project) });
    this.host.index();
    return this.host.summary(entry);
  }

  async handoff(chatId: string, input: HandoffInput): Promise<ChatSummary> {
    if (!input || typeof input !== 'object') throw invalid('Send an object.');
    if (input.to !== 'worktree' && input.to !== 'local') throw invalid('Hand the chat off to its worktree or its project’s folder.');
    const remotes = this.host.getRemotes();
    const machine = this.host.entries.has(chatId) ? null : remotes.machineOf({ chat: chatId });
    if (machine !== null) {
      const reply = await remotes.request(machine, { method: 'POST', path: `/api/chats/${encodeURIComponent(chatId)}/handoff`, body: JSON.stringify(input) });
      let answer: unknown = null;
      try { answer = JSON.parse(String(reply.body)); } catch { /* Said below by its status. */ }
      if (reply.status !== 200) {
        const said = (answer ?? {}) as { error?: unknown };
        throw Object.assign(new Error(typeof said.error === 'string' ? said.error : `The machine answered ${reply.status}.`), { status: reply.status });
      }
      return answer as ChatSummary;
    }
    const entry = this.host.entry(chatId);
    const from = entry.worktree;
    if (input.to === 'worktree' && from !== null) throw invalid('This chat is already in its worktree.');
    if (input.to === 'local' && from === null) throw invalid('This chat is already in its project’s folder.');
    if (entry.meta.followUps.length) throw invalid('Send or remove queued messages before handing off this chat');
    // A hand-off moves the changes of the chat's own folder; while its session works in a tree it moved to by itself, that
    // is not the folder the chat shows (`engine.ts` `follow`, `following`).
    const shown = this.host.cwd(entry);
    if (shown !== (entry.worktree?.path ?? entry.project)) {
      throw invalid(`The agent's session is working in its own worktree, ${shown}. Ask it to leave that worktree before handing off this chat.`);
    }
    this.checkCheckout(entry.id);
    if (this.reviewRestoring(entry)) throw new PolyError('unavailable', CLEANUP);
    const had = input.to === 'worktree'
      ? this.host.load(entry).reduce<Worktree | null>((last, record) => ((record.type === 'chat' || record.type === 'checkout') && record.worktree ? record.worktree : last), null)
      : null;
    const checkoutRoot = async (folder: string): Promise<string> => {
      const result = await gitIn(folder)(['rev-parse', '--show-toplevel']);
      if (result.status !== 0) throw refusal(result);
      return fs.realpathSync.native(result.stdout.toString('utf8').trim());
    };
    const canonical = (folder: string): string => {
      try { return fs.realpathSync.native(folder); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return path.join(canonical(path.dirname(folder)), path.basename(folder));
      }
    };
    const source = await checkoutRoot(this.host.cwd(entry));
    const root = this.worktreeRoot();
    const destination = input.to === 'local' ? await checkoutRoot(entry.project)
      : had && isDirectory(had.path) ? await checkoutRoot(had.path)
      : canonical(path.join(path.resolve(root), entry.id, path.basename(source)));
    const checkout = (folder: string): boolean => {
      for (let at = canonical(folder); ; at = path.dirname(at)) {
        if (at === source || at === destination) return true;
        if (fs.existsSync(path.join(at, '.git')) || path.dirname(at) === at) return false;
      }
    };
    if (entry.worktree !== from || this.removing.has(entry.id) || this.reviewRestoring(entry)
      || [...this.removing.values()].some(guard => guard.checkout?.(source) || guard.checkout?.(destination))) {
      this.checkCheckout(entry.id, source);
      this.checkCheckout(entry.id, destination);
      throw new PolyError('unavailable', 'This chat moved while its handoff was being prepared. Try again.');
    }
    if ([...this.host.entries.values()].some(other => other.id !== entry.id
      && (this.atWork(other) || this.host.hasOfflineWork(other.id) || this.writes.get(other.id)?.size) && checkout(this.host.cwd(other)))) {
      throw new PolyError('running', 'Another chat is working or writing in the source or destination checkout. Wait for it to finish or stop it before handing off.');
    }
    const terminals = this.host.getTerminals();
    if ([...this.host.entries.values()].some(other => other.id !== entry.id
      && terminals.list(other.id).some(terminal => terminal.exited === null && (checkout(terminal.cwd) || checkout(this.host.cwd(other)))))) {
      throw new PolyError('running', 'Close the other chats’ terminals in the source and destination checkouts before handing off.');
    }
    let release = () => {};
    this.removing.set(entry.id, Object.assign(new Promise<string | null>(resolve => { release = () => resolve(null); }), { checkout }));
    try {
      if (entry.run) this.host.stopRun(entry, entry.run);
      const ending = [...this.host.procs].filter(proc => proc.chat === entry.id);
      for (const proc of ending) this.host.retire(proc);
      await Promise.all([...ending.map(proc => proc.done), this.host.stopOfflineWork(entry.id), terminals.endFor(entry.id), ...[...this.writes.get(entry.id) ?? []].map(write => write.catch(() => {}))]);
      if (entry.run) throw new PolyError('running', 'Wait for the current response to finish before moving this chat');
      let worktree: Worktree | null = null;
      let refused: string[] = [];
      let made = false;
      if (input.to === 'worktree') {
        this.making.add(entry.id);
        try {
          const result = await handOffToWorktree(entry.project, entry.id, root, had, { fetch: this.host.settings.current.upstreamRefresh });
          ({ worktree, refused, made } = result);
          if (result.fetchWarning) this.host.notice(entry, result.fetchWarning);
          const stashed = (result as { stashed?: string }).stashed;
          if (stashed) this.host.notice(entry, stashed);
        } finally {
          this.making.delete(entry.id);
        }
      } else {
        await handOffToLocal(entry.project, (from as Worktree).path, entry.id, input.branch);
      }
      try {
        this.host.append(entry, { type: 'checkout', worktree });
        this.host.append(entry, this.host.metaRecord(entry));
      } catch (error) {
        const words = worktree ? 'Moved git state to the worktree, but couldn’t switch this chat to the new worktree.'
          : 'Moved git state back to local, but couldn’t switch this chat to the local workspace.';
        throw Object.assign(new Error(`${words} ${(error as Error).message}`), { status: 409 });
      }
      if (refused.length) this.host.notice(entry, notCopied(refused));
      if (made) this.count(entry.id);
    } finally {
      this.removing.delete(entry.id);
      release();
    }
    return this.host.summary(entry);
  }
}
