// Side-by-side agent output comparison built directly on Poly's forks, isolated Git worktrees, and native CLI turns.
// Sends zero hidden instructions or wrapper text to agents (sole existing exception: Poly's standard switch note when a
// forked chat moves to a different harness).
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  PolyError, type Access, type Agent, type Approval, type BranchChatInput, type BranchPoint, type ChatSummary,
  type CompareCreateInput, type CompareCreateResult, type CompareGroupStatus, type CompareMeta, type CompareMode,
  type ComparePeerStatus, type CompareResolveInput, type CompareResolveResult, type CompareTarget,
  type CreateChatOptions, type LogRecord, type RecordBody, type Selection, type SendInput,
} from './contract.ts';
import { gitIn, workspaceGit } from './git.ts';
import { worktreeStartOf } from './worktree.ts';
import {
  EFFORTS, IMAGE_NAME, invalid, isDirectory, type ChatEntry, type Meta, type Of, type SendAnswer,
} from './services/engine-types.ts';
import { derive, shown, withdrawnOf, type Derived } from './services/log-derive.ts';
import type { SettingsService } from './services/settings-service.ts';

const MAX_TARGETS = 3;
const MIN_TARGETS = 2;
const SKIP_FORK_RECORD_TYPES = new Set([
  'chat', 'meta', 'checkout', 'session', 'remote-fork', 'rewind', 'selection', 'restore', 'rewind-undo', 'note-edit',
]);

export interface CompareHost {
  entries: Map<string, ChatEntry>;
  settings: SettingsService;
  agents: () => { id: string; name: string; installed: boolean }[];
  entry: (chatId: string) => ChatEntry;
  projectFolder: (projectId: string) => string;
  projectOf: (entry: ChatEntry) => string;
  cwd: (entry: ChatEntry) => string;
  title: (entry: ChatEntry) => string;
  summary: (entry: ChatEntry) => ChatSummary;
  load: (entry: ChatEntry) => LogRecord[];
  wholeRecords: (entry: ChatEntry) => LogRecord[];
  pick: (d: Derived, input: Partial<Selection>) => Selection;
  append: (entry: ChatEntry, body: RecordBody) => void;
  setMeta: (entry: ChatEntry, patch: Partial<Meta>) => void;
  touched: (entry: ChatEntry) => void;
  index: () => void;
  chatWork: (entry: ChatEntry) => boolean;
  attachments: (entry: ChatEntry) => string;
  audio: (chatId: string, file: string) => { type: string; data: Buffer };
  branchPoints: (chatId: string) => BranchPoint[];
  branchDestination: (source: ChatEntry, worktree: boolean) => Promise<ChatEntry>;
  writeIn: <T>(chatId: string | null, write: () => Promise<T> | T) => Promise<T>;
  createChat: (projectId: string, options?: CreateChatOptions) => Promise<ChatSummary>;
  forkChat: (chatId: string, input: BranchChatInput) => Promise<ChatSummary>;
  select: (chatId: string, input: Partial<Selection>) => Promise<unknown>;
  send: (chatId: string, input: SendInput) => Promise<SendAnswer>;
  updateChat: (chatId: string, patch: { title?: string; pinned?: boolean; archived?: boolean; tags?: string[]; stop?: boolean }) => Promise<ChatSummary>;
  discardChat: (id: string) => Promise<void>;
}

const cleanModelLabel = (model: string | null | undefined): string => {
  if (!model) return '';
  const at = model.lastIndexOf('@');
  const bare = at > 0 ? model.slice(0, at) : model;
  return bare.trim();
};

const shortPromptTitle = (text: string): string => {
  const line = text.replace(/\s+/g, ' ').trim();
  if (!line) return 'Compare';
  return line.length > 64 ? `${line.slice(0, 63).trimEnd()}…` : line;
};

const validAccess = (value: unknown): Access | undefined => (value === 'read' || value === 'edit' ? value : undefined);
const validApproval = (value: unknown): Approval | undefined =>
  (value === 'cli' || value === 'ask' || value === 'auto' || value === 'full' ? value : undefined);

