// Side-by-side agent output comparison built directly on Poly's forks, isolated Git worktrees, and native CLI turns.
// Sends zero hidden instructions or wrapper text to agents (sole existing exception: Poly's standard switch note when a
// forked chat moves to a different harness).
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  PolyError, type BranchChatInput, type BranchPoint, type ChatSummary,
  type CompareCreateInput, type CompareCreateResult, type CompareGroupStatus, type CompareImageInput, type CompareMeta,
  type CompareMode, type ComparePeerStatus, type CompareResolveInput, type CompareResolveResult, type CompareSendInput,
  type CompareSendPeerResult, type CompareSendResult, type CompareTarget, type CreateChatOptions, type FollowUp,
  type FollowUpInput, type LogRecord, type Selection, type SendInput,
} from './contract.ts';
import { isEffort } from './final-machines/permissions.ts';
import { gitIn, workspaceGit } from './git.ts';
import { worktreeStartOf } from './worktree.ts';
import {
  IMAGE_TYPES, invalid, isDirectory, type ChatEntry, type Meta, type SendAnswer,
} from './services/engine-types.ts';
import { derive, titled, titleOf } from './services/log-derive.ts';
import type { SettingsService } from './services/settings-service.ts';

const MAX_TARGETS = 3;
const MIN_TARGETS = 2;

export interface CompareHost {
  entries: Map<string, ChatEntry>;
  settings: SettingsService;
  agents: () => { id: string; name: string; installed: boolean; modes?: { read?: string } }[];
  entry: (chatId: string) => ChatEntry;
  projectFolder: (projectId: string) => string;
  projectOf: (entry: ChatEntry) => string;
  cwd: (entry: ChatEntry) => string;
  title: (entry: ChatEntry) => string;
  summary: (entry: ChatEntry) => ChatSummary;
  load: (entry: ChatEntry) => Promise<LogRecord[]>;
  setMeta: (entry: ChatEntry, patch: Partial<Meta>) => void;
  touched: (entry: ChatEntry) => void;
  index: () => void;
  chatWork: (entry: ChatEntry) => boolean;
  isRunning: (entry: ChatEntry) => boolean;
  isPaused: (entry: ChatEntry) => boolean;
  isAtLimit: (entry: ChatEntry) => boolean;
  attachments: (entry: ChatEntry) => string;
  /** Where a chat keeps an image; refused where it keeps none of that name. */
  imageFile: (chatId: string, file: string) => string;
  /** Keeps an image for a chat: another chat's kept one, one by its path, or its bytes. */
  keepImage: (chatId: string, image: CompareImageInput) => Promise<string>;
  branchPoints: (chatId: string) => Promise<BranchPoint[]>;
  branchDestination: (source: ChatEntry, worktree: boolean) => Promise<ChatEntry>;
  writeIn: <T>(chatId: string | null, write: () => Promise<T> | T) => Promise<T>;
  createChat: (projectId: string, options?: CreateChatOptions) => Promise<ChatSummary>;
  forkChat: (chatId: string, input: BranchChatInput) => Promise<ChatSummary>;
  select: (chatId: string, input: Partial<Selection>) => Promise<unknown>;
  send: (chatId: string, input: SendInput) => Promise<SendAnswer>;
  sendWait: (chatId: string, input: SendInput) => Promise<SendAnswer>;
  addFollowUp: (chatId: string, input: FollowUpInput) => Promise<FollowUp>;
  updateChat: (
    chatId: string,
    patch: { title?: string; pinned?: boolean; archived?: boolean; tags?: string[]; stop?: boolean },
    onWorktreeRefused?: (reason: string) => void,
  ) => Promise<ChatSummary>;
  discardChat: (id: string) => Promise<void>;
}

const cleanModelLabel = (model: string | null | undefined): string => {
  if (!model) return '';
  const at = model.lastIndexOf('@');
  const bare = at > 0 ? model.slice(0, at) : model;
  return bare.trim();
};

