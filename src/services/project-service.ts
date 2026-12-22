// Project registry, folder ownership/holding maps, CRUD, appearance, standalone group,
// environments, ports, folder browsing, and storage usage reporting.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PolyError, type ChatSummary, type FolderListing, type Project, type ProjectAction, type ProjectAppearance,
  type ProjectPorts, type RecordBody, type StorageReport, type Terminals,
} from '../contract.ts';
import type { Environment, listEnvironments } from '../final-projects/environments.ts';
import { ownGit, refusal, type GitResult } from '../git.ts';
import { readJson, writeJson } from '../log.ts';
import { projectPorts } from '../ports.ts';
import { refusedPaths } from '../../server/explorer.ts';
import * as worktreeModule from '../worktree.ts';
import {
  foldersOf, invalid, isDirectory, nearness, primaryOf, projectId, running, storedId,
  type ChatEntry, type Meta, type Proc, type Run, type StoredProject,
} from './engine-types.ts';
import type { SettingsService } from './settings-service.ts';

export function checkActions(actions: unknown): ProjectAction[] {
  if (!Array.isArray(actions) || actions.length > 100 || !actions.every(action => action && typeof action.id === 'string' && action.id && action.id.length <= 100
    && typeof action.name === 'string' && action.name.trim() && action.name.length <= 200 && typeof action.command === 'string' && action.command.trim()
    && action.command.length <= 10_000)) {
    throw invalid('An action has an id, a name and a command.');
  }
  return actions.map(({ id, name, command }) => ({ id, name: name.trim(), command }));
}

export interface ProjectHost {
  root: string;
  remote: string | null;
  projectsFile: string;
  settings: SettingsService;
  entries: Map<string, ChatEntry>;
  procs: Set<Proc>;
  getTerminals: () => Terminals;
  entry: (chatId: string) => ChatEntry;
  title: (entry: ChatEntry) => string;
  summary: (entry: ChatEntry) => ChatSummary;
  tasks: (entry: ChatEntry) => { state: 'running' | 'waiting' | 'done' | 'failed' | 'stopped' }[];
  chatWork: (entry: ChatEntry) => boolean;
  stopRun: (entry: ChatEntry, run: Run) => void;
  retire: (proc: Proc) => void;
  append: (entry: ChatEntry, body: RecordBody) => void;
  newChat: (folder: string, worktree: null) => ChatEntry;
  setMeta: (entry: ChatEntry, patch: Partial<Meta>) => void;
  writeIn: <T>(chatId: string | null, write: () => Promise<T> | T) => Promise<T>;
  index: () => void;
}

export class ProjectService {
  private readonly host: ProjectHost;
  projectList: StoredProject[] = [];
  owning = new Map<string, StoredProject>();
  holding = new Map<string, StoredProject>();
  private ids = new Map<StoredProject, string>();
  private readonly removed = new Map<string, StoredProject>();

  constructor(host: ProjectHost) {
    this.host = host;
    const projects = readJson(host.projectsFile) ?? [];
    if (!Array.isArray(projects) || !projects.every(item => typeof item?.path === 'string' && typeof item?.name === 'string')) {
      throw new Error(`Poly could not read ${host.projectsFile}: it is not a list of folders.`);
    }
    const kept = (projects as StoredProject[]).filter(project => !project.connection || host.settings.current.connections.some(item => item.id === project.connection));
    this.list(kept);
    if (kept.length !== projects.length) writeJson(host.projectsFile, kept);
  }

  private list(projects: StoredProject[]): void {
    this.projectList = projects;
    this.ids = new Map(projects.map(project => [project, storedId(project, project.connection ?? this.host.remote)]));
    this.owning = new Map();
    this.holding = new Map();
    const nearest = (found: Map<string, StoredProject>, folder: string, project: StoredProject) => {
      const known = found.get(folder);
      if (!known || nearness(project, folder) < nearness(known, folder)) found.set(folder, project);
    };
    for (const project of projects.filter(item => !item.connection && !item.standalone)) {
      for (const folder of new Set([...foldersOf(project), project.path, ...(project.former ?? [])])) nearest(this.owning, folder, project);
      for (const folder of foldersOf(project)) nearest(this.holding, folder, project);
    }
  }

