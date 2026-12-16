// Side-by-side agent output comparison built directly on Poly's forks, isolated Git worktrees, and native CLI turns.
// Sends zero hidden instructions or wrapper text to agents (sole existing exception: Poly's standard switch note when a
// forked chat moves to a different harness).
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  PolyError, type Access, type Agent, type Approval, type BranchChatInput, type BranchPoint, type ChatSummary,
  type CompareCreateInput, type CompareCreateResult, type CompareGroupStatus, type CompareImageInput, type CompareMeta,
  type CompareMode, type ComparePeerStatus, type CompareResolveInput, type CompareResolveResult, type CompareSendInput,
  type CompareSendPeerResult, type CompareSendResult, type CompareTarget, type CreateChatOptions, type FollowUp,
  type FollowUpInput, type LogRecord, type RecordBody, type Selection, type SendInput,
} from './contract.ts';
import { isEffort } from './final-machines/permissions.ts';
import { gitIn, turnTrees, workspaceGit } from './git.ts';
import { isApproval } from './permission-modes.ts';
import { worktreeStartOf } from './worktree.ts';
import {
  IMAGE_NAME, IMAGE_TYPES, invalid, isDirectory, type ChatEntry, type Meta, type Of, type SendAnswer,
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
  agents: () => { id: string; name: string; installed: boolean; modes?: { read?: string } }[];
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
  isRunning: (entry: ChatEntry) => boolean;
  isPaused: (entry: ChatEntry) => boolean;
  isAtLimit: (entry: ChatEntry) => boolean;
  attachments: (entry: ChatEntry) => string;
  saveImage: (chatId: string, image: { name?: string; type?: string; data?: string; path?: string }) => Promise<{ file: string; name?: string }>;
  audio: (chatId: string, file: string) => { type: string; data: Buffer };
  branchPoints: (chatId: string) => BranchPoint[];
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

const shortPromptTitle = (text: string): string => {
  const line = text.replace(/\s+/g, ' ').trim();
  if (!line) return 'Compare';
  return line.length > 64 ? `${line.slice(0, 63).trimEnd()}…` : line;
};

const validAccess = (value: unknown): Access | undefined => (value === 'read' || value === 'edit' ? value : undefined);
const validApproval = (value: unknown): Approval | undefined => (isApproval(value) ? value : undefined);

const effortOfTarget = (target: Pick<CompareTarget, 'effort' | 'options'>): string => {
  if (typeof target.effort === 'string' && target.effort.trim()) return target.effort.trim();
  const opts = target.options;
  if (!opts || typeof opts !== 'object') return '';
  for (const [key, value] of Object.entries(opts)) {
    if (key === 'mode' || key === 'modes' || typeof value !== 'string' || !value.trim()) continue;
    if (/effort|thought|thinking|reasoning|variant/i.test(key)) return value.trim();
  }
  for (const [key, value] of Object.entries(opts)) {
    if (key === 'mode' || key === 'modes' || typeof value !== 'string' || !value.trim()) continue;
    return value.trim();
  }
  return '';
};

const targetModelKey = (target: Pick<CompareTarget, 'agent' | 'model'>): string => `${target.agent}\0${cleanModelLabel(target.model)}`;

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

async function captureTree(folder: string): Promise<string | null> {
  if (!isDirectory(folder)) return null;
  try {
    const [[, tree]] = await turnTrees([folder]);
    return typeof tree === 'string' && /^[0-9a-f]{40,64}$/i.test(tree) ? tree : null;
  } catch {
    return null;
  }
}

async function diffFromCarryTree(folder: string, carryTree: string): Promise<{ totalChanges: number; paths: string[] } | null> {
  const liveTree = await captureTree(folder);
  if (!liveTree) return null;
  if (liveTree === carryTree) return { totalChanges: 0, paths: [] };
  try {
    const out = await gitIn(folder, { timeout: 5000, maxBuffer: 8 * 1024 * 1024 })([
      'diff', '--relative', '-z', '--no-ext-diff', '--no-textconv', '--no-color', '--name-only', carryTree, liveTree, '--',
    ]);
    if (out.status !== 0 || out.failed || out.overflow) return null;
    const paths = out.stdout.toString('utf8').split('\0').filter(Boolean);
    return { totalChanges: paths.length, paths: paths.slice(0, 10) };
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
  const carryTree = typeof obj.carryTree === 'string' && /^[0-9a-f]{40,64}$/i.test(obj.carryTree) ? obj.carryTree : null;
  return {
    group: obj.group,
    source,
    mode,
    peers,
    ...(label ? { label } : {}),
    ...(baseCommit ? { baseCommit } : {}),
    ...(carryTree ? { carryTree } : {}),
  };
}

export class CompareService {
  private readonly host: CompareHost;
  private readonly resolving = new Set<string>();

  constructor(host: CompareHost) {
    this.host = host;
  }

  private slotLabel(target: CompareTarget, disambiguateEffort = false): string {
    const explicit = typeof target.label === 'string' ? target.label.trim() : '';
    if (explicit) return explicit.slice(0, 120);
    const agentName = this.host.settings.name(target.agent);
    const model = cleanModelLabel(target.model);
    const base = model ? `${agentName} · ${model}` : agentName;
    if (!disambiguateEffort) return base;
    const effort = effortOfTarget(target);
    return `${base} (${effort || 'default'})`;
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
      if (target.speed !== undefined && target.speed !== null && (typeof target.speed !== 'string' || target.speed.length > 200)) {
        throw invalid(`Target ${index + 1} has an invalid speed.`);
      }
      if (target.plan !== undefined && typeof target.plan !== 'boolean') {
        throw invalid(`Target ${index + 1} has an invalid plan setting.`);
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
      const speed = typeof target.speed === 'string' && target.speed.trim() ? target.speed.trim() : null;
      const approval = validApproval(target.approval);
      const safeApproval = mode === 'shared' ? undefined : approval;
      return {
        agent: target.agent,
        model,
        effort: target.effort ?? null,
        access: mode === 'shared' ? 'read' : validAccess(target.access),
        approval: safeApproval,
        speed,
        ...(typeof target.plan === 'boolean' ? { plan: target.plan } : {}),
        ...(options ? { options } : {}),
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
        if (!IMAGE_NAME.test(file)) throw new PolyError('not-found', 'There is no such image in this chat.');
        const src = this.host.entry(chatId);
        if (!fs.existsSync(path.join(this.host.attachments(src), file))) {
          throw new PolyError('not-found', 'There is no such image in this chat.');
        }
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

  private async copySavedImage(target: ChatEntry, sourceChatId: string, file: string, name?: string): Promise<{ file: string; name: string }> {
    const src = this.host.entry(sourceChatId);
    if (!IMAGE_NAME.test(file)) throw new PolyError('not-found', 'There is no such image in this chat.');
    const srcPath = path.join(this.host.attachments(src), file);
    if (!fs.existsSync(srcPath)) throw new PolyError('not-found', 'There is no such image in this chat.');
    const folder = this.host.attachments(target);
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const nextFile = `${randomUUID()}${path.extname(file)}`;
    const dstPath = path.join(folder, nextFile);
    await fs.promises.copyFile(srcPath, dstPath);
    await fs.promises.chmod(dstPath, 0o600);
    return { file: nextFile, name: (name?.trim() || file).slice(0, 1000) };
  }

  private cleanupAttachments(target: ChatEntry, files: string[]): void {
    if (!files.length) return;
    const folder = this.host.attachments(target);
    for (const file of files) {
      if (!IMAGE_NAME.test(file)) continue;
      try { fs.unlinkSync(path.join(folder, file)); } catch { /* best-effort cleanup */ }
    }
  }

  private async materializeImages(target: ChatEntry, images: CompareImageInput[]): Promise<{ images: string[]; imageNames: string[] }> {
    const files: string[] = [];
    const names: string[] = [];
    try {
      for (const image of images) {
        if (image.chatId && image.file) {
          const copied = await this.copySavedImage(target, image.chatId, image.file, image.name);
          files.push(copied.file);
          names.push(copied.name);
        } else {
          const saved = await this.host.saveImage(target.id, {
            ...(image.name ? { name: image.name } : {}),
            ...(image.type ? { type: image.type } : {}),
            ...(image.data ? { data: image.data } : {}),
            ...(image.path ? { path: image.path } : {}),
          });
          files.push(saved.file);
          const fallback = image.path ? path.basename(image.path) : 'image';
          names.push((saved.name || image.name || fallback).slice(0, 1000));
        }
      }
    } catch (error) {
      this.cleanupAttachments(target, files);
      throw error;
    }
    return { images: files, imageNames: names };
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
        throw invalid('Isolated worktrees require a Git repository with at least one commit. Choose Shared folder instead.');
      }
    }

    // Fork from a completed reply when sourceChatId has history; reject an explicit unknown turn even on empty chats.
    let forkPoint: BranchPoint | null = null;
    const wantedTurn = typeof input.turn === 'string' ? input.turn.trim() : '';
    if (wantedTurn && !sourceEntry) throw invalid('Choose a chat to fork from.');
    if (sourceEntry) {
      const points = this.host.branchPoints(sourceEntry.id);
      if (wantedTurn) {
        forkPoint = points.find(p => p.turn === wantedTurn) ?? null;
        if (!forkPoint) throw invalid('Choose a completed reply to fork from.');
      } else if (points.length) {
        forkPoint = points.at(-1) ?? null;
      }
    }

    const available = new Map(this.host.agents().map(item => [item.id, item]));
    const modelCounts = new Map<string, number>();
    const modelHasEffort = new Set<string>();
    for (const target of targets) {
      const key = targetModelKey(target);
      modelCounts.set(key, (modelCounts.get(key) ?? 0) + 1);
      if (effortOfTarget(target)) modelHasEffort.add(key);
    }

    const group = randomUUID();
    const created: {
      entry: ChatEntry;
      target: CompareTarget;
      label: string;
      baseCommit: string | null;
      carryTree: string | null;
      selectionPatch: Partial<Selection>;
    }[] = [];
    const baseTitle = forkPoint && sourceEntry
      ? this.host.title(sourceEntry).slice(0, 120)
      : shortPromptTitle(prompt);

    try {
      for (const target of targets) {
        let summary: ChatSummary;
        const freshWorktree = !(forkPoint && sourceEntry);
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
            ...(mode === 'worktree' && typeof input.setup === 'string' ? { setup: input.setup } : {}),
          });
        }
        const entry = this.host.entry(summary.id);
        const key = targetModelKey(target);
        const disambiguateEffort = (modelCounts.get(key) ?? 0) > 1 && modelHasEffort.has(key);
        const label = this.slotLabel(target, disambiguateEffort);
        const baseCommit = mode === 'worktree' ? await readHeadCommit(this.host.cwd(entry)) : null;
        const carryTree = mode === 'worktree' && input.carry === true && freshWorktree
          ? await captureTree(this.host.cwd(entry))
          : null;
        let options = target.options ? { ...target.options } : undefined;
        const approval = target.approval;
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
        const selectionPatch: Partial<Selection> = {
          agent: target.agent,
          model: target.model ?? null,
          effort: target.effort ?? null,
          access: mode === 'shared' ? 'read' : (target.access ?? 'edit'),
          approval: approval ?? (mode === 'shared' ? 'manual' : 'cli'),
          speed: target.speed ?? null,
          plan: mode === 'shared' ? false : (target.plan ?? false),
          ...(options ? { options: options as Record<string, string> } : {}),
        };
        created.push({ entry, target, label, baseCommit, carryTree, selectionPatch });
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
          ...(item.carryTree ? { carryTree: item.carryTree } : {}),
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

    // Fan out the exact user prompt and attachments simultaneously across all targets with zero injected text.
    const sends: CompareCreateResult['sends'] = {};
    if (prompt || images.length) {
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
      let dirtyFiles = git.available ? git.totalChanges : null;
      let changedPaths = git.paths;
      const carryTree = isolatedWorktree ? entry.meta.compare?.carryTree ?? null : null;
      if (carryTree && git.available) {
        const diffed = await diffFromCarryTree(cwd, carryTree);
        if (diffed) {
          dirtyFiles = diffed.totalChanges;
          changedPaths = diffed.paths;
        }
      }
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