/** A comparison's name from its prompt, on one line. */
const promptTitle = (text: string): string => titleOf(titled(text).replace(/\s+/g, ' ')) || 'Compare';

async function gitLine(folder: string, args: string[]): Promise<string | null> {
  if (!isDirectory(folder)) return null;
  const out = await gitIn(folder)(args);
  return out.status === 0 ? out.stdout.toString('utf8').trim() : null;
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
  private readonly resolving = new Set<string>();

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

  private validateTargets(raw: unknown, mode: CompareMode): CompareTarget[] {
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
      if (mode === 'shared' && target.agent !== 'claude' && target.agent !== 'codex' && target.agent !== 'antigravity' && !info?.modes?.read) {
        throw invalid(`${info?.name ?? this.host.settings.name(target.agent)} has no read-only mode, so it can’t run in a shared folder.`);
      }
      if (target.model !== undefined && target.model !== null && (typeof target.model !== 'string' || target.model.length > 200)) {
        throw invalid(`Target ${index + 1} has an invalid model name.`);
      }
      if (target.effort !== undefined && target.effort !== null && !isEffort(target.agent, target.effort)) {
        throw invalid(`Target ${index + 1} has an invalid effort level.`);
      }
      let options: Record<string, string | null> | undefined;
      if (target.options !== undefined) {
        if (!target.options || typeof target.options !== 'object' || Array.isArray(target.options)) {
          throw invalid(`Target ${index + 1} has invalid options.`);
        }
        const entries = Object.entries(target.options);
        if (entries.length > 50 || !entries.every(([id, value]) => id.length <= 200 && (value === null || (typeof value === 'string' && value.length <= 1000)))) {
          throw invalid(`Target ${index + 1} has invalid options.`);
        }
        const readMode = info?.modes?.read;
        const cleaned: Record<string, string | null> = {};
        for (const [key, value] of entries) {
          if (mode === 'shared' && (key === 'mode' || key === 'modes') && value !== null && value !== readMode) continue;
          cleaned[key] = value;
        }
        if (Object.keys(cleaned).length) options = cleaned;
      }
      const model = typeof target.model === 'string' && target.model.trim() ? target.model.trim() : null;
      return {
        agent: target.agent,
        model,
        effort: target.effort ?? null,
        ...(options ? { options } : {}),
        ...(typeof target.label === 'string' && target.label.trim() ? { label: target.label.trim().slice(0, 120) } : {}),
      };
    });
  }

  private validateImages(raw: unknown): CompareImageInput[] {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) throw invalid('Images are a list.');
    const allowedMimes = new Set(Object.values(IMAGE_TYPES));
    return raw.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw invalid('Send an image.');
      const entry = item as CompareImageInput;
      if (entry.name !== undefined && entry.name !== null && (typeof entry.name !== 'string' || entry.name.length > 1000)) {
        throw invalid('Give each image a valid name.');
      }
      const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : undefined;
      const chatId = typeof entry.chatId === 'string' ? entry.chatId.trim() : '';
      const file = typeof entry.file === 'string' ? entry.file.trim() : '';
      if (chatId && file) {
        this.host.imageFile(chatId, file);
        return { chatId, file, ...(name ? { name } : {}) };
      }
      const localPath = typeof entry.path === 'string' ? entry.path.trim() : '';
      if (localPath) return { path: localPath, ...(name ? { name } : {}) };
      const rawData = typeof entry.data === 'string' ? entry.data.trim() : '';
      if (rawData) {
        let type = typeof entry.type === 'string' ? entry.type.trim().toLowerCase() : '';
        let data = rawData;
        if (data.startsWith('data:')) {
          const match = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(data);
          if (!match) throw invalid('Send a valid base64 image.');
          if (!type) type = match[1].trim().toLowerCase();
          data = match[2];
        }
        if (!allowedMimes.has(type)) throw invalid('An image is a PNG, JPEG, GIF or WebP.');
        if (!data.trim()) throw invalid('The image is empty.');
        return { type, data, ...(name ? { name } : {}) };
      }
      throw invalid('Send an image.');
    });
  }

  private cleanupAttachments(target: ChatEntry, files: string[]): void {
    if (!files.length) return;
    const folder = this.host.attachments(target);
    for (const file of files) {
      try { fs.unlinkSync(path.join(folder, file)); } catch { /* best-effort cleanup */ }
    }
  }

  private async materializeImages(target: ChatEntry, images: CompareImageInput[]): Promise<{ images: string[]; imageNames: string[] }> {
    const files: string[] = [];
    try {
      for (const image of images) files.push(await this.host.keepImage(target.id, image));
    } catch (error) {
      this.cleanupAttachments(target, files);
      throw error;
    }
    return { images: files, imageNames: images.map(image => (image.name ?? image.file ?? (image.path ? path.basename(image.path) : 'image')).slice(0, 1000)) };
  }

  async create(input: CompareCreateInput): Promise<CompareCreateResult> {
    if (!input || typeof input !== 'object') throw invalid('Provide compare parameters.');
    const mode: CompareMode = input.mode === 'worktree' ? 'worktree' : input.mode === 'shared' ? 'shared' : (() => {
      throw invalid('Choose worktree or shared compare mode.');
    })();
    const targets = this.validateTargets(input.targets, mode);
    const images = this.validateImages(input.images);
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
        throw invalid('Isolated worktrees require a Git repository with at least one commit. Choose This folder instead.');
      }
    }

    // Fork from a completed reply when sourceChatId has history: `turn`'s, else the last before `before`'s turn (none: fresh
    // chats, as for a chat with no reply), else the latest; reject an unknown turn even on empty chats.
    let forkPoint: BranchPoint | null = null;
    const wantedTurn = typeof input.turn === 'string' ? input.turn.trim() : '';
    const beforeTurn = typeof input.before === 'string' ? input.before.trim() : '';
    if ((wantedTurn || beforeTurn) && !sourceEntry) throw invalid('Choose a chat to fork from.');
    if (sourceEntry) {
      const points = await this.host.branchPoints(sourceEntry.id);
      if (wantedTurn) {
        forkPoint = points.find(p => p.turn === wantedTurn) ?? null;
        if (!forkPoint) throw invalid('Choose a completed reply to fork from.');
      } else if (beforeTurn) {
        const turns = derive(await this.host.load(sourceEntry)).turns;
        const at = turns.findIndex(info => info.rec.turn === beforeTurn);
        if (at < 0) throw invalid('Choose a message of this chat.');
        const earlier = new Set(turns.slice(0, at).map(info => info.rec.turn));
        forkPoint = points.findLast(p => earlier.has(p.turn)) ?? null;
      } else if (points.length) {
        forkPoint = points.at(-1) ?? null;
      }
    }

    const available = new Map(this.host.agents().map(item => [item.id, item]));
    const group = randomUUID();
    const created: {
      entry: ChatEntry;
      target: CompareTarget;
      label: string;
      baseCommit: string | null;
      selectionPatch: Partial<Selection>;
    }[] = [];
    const baseTitle = forkPoint && sourceEntry
      ? this.host.title(sourceEntry).slice(0, 120)
      : promptTitle(prompt);
    const sends: CompareCreateResult['sends'] = {};

    try {
      for (const target of targets) {
        let summary: ChatSummary;
        if (forkPoint && sourceEntry) {
          summary = await this.host.forkChat(sourceEntry.id, { turn: forkPoint.turn, worktree: mode === 'worktree', agent: target.agent });
        } else if (sourceEntry) {
          // Nothing to fork yet: fresh chats where the source is, its folder or a worktree made from it, as a fork's.
          summary = this.host.summary(await this.host.writeIn(sourceEntry.id, () => this.host.branchDestination(sourceEntry, mode === 'worktree')));
        } else {
          summary = await this.host.createChat(projectId, {
            worktree: mode === 'worktree',
            ...(mode === 'worktree' && typeof input.branch === 'string' && input.branch.trim() ? { branch: input.branch.trim() } : {}),
            ...(mode === 'worktree' && typeof input.setup === 'string' ? { setup: input.setup } : {}),
          });
        }
        const entry = this.host.entry(summary.id);
        const label = this.slotLabel(target);
        const baseCommit = mode === 'worktree' ? await gitLine(this.host.cwd(entry), ['rev-parse', 'HEAD']) : null;
        let options = target.options ? { ...target.options } : undefined;
        if (mode === 'shared') {
          const readMode = available.get(target.agent)?.modes?.read;
          if (target.agent !== 'claude' && target.agent !== 'codex' && target.agent !== 'antigravity') {
            // Clear any inherited or Settings `start`/`agentDefaults` write mode (`engine.ts` `pick()` strips null keys
            // before validation and JSONL persistence).
            for (const modeKey of ['mode', 'modes'] as const) {
              if (!options || options[modeKey] !== readMode) {
                options = { ...options, [modeKey]: null };
              }
            }
          }
        }
        // Its Settings defaults as given, with its CLI's own permissions, or read-only in the shared folder.
        const selectionPatch: Partial<Selection> = {
          agent: target.agent,
          model: target.model ?? null,
          effort: target.effort ?? null,
          access: mode === 'shared' ? 'read' : 'edit',
          approval: mode === 'shared' ? 'manual' : 'cli',
          speed: null,
          plan: false,
          ...(options ? { options: options as Record<string, string> } : {}),
        };
        created.push({ entry, target, label, baseCommit, selectionPatch });
      }

      const peerIds = created.map(item => item.entry.id);
      for (const item of created) {
        await this.host.select(item.entry.id, item.selectionPatch);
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

      // Fan out the exact user prompt and attachments simultaneously across all targets with zero injected text.
      if (prompt || images.length) {
        const refusals: unknown[] = [];
        await Promise.all(created.map(async item => {
          let materialized: { images: string[]; imageNames: string[] } | null = null;
          try {
            materialized = images.length ? await this.materializeImages(item.entry, images) : null;
            const answer = await this.host.send(item.entry.id, {
              ...(prompt ? { text: prompt } : {}),
              ...(materialized ? { images: materialized.images, imageNames: materialized.imageNames } : {}),
              ...item.selectionPatch,
            });
            sends[item.entry.id] = { ok: true, turn: answer.turn };
          } catch (error) {
            if (materialized) this.cleanupAttachments(item.entry, materialized.images);
            sends[item.entry.id] = { ok: false, error: (error as Error).message };
            refusals.push(error);
          }
        }));
        // None took it: no comparison, the draft still in the box it was sent from, as a refused send leaves it.
        if (refusals.length === created.length) throw refusals[0];
      }
    } catch (error) {
      for (const item of created) {
        await this.host.discardChat(item.entry.id).catch(() => {});
      }
      this.host.index();
      throw error;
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
      const d = derive(await this.host.load(entry));
      const cwd = this.host.cwd(entry);
      const git = await readFolderGit(cwd);
      const isolatedWorktree = mode === 'worktree'
        && Boolean(entry.worktree)
        && (!entry.worktree?.owner || entry.worktree.owner === entry.id);
      const base = entry.meta.compare?.baseCommit;
      const ahead = isolatedWorktree && git.available && base ? await gitLine(cwd, ['rev-list', '--count', `${base}..HEAD`]) : null;
      const aheadCommits = ahead === null ? null : Number(ahead);
      const dirtyFiles = git.available ? git.totalChanges : null;
      const changedPaths = git.paths;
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
        changedPaths,
        aheadCommits,
        hasUnreviewedWork,
        archived: entry.meta.archived,
      };
    }));

    return { group: group.trim(), mode, source, peers };
  }

  async send(group: string, input: CompareSendInput): Promise<CompareSendResult> {
    if (typeof group !== 'string' || !group.trim()) throw invalid('Name the compare group.');
    if (!input || typeof input !== 'object') throw invalid('Provide a message to send.');
    if (input.text !== undefined && input.text !== null && typeof input.text !== 'string') throw invalid('A message is text.');
    const text = typeof input.text === 'string' ? input.text : '';
    const images = this.validateImages(input.images);
    if (!text.trim() && !images.length) throw invalid('Write a message, or add an image.');

    const groupId = group.trim();
    const peers = this.groupEntries(groupId).filter(entry => !entry.meta.archived);
    if (!peers.length) throw new PolyError('not-found', 'Compare group has no active chats.');

    const results: Record<string, CompareSendPeerResult> = {};
    await Promise.all(peers.map(async entry => {
      let materialized: { images: string[]; imageNames: string[] } | null = null;
      try {
        if (this.host.isAtLimit(entry) && !this.host.isRunning(entry)) {
          results[entry.id] = { ok: false, skipped: true, reason: 'limit', error: 'At usage limit' };
          return;
        }
        materialized = images.length ? await this.materializeImages(entry, images) : null;
        const payload = {
          ...(text ? { text } : {}),
          ...(materialized ? { images: materialized.images, imageNames: materialized.imageNames } : {}),
        };
        if (this.host.isRunning(entry)) {
          await this.host.addFollowUp(entry.id, payload);
          results[entry.id] = { ok: true, queued: true, reason: 'running' };
          return;
        }
        if (this.host.isPaused(entry)) {
          await this.host.addFollowUp(entry.id, payload);
          results[entry.id] = { ok: true, queued: true, reason: 'paused' };
          return;
        }
        try {
          const answer = await this.host.sendWait(entry.id, payload);
          results[entry.id] = { ok: true, turn: answer.turn };
        } catch (error) {
          if (error instanceof PolyError && error.code === 'running') {
            await this.host.addFollowUp(entry.id, payload);
            results[entry.id] = { ok: true, queued: true, reason: 'running' };
            return;
          }
          throw error;
        }
      } catch (error) {
        if (materialized) this.cleanupAttachments(entry, materialized.images);
        results[entry.id] = { ok: false, error: (error as Error).message };
      }
    }));

    return { group: groupId, results };
  }

  async resolve(group: string, input: CompareResolveInput): Promise<CompareResolveResult> {
    if (typeof group !== 'string' || !group.trim()) throw invalid('Name the compare group.');
    if (!input || typeof input !== 'object' || typeof input.winnerId !== 'string' || !input.winnerId.trim()) {
      throw invalid('Choose which chat to keep.');
    }
    const groupId = group.trim();
    if (this.resolving.has(groupId)) {
      throw new PolyError('running', 'This comparison is already being resolved.');
    }
    this.resolving.add(groupId);
    try {
      const winnerId = input.winnerId.trim();
      const disposition = input.disposition === 'keep-all' ? 'keep-all' : 'archive';
      const current = await this.status(groupId);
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
      const warnings: string[] = [];
      for (const peer of current.peers) {
        if (peer.id === winnerId) continue;
        const entry = this.host.entries.get(peer.id);
        if (!entry) continue;
        if (!entry.meta.archived) {
          const peerName = entry.meta.compare?.label || this.host.title(entry);
          await this.host.updateChat(entry.id, { archived: true, stop: true }, stopped => {
            warnings.push(`${peerName}: worktree kept (${stopped})`);
          });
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
        ...(warnings.length ? { warnings } : {}),
      };
    } finally {
      this.resolving.delete(groupId);
    }
  }
}