  private saveProjects(list: StoredProject[]): void {
    writeJson(this.host.projectsFile, list);
    this.list(list);
    this.host.index();
  }

  namedBy(folder: string): StoredProject | undefined {
    const owner = this.owning.get(folder);
    return owner && nearness(owner, folder) <= 1 ? owner : undefined;
  }

  idOf(project: StoredProject): string {
    if (project.standalone) return `standalone-${project.connection ?? this.host.remote ?? 'local'}`;
    return this.ids.get(project) ?? storedId(project, project.connection ?? this.host.remote);
  }

  standaloneId(): string {
    return `standalone-${this.host.remote ?? 'local'}`;
  }

  standaloneProject(): StoredProject {
    const held = this.projectList.find(item => item.standalone && !item.connection);
    return {
      path: this.host.settings.current.projectlessFolder || os.homedir(),
      name: 'General',
      standalone: true,
      actions: [],
      ...(typeof held?.order === 'number' ? { order: held.order } : {}),
    };
  }

  projectOf(entry: ChatEntry): string {
    if (entry.meta.projectId !== undefined) return entry.meta.projectId ?? this.standaloneId();
    const owner = this.owning.get(entry.project);
    return owner ? this.idOf(owner) : projectId(entry.project, this.host.remote);
  }

  listedEntry(entry: ChatEntry): boolean {
    return entry.meta.projectId === null || (entry.meta.projectId ? this.projectList.some(p => this.idOf(p) === entry.meta.projectId) : this.owning.has(entry.project));
  }

  otherFolders(entry: ChatEntry): string[] {
    const owner = entry.meta.projectId === null ? undefined : entry.meta.projectId ? this.projectList.find(p => this.idOf(p) === entry.meta.projectId) : this.owning.get(entry.project);
    return owner ? foldersOf(owner).filter(folder => folder !== entry.project && isDirectory(folder)) : [];
  }

  holderOf(folder: string): StoredProject | undefined {
    return this.holding.get(folder);
  }

  holderFor(folder: string, real: string | null = null): StoredProject | undefined {
    const exact = this.holderOf(folder) ?? (real ? this.holderOf(real) : undefined);
    if (exact) return exact;
    const resolve = (worktreeModule as unknown as { holderFolder?: (folder: string, folders: readonly string[]) => string | null }).holderFolder;
    if (!resolve) return undefined;
    const held = [...this.holding.keys()];
    const found = resolve(folder, held) ?? (real && real !== folder ? resolve(real, held) : null);
    return found ? this.holding.get(found) : undefined;
  }

  /** `holderFor` for one listing of many sessions (History): the projects' folders resolved once, and each folder's
   *  answer kept for the listing, so no project folder is resolved again per session. The same answers as `holderFor`. */
  holderResolver(): (folder: string, real?: string | null) => StoredProject | undefined {
    const finder = (worktreeModule as unknown as { holderFinder?: (folders: readonly string[]) => (folder: string) => string | null }).holderFinder;
    const find = finder ? finder([...this.holding.keys()]) : null;
    const answers = new Map<string, string | null>();
    const resolve = (folder: string): string | null => {
      if (!find) return null;
      let found = answers.get(folder);
      if (found === undefined) { found = find(folder); answers.set(folder, found); }
      return found;
    };
    return (folder, real = null) => {
      const exact = this.holderOf(folder) ?? (real ? this.holderOf(real) : undefined);
      if (exact) return exact;
      const found = resolve(folder) ?? (real && real !== folder ? resolve(real) : null);
      return found ? this.holding.get(found) : undefined;
    };
  }

  rootIsProject(entry: ChatEntry, root: string): boolean {
    if (this.host.remote) return false;
    const id = entry.meta.projectId;
    const project = id === null ? this.standaloneProject() : id !== undefined ? this.projectList.find(item => this.idOf(item) === id) : this.owning.get(entry.project);
    return project !== undefined && primaryOf(project) === root;
  }