async function readHeadCommit(folder: string): Promise<string | null> {
  if (!isDirectory(folder)) return null;
  try {
    const out = await gitIn(folder, { timeout: 5000 })(['rev-parse', 'HEAD']);
    if (out.status !== 0) return null;
    const sha = out.stdout.toString('utf8').trim();
    return /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

async function countAheadCommits(folder: string, baseCommit: string | null | undefined): Promise<number | null> {
  if (!baseCommit || !isDirectory(folder)) return null;
  try {
    const out = await gitIn(folder, { timeout: 5000 })(['rev-list', '--count', `${baseCommit}..HEAD`]);
    if (out.status !== 0) return null;
    const parsed = Number.parseInt(out.stdout.toString('utf8').trim(), 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  } catch {
    return null;
  }
}

export function normalizeCompareMeta(raw: unknown): CompareMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.group !== 'string' || !obj.group) return null;
  const mode: CompareMode = obj.mode === 'worktree' ? 'worktree' : 'shared';
  const peers = Array.isArray(obj.peers) ? obj.peers.filter((id): id is string => typeof id === 'string' && id.length > 0) : [];
  if (!peers.length) return null;
  const source = typeof obj.source === 'string' && obj.source ? obj.source : null;
  const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim().slice(0, 120) : undefined;
  const baseCommit = typeof obj.baseCommit === 'string' && /^[0-9a-f]{7,64}$/i.test(obj.baseCommit) ? obj.baseCommit : null;
  return {
    group: obj.group,
    source,
    mode,
    peers,
    ...(label ? { label } : {}),
    ...(baseCommit ? { baseCommit } : {}),
  };
}

export class CompareService {
  private readonly host: CompareHost;

  constructor(host: CompareHost) {
    this.host = host;
  }

  private slotLabel(target: CompareTarget): string {
    const explicit = typeof target.label === 'string' ? target.label.trim() : '';
    if (explicit) return explicit.slice(0, 120);
    const agentName = this.host.settings.name(target.agent);
    const model = cleanModelLabel(target.model);
    return model ? `${agentName} · ${model}` : agentName;
  }

  private validateTargets(raw: unknown): CompareTarget[] {
    if (!Array.isArray(raw) || raw.length < MIN_TARGETS || raw.length > MAX_TARGETS) {
      throw invalid(`Choose ${MIN_TARGETS} or ${MAX_TARGETS} agents to compare.`);
    }
    const available = new Map(this.host.agents().map(item => [item.id, item]));
    return raw.map((item, index) => {
      if (!item || typeof item !== 'object') throw invalid(`Target ${index + 1} is invalid.`);
      const target = item as CompareTarget;
      if (typeof target.agent !== 'string' || !this.host.settings.known(target.agent)) {
        throw invalid(`Target ${index + 1} names an unknown agent.`);
      }
      const info = available.get(target.agent);
      if (info && !info.installed) {
        throw new PolyError('not-installed', `${info.name} is not installed on this machine.`);
      }
      if (target.model !== undefined && target.model !== null && (typeof target.model !== 'string' || target.model.length > 200)) {
        throw invalid(`Target ${index + 1} has an invalid model name.`);
      }
      if (target.effort !== undefined && target.effort !== null && (typeof target.effort !== 'string' || !EFFORTS.includes(target.effort))) {
        throw invalid(`Target ${index + 1} has an invalid effort level.`);
      }
      if (target.speed !== undefined && target.speed !== null && (typeof target.speed !== 'string' || target.speed.length > 200)) {
        throw invalid(`Target ${index + 1} has an invalid speed.`);
      }
      const model = typeof target.model === 'string' && target.model.trim() ? target.model.trim() : null;
      const speed = typeof target.speed === 'string' && target.speed.trim() ? target.speed.trim() : null;
      return {
        agent: target.agent,
        model,
        effort: target.effort ?? null,
        access: validAccess(target.access),
        approval: validApproval(target.approval),
        speed,
        plan: target.plan === true,
        ...(target.options && typeof target.options === 'object' && !Array.isArray(target.options) ? { options: { ...target.options } } : {}),
        ...(typeof target.label === 'string' && target.label.trim() ? { label: target.label.trim().slice(0, 120) } : {}),
      };
    });
  }

  /** Fallback history copy when forking from a non-native reply (e.g. ACP) onto the same agent. */
  private async copyFork(source: ChatEntry, turnId: string, agent: Agent, worktree: boolean): Promise<ChatSummary> {
    return this.host.writeIn(source.id, async () => {
      const all = this.host.wholeRecords(source);
      const end = all.find((record): record is Of<'turn-end'> => record.type === 'turn-end' && record.turn === turnId);
      if (!end) throw invalid('Choose a completed reply to fork from.');
      const records = shown(all.filter(record => record.seq <= end.seq), withdrawnOf(all));
      const entry = await this.host.branchDestination(source, worktree);
      try {
        const targetFolder = this.host.attachments(entry);
        const copied = new Set<string>();
        for (const record of records) {
          if (record.type !== 'message') continue;
          for (const image of record.images ?? []) {
            if (!IMAGE_NAME.test(image) || copied.has(image)) continue;
            fs.mkdirSync(targetFolder, { recursive: true, mode: 0o700 });
            fs.copyFileSync(path.join(this.host.attachments(source), image), path.join(targetFolder, image));
            copied.add(image);
          }
          for (const file of record.audio ?? []) {
            if (copied.has(file)) continue;
            const audio = this.host.audio(source.id, file);
            fs.mkdirSync(targetFolder, { recursive: true, mode: 0o700 });
            fs.writeFileSync(path.join(targetFolder, file), audio.data, { mode: 0o600 });
            copied.add(file);
          }
        }
        for (const record of records) {
          if (SKIP_FORK_RECORD_TYPES.has(record.type)) continue;
          const { seq: _seq, at: _at, ...body } = record;
          this.host.append(entry, body);
        }
        this.host.append(entry, { type: 'selection', ...this.host.pick(derive(records), { agent }) });
        this.host.setMeta(entry, {
          title: { text: this.host.title(source).slice(0, 200), by: 'owner' },
          forkedFrom: { chat: source.id, title: this.host.title(source), forked: Boolean(source.meta.forkedFrom) },
          ...(source.meta.projectId !== undefined ? { projectId: source.meta.projectId } : {}),
        });
        return this.host.summary(entry);
      } catch (error) {
        await this.host.discardChat(entry.id).catch(() => {});
        throw error;
      }
    });
  }

  async create(input: CompareCreateInput): Promise<CompareCreateResult> {
    if (!input || typeof input !== 'object') throw invalid('Provide compare parameters.');
    const targets = this.validateTargets(input.targets);
    const mode: CompareMode = input.mode === 'worktree' ? 'worktree' : input.mode === 'shared' ? 'shared' : (() => {
      throw invalid('Choose worktree or shared compare mode.');
    })();
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    const sourceEntry = typeof input.sourceChatId === 'string' && input.sourceChatId.trim()
      ? this.host.entry(input.sourceChatId.trim())
      : null;
    if (sourceEntry?.meta.sideParent) throw invalid('Compare starts from a main chat, not a side chat.');

    const projectId = sourceEntry ? this.host.projectOf(sourceEntry) : (typeof input.projectId === 'string' ? input.projectId.trim() : '');
    if (!projectId) throw invalid('Choose a project for the comparison.');

    const probeFolder = sourceEntry ? this.host.cwd(sourceEntry) : this.host.projectFolder(projectId);
    if (mode === 'worktree') {
      const start = await worktreeStartOf(probeFolder);
      if (!start.available) {
        throw invalid('Isolated worktrees require a Git repository with at least one commit. Choose Shared folder instead.');
      }
    }

    // Fork from a completed reply when sourceChatId has history; otherwise create fresh chats in the project.
    let forkPoint: BranchPoint | null = null;
    if (sourceEntry) {
      const points = this.host.branchPoints(sourceEntry.id);
      if (points.length) {
        forkPoint = input.turn ? points.find(p => p.turn === input.turn) ?? null : points.at(-1) ?? null;
        if (input.turn && !forkPoint) throw invalid('Choose a completed reply to fork from.');
      }
    }

    const group = randomUUID();
    const created: { entry: ChatEntry; target: CompareTarget; label: string; baseCommit: string | null }[] = [];
    const baseTitle = forkPoint && sourceEntry
      ? this.host.title(sourceEntry).slice(0, 120)
      : shortPromptTitle(prompt);

    try {
      for (const target of targets) {
        let summary: ChatSummary;
        if (forkPoint && sourceEntry) {
          if (target.agent !== forkPoint.agent || forkPoint.native) {
            summary = await this.host.forkChat(sourceEntry.id, {
              turn: forkPoint.turn,
              worktree: mode === 'worktree',
              agent: target.agent,
            });
          } else {
            summary = await this.copyFork(sourceEntry, forkPoint.turn, target.agent, mode === 'worktree');
          }
        } else {
          summary = await this.host.createChat(projectId, {
            worktree: mode === 'worktree',
            ...(mode === 'worktree' && typeof input.branch === 'string' && input.branch.trim() ? { branch: input.branch.trim() } : {}),
            ...(mode === 'worktree' && input.carry === true ? { carry: true } : {}),
          });
        }
        const entry = this.host.entry(summary.id);
        const label = this.slotLabel(target);
        const baseCommit = mode === 'worktree' ? await readHeadCommit(this.host.cwd(entry)) : null;
        created.push({ entry, target, label, baseCommit });
      }

      const peerIds = created.map(item => item.entry.id);
      for (const item of created) {
        const defaultAccess: Access = mode === 'shared' ? 'read' : 'edit';
        const selectionPatch: Partial<Selection> = {
          agent: item.target.agent,
          model: item.target.model ?? null,
          effort: item.target.effort ?? null,
          access: item.target.access ?? defaultAccess,
          ...(item.target.approval ? { approval: item.target.approval } : {}),
          speed: item.target.speed ?? null,
          plan: item.target.plan === true,
          ...(item.target.options ? { options: item.target.options } : {}),
        };
        await this.host.select(item.entry.id, selectionPatch);
        const titleText = `${baseTitle} · ${item.label}`.slice(0, 200);
        const compareMeta: CompareMeta = {
          group,
          source: forkPoint && sourceEntry ? sourceEntry.id : null,
          mode,
          peers: peerIds,
          label: item.label,
          ...(item.baseCommit ? { baseCommit: item.baseCommit } : {}),
        };
        this.host.setMeta(item.entry, {
          title: { text: titleText, by: 'owner' },
          compare: compareMeta,
        });
        this.host.touched(item.entry);
      }
      this.host.index();
    } catch (error) {
      for (const item of created) {
        await this.host.discardChat(item.entry.id).catch(() => {});
      }
      this.host.index();
      throw error;
    }

    // Fan out the exact user prompt simultaneously across all targets with zero injected text.
    const sends: CompareCreateResult['sends'] = {};
    if (prompt) {
      await Promise.all(created.map(async item => {
        const defaultAccess: Access = mode === 'shared' ? 'read' : 'edit';
        try {
          const answer = await this.host.send(item.entry.id, {
            text: prompt,
            agent: item.target.agent,
            model: item.target.model ?? null,
            effort: item.target.effort ?? null,
            access: item.target.access ?? defaultAccess,
            ...(item.target.approval ? { approval: item.target.approval } : {}),
            speed: item.target.speed ?? null,
            plan: item.target.plan === true,
            ...(item.target.options ? { options: item.target.options } : {}),
          });
          sends[item.entry.id] = { ok: true, turn: answer.turn };
        } catch (error) {
          sends[item.entry.id] = { ok: false, error: (error as Error).message };
        }
      }));
    }

    return {
      group,
      mode,
      chats: created.map(item => this.host.summary(item.entry)),
      sends,
    };
  }

  private groupEntries(group: string): ChatEntry[] {
    const found = [...this.host.entries.values()].filter(entry => entry.meta.compare?.group === group);
    if (!found.length) throw new PolyError('not-found', 'Compare group not found.');
    const order = found[0].meta.compare?.peers ?? [];
    const rank = (id: string) => {
      const idx = order.indexOf(id);
      return idx >= 0 ? idx : order.length;
    };
    return found.sort((a, b) => rank(a.id) - rank(b.id) || a.createdAt.localeCompare(b.createdAt));
  }

  async status(group: string): Promise<CompareGroupStatus> {
    if (typeof group !== 'string' || !group.trim()) throw invalid('Name the compare group.');
    const entries = this.groupEntries(group.trim());
    const firstMeta = entries[0].meta.compare!;
    const mode = firstMeta.mode;
    const source = firstMeta.source;

    // Cache git reads by folder so shared-folder compares run git status at most once.
    const gitByFolder = new Map<string, Promise<{ available: boolean; totalChanges: number; paths: string[]; branch: string | null }>>();
    const readFolderGit = (folder: string) => {
      let pending = gitByFolder.get(folder);
      if (!pending) {
        pending = (async () => {
          if (!isDirectory(folder)) return { available: false, totalChanges: 0, paths: [], branch: null };
          try {
            const read = await workspaceGit([{ id: 'compare', name: path.basename(folder), path: folder }], { count: true });
            const repo = read.repositories[0];
            if (!repo?.available) return { available: false, totalChanges: 0, paths: [], branch: null };
            return {
              available: true,
              totalChanges: repo.totalChanges,
              paths: repo.changes.slice(0, 10).map(change => change.path),
              branch: repo.branch,
            };
          } catch {
            return { available: false, totalChanges: 0, paths: [], branch: null };
          }
        })();
        gitByFolder.set(folder, pending);
      }
      return pending;
    };

    const peers: ComparePeerStatus[] = await Promise.all(entries.map(async entry => {
      const summary = this.host.summary(entry);
      const d = derive(this.host.load(entry));
      const cwd = this.host.cwd(entry);
      const git = await readFolderGit(cwd);
      const isolatedWorktree = mode === 'worktree'
        && Boolean(entry.worktree)
        && (!entry.worktree?.owner || entry.worktree.owner === entry.id);
      const aheadCommits = isolatedWorktree && git.available
        ? await countAheadCommits(cwd, entry.meta.compare?.baseCommit)
        : null;
      const dirtyFiles = git.available ? git.totalChanges : null;
      // Fail closed when an isolated worktree exists on disk and Git status or ahead-commit count cannot be verified.
      const hasUnreviewedWork = isolatedWorktree && isDirectory(cwd)
        && (!git.available || aheadCommits === null || (dirtyFiles ?? 0) > 0 || aheadCommits > 0);
      return {
        id: entry.id,
        title: summary.title,
        agent: summary.agent ?? d.selection?.agent ?? null,
        model: d.selection?.model ?? null,
        label: entry.meta.compare?.label ?? null,
        status: summary.status,
        last: summary.last,
        worktree: summary.worktree,
        cwd,
        branch: summary.checkout.branch ?? git.branch ?? null,
        running: this.host.chatWork(entry),
        dirtyFiles,
        changedPaths: git.paths,
        aheadCommits,
        hasUnreviewedWork,
        archived: entry.meta.archived,
      };
    }));

    return { group: group.trim(), mode, source, peers };
  }

  async resolve(group: string, input: CompareResolveInput): Promise<CompareResolveResult> {
    if (!input || typeof input !== 'object' || typeof input.winnerId !== 'string' || !input.winnerId.trim()) {
      throw invalid('Choose which chat to keep.');
    }
    const winnerId = input.winnerId.trim();
    const disposition = input.disposition === 'keep-all' ? 'keep-all' : 'archive';
    const current = await this.status(group);
    if (!current.peers.some(peer => peer.id === winnerId)) {
      throw new PolyError('not-found', 'That chat is not part of this compare group.');
    }
    const winner = this.host.entry(winnerId);

    if (disposition === 'keep-all') {
      for (const peer of current.peers) {
        const entry = this.host.entries.get(peer.id);
        if (!entry) continue;
        this.host.setMeta(entry, { compare: null });
        this.host.touched(entry);
      }
      this.host.index();
      return {
        resolved: true,
        group: current.group,
        winnerId,
        winner: this.host.summary(winner),
        closedIds: [],
      };
    }

    const activeLosers = current.peers.filter(peer => peer.id !== winnerId && !peer.archived);
    const riskyLosers = activeLosers.filter(peer => peer.running || peer.hasUnreviewedWork);
    if (input.force !== true && riskyLosers.length > 0) {
      return {
        needsConfirm: true,
        group: current.group,
        winnerId,
        losers: activeLosers,
        riskyLosers,
      };
    }

    const closedIds: string[] = [];
    const losersToClear: ChatEntry[] = [];
    for (const peer of current.peers) {
      if (peer.id === winnerId) continue;
      const entry = this.host.entries.get(peer.id);
      if (!entry) continue;
      if (!entry.meta.archived) {
        await this.host.updateChat(entry.id, { archived: true, stop: true });
        closedIds.push(entry.id);
      }
      losersToClear.push(entry);
    }

    // Clear compare metadata only after archiving succeeds so a partial failure never leaves the group half-resolved.
    for (const entry of losersToClear) {
      this.host.setMeta(entry, { compare: null });
      this.host.touched(entry);
    }
    this.host.setMeta(winner, { compare: null });
    this.host.touched(winner);

    this.host.index();
    return {
      resolved: true,
      group: current.group,
      winnerId,
      winner: this.host.summary(winner),
      closedIds,
    };
  }
}