  candidateRepos(entry: ChatEntry): string[] {
    const out: string[] = [];
    const add = (folder: string | null | undefined) => { if (folder && isDirectory(folder) && !out.includes(folder)) out.push(folder); };
    add(entry.project);
    const pid = this.projectOf(entry);
    const ownProject = this.projectList.find(item => this.idOf(item) === pid);
    if (ownProject && !ownProject.connection && !ownProject.standalone) {
      for (const folder of foldersOf(ownProject)) add(folder);
    }
    for (const project of this.projectList) {
      if (project.connection || project.standalone || project === ownProject) continue;
      for (const folder of foldersOf(project)) add(folder);
    }
    return out;
  }

  private inRepository(folder: string): boolean {
    for (let at = folder; ; at = path.dirname(at)) {
      if (fs.existsSync(path.join(at, '.git'))) return true;
      if (path.dirname(at) === at) return false;
    }
  }

  private projectUpdatedAt(project: StoredProject): string | undefined {
    const id = this.idOf(project);
    let latest = project.updatedAt;
    for (const entry of this.host.entries.values()) if (this.projectOf(entry) === id && (!latest || entry.updatedAt > latest)) latest = entry.updatedAt;
    return latest;
  }

  private toProject(stored: StoredProject, index: number): Project {
    const remote = Boolean(stored.connection);
    const primary = primaryOf(stored);
    return {
      id: this.idOf(stored), path: primary, name: stored.name, available: !remote && isDirectory(primary),
      repo: !remote && this.inRepository(primary),
      pinned: stored.pinned === true, order: typeof stored.order === 'number' ? stored.order : index, actions: stored.actions ?? [],
      folders: foldersOf(stored).map(folder => ({ path: folder, name: path.basename(folder) || folder, available: !remote && isDirectory(folder), primary: folder === primary })),
      connection: stored.connection ?? null, setup: stored.setup ?? '',
      ...(stored.standalone ? { standalone: true } : {}), ...(stored.source ? { source: stored.source } : {}),
      ...(stored.appearance ? { appearance: stored.appearance } : {}), updatedAt: this.projectUpdatedAt(stored),
    };
  }

  private shown(): StoredProject[] {
    return [
      ...this.projectList.filter(project => (!project.standalone || Boolean(project.connection))
        && (!project.connection || this.host.settings.current.connections.some(item => item.id === project.connection))),
      ...([...this.host.entries.values()].some(e => e.meta.projectId === null) ? [this.standaloneProject()] : []),
    ];
  }

  projects(): Project[] {
    return this.shown().map(project => this.toProject(project, this.projectList.indexOf(project)));
  }

  project(id: string): StoredProject {
    if (id === this.standaloneId()) return this.standaloneProject();
    const project = this.shown().find(item => this.idOf(item) === id);
    if (!project) throw new PolyError('not-found', 'There is no such project.');
    return project;
  }

  folderAt(given: unknown): string {
    if (typeof given !== 'string' || !path.isAbsolute(given)) throw invalid('Give the folder as an absolute path.');
    let real: string;
    try { real = fs.realpathSync(given); } catch { throw new PolyError('unavailable', `There is no folder at ${given}.`); }
    if (!isDirectory(real)) throw new PolyError('unavailable', `${given} is not a folder.`);
    return real;
  }

  addProject(folder: string, name?: string, options: { folders?: string[]; connection?: string; source?: string } = {}): Project {
    if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 200)) throw invalid('A project name is 1 to 200 characters.');
    if (!options || typeof options !== 'object') throw invalid('Send an object.');
    if (options.source !== undefined && options.connection === undefined) return this.importProject(folder, name, options.folders, options.source);
    const orders = this.projects().map(project => project.order);
    const order = orders.length ? Math.max(...orders) + 1 : 0;
    if (options.connection !== undefined) {
      if (typeof folder !== 'string' || !path.posix.isAbsolute(folder)) throw invalid('Give the folder as an absolute path.');
      if (!this.host.settings.current.connections.some(item => item.id === options.connection)) throw new PolyError('not-found', 'There is no such connection.');
      const there = this.shown().find(project => project.connection === options.connection && project.path === folder);
      if (there) return this.toProject(there, this.projectList.indexOf(there));
      const project: StoredProject = {
        path: folder, name: name?.trim() || path.posix.basename(folder) || folder, pinned: false, order, actions: [], connection: options.connection,
      };
      this.saveProjects([...this.projectList, project]);
      return this.toProject(project, this.projectList.indexOf(project));
    }
    const real = this.folderAt(folder);
    const named = this.namedBy(real);
    if (named && foldersOf(named).includes(real)) return this.toProject(named, this.projectList.indexOf(named));
    const tree = (worktreeModule as unknown as { treeOf?: (folder: string) => { main: string; linked: boolean } | null }).treeOf?.(real);
    const mainHolder = !named && tree?.linked ? this.holderFor(real) : undefined;
    if (mainHolder) return this.toProject(mainHolder, this.projectList.indexOf(mainHolder));
    if (named) {
      const back: StoredProject = { ...named, folders: [...foldersOf(named), real], former: (named.former ?? []).filter(item => item !== real) };
      this.saveProjects(this.projectList.map(item => (item === named ? back : item)));
      return this.toProject(back, this.projectList.indexOf(back));
    }
    if (options.folders !== undefined && !Array.isArray(options.folders)) throw invalid('Give the other folders as a list of absolute paths.');
    const others: string[] = [];
    for (const given of options.folders ?? []) {
      const other = this.folderAt(given);
      if (other !== real && !others.includes(other)) others.push(other);
    }
    const project: StoredProject = {
      path: real, name: name?.trim() || path.basename(real) || real, pinned: false, order, actions: [],
      ...(others.length ? { folders: [real, ...others], primary: real } : {}),
    };
    this.saveProjects([...this.projectList, project]);
    return this.toProject(project, this.projectList.indexOf(project));
  }

  private importProject(folder: string, name: string | undefined, given: unknown, source: unknown): Project {
    if (typeof source !== 'string' || !/^[a-z-]{1,20}:[^\s]{1,200}$/.test(source)) throw invalid('An imported project names its source as app:id.');
    if (given !== undefined && !Array.isArray(given)) throw invalid('Give the other folders as a list of absolute paths.');
    const resolve = (item: unknown): string => {
      if (typeof item !== 'string' || !path.isAbsolute(item)) throw invalid('Give the folder as an absolute path.');
      try { return this.folderAt(item); } catch { return path.resolve(item); }
    };
    const kept = this.projectList.find(project => !project.connection && !project.standalone && project.source === source);
    if (kept) return this.toProject(kept, this.projectList.indexOf(kept));
    const primary = resolve(folder);
    const called = name?.trim() || path.basename(primary) || primary;
    const earlier = this.namedBy(primary);
    if (earlier && !earlier.source && earlier.name === called) return this.toProject(earlier, this.projectList.indexOf(earlier));
    const folders = [primary];
    for (const item of (given as unknown[] | undefined) ?? []) {
      const other = resolve(item);
      if (!folders.includes(other)) folders.push(other);
    }
    const orders = this.projects().map(project => project.order);
    const project: StoredProject = {
      path: primary, name: called, pinned: false, order: orders.length ? Math.max(...orders) + 1 : 0, actions: [], source,
      ...(folders.length > 1 ? { folders, primary } : {}),
    };
    this.saveProjects([...this.projectList, project]);
    return this.toProject(project, this.projectList.indexOf(project));
  }

  private refolder(project: StoredProject, patch: { folders?: unknown; primary?: unknown }): Pick<StoredProject, 'folders' | 'primary' | 'former'> {
    if (project.connection) throw invalid('This project’s folders are on another machine; change them there.');
    const current = foldersOf(project);
    const wanted = patch.folders ?? current;
    if (!Array.isArray(wanted) || !wanted.length) throw invalid('A project has one folder or more.');
    const folders: string[] = [];
    const given = new Map<string, string>();
    for (const item of wanted) {
      const folder = typeof item === 'string' && current.includes(item) ? item : this.folderAt(item);
      if (folders.includes(folder)) throw invalid(`${String(item)} is already one of this project's folders.`);
      folders.push(folder);
      given.set(String(item), folder);
    }
    const old = primaryOf(project);
    let primary: string;
    if (patch.primary === undefined) primary = folders.includes(old) ? old : folders[0];
    else {
      if (typeof patch.primary !== 'string') throw invalid('The primary folder is one of the project\'s folders.');
      primary = given.get(patch.primary) ?? patch.primary;
      if (!folders.includes(primary)) throw invalid('The primary folder is one of the project\'s folders.');
    }
    const other = this.namedBy(primary);
    if (other && other !== project && primary !== old) throw invalid(`${primary} is already set up for ${other.name}. Choose a different folder or remove that setup first.`);
    const former = [...new Set([...(project.former ?? []), ...current])].filter(folder => !folders.includes(folder));
    return { folders, primary, former };
  }

  updateProject(id: string, patch: Partial<Pick<Project, 'name' | 'pinned' | 'order' | 'actions' | 'setup'>> & { folders?: string[]; primary?: string }): Project {
    const project = this.project(id);
    if (!patch || typeof patch !== 'object') throw invalid('Send an object.');
    if (project.standalone) {
      if ((['name', 'pinned', 'actions', 'setup', 'folders', 'primary'] as const).some(key => patch[key] !== undefined)) {
        throw invalid('Standalone chats are a group, not a project.');
      }
      if (patch.order === undefined) return this.toProject(project, project.connection ? this.projectList.indexOf(project) : -1);
      if (typeof patch.order !== 'number' || !Number.isFinite(patch.order)) throw invalid('A project\'s place is a number.');
      if (project.connection) {
        const next: StoredProject = { ...project, order: patch.order, updatedAt: new Date().toISOString() };
        const list = this.projectList.map(item => (item === project ? next : item));
        this.saveProjects(list);
        return this.toProject(next, list.indexOf(next));
      }
      const existing = this.projectList.find(item => item.standalone && !item.connection);
      const next: StoredProject = { path: project.path, name: 'General', standalone: true, order: patch.order, actions: [] };
      const list = existing ? this.projectList.map(item => (item === existing ? next : item)) : [...this.projectList, next];
      this.saveProjects(list);
      return this.toProject(next, -1);
    }
    const next: StoredProject = { ...project, order: this.toProject(project, this.projectList.indexOf(project)).order, updatedAt: new Date().toISOString() };
    if (patch.folders !== undefined || patch.primary !== undefined) Object.assign(next, this.refolder(project, patch));
    if (patch.name !== undefined) {
      if (typeof patch.name !== 'string' || !patch.name.trim() || patch.name.length > 200) throw invalid('A project name is 1 to 200 characters.');
      next.name = patch.name.trim();
    }
    if (patch.pinned !== undefined) {
      if (typeof patch.pinned !== 'boolean') throw invalid('A project is pinned or not.');
      next.pinned = patch.pinned;
    }
    if (patch.order !== undefined) {
      if (typeof patch.order !== 'number' || !Number.isFinite(patch.order)) throw invalid('A project\'s place is a number.');
      next.order = patch.order;
    }
    if (patch.actions !== undefined) next.actions = checkActions(patch.actions);
    if (patch.setup !== undefined) {
      if (typeof patch.setup !== 'string' || patch.setup.length > 10_000) throw invalid('A setup script is text of at most 10,000 characters.');
      if (patch.setup.trim()) next.setup = patch.setup;
      else delete next.setup;
    }
    const list = this.projectList.map(item => (item === project ? next : item));
    this.saveProjects(list);
    this.moveChats(project, next);
    return this.toProject(next, list.indexOf(next));
  }

  private moveChats(before: StoredProject, after: StoredProject): void {
    const gone = foldersOf(before).filter(folder => !foldersOf(after).includes(folder) && !isDirectory(folder));
    const added = foldersOf(after).filter(folder => !foldersOf(before).includes(folder) && isDirectory(folder));
    if (gone.length !== 1 || added.length !== 1) return;
    const [from, to] = [gone[0], added[0]];
    for (const entry of this.host.entries.values()) {
      if (entry.worktree || entry.project !== from) continue;
      if (entry.run) continue;
      this.host.append(entry, { type: 'checkout', worktree: null, project: to, moved: true });
      for (const proc of [...this.host.procs].filter(item => item.chat === entry.id && !item.run)) this.host.retire(proc);
    }
    this.host.index();
  }

  removeProject(id: string, options: { stop?: boolean } = {}): void {
    const project = this.project(id);
    if (project.standalone) throw invalid('Move or delete individual standalone chats.');
    const chats = [...this.host.entries.values()].filter(entry => this.projectOf(entry) === id);
    if (chats.some(entry => this.host.chatWork(entry)) && options?.stop !== true) throw new PolyError('running', 'Removing will stop any ongoing work.');
    for (const entry of chats) if (entry.run) this.host.stopRun(entry, entry.run);
    this.saveProjects(this.projectList.filter(item => item !== project));
    this.removed.set(id, project);
    for (const proc of this.host.procs) if (chats.some(entry => entry.id === proc.chat)) this.host.retire(proc);
    const terminals = this.host.getTerminals();
    for (const entry of chats) void terminals.endFor(entry.id);
  }

  restoreProject(id: string): Project {
    const kept = typeof id === 'string' ? this.removed.get(id) : undefined;
    if (!kept) throw new PolyError('not-found', 'There is no removed project to put back.');
    if (this.projectList.some(project => this.idOf(project) === id)) throw invalid(`${kept.name} is in the sidebar again.`);
    const free = (folder: string) => Boolean(kept.connection) || !this.namedBy(folder);
    const old = primaryOf(kept);
    const primary = free(old) ? old : foldersOf(kept).find(free);
    if (!primary) throw invalid(`Every folder of ${kept.name} is set up for another project now.`);
    const back: StoredProject = primary === old ? { ...kept } : { ...kept, folders: foldersOf(kept), primary };
    this.removed.delete(id);
    this.saveProjects([...this.projectList, back]);
    const restored = this.projectList.find(project => this.idOf(project) === id) ?? back;
    return this.toProject(restored, this.projectList.indexOf(restored));
  }

  keepRemoteStandalone(machine: string, project: Project): void {
    if (!project.standalone || project.id !== `standalone-${machine}` || !path.posix.isAbsolute(project.path)
      || !this.host.settings.current.connections.some(c => c.id === machine)) throw invalid('The machine returned an invalid standalone group.');
    const held = this.projectList.find(p => p.standalone && p.connection === machine);
    if (held?.path === project.path) return;
    const next: StoredProject = {
      path: project.path, name: 'General', standalone: true, connection: machine, actions: [],
      ...(typeof held?.order === 'number' ? { order: held.order } : {}),
    };
    this.saveProjects(held ? this.projectList.map(p => (p === held ? next : p)) : [...this.projectList, next]);
  }

  projectAppearance(id: string, value: ProjectAppearance): Project {
    const project = this.project(id);
    if (!value || !['folder', 'code', 'terminal', 'globe', 'pencil', 'branch'].includes(value.icon) || !['default', 'red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink'].includes(value.color)) throw invalid('Choose a project icon and color.');
    let emoji: string | undefined;
    if (value.emoji != null && value.emoji !== '') {
      if (typeof value.emoji !== 'string') throw invalid('Choose a single emoji for the project icon.');
      const trimmed = value.emoji.trim();
      if (trimmed !== '') {
        if (/[<>&\x00-\x1f\x7f]/.test(trimmed) || trimmed.length > 32) throw invalid('Choose a single emoji for the project icon.');
        const segments = [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(trimmed)];
        if (segments.length !== 1 || !/(?:\p{Extended_Pictographic}|\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3)/u.test(trimmed)) throw invalid('Choose a single emoji for the project icon.');
        emoji = trimmed;
      }
    }
    const appearance: ProjectAppearance = { icon: value.icon, color: value.color, ...(emoji ? { emoji } : {}) };
    const next = { ...project, appearance, updatedAt: new Date().toISOString() };
    this.saveProjects(this.projectList.map(p => (p === project ? next : p)));
    return this.toProject(next, this.projectList.indexOf(next));
  }

  async moveChatProject(chatId: string, target: string | null, options?: string[] | { folders?: string[]; mode?: 'keep-folder' | 'switch-folder' }): Promise<{ chat?: ChatSummary; folders?: string[] }> {
    return this.host.writeIn(chatId, async () => {
      const entry = this.host.entry(chatId);
      const folders = Array.isArray(options) ? options : options?.folders;
      const mode = Array.isArray(options) ? 'keep-folder' : (options?.mode ?? 'keep-folder');
      if (mode !== 'keep-folder' && mode !== 'switch-folder') throw invalid('Choose whether to keep this chat’s folder or switch to the project’s folder.');
      const idle = [...this.host.procs].filter(item => item.chat === chatId && !item.run);
      const remote = Boolean(entry.meta.remote?.on) && idle.some(proc => proc.agent === 'claude' && !proc.exiting);
      if (entry.run || remote || this.host.tasks(entry).some(task => running(task as Parameters<typeof running>[0]))) {
        throw new PolyError('running', 'Stop ongoing work before moving this chat.');
      }
      if (target !== null && typeof target !== 'string') throw invalid('Choose a project or no project.');
      const project = target === null ? null : this.project(target);
      if (project?.connection || project?.standalone) throw invalid('Choose a project on the same machine.');
      if (mode === 'switch-folder') {
        if (!project) throw invalid('Choose a project to switch folders to.');
        const primary = this.folderAt(primaryOf(project));
        if (entry.meta.remote?.on) this.host.setMeta(entry, { remote: { on: false, url: null, state: null } });
        for (const proc of this.host.procs) if (proc.chat === chatId) this.host.retire(proc);
        if (entry.meta.followed !== null) this.host.setMeta(entry, { followed: null });
        if (entry.project !== primary || entry.worktree !== null) {
          this.host.append(entry, { type: 'checkout', worktree: null, project: primary, moved: true });
        }
        this.host.setMeta(entry, { projectId: target });
        this.host.index();
        return { chat: this.host.summary(entry) };
      }
      if (project) {
        const missing = [...new Set([entry.project, ...this.otherFolders(entry)])].filter(p => !foldersOf(project).includes(p));
        if (missing.length && (!Array.isArray(folders) || missing.some(p => !folders.includes(p)) || folders.some(p => !missing.includes(p)))) return { folders: missing };
        if (missing.length) this.updateProject(target!, { folders: [...foldersOf(project), ...missing] });
      }
      if (entry.meta.remote?.on) this.host.setMeta(entry, { remote: { on: false, url: null, state: null } });
      for (const proc of this.host.procs) if (proc.chat === chatId) this.host.retire(proc);
      this.host.setMeta(entry, { projectId: target });
      this.host.index();
      return { chat: this.host.summary(entry) };
    });
  }

  createStandaloneChat(): ChatSummary {
    const folder = this.standaloneProject().path;
    if (!fs.existsSync(folder)) fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const entry = this.host.newChat(this.folderAt(folder), null);
    this.host.setMeta(entry, { projectId: null });
    this.host.index();
    return this.host.summary(entry);
  }

  /**
   * Makes a new project's folder, and any of its parents not there yet (as Codex, T3 Code and VS Code do for a typed
   * path): under the nearest folder that exists, its links followed. A folder or file already there is refused, never
   * reused. With `gitInit`, runs the person's own `git init` in it, no commit and no file written; a failed init leaves the
   * folder made and answers why, for the project to be added anyway.
   */
  async createProjectFolder(folder: string, { gitInit = false }: { gitInit?: boolean } = {}): Promise<string | null> {
    if (typeof folder !== 'string' || !path.isAbsolute(folder)) throw invalid('Give the new folder as an absolute path.');
    const given = path.resolve(folder);
    const rest = [path.basename(given)];
    let nearest = path.dirname(given);
    while (!fs.lstatSync(nearest, { throwIfNoEntry: false }) && path.dirname(nearest) !== nearest) {
      rest.unshift(path.basename(nearest));
      nearest = path.dirname(nearest);
    }
    const target = path.join(this.folderAt(nearest), ...rest);
    if (refusedPaths([folder, target]).length) throw invalid('Choose a project folder outside private and runtime folders.');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      fs.mkdirSync(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      throw invalid(`There is already a ${fs.statSync(target, { throwIfNoEntry: false })?.isDirectory() ? 'folder' : 'file'} at ${target}.`);
    }
    if (!gitInit) return null;
    let init: GitResult;
    try { init = await ownGit(target, ['init']); } catch (error) { return `Made ${target}, but git init did not run: ${(error as Error).message}`; }
    return init.status === 0 ? null : `Made ${target}, but git init failed: ${refusal(init).message}`;
  }

  async projectEnvironments(id: string, key?: string): Promise<ReturnType<typeof listEnvironments>> {
    const project = this.project(id);
    const env = await import('../final-projects/environments.ts');
    if (key !== undefined) {
      const selected = env.selectEnvironment(primaryOf(project), key);
      this.updateProject(id, { setup: selected.setup, actions: selected.actions });
    }
    return env.listEnvironments(primaryOf(project));
  }

  async projectEnvironment(id: string, value?: unknown): Promise<Environment> {
    const project = this.project(id);
    if (project.connection) throw invalid('Use the project’s own machine.');
    const env = await import('../final-projects/environments.ts');
    if (value !== undefined) {
      const checked = env.checkEnvironment(value);
      checkActions(checked.actions);
      const saved = env.saveEnvironment(primaryOf(project), value);
      this.updateProject(id, { setup: saved.setup, actions: saved.actions });
      return saved;
    }
    return env.readEnvironment(primaryOf(project)) ?? { name: 'Default', setup: project.setup ?? '', cleanup: '', actions: project.actions ?? [] };
  }

  projectPorts(id: string): Promise<ProjectPorts> {
    // The provider workers: each agent CLI is one's direct child, and its ports are its own, not the project's (`ports.ts`).
    const workers = new Set([...this.host.procs].map(proc => proc.child.pid).filter((pid): pid is number => typeof pid === 'number'));
    return projectPorts(primaryOf(this.project(id)), workers);
  }

  async listFolders(given: string): Promise<FolderListing> {
    if (typeof given !== 'string' || !given.trim()) throw invalid('Enter a full folder path to browse.');
    const typed = given === '~' || given.startsWith('~/') ? path.join(os.homedir(), given.slice(1)) : given;
    if (!path.isAbsolute(typed)) throw invalid('Enter a full folder path to browse.');
    const folder = path.resolve(typed);
    if (refusedPaths([folder]).length) throw invalid(`${folder} is in a CLI's own session store, which Poly leaves to its CLI.`);
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(folder, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') throw new PolyError('unavailable', `There is no folder at ${folder}.`);
      throw error;
    }
    const named = await Promise.all(entries.map(async entry => {
      const full = path.join(folder, entry.name);
      if (refusedPaths([full]).length) return null;
      if (entry.isDirectory()) return entry.name;
      if (!entry.isSymbolicLink()) return null;
      return (await fs.promises.stat(full).then(stat => stat.isDirectory(), () => false)) ? entry.name : null;
    }));
    const folders = named.filter((name): name is string => name !== null).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const parent = path.dirname(folder);
    return { path: folder, parent: parent === folder ? null : parent, folders };
  }

  async storageUsage(): Promise<StorageReport> {
    const { measured } = await import('../final-frame/storage.ts');
    const folders: StorageReport['folders'] = [];
    let rootBytes = 0;
    for (const name of await fs.promises.readdir(this.host.root)) {
      const file = path.join(this.host.root, name);
      const stat = await fs.promises.lstat(file);
      if (stat.isDirectory()) folders.push(await measured(name, file));
      else if (stat.isFile() || stat.isSymbolicLink()) rootBytes += stat.size;
    }
    folders.push({ label: 'Files directly in the data folder', path: this.host.root, bytes: rootBytes, error: null });
    const external = new Set([...this.host.entries.values()].flatMap(entry => (entry.worktree ? [entry.worktree.path] : [])));
    if (this.host.settings.current.worktreeRoot) external.add(this.host.settings.current.worktreeRoot);
    const roots = [...external].filter(folder => folder !== this.host.root && !folder.startsWith(`${this.host.root}${path.sep}`));
    for (const folder of roots.filter(folder => !roots.some(other => other !== folder && folder.startsWith(`${other}${path.sep}`)))) {
      folders.push(await measured('Worktrees', folder));
    }
    const chats: StorageReport['chats'] = [];
    for (const entry of this.host.entries.values()) {
      const size = await measured(this.host.title(entry), entry.file);
      chats.push({ id: entry.id, title: this.host.title(entry), updatedAt: entry.updatedAt, archived: entry.meta.archived, bytes: size.bytes, error: size.error });
    }
    return { at: new Date().toISOString(), folders, chats };
  }
}
