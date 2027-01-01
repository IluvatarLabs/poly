// Chat-to-chat messages: the engine's side of the Poly chats MCP server (`src/final-machines/chats-mcp.ts`; in the Mac app its
// port, `macos/PolyCUA/ChatsMcp.swift`), which a CLI runs only where the user
// switched it on for that CLI. The server writes each request as a file into `<data>/mailbox/in/`; the engine reads it,
// deletes it, checks that it comes from a chat this engine is running with the switch on, by the token that chat's
// process was given, does it, and answers into `<data>/mailbox/out/` under the same id. No port and no server: two
// folders of the data folder, so a copy of Poly on another data folder never reaches the
// primary instance's chats. The boundary is the macOS user account: the folders are this user's alone (0700), and any process of
// this user could read a chat's process's environment, as it could read the chats' logs themselves.
import { randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { modeFor } from '../acp.ts';
import { drawnOrder } from '../brief.ts';
import {
  PolyError,
  type Agent,
  type AgentInfo,
  type ConnectionStatus,
  type ErrorCode,
  type FollowUp,
  type FollowUpInput,
  type LogRecord,
  type MailboxDeliverResult,
  type ChatSummary,
  type MailboxSenderMeta,
  type PendingRequest,
  type RecordBody,
  type RelayReply,
  type RemoteMailboxBridge,
  type RemoteMailboxRequest,
  type Remotes,
  type Selection,
} from '../contract.ts';
import { chatsOn } from '../final-machines/chats.ts';
import { MAILBOX_TEXT_LIMIT } from '../final-machines/chats-mcp.ts';
import type { IntegrationInput } from '../final-machines/integrations.ts';
import { onDisk, replaceFile, saved, saveJson, written } from '../log.ts';
import { profileOf, settled } from '../permission-modes.ts';
import { ownPlanPicked } from '../providers.ts';
import type { Turn } from '../turn.ts';
import { refusedPaths } from '../../server/explorer.ts';
import {
  foldersOf,
  invalid,
  isDirectory,
  isNative,
  ofSession,
  type ChatEntry,
  type Meta,
  type Proc,
  type Run,
  type StoredProject,
} from './engine-types.ts';
import { checkSelection, derive, shown, storedFollowUp, untold, type Derived } from './log-derive.ts';

/** Orca's bounds on reading another agent's transcript: 40 messages unless asked, at most 50, at most 512 KB in all. */
const READ_DEFAULT = 40;
const READ_MAX = 50;
const READ_BYTES = 512 * 1024;
/** Orca's mark where it cuts a transcript's text (`worker-transcript-payload.ts`, `TRUNCATION_MARKER`). */
const CUT_MARK = '\n… (truncated)';
/**
 * Claude Code's own bound on one sender, across every chat it messages (2.1.337, its limiter's `bucketCapacity: 30` and
 * `refillPerSecond: 0.5`): 30 at once, then one more each 2 s. Its other two are not copied: the same words dropped within
 * 30 s (a sender answered once its message is queued does not send again for a slow answer), and 10 messages to itself
 * (a chat cannot message itself).
 */
const RATE_BURST = 30;
const RATE_REFILL = 0.5;
/** Maximum active/running worker chats a single parent chat may hold at once via `start_chat`. */
export const SPAWN_MAX_ACTIVE = 8;
/** Maximum spawn nesting depth via `start_chat` (root chat is depth 0; depth 2 chats cannot spawn further). */
export const SPAWN_MAX_DEPTH = 2;
/** Maximum length of a worker's last reply excerpt and error detail included in an automatic parent callback. */
const CALLBACK_EXCERPT_LIMIT = 500;
const CALLBACK_ERROR_LIMIT = 300;
/** A request file larger than this is not a request: a message's characters at six bytes each (JSON's `\\u` escape), and the request around it. */
const FILE_BYTES = MAILBOX_TEXT_LIMIT * 6 + 64 * 1024;

export interface MailboxChat {
  id: string; title: string; agent: string; project: string | null; working: boolean; sideOf: string | null;
  machine?: string;
}
export interface MailboxMessage { role: 'user' | 'assistant'; from: string | null; agent: string | null; text: string }
export interface MailboxStartInput { text: string; agent?: string; title?: string; folder?: string; notify: boolean; worker?: boolean }
export interface MailboxApprovalInput {
  target?: string; source?: string; repo?: string; title?: string; evidence?: string; caveats?: string; requestedAt?: number;
}
export interface MailboxStartResult { chatId: string; reply: string }
export type MailboxTurnOutcome = 'completed' | 'failed' | 'cut' | 'limit';
export type MailboxWaitKind = 'approval' | 'question' | 'setup';

interface PendingOutcome {
  turnId: string;
  status: MailboxTurnOutcome;
  reply: string | null;
  error: string | null;
}

interface SpawnRecord {
  childChatId: string;
  parentChatId: string;
  depth: number;
  notify: boolean;
  worker?: boolean;
  lastNotifiedTurn: string | null;
  lastNotifiedWait: string | null;
  pendingOutcomes?: PendingOutcome[];
}

export interface MailboxHost {
  /** The chats a message can reach, most recent first. */
  chats: () => MailboxChat[] | Promise<MailboxChat[]>;
  /** The chat's name and its messages, oldest first: none of a withdrawn turn. Throws where no chat can reach it. */
  messages: (chatId: string) => { title: string; messages: MailboxMessage[] } | Promise<{ title: string; messages: MailboxMessage[] }>;
  /**
   * Whether the request speaks for the chat: `ok` where the chat's live process holds this token, its CLI has the server
   * switched on now, and other chats can reach it; else why not.
   */
  speaker: (chatId: string, token: string) => 'ok' | 'unknown' | { off: string } | 'unreachable';
  /** Queues the message in the target chat, as a follow-up from the sender, `hop` its place in its chain; answers at once. */
  deliver: (sender: string, target: string, text: string, hop: number) => Promise<string>;
  /** Moves the asking chat to the folder as its running turn ends, else at once (`worktree-service.ts` `moveAsked`). */
  move: (chatId: string, folder: string) => Promise<string>;
  /** Creates a worker chat under the caller's project and queues its initial task at `hop`; `onCreated` runs before delivery starts. */
  start: (sender: string, input: MailboxStartInput, hop: number, onCreated?: (childId: string) => void) => Promise<MailboxStartResult>;
  /** Creates a durable, action-specific local integration approval card bound inside the caller chat's Meta. */
  requestApproval: (sender: string, input: MailboxApprovalInput) => Promise<string>;
  /** Why a message this far down a chain is refused, by the person's own limit; null where it goes. */
  chainRefusal: (hop: number) => string | null;
  /** Stops a hung factory worker strictly on behalf of its parent lead (optionally pinned to exact turn id). */
  stopWorker: (sender: string, childId: string, expectedTurn?: string) => Promise<string>;
  /** Whether the chat still exists, is unarchived, and is currently running, queued to run, or waiting on the user. */
  active: (chatId: string) => boolean;
  working: (chatId: string) => boolean;
  /** Whether the chat still exists and can be reached by mailbox messages. */
  canReach: (chatId: string) => boolean;
  /** Whether the chat was started as a factory worker (`entry.meta.factoryWorker === true`, durable across archive/restore/restart). */
  isFactoryWorker: (chatId: string) => boolean;
  /** Whether the parent chat already durably holds a notification for `(childId, turnId)` (atomic crash dedup). */
  hasNotified: (parentId: string, childId: string, turnId: string) => Promise<boolean>;
  /** Waits until the chat's queued log writes reach disk; returns true on durable write, false on error/missing chat. */
  flushChat: (chatId: string) => Promise<boolean>;
  title: (chatId: string) => string | Promise<string>;
  agentName: (chatId: string) => string;
}

interface Request {
  v: 2;
  id: string;
  chat: string;
  token: string;
  op: 'list' | 'read' | 'send' | 'move' | 'start' | 'request_approval' | 'stop_worker';
  target?: string;
  turn?: string;
  source?: string;
  repo?: string;
  evidence?: string;
  caveats?: string;
  limit?: number;
  text?: string;
  folder?: string;
  agent?: string;
  title?: string;
  notify?: boolean;
  worker?: boolean;
}

function clipText(raw: string | null | undefined, max: number): string {
  if (!raw) return '';
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

export class MailboxService {
  readonly dir: string;
  private readonly inbox: string;
  private readonly outbox: string;
  private readonly spawnedFile: string;
  private readonly host: MailboxHost;
  private watcher: fs.FSWatcher | null = null;
  private timer: NodeJS.Timeout | null = null;
  private work: Promise<void> = Promise.resolve();
  private scanning = false;
  private again = false;
  private closed = false;
  /**
   * Each chat's place in a chain (`Settings.chatMessageLimit`): the hop of the message that started its latest turn, none where the
   * person's own did (`began`, `heard`). Kept in memory, as Claude Code keeps its own; a restart ends every turn.
   */
  private readonly chains = new Map<string, number>();
  /** Each sending chat's sends left now (`RATE_BURST`, `RATE_REFILL`), as at its last send. Kept in memory. */
  private readonly allowances = new Map<string, { left: number; at: number }>();
  /** Spawned worker chats tracked by child chat id for depth/active caps and automatic parent notifications. */
  private readonly spawned = new Map<string, SpawnRecord>();
  private readonly notifyingTurns = new Set<string>();
  private readonly flushingParents = new Set<string>();
  private readonly retryParents = new Set<string>();
  private readonly retryTimers = new Map<string, { timer: NodeJS.Timeout; at: number }>();

  constructor(root: string, host: MailboxHost) {
    this.dir = path.join(root, 'mailbox');
    this.inbox = path.join(this.dir, 'in');
    this.outbox = path.join(this.dir, 'out');
    this.spawnedFile = path.join(this.dir, 'spawned.json');
    this.host = host;
  }

  start(): void {
    for (const dir of [this.dir, this.inbox, this.outbox]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700);
    }
    // What an engine before this one left: requests from chats no longer running, answers no one took.
    for (const dir of [this.inbox, this.outbox]) for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { force: true });
    this.loadSpawned();
    try {
      this.watcher = fs.watch(this.inbox, () => this.scan());
      this.watcher.on('error', error => console.error('Poly stopped watching its mailbox:', error.message));
    } catch (error) {
      console.error('Poly could not watch its mailbox:', (error as Error).message);
    }
    // A watch can miss a file on some volumes: a slow look as well, which finds what the watch did not.
    this.timer = setInterval(() => this.scan(), 2_000).unref();
    this.scan();
  }

  close(): void {
    this.closed = true;
    this.watcher?.close();
    if (this.timer) clearInterval(this.timer);
    for (const entry of this.retryTimers.values()) clearTimeout(entry.timer);
    this.retryTimers.clear();
  }

  /** The person wrote in this chat: its chain starts again. */
  heard(chatId: string): void {
    this.chains.delete(chatId);
  }

  /** A turn of the chat began: from another chat's message, at that message's hop; from the person's, at none. */
  began(chatId: string, hop: number): void {
    if (hop > 0) this.chains.set(chatId, hop);
    else this.chains.delete(chatId);
  }

  /** The running turn took another chat's message: it carries on the longer of the two chains. */
  joined(chatId: string, hop: number): void {
    if (hop > (this.chains.get(chatId) ?? 0)) this.chains.set(chatId, hop);
  }

  /** Clears callback tracking when a chat is deleted or archived; retains factory-worker parent lineage even if the worker or lead is deleted and restored via Undo. */
  forget(chatId: string): void {
    let changed = false;
    const selfRecord = this.spawned.get(chatId);
    if (selfRecord && selfRecord.worker !== true && !this.host.isFactoryWorker(chatId)) {
      this.spawned.delete(chatId);
      changed = true;
    }
    for (const record of this.spawned.values()) {
      if (record.parentChatId === chatId && record.notify && record.worker !== true && !this.host.isFactoryWorker(record.childChatId)) {
        record.notify = false;
        changed = true;
      }
    }
    if (changed) this.saveSpawned();
  }

  /** The chat that started this one and gets its answer, where one does. */
  reportsTo(childId: string): string | null {
    const record = this.spawned.get(childId);
    return record?.notify && this.host.canReach(record.parentChatId) ? record.parentChatId : null;
  }

  /** The chats this one started that are still at work, whose answers will wake it. */
  awaited(parentId: string): string[] {
    return [...this.spawned.values()].filter(record => record.parentChatId === parentId && record.notify
      && (this.host.active(record.childChatId) || this.host.working(record.childChatId))).map(record => record.childChatId);
  }

  /** Returns parent chat id for a spawned child, if tracked. */
  parentOf(childId: string): string | null {
    return this.spawned.get(childId)?.parentChatId ?? null;
  }

  /** Waits until the latest `spawned.json` save reaches disk; returns null on success or the disk error. */
  flushSpawned(): Promise<Error | null> {
    return saved(this.spawnedFile);
  }

  /** Returns true when a worker turn's outcome is neither notified nor already queued in `pendingOutcomes`. */
  needsOutcome(childId: string, turnId: string): boolean {
    const record = this.spawned.get(childId);
    if (!record || !record.notify || record.lastNotifiedTurn === turnId) return false;
    if (record.worker !== true && !this.host.isFactoryWorker(childId)) return false;
    return !(record.pendingOutcomes ?? []).some(item => item.turnId === turnId);
  }

  /** Queues a durable worker turn outcome in `spawned.json` (ordered, deduped per `(child, turn)`). */
  enqueuePendingOutcome(
    childId: string,
    turnId: string,
    status: MailboxTurnOutcome,
    reply: string | null,
    errorMessage: string | null,
  ): boolean {
    const record = this.spawned.get(childId);
    if (!record || !record.notify || record.lastNotifiedTurn === turnId) return false;
    if (record.worker !== true && !this.host.isFactoryWorker(childId)) return false;
    const queue = record.pendingOutcomes ?? [];
    if (queue.some(item => item.turnId === turnId)) return true;
    const item: PendingOutcome = {
      turnId,
      status,
      reply: clipText(reply, CALLBACK_EXCERPT_LIMIT) || null,
      error: status === 'completed' ? null : (clipText(errorMessage, CALLBACK_ERROR_LIMIT) || null),
    };
    record.pendingOutcomes = [...queue, item];
    this.saveSpawned();
    return true;
  }

  /** Flushes all durable pending worker outcomes for every parent with queued items. */
  flushAllPendingOutcomes(): void {
    const parents = new Set<string>();
    for (const rec of this.spawned.values()) {
      if (rec.notify && rec.pendingOutcomes?.length) parents.add(rec.parentChatId);
    }
    for (const parentId of parents) this.flushPendingOutcomes(parentId);
  }

  /**
   * Single serialized per-parent delivery owner for all durable factory-worker outcomes (live finishes and restart cuts).
   * Never drops an item while delivery is in flight and never exceeds the parent's mailbox capacity via concurrent races.
   */
  flushPendingOutcomes(parentId: string): void {
    if (this.closed) return;
    if (this.flushingParents.has(parentId)) {
      this.retryParents.add(parentId);
      return;
    }
    const children = [...this.spawned.values()].filter(rec => rec.parentChatId === parentId && rec.notify && rec.pendingOutcomes?.length);
    if (!children.length) return;
    this.flushingParents.add(parentId);
    void (async () => {
      try {
        for (const rec of children) {
          if (this.closed) break;
          while (!this.closed && rec.notify && rec.pendingOutcomes?.length) {
            const next = rec.pendingOutcomes[0];
            const ok = await this.deliverOneOutcome(rec, next.turnId, next.status, next.reply, next.error);
            if (!ok) break;
          }
        }
      } catch (error) {
        console.error(`Poly could not flush pending worker outcomes for parent ${parentId}:`, (error as Error).message);
      } finally {
        this.flushingParents.delete(parentId);
        const stillPending = [...this.spawned.values()].some(rec => rec.parentChatId === parentId && rec.notify && rec.pendingOutcomes?.length);
        if (!stillPending) {
          const armed = this.retryTimers.get(parentId);
          if (armed) { clearTimeout(armed.timer); this.retryTimers.delete(parentId); }
        }
        if (this.retryParents.delete(parentId) && !this.closed) {
          queueMicrotask(() => this.flushPendingOutcomes(parentId));
        }
      }
    })();
  }

  /** Notifies the parent chat once when a spawned child's turn finishes (`completed`, `failed`, `cut`, `limit`). */
  async onTurnFinished(
    childId: string,
    turnId: string,
    status: MailboxTurnOutcome,
    reply: string | null,
    errorMessage: string | null,
  ): Promise<boolean> {
    const record = this.spawned.get(childId);
    if (!record) return true;
    if (record.lastNotifiedWait !== null) {
      record.lastNotifiedWait = null;
      this.saveSpawned();
    }
    const isWorker = record.worker === true || this.host.isFactoryWorker(childId);
    if (isWorker) {
      if (!record.notify) return true;
      this.enqueuePendingOutcome(childId, turnId, status, reply, errorMessage);
      this.flushPendingOutcomes(record.parentChatId);
      return true;
    }
    return this.deliverOneOutcome(record, turnId, status, clipText(reply, CALLBACK_EXCERPT_LIMIT) || null, status === 'completed' ? null : (clipText(errorMessage, CALLBACK_ERROR_LIMIT) || null));
  }

  private async deliverOneOutcome(
    record: SpawnRecord,
    turnId: string,
    status: MailboxTurnOutcome,
    excerpt: string | null,
    error: string | null,
  ): Promise<boolean> {
    const childId = record.childChatId;
    const clearPending = (): void => {
      if (!record.pendingOutcomes?.length) return;
      const kept = record.pendingOutcomes.filter(item => item.turnId !== turnId);
      record.pendingOutcomes = kept.length ? kept : undefined;
    };
    const key = `${childId}:${turnId}`;
    if (!record.notify || record.lastNotifiedTurn === turnId) {
      const had = Boolean(record.pendingOutcomes?.some(item => item.turnId === turnId));
      if (had) {
        clearPending();
        this.saveSpawned();
      }
      return true;
    }
    if (this.notifyingTurns.has(key)) return false;
    this.notifyingTurns.add(key);
    try {
      // Recipient-side atomic dedup across crashes: if parent already holds this finish notice, ensure parent log is flushed before marking delivered.
      if (await this.host.hasNotified(record.parentChatId, childId, turnId)) {
        const flushed = await this.host.flushChat(record.parentChatId);
        if (!flushed) return false;
        record.lastNotifiedTurn = turnId;
        clearPending();
        this.saveSpawned();
        return true;
      }
      const title = (await this.host.title(childId)) || 'New chat';
      const agent = this.host.agentName(childId);
      const outcome = error ? `${status}: ${error}` : status;
      const tag = `[turn ${turnId}]`;
      const body = excerpt
        ? `From chat ${childId} ("${title}", ${agent}) ${tag}: finished (${outcome}). Last reply excerpt: ${excerpt} Use read_chat to see the full output.`
        : `From chat ${childId} ("${title}", ${agent}) ${tag}: finished (${outcome}). Use read_chat to see the full output.`;
      const delivered = await this.notifyParent(record, body, record.worker === true || this.host.isFactoryWorker(childId));
      if (delivered) {
        const flushed = await this.host.flushChat(record.parentChatId);
        if (flushed) {
          record.lastNotifiedTurn = turnId;
          clearPending();
          this.saveSpawned();
          return true;
        }
      }
      return false;
    } finally {
      this.notifyingTurns.delete(key);
    }
  }

  /** Non-destructive silence alert: wakes the parent lead once without stopping the worker; returns true only if delivered. */
  async onWorkerSuspectedStall(childId: string, turnId: string, silentSeconds: number): Promise<boolean> {
    const record = this.spawned.get(childId);
    if (!record || !record.notify) return true;
    if (record.worker !== true && !this.host.isFactoryWorker(childId)) return true;
    const title = (await this.host.title(childId)) || 'New chat';
    const agent = this.host.agentName(childId);
    const body = `From chat ${childId} ("${title}", ${agent}) [turn ${turnId}]: no CLI output for ${silentSeconds}s (still running). `
      + `Use read_chat or inspect the workspace to judge whether it is making quiet progress or stuck; if confirmed stuck, you can stop it with stop_chat (chat: "${childId}", turn: "${turnId}") or let it continue.`;
    return this.notifyParent(record, body);
  }

  /** Notifies the parent chat once when a spawned child enters a waiting state (`approval`, `question`, `setup`). */
  async onWaitingChanged(childId: string, waiting: MailboxWaitKind | null, turnId: string | null): Promise<void> {
    const record = this.spawned.get(childId);
    if (!record) return;
    if (waiting === null) {
      if (record.lastNotifiedWait !== null) {
        record.lastNotifiedWait = null;
        this.saveSpawned();
      }
      return;
    }
    if (!record.notify) return;
    const key = `${waiting}:${turnId ?? ''}`;
    if (record.lastNotifiedWait === key) return;
    record.lastNotifiedWait = key;
    this.saveSpawned();
    const title = (await this.host.title(childId)) || 'New chat';
    const agent = this.host.agentName(childId);
    await this.notifyParent(record, `From chat ${childId} ("${title}", ${agent}): waiting on the user (${waiting}).`);
  }

  private allowance(sender: string): { left: number; now: number } {
    const kept = this.allowances.get(sender);
    const now = performance.now();
    const left = kept ? Math.min(RATE_BURST, kept.left + ((now - kept.at) / 1000) * RATE_REFILL) : RATE_BURST;
    return { left, now };
  }

  private loadSpawned(): void {
    this.spawned.clear();
    let raw: string;
    try { raw = fs.readFileSync(this.spawnedFile, 'utf8'); } catch { return; }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return; }
    if (!Array.isArray(parsed)) return;
    let pruned = false;
    for (const item of parsed) {
      if (!item || typeof item !== 'object') { pruned = true; continue; }
      const rec = item as Partial<SpawnRecord>;
      if (typeof rec.childChatId !== 'string' || typeof rec.parentChatId !== 'string'
        || typeof rec.depth !== 'number' || !Number.isInteger(rec.depth) || rec.depth < 1) {
        pruned = true;
        continue;
      }
      const isWorker = rec.worker === true || this.host.isFactoryWorker(rec.childChatId);
      if (!isWorker && !this.host.canReach(rec.childChatId)) { pruned = true; continue; }
      const notify = rec.notify === true && (isWorker || this.host.canReach(rec.parentChatId));
      if (notify !== (rec.notify === true)) pruned = true;
      const raw = item as Partial<SpawnRecord> & { pendingCutTurn?: unknown };
      const pending: PendingOutcome[] = [];
      if (Array.isArray(raw.pendingOutcomes)) {
        for (const p of raw.pendingOutcomes) {
          if (p && typeof p === 'object' && typeof p.turnId === 'string' && typeof p.status === 'string') {
            pending.push({
              turnId: p.turnId,
              status: p.status as MailboxTurnOutcome,
              reply: typeof p.reply === 'string' ? p.reply : null,
              error: typeof p.error === 'string' ? p.error : null,
            });
          }
        }
      } else if (typeof raw.pendingCutTurn === 'string') {
        pending.push({ turnId: raw.pendingCutTurn, status: 'cut', reply: null, error: 'Poly was stopped before this turn finished.' });
      }
      this.spawned.set(rec.childChatId, {
        childChatId: rec.childChatId,
        parentChatId: rec.parentChatId,
        depth: rec.depth,
        notify,
        ...(isWorker ? { worker: true } : {}),
        ...(pending.length ? { pendingOutcomes: pending } : {}),
        lastNotifiedTurn: typeof rec.lastNotifiedTurn === 'string' ? rec.lastNotifiedTurn : null,
        lastNotifiedWait: null,
      });
    }
    if (pruned) this.saveSpawned();
  }

  private saveSpawned(): void {
    if (!this.closed) saveJson(this.spawnedFile, [...this.spawned.values()]);
  }

  private scheduleParentRetry(parentId: string, delayMs: number): void {
    if (this.closed) return;
    const due = Date.now() + delayMs;
    const existing = this.retryTimers.get(parentId);
    if (existing && existing.at <= due) return;
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      this.retryTimers.delete(parentId);
      this.flushPendingOutcomes(parentId);
    }, delayMs).unref();
    this.retryTimers.set(parentId, { timer, at: due });
  }

  private async notifyParent(record: SpawnRecord, text: string, retryOnLimit = false): Promise<boolean> {
    if (this.closed) return false;
    const sender = record.childChatId;
    const target = record.parentChatId;
    if (sender === target) return false;
    if (!this.host.canReach(target)) {
      if (record.worker !== true && !this.host.isFactoryWorker(sender)) {
        record.notify = false;
        this.saveSpawned();
      }
      return false;
    }
    if (!this.host.canReach(sender)) return false;
    const hop = (this.chains.get(sender) ?? 0) + 1;
    if (this.host.chainRefusal(hop)) {
      console.error(`Poly skipped callback from chat ${sender} to ${target}: message limit reached.`);
      return false;
    }
    const { left, now } = this.allowance(sender);
    if (left < 1) {
      console.error(`Poly skipped callback from chat ${sender} to ${target}: rate limit reached.`);
      if (retryOnLimit) {
        const waitMs = Math.max(100, Math.ceil(((1 - left) / RATE_REFILL) * 1000) + 50);
        this.scheduleParentRetry(target, waitMs);
      }
      return false;
    }
    try {
      await this.host.deliver(sender, target, text, hop);
      this.allowances.set(sender, { left: left - 1, at: now });
      return true;
    } catch (error) {
      console.error(`Poly could not notify parent chat ${target} from ${sender}:`, (error as Error).message);
      return false;
    }
  }

  private scan(): void {
    if (this.closed) return;
    if (this.scanning) { this.again = true; return; }
    this.scanning = true;
    this.work = this.work.then(async () => {
      do {
        this.again = false;
        let names: string[] = [];
        // In the order they came: by the time each was written (its `.part`, renamed whole), then by name.
        try { names = (await fs.promises.readdir(this.inbox)).filter(name => name.endsWith('.json')); } catch { names = []; }
        const written = new Map(names.map(name => {
          try { return [name, fs.lstatSync(path.join(this.inbox, name)).mtimeMs] as const; } catch { return [name, 0] as const; }
        }));
        names.sort((a, b) => (written.get(a) ?? 0) - (written.get(b) ?? 0) || a.localeCompare(b));
        for (const name of names) await this.take(name);
      } while (this.again && !this.closed);
    }).catch(error => console.error('Poly could not read its mailbox:', (error as Error).message))
      .finally(() => { this.scanning = false; });
  }

  private async take(name: string): Promise<void> {
    const file = path.join(this.inbox, name);
    const id = name.slice(0, -'.json'.length);
    let raw: string | null;
    let mtimeMs = 0;
    try {
      const stat = fs.lstatSync(file);
      mtimeMs = stat.mtimeMs;
      // Only a plain file of this user's, of a request's size, is read; anything else goes unread.
      const plain = stat.isFile() && (!process.getuid || stat.uid === process.getuid()) && stat.size <= FILE_BYTES;
      raw = plain ? await fs.promises.readFile(file, 'utf8') : null;
      await onDisk(() => fs.promises.rm(file, { force: true }));
    } catch {
      return;
    }
    if (raw === null) return;
    if (!/^[0-9a-f-]{36}$/.test(id)) return;
    let request: Request;
    try {
      request = JSON.parse(raw) as Request;
    } catch {
      await this.answer(id, false, 'The request could not be read.');
      return;
    }
    if (request.op === 'request_approval') {
      // Do not block serial mailbox scanning for up to 30s while factory-hygiene runs.
      void this.handle(request, mtimeMs)
        .then(reply => this.answer(id, true, reply))
        .catch(error => this.answer(id, false, (error as Error).message));
      return;
    }
    try {
      await this.answer(id, true, await this.handle(request, mtimeMs));
    } catch (error) {
      await this.answer(id, false, (error as Error).message);
    }
  }

  private async answer(id: string, ok: boolean, text: string): Promise<void> {
    try {
      await replaceFile(path.join(this.outbox, `${id}.json`), JSON.stringify({ ok, text }));
    } catch (error) {
      console.error('Poly could not answer a chat\'s request:', (error as Error).message);
    }
  }

  private async handle(request: Request, requestedAt = 0): Promise<string> {
    if (!request || typeof request !== 'object' || request.v !== 2 || typeof request.chat !== 'string' || typeof request.token !== 'string') {
      throw new Error('The request could not be read.');
    }
    const who = this.host.speaker(request.chat, request.token);
    if (who === 'unknown') throw new Error('This tool was not started by a chat Poly is running.');
    if (who === 'unreachable') throw new Error('This chat cannot reach other chats: it is not one Poly lists (a History session\'s or a sub-agent\'s tab, or one archived).');
    if (typeof who === 'object') throw new Error(`Message other chats is off for ${who.off}. Its person can switch it on in Poly's Settings, Agents.`);
    const sender = request.chat;
    if (request.op === 'list') {
      const chats = await this.host.chats();
      const lines = chats.map(chat => [
        `- ${chat.id}${!chat.machine && chat.id === sender ? ' (you)' : ''}: "${chat.title || 'New chat'}"`,
        chat.agent,
        chat.project ? `project ${chat.project}` : null,
        chat.machine ? `on ${chat.machine}` : null,
        chat.working ? 'working' : 'idle',
        chat.sideOf ? `side chat of ${chat.sideOf}` : null,
      ].filter(Boolean).join(' · '));
      return lines.length ? lines.join('\n') : 'No chats.';
    }
    if (request.op === 'move') {
      const folder = typeof request.folder === 'string' ? request.folder.trim() : '';
      if (!folder) throw new Error('Name the folder by its absolute path.');
      return this.host.move(sender, folder);
    }
    if (request.op === 'stop_worker') {
      if (this.host.isFactoryWorker(sender)) {
        throw new Error('Not allowed: factory worker chats cannot stop other chats.');
      }
      const target = typeof request.target === 'string' ? request.target.trim() : '';
      if (!target) throw new Error('Name the worker chat id to stop.');
      const rec = this.spawned.get(target);
      if (!rec || rec.parentChatId !== sender || (rec.worker !== true && !this.host.isFactoryWorker(target))) {
        throw new Error('Not allowed: you can only stop factory worker chats started by this chat.');
      }
      const turn = typeof request.turn === 'string' && request.turn.trim() ? request.turn.trim() : undefined;
      return await this.host.stopWorker(sender, target, turn);
    }
    if (request.op === 'request_approval') {
      if (this.host.isFactoryWorker(sender)) {
        throw new Error('Not allowed: factory worker chats cannot request integration approval directly. Report back to your parent chat.');
      }
      return this.host.requestApproval(sender, {
        ...(typeof request.target === 'string' && request.target.trim() ? { target: request.target.trim() } : {}),
        ...(typeof request.source === 'string' && request.source.trim() ? { source: request.source.trim() } : {}),
        ...(typeof request.repo === 'string' && request.repo.trim() ? { repo: request.repo.trim() } : {}),
        ...(typeof request.title === 'string' && request.title.trim() ? { title: request.title.trim() } : {}),
        ...(typeof request.evidence === 'string' && request.evidence.trim() ? { evidence: request.evidence.trim() } : {}),
        ...(typeof request.caveats === 'string' && request.caveats.trim() ? { caveats: request.caveats.trim() } : {}),
        ...(requestedAt > 0 ? { requestedAt } : {}),
      });
    }
    if (request.op === 'start') {
      const text = typeof request.text === 'string' ? request.text : '';
      if (!text.trim()) throw new Error('Write the task for the new chat.');
      if (text.length > MAILBOX_TEXT_LIMIT) {
        throw new Error(`The task is over the ${MAILBOX_TEXT_LIMIT.toLocaleString('en-US')} characters a message may hold. Put the bulk in a file the new chat can read, and send its path.`);
      }
      if (request.agent !== undefined && typeof request.agent !== 'string') throw new Error('Name the agent by its id.');
      if (request.title !== undefined && typeof request.title !== 'string') throw new Error('Give the title as text.');
      if (request.folder !== undefined && typeof request.folder !== 'string') throw new Error('Name the folder by its absolute path.');
      if (request.notify !== undefined && typeof request.notify !== 'boolean') throw new Error('notify must be true or false.');
      if (request.worker !== undefined && typeof request.worker !== 'boolean') throw new Error('worker must be true or false.');
      const agent = request.agent?.trim() || undefined;
      const title = request.title?.trim() || undefined;
      const folder = request.folder?.trim() || undefined;
      const notify = request.notify !== false;
      const worker = request.worker === true;
      if (this.host.isFactoryWorker(sender)) {
        throw new Error('Not started: factory worker chats cannot spawn child chats. Report back to your parent chat.');
      }
      const senderDepth = this.spawned.get(sender)?.depth ?? 0;
      const nextDepth = senderDepth + 1;
      if (nextDepth > SPAWN_MAX_DEPTH) {
        throw new Error(`Not started: spawn depth limit (${SPAWN_MAX_DEPTH}) reached. Report back to your parent chat instead of starting deeper worker chats.`);
      }
      let activeCount = 0;
      for (const record of this.spawned.values()) {
        if (record.parentChatId === sender && this.host.active(record.childChatId)) activeCount += 1;
      }
      if (activeCount >= SPAWN_MAX_ACTIVE) {
        throw new Error(`Not started: this chat already has ${activeCount} active worker chats, the most (${SPAWN_MAX_ACTIVE}) it may run at once. Wait for one to finish before starting another.`);
      }
      const hop = (this.chains.get(sender) ?? 0) + 1;
      const refusal = this.host.chainRefusal(hop);
      if (refusal) throw new Error(`Not started: ${refusal}`);
      const { left, now } = this.allowance(sender);
      if (left < 1) {
        throw new Error(`Not started: this chat has sent ${RATE_BURST} messages to other chats in a short time, the most it may send at once; one more may go every ${1 / RATE_REFILL} seconds. Wait before starting another chat, or tell the person.`);
      }
      let createdId: string | null = null;
      const register = (childId: string): void => {
        createdId = childId;
        this.spawned.set(childId, {
          childChatId: childId,
          parentChatId: sender,
          depth: nextDepth,
          notify,
          ...(worker ? { worker: true } : {}),
          lastNotifiedTurn: null,
          lastNotifiedWait: null,
        });
      };
      try {
        const result = await this.host.start(
          sender,
          { text, ...(agent ? { agent } : {}), ...(title ? { title } : {}), ...(folder ? { folder } : {}), notify, ...(worker ? { worker: true } : {}) },
          hop,
          register,
        );
        if (!createdId) register(result.chatId);
        this.allowances.set(sender, { left: left - 1, at: now });
        this.saveSpawned();
        return result.reply;
      } catch (error) {
        if (createdId) this.spawned.delete(createdId);
        throw error;
      }
    }
    const target = typeof request.target === 'string' ? request.target : '';
    if (!target) throw new Error('Name the chat by its id, from list_chats.');
    if (request.op === 'read') {
      const limit = Math.min(READ_MAX, Math.max(1, Number.isInteger(request.limit) ? request.limit as number : READ_DEFAULT));
      const { title, messages } = await this.host.messages(target);
      const head = `Chat "${title}" (${target}), its last `;
      const picked: string[] = [];
      let bytes = Buffer.byteLength(`${head}50 messages:\n\n`);
      for (const message of messages.slice(-limit).reverse()) {
        const who = message.role === 'assistant' ? message.agent ?? 'Agent' : message.from ? `From ${message.from}` : 'Person';
        let block = `[${who}]\n${message.text}`;
        const size = Buffer.byteLength(block) + 2;
        if (bytes + size > READ_BYTES) {
          if (picked.length) break;
          // The newest message alone is over the bound: its start, cut where it would pass it, as Orca cuts a block.
          block = `${Buffer.from(block).subarray(0, Math.max(0, READ_BYTES - bytes - Buffer.byteLength(CUT_MARK) - 2)).toString('utf8').replace(/\uFFFD+$/, '')}${CUT_MARK}`;
        }
        bytes += Buffer.byteLength(block) + 2;
        picked.unshift(block);
      }
      return picked.length ? `${head}${picked.length} message${picked.length === 1 ? '' : 's'}:\n\n${picked.join('\n\n')}` : `Chat "${title}" has no messages yet.`;
    }
    if (request.op === 'send') {
      const text = typeof request.text === 'string' ? request.text : '';
      if (!text.trim()) throw new Error('Write the message.');
      if (text.length > MAILBOX_TEXT_LIMIT) throw new Error(`The message is over the ${MAILBOX_TEXT_LIMIT.toLocaleString('en-US')} characters a message may hold. Put the bulk in a file the other chat can read, and send its path.`);
      if (target === sender) throw new Error('That is this chat.');
      const hop = (this.chains.get(sender) ?? 0) + 1;
      const refusal = this.host.chainRefusal(hop);
      if (refusal) throw new Error(`Not sent: ${refusal}`);
      const { left, now } = this.allowance(sender);
      if (left < 1) {
        throw new Error(`Not sent: this chat has sent ${RATE_BURST} messages to other chats in a short time, the most it may send at once; one more may go every ${1 / RATE_REFILL} seconds. Wait before sending again, or tell the person.`);
      }
      const answer = await this.host.deliver(sender, target, text, hop);
      this.allowances.set(sender, { left: left - 1, at: now });
      return answer;
    }
    throw new Error('The request could not be read.');
  }
}

// ---- Engine-side Mailbox & A2A Coordinator --------------------------------------------------------------------------

/** At most this many serialized queue bytes of other chats' messages wait in one chat: each change of a queue writes it whole to the chat's log. */
const MAILBOX_BYTES = 131_072;
/** Per-remote timeout when fanning out `list_chats` so a sluggish remote never stalls local chat listing. */
const REMOTE_MAILBOX_LIST_MS = 3_000;
/** Timeout for a cross-machine `read_chat` or `send_to_chat` request over SSH stdio. */
const REMOTE_MAILBOX_OP_MS = 12_000;

export interface MailboxCoordinatorHost {
  root: string;
  remote: string | null;
  /** `Settings.chatMessageLimit`; 0 for none. */
  messageLimit: () => number;
  entries: Map<string, ChatEntry>;
  procs: Set<Proc>;
  remotes: () => Remotes;
  isClosed: () => boolean;
  holds: (entry: ChatEntry) => boolean;
  entry: (chatId: string) => ChatEntry;
  load: (entry: ChatEntry) => Promise<LogRecord[]>;
  cwd: (entry: ChatEntry) => string;
  ownFolder: (entry: ChatEntry) => string;
  title: (entry: ChatEntry) => string;
  summary: (entry: ChatEntry) => ChatSummary;
  working: (entry: ChatEntry) => boolean;
  name: (agent: Agent) => string;
  known: (agent: Agent) => boolean;
  agents: () => AgentInfo[];
  resolve: (entry: ChatEntry, asked: Partial<Selection>) => Promise<Selection>;
  chatAgent: (entry: ChatEntry) => Agent;
  pick: (derived: Derived, asked: Partial<Selection>) => Selection;
  projectOf: (entry: ChatEntry) => string;
  project: (id: string) => StoredProject;
  projectIdOf: (project: StoredProject) => string;
  listedEntry: (entry: ChatEntry) => boolean;
  holderFor: (folder: string) => StoredProject | undefined;
  sidesEntries: (chatId: string) => ChatEntry[];
  requests: (entry: ChatEntry) => PendingRequest[];
  integrations: (input: IntegrationInput, project: string) => Promise<unknown>;
  newChat: (project: string, worktree: ChatEntry['worktree']) => ChatEntry;
  discardChat: (chatId: string) => Promise<void>;
  setMeta: (entry: ChatEntry, patch: Partial<Meta>) => void;
  append: (entry: ChatEntry, record: RecordBody) => void;
  touched: (entry: ChatEntry) => void;
  onIndex: () => void;
  addFollowUp: (
    chatId: string,
    input: FollowUpInput,
    from: NonNullable<FollowUp['from']>,
    options: { later?: boolean; paused?: boolean; made?: (id: string) => void },
  ) => Promise<FollowUp>;
  moveAsked: (chatId: string, folder: string) => Promise<string>;
  requestIntegrationApproval: (chatId: string, input: MailboxApprovalInput) => Promise<string>;
  stopWorkerChat: (parentId: string, childId: string, expectedTurn?: string) => Promise<string>;
}

/**
 * Coordinates Poly's A2A mailbox across local chats and connected remote machines, owning `MailboxService`,
 * hop tracking (`mailboxHops`), reverse remote bridge (`remoteMailboxBridge`), and remote chat ownership cache.
 */
export class MailboxCoordinator {
  readonly dir: string;
  private readonly host: MailboxCoordinatorHost;
  private readonly mailbox: MailboxService;
  private readonly mailboxHops = new Map<string, { chat: string; hop: number }>();
  private remoteMailboxBridge: RemoteMailboxBridge | null = null;
  private readonly remoteChatOwners = new Map<string, string>();

  constructor(host: MailboxCoordinatorHost) {
    this.host = host;
    this.mailbox = new MailboxService(host.root, {
      chats: () => this.mailboxChats(),
      messages: chatId => this.mailboxMessages(chatId),
      speaker: (chatId, token) => this.speaker(chatId, token),
      deliver: (sender, target, text, hop) => this.deliver(sender, target, text, hop),
      move: (chatId, folder) => host.moveAsked(chatId, folder),
      start: (sender, input, hop, onCreated) => this.startWorkerChat(sender, input, hop, onCreated),
      requestApproval: (sender, input) => host.requestIntegrationApproval(sender, input),
      chainRefusal: hop => this.chainRefusal(hop),
      stopWorker: (sender, childId, expectedTurn) => host.stopWorkerChat(sender, childId, expectedTurn),
      active: chatId => this.isActive(chatId),
      working: chatId => { const entry = host.entries.get(chatId); return Boolean(entry && host.working(entry)); },
      canReach: chatId => { const entry = host.entries.get(chatId); return Boolean(entry && this.reachable(entry)); },
      isFactoryWorker: chatId => host.entries.get(chatId)?.meta.factoryWorker === true,
      hasNotified: (parentId, childId, turnId) => this.hasParentNotified(parentId, childId, turnId),
      flushChat: async chatId => {
        const entry = host.entries.get(chatId);
        if (!entry) return false;
        return (await written(entry.file)) === null;
      },
      title: chatId => this.mailboxTitle(chatId),
      agentName: chatId => { const entry = host.entries.get(chatId); return entry ? this.agentOf(entry) : 'Agent'; },
    });
    this.dir = this.mailbox.dir;
  }

  start(): void { this.mailbox.start(); }

  close(): void {
    this.remoteMailboxBridge = null;
    this.mailbox.close();
  }

  private chainRefusal(hop: number): string | null {
    const limit = this.host.messageLimit();
    return limit && hop > limit
      ? `the person set chats to stop messaging each other after ${limit} messages with none from them, and this would be message ${hop}. Tell the person what is left, and stop.`
      : null;
  }

  heard(chatId: string): void { this.mailbox.heard(chatId); }
  began(chatId: string, hop: number): void { this.mailbox.began(chatId, hop); }
  joined(chatId: string, followUp: string): void { this.mailbox.joined(chatId, this.hopFor(`follow-up:${followUp}`)); }
  forget(chatId: string): void { this.mailbox.forget(chatId); }

  clearChatHops(chatId: string): void {
    for (const [id, kept] of this.mailboxHops) if (kept.chat === chatId) this.mailboxHops.delete(id);
  }

  /** A queued message of another chat's place in its chain, taken as its turn begins; none after a restart. */
  hopFor(requestId: string | null): number {
    const id = requestId?.startsWith('follow-up:') ? requestId.slice('follow-up:'.length) : null;
    const kept = id ? this.mailboxHops.get(id) : undefined;
    if (id) this.mailboxHops.delete(id);
    return kept?.hop ?? 0;
  }

  setRemoteBridge(bridge: RemoteMailboxBridge | null): void {
    this.remoteMailboxBridge = bridge;
  }

  /**
   * Whether another chat can reach this one (`list_chats`, `read_chat`, `send_to_chat`): a chat the sidebar lists, or a
   * side chat of one, not archived; never a sub-agent's session or a History session's tab (`ofSession`).
   */
  private reachable(entry: ChatEntry): boolean {
    if (entry.meta.archived || entry.meta.subagent || ofSession(entry)) return false;
    const parent = entry.meta.sideParent ? this.host.entries.get(entry.meta.sideParent) : entry;
    return Boolean(parent && !parent.meta.archived && this.host.listedEntry(parent));
  }

  private reachableEntry(chatId: string): ChatEntry {
    const entry = typeof chatId === 'string' ? this.host.entries.get(chatId) : undefined;
    if (!entry || !this.reachable(entry)) throw new PolyError('not-found', `There is no chat ${chatId}. list_chats names them.`);
    return entry;
  }

  private agentOf(entry: ChatEntry): string {
    return this.host.name(this.host.chatAgent(entry));
  }

  private localMachineLabel(): string {
    return process.platform === 'darwin' ? 'This Mac' : (os.hostname() || 'This machine');
  }

  private connectedRemotes(exclude?: string): ConnectionStatus[] {
    if (this.host.remote !== null) return [];
    return this.host.remotes().list().filter(conn => conn.state === 'connected' && conn.id !== exclude);
  }

  private async remoteMailboxRequest<T>(
    connectionId: string,
    request: { method: 'GET' | 'POST'; path: string; body?: string },
    timeoutMs: number,
  ): Promise<T> {
    let timer: NodeJS.Timeout | null = null;
    const timed = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PolyError('unavailable', 'Remote machine did not answer in time.')), timeoutMs);
      timer.unref();
    });
    let reply: RelayReply;
    try {
      reply = await Promise.race([this.host.remotes().request(connectionId, request), timed]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    const raw = typeof reply.body === 'string' ? reply.body : Buffer.isBuffer(reply.body) ? reply.body.toString('utf8') : '';
    let parsed: unknown = null;
    try { parsed = raw ? JSON.parse(raw) : null; } catch { /* handled below */ }
    if (reply.status >= 300) {
      const err = (parsed && typeof parsed === 'object' ? parsed : {}) as { error?: unknown; code?: unknown };
      const message = typeof err.error === 'string' ? err.error : `Remote machine answered ${reply.status}.`;
      if (typeof err.code === 'string') throw new PolyError(err.code as ErrorCode, message);
      throw new Error(message);
    }
    return parsed as T;
  }

  private async fetchRemoteMailboxChats(conn: ConnectionStatus): Promise<MailboxChat[]> {
    try {
      const listed = await this.remoteMailboxRequest<MailboxChat[]>(
        conn.id,
        { method: 'GET', path: '/api/mailbox/chats' },
        REMOTE_MAILBOX_LIST_MS,
      );
      if (!Array.isArray(listed)) return [];
      const seen = new Set<string>();
      const tagged = listed.map(chat => {
        seen.add(chat.id);
        this.remoteChatOwners.set(chat.id, conn.id);
        return { ...chat, machine: conn.name };
      });
      for (const [chatId, owner] of this.remoteChatOwners) {
        if (owner === conn.id && !seen.has(chatId)) this.remoteChatOwners.delete(chatId);
      }
      return tagged;
    } catch {
      return [];
    }
  }

  private async findRemoteForChat(chatId: string, exclude?: string): Promise<ConnectionStatus | null> {
    if (this.host.remote !== null) return null;
    const remotes = this.host.remotes();
    const hinted = remotes.machineOf({ chat: chatId }) ?? this.remoteChatOwners.get(chatId) ?? null;
    if (hinted && hinted !== exclude) {
      const conn = remotes.list().find(item => item.id === hinted);
      if (conn) {
        if (conn.state !== 'connected') throw new PolyError('unavailable', `${conn.name} is not connected.`);
        return conn;
      }
      this.remoteChatOwners.delete(chatId);
    }
    const others = this.connectedRemotes(exclude);
    if (!others.length) return null;
    await Promise.all(others.map(conn => this.fetchRemoteMailboxChats(conn)));
    const found = this.remoteChatOwners.get(chatId);
    if (!found || found === exclude) return null;
    return others.find(conn => conn.id === found) ?? null;
  }

  /** Local-only reachable chats, without querying remotes (`GET /api/mailbox/chats`). */
  localChats(): MailboxChat[] {
    return [...this.host.entries.values()]
      .filter(entry => this.reachable(entry))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(entry => {
        let project: string | null = null;
        try { project = this.host.project(this.host.projectOf(entry)).name || null; } catch { project = null; }
        return {
          id: entry.id, title: this.host.title(entry) || 'New chat', agent: this.agentOf(entry), project,
          working: this.host.working(entry), sideOf: entry.meta.sideParent ?? null,
        };
      });
  }

  private async mailboxChats(): Promise<MailboxChat[]> {
    const local = this.localChats();
    if (this.host.remote === null) {
      const remotes = this.connectedRemotes();
      if (!remotes.length) return local;
      const remoteLists = await Promise.all(remotes.map(conn => this.fetchRemoteMailboxChats(conn)));
      return [...local, ...remoteLists.flat()];
    }
    if (!this.remoteMailboxBridge) return local;
    try {
      const peers = await this.remoteMailboxBridge.call<MailboxChat[]>({ op: 'list' });
      return [...local, ...(Array.isArray(peers) ? peers : [])];
    } catch {
      return local;
    }
  }

  /** Local-only chat messages (`GET /api/mailbox/messages`). */
  async localMessages(chatId: string): Promise<{ title: string; messages: MailboxMessage[] }> {
    const entry = this.reachableEntry(chatId);
    const records = await this.host.load(entry);
    const messages = drawnOrder(shown(records, untold(derive(records)))).flatMap((record): MailboxMessage[] => (
      record.type === 'message' && (record.role === 'user' || record.role === 'assistant') && !record.displayOnly
        ? [{ role: record.role, from: record.from?.name ?? null, agent: record.agent ? this.host.name(record.agent) : null, text: record.from?.text ?? record.text }]
        : []));
    return { title: this.host.title(entry) || 'New chat', messages };
  }

  private async mailboxMessages(chatId: string): Promise<{ title: string; messages: MailboxMessage[] }> {
    if (typeof chatId === 'string' && this.host.entries.has(chatId)) return this.localMessages(chatId);
    if (this.host.remote === null) {
      const conn = await this.findRemoteForChat(chatId);
      if (!conn) throw new PolyError('not-found', `There is no chat ${chatId}. list_chats names them.`);
      return this.remoteMailboxRequest<{ title: string; messages: MailboxMessage[] }>(
        conn.id,
        { method: 'GET', path: `/api/mailbox/messages?chat=${encodeURIComponent(chatId)}` },
        REMOTE_MAILBOX_OP_MS,
      );
    }
    if (!this.remoteMailboxBridge) throw new PolyError('not-found', `There is no chat ${chatId}. list_chats names them.`);
    return this.remoteMailboxBridge.call<{ title: string; messages: MailboxMessage[] }>({ op: 'read', target: chatId });
  }

  private async mailboxTitle(chatId: string): Promise<string> {
    const entry = this.host.entries.get(chatId);
    if (entry) return this.host.title(entry);
    try {
      if (this.host.remote === null) {
        const conn = await this.findRemoteForChat(chatId);
        if (!conn) return '';
        const listed = await this.fetchRemoteMailboxChats(conn);
        return listed.find(chat => chat.id === chatId)?.title ?? '';
      }
      if (!this.remoteMailboxBridge) return '';
      const title = await this.remoteMailboxBridge.call<string>({ op: 'title', target: chatId });
      return typeof title === 'string' ? title : '';
    } catch {
      return '';
    }
  }

  private async accessOf(entry: ChatEntry): Promise<{ level: number | null; key: string }> {
    const selection = await this.host.resolve(entry, {});
    const barred = ownPlanPicked(selection.agent, selection.options);
    const machineScope = this.host.remote !== null ? `remote:${this.host.remote}` : 'local';
    const key = JSON.stringify([machineScope, selection.agent, selection.access, selection.plan === true, selection.approval,
      selection.approval === 'cli' ? this.host.projectOf(entry) : null, barred]);
    const chosenLevel: Record<string, number> = selection.agent === 'codex' ? { manual: 0, edits: 1, auto: 2, full: 3 } : { manual: 1, edits: 2, auto: 2, full: 3 };
    if (!isNative(selection.agent) && selection.agent !== 'antigravity') {
      const info = this.host.agents().find(item => item.id === selection.agent);
      const mapped = info ? modeFor(info.modes, { mode: selection.access, approvalPolicy: selection.approval, plan: selection.plan === true }) : null;
      if (selection.access === 'read' || selection.plan) return { level: mapped ? 0 : null, key };
      if (selection.approval === 'full' && barred) return { level: 0, key };
      if (selection.approval === 'full' && (info?.fullLaunch || mapped)) return { level: 3, key };
      const levelKey = profileOf(selection.approval) ? 'manual' : selection.approval;
      return { level: mapped ? chosenLevel[levelKey] ?? null : null, key };
    }
    if (selection.access === 'read' || (selection.plan && selection.agent !== 'codex')) return { level: 0, key };
    if (selection.approval !== 'cli') return { level: chosenLevel[selection.approval] ?? null, key };
    const ladder: Record<string, number> = { ask: 1, auto: 2, full: 3 };
    let mode: string | null;
    try {
      const read = await this.host.integrations({ kind: 'permissions', agent: selection.agent, action: 'list' } as IntegrationInput, this.host.projectOf(entry)) as { mode?: string | null };
      mode = read?.mode ?? null;
    } catch {
      return { level: null, key };
    }
    const levels: Record<string, number> = selection.agent === 'claude'
      ? { default: 1, dontAsk: 1, acceptEdits: 2, auto: 2, plan: 0, bypassPermissions: 3 }
      : { 'read-only': 0, ...ladder };
    const level = selection.agent === 'claude' ? levels[mode ?? 'default'] : mode === null ? undefined : levels[mode];
    return { level: level ?? null, key };
  }

  private speaker(chatId: string, token: string): 'ok' | 'unknown' | { off: string } | 'unreachable' {
    const entry = typeof chatId === 'string' ? this.host.entries.get(chatId) : undefined;
    const given = Buffer.from(String(token));
    const proc = entry ? [...this.host.procs].find(each => each.chat === chatId && each.token !== undefined
      && Buffer.byteLength(each.token) === given.length && timingSafeEqual(Buffer.from(each.token), given)) : undefined;
    if (!entry || !proc) return 'unknown';
    if (!chatsOn(proc.agent, this.host.cwd(entry))) return { off: this.host.name(proc.agent) };
    return this.reachable(entry) ? 'ok' : 'unreachable';
  }

  /** Queues an incoming chat-to-chat message on a local reachable target (same-machine or cross-machine). */
  async deliverIncoming(sender: MailboxSenderMeta, targetId: string, text: string, hop: number): Promise<MailboxDeliverResult> {
    if (
      !sender || typeof sender !== 'object'
      || typeof sender.id !== 'string' || !sender.id.trim()
      || typeof sender.title !== 'string'
      || typeof sender.agent !== 'string' || !sender.agent.trim()
      || typeof targetId !== 'string' || !targetId.trim()
    ) {
      throw new PolyError('invalid', 'Malformed mailbox delivery request.');
    }
    if (typeof text !== 'string' || !text.trim()) throw new PolyError('invalid', 'Write the message.');
    if (typeof hop !== 'number' || !Number.isInteger(hop) || hop < 1) {
      throw new PolyError('invalid', 'Malformed mailbox delivery request.');
    }
    if (sender.id === targetId) throw new Error('That is this chat.');
    if (text.length > MAILBOX_TEXT_LIMIT) {
      throw new Error(`The message is over the ${MAILBOX_TEXT_LIMIT.toLocaleString('en-US')} characters a message may hold. Put the bulk in a file the other chat can read, and send its path.`);
    }
    const refusal = this.chainRefusal(hop);
    if (refusal) throw new Error(`Not sent: ${refusal}`);
    const target = this.reachableEntry(targetId);
    const rawFrom = sender.access;
    const validFromLevel = rawFrom && (rawFrom.level === null
      || (typeof rawFrom.level === 'number' && Number.isInteger(rawFrom.level) && rawFrom.level >= 0 && rawFrom.level <= 3));
    const fromLevel = validFromLevel ? rawFrom.level : null;
    const title = this.host.title(target) || 'New chat';
    const mode = fromLevel === null ? undefined : fromLevel >= 3 ? 'bypass' as const : 'prompting' as const;
    const senderTitle = sender.title || 'New chat';
    const fromWhere = sender.machine ? `${sender.agent} on ${sender.machine}` : sender.agent;
    const words = `[Message to this chat "${title}" (id ${targetId}) from the chat "${senderTitle}" (${fromWhere}), id ${sender.id}]\n\n${text}`;
    const sent = { name: `${senderTitle} (${fromWhere})`, text, chat: sender.id, ...(mode ? { mode } : {}) };
    const stored = (each: FollowUp) => Buffer.byteLength(JSON.stringify(storedFollowUp(each))) + 1;
    const own = stored({ id: randomUUID(), text: words, from: sent, state: 'queued' });
    if (own > MAILBOX_BYTES) {
      throw new Error(`Not sent: this message is too large to send whole: as stored it takes ${own.toLocaleString('en-US')} bytes, more than the ${MAILBOX_BYTES.toLocaleString('en-US')} a chat may hold. Put the bulk of it in a file and send that file's path.`);
    }
    const bytes = target.meta.followUps.reduce((sum, each) => sum + (each.from ? stored(each) : 0), 0) + own;
    if (bytes > MAILBOX_BYTES) {
      throw new Error(`Not sent: with this one, the messages from other chats waiting in "${title}" would pass the ${MAILBOX_BYTES.toLocaleString('en-US')} bytes they may hold, so its queue is full. Tell the person.`);
    }
    for (const [id, kept] of this.mailboxHops) if (kept.chat === targetId && !target.meta.followUps.some(each => each.id === id)) this.mailboxHops.delete(id);
    // Factory traffic (worker at either end) records a pending item but never revokes an explicit USER Stop on the target.
    // Uses persisted `factoryStoppedTurn === currentTurn` (not `end.status === 'interrupted'`) so CLI-cut turns and
    // lead-initiated `stop_chat` redirects (`lead:<turn>`) never lock out recovery or redirection.
    const isFactoryTraffic = this.host.entries.get(sender.id)?.meta.factoryWorker === true || target.meta.factoryWorker === true;
    const currentTurn = target.run?.id ?? target.lastTurn;
    const explicitUserStop = Boolean(currentTurn && target.meta.factoryStoppedTurn === currentTurn);
    const targetStopped = isFactoryTraffic && (target.meta.followUpsPaused || explicitUserStop);
    const item = await this.host.addFollowUp(targetId, { text: words }, sent, {
      later: true,
      ...(targetStopped ? { paused: true } : {}),
      made: id => { this.mailboxHops.set(id, { chat: targetId, hop }); },
    });
    const now = this.host.entries.get(targetId);
    const queued = now?.meta.followUps.find(each => each.id === item.id);
    let answer: string;
    if (!now || !queued) answer = `Sent to "${title}": its agent has it now.`;
    else if (queued.state === 'failed') answer = `Queued in "${title}", but it could not start there: ${queued.error ?? 'no reason given'}. Its person can send it again.`;
    else if (now.run?.queued.some(each => each.followUp === item.id)) answer = `Sent to "${title}": steered into its running turn, which its agent reads at its next step.`;
    else if (now.meta.followUpsPaused) answer = `Queued in "${title}": its queue is paused, so it waits for its person.`;
    else if (now.run) answer = `Queued in "${title}": its agent is working and has not taken it into this turn; it gets it when the turn ends, if not before.`;
    else {
      answer = now.meta.followUps.find(each => !each.held)?.id === item.id
        ? `Sent to "${title}": its agent gets it now.`
        : `Queued in "${title}": its agent gets it after the messages queued before it.`;
    }
    return { answer, targetTitle: title };
  }

  /** Handles a reverse mailbox RPC sent by a connected `--remote` engine over its existing SSH stdio pipe. */
  async handleRemoteRpc(connectionId: string, request: RemoteMailboxRequest): Promise<unknown> {
    const source = this.host.remotes().list().find(conn => conn.id === connectionId);
    const sourceName = source?.name ?? connectionId;
    if (request.op === 'list') {
      const localLabel = this.localMachineLabel();
      const local = this.localChats().map(chat => ({ ...chat, machine: localLabel }));
      const others = this.connectedRemotes(connectionId);
      if (!others.length) return local;
      const peerLists = await Promise.all(others.map(conn => this.fetchRemoteMailboxChats(conn)));
      return [...local, ...peerLists.flat()];
    }
    if (request.op === 'read') {
      if (this.host.entries.has(request.target)) return this.localMessages(request.target);
      const conn = await this.findRemoteForChat(request.target, connectionId);
      if (!conn) throw new PolyError('not-found', `There is no chat ${request.target}. list_chats names them.`);
      return this.remoteMailboxRequest<{ title: string; messages: MailboxMessage[] }>(
        conn.id,
        { method: 'GET', path: `/api/mailbox/messages?chat=${encodeURIComponent(request.target)}` },
        REMOTE_MAILBOX_OP_MS,
      );
    }
    if (request.op === 'title') {
      const entry = this.host.entries.get(request.target);
      if (entry) return this.host.title(entry);
      const conn = await this.findRemoteForChat(request.target, connectionId);
      if (!conn) return '';
      const listed = await this.fetchRemoteMailboxChats(conn);
      return listed.find(chat => chat.id === request.target)?.title ?? '';
    }
    if (request.op === 'send') {
      const rawSender = request.sender;
      const rawAccess = rawSender?.access;
      const validLevel = rawAccess && (rawAccess.level === null
        || (typeof rawAccess.level === 'number' && Number.isInteger(rawAccess.level) && rawAccess.level >= 0 && rawAccess.level <= 3));
      if (
        !rawSender || typeof rawSender !== 'object'
        || typeof rawSender.id !== 'string' || !rawSender.id.trim()
        || typeof rawSender.title !== 'string'
        || typeof rawSender.agent !== 'string' || !rawSender.agent.trim()
        || !rawAccess || typeof rawAccess !== 'object' || !validLevel || typeof rawAccess.key !== 'string'
        || typeof request.target !== 'string' || !request.target.trim()
        || typeof request.text !== 'string' || !request.text.trim()
        || typeof request.hop !== 'number' || !Number.isInteger(request.hop) || request.hop < 1
      ) {
        throw new PolyError('invalid', 'Malformed mailbox request.');
      }
      const sender: MailboxSenderMeta = {
        id: rawSender.id,
        title: rawSender.title || 'New chat',
        agent: rawSender.agent,
        machine: sourceName,
        access: { level: rawAccess.level, key: JSON.stringify([`remote:${connectionId}`, rawAccess.key]) },
      };
      if (this.host.entries.has(request.target)) {
        const delivered = await this.deliverIncoming(sender, request.target, request.text, request.hop);
        return { ...delivered, targetMachine: this.localMachineLabel() };
      }
      const conn = await this.findRemoteForChat(request.target, connectionId);
      if (!conn) throw new PolyError('not-found', `There is no chat ${request.target}. list_chats names them.`);
      const delivered = await this.remoteMailboxRequest<MailboxDeliverResult>(
        conn.id,
        {
          method: 'POST',
          path: '/api/mailbox/deliver',
          body: JSON.stringify({ sender, target: request.target, text: request.text, hop: request.hop }),
        },
        REMOTE_MAILBOX_OP_MS,
      );
      return { ...delivered, targetMachine: conn.name };
    }
    throw new Error('Malformed mailbox request.');
  }

  private async deliver(senderId: string, targetId: string, text: string, hop: number): Promise<string> {
    const sender = this.host.entry(senderId);
    const senderTitle = this.host.title(sender) || 'New chat';
    const senderAgent = this.agentOf(sender);
    const access = await this.accessOf(sender);

    let delivered: MailboxDeliverResult;
    if (this.host.entries.has(targetId)) {
      delivered = await this.deliverIncoming({ id: senderId, title: senderTitle, agent: senderAgent, access }, targetId, text, hop);
    } else if (this.host.remote === null) {
      const conn = await this.findRemoteForChat(targetId);
      if (!conn) throw new PolyError('not-found', `There is no chat ${targetId}. list_chats names them.`);
      const result = await this.remoteMailboxRequest<MailboxDeliverResult>(
        conn.id,
        {
          method: 'POST',
          path: '/api/mailbox/deliver',
          body: JSON.stringify({
            sender: { id: senderId, title: senderTitle, agent: senderAgent, machine: this.localMachineLabel(), access },
            target: targetId,
            text,
            hop,
          }),
        },
        REMOTE_MAILBOX_OP_MS,
      );
      delivered = { ...result, targetMachine: conn.name };
    } else {
      if (!this.remoteMailboxBridge) throw new PolyError('not-found', `There is no chat ${targetId}. list_chats names them.`);
      delivered = await this.remoteMailboxBridge.call<MailboxDeliverResult>({
        op: 'send',
        sender: { id: senderId, title: senderTitle, agent: senderAgent, access },
        target: targetId,
        text,
        hop,
      });
    }

    if (this.host.holds(sender)) {
      const label = delivered.targetMachine ? `${delivered.targetTitle} (${delivered.targetMachine})` : delivered.targetTitle;
      this.host.append(sender, {
        type: 'message', id: randomUUID(), turn: sender.run?.id ?? null, role: 'notice', agent: null,
        text: `To ${label}: ${text}`, to: { chat: targetId, name: label, text },
      });
    }
    return delivered.answer;
  }

  private waitingKind(entry: ChatEntry): MailboxWaitKind | null {
    const requests = this.host.requests(entry);
    if (requests.some(request => request.kind !== 'question')) return 'approval';
    if (requests.length) return 'question';
    if (entry.setup?.held?.failed === true) return 'setup';
    return null;
  }

  syncChildWaiting(entry: ChatEntry): void {
    if (this.host.isClosed() || !this.host.holds(entry)) return;
    void this.mailbox.onWaitingChanged(entry.id, this.waitingKind(entry), entry.run?.id ?? entry.lastTurn ?? null);
  }

  private async hasParentNotified(parentId: string, childId: string, turnId: string): Promise<boolean> {
    const parent = this.host.entries.get(parentId);
    if (!parent) return false;
    // Match ONLY actual finish callbacks (`[turn <id>]: finished (`), never silence-suspicion alerts!
    const marker = `[turn ${turnId}]: finished (`;
    if (parent.meta.followUps.some(f => f.from?.chat === childId && f.text.includes(marker))) return true;
    try {
      const { messages } = await this.localMessages(parentId);
      return messages.some(m => m.role === 'user' && m.from !== null && m.text.includes(childId) && m.text.includes(marker));
    } catch {
      return false;
    }
  }

  parentOf(childId: string): string | null {
    return this.mailbox.parentOf(childId);
  }

  reportsTo(childId: string): string | null { return this.mailbox.reportsTo(childId); }
  awaited(parentId: string): ChatEntry[] { return this.mailbox.awaited(parentId).flatMap(id => this.host.entries.get(id) ?? []); }

  async recoverWorkerOutcomes(
    items: { chatId: string; turnId: string; status: MailboxTurnOutcome; error: string | null }[],
  ): Promise<Error | null> {
    for (const item of items) {
      if (this.host.isClosed()) return null;
      if (!this.mailbox.needsOutcome(item.chatId, item.turnId)) continue;
      let reply: string | null = null;
      if (item.status !== 'cut') {
        const entry = this.host.entries.get(item.chatId);
        if (!entry || !this.host.holds(entry)) continue;
        try {
          const records = await this.host.load(entry);
          if (!derive(records).turns.some(t => t.rec.turn === item.turnId)) continue;
          const msg = records.findLast(r => r.type === 'message' && r.role === 'assistant' && r.turn === item.turnId);
          reply = msg && msg.type === 'message' ? msg.text : null;
        } catch {
          // Fall back to delivering the outcome without a reply excerpt.
        }
      }
      this.mailbox.enqueuePendingOutcome(item.chatId, item.turnId, item.status, reply, item.error);
    }
    return this.mailbox.flushSpawned();
  }

  flushAllPendingOutcomes(): void {
    this.mailbox.flushAllPendingOutcomes();
  }

  flushPendingOutcomes(parentId: string): void {
    this.mailbox.flushPendingOutcomes(parentId);
  }

  notifyWorkerSuspectedStall(entry: ChatEntry, run: Run, silentSeconds: number): Promise<boolean> {
    if (this.host.isClosed() || !this.host.holds(entry) || run.finished || run.userStopped) return Promise.resolve(true);
    return this.mailbox.onWorkerSuspectedStall(entry.id, run.id, silentSeconds);
  }

  notifySpawnedTurnEnd(entry: ChatEntry, run: Run, outcome: ReturnType<Turn['end']> | null, reply: string | null): void {
    let status: MailboxTurnOutcome | null = null;
    if (outcome?.status === 'completed') status = 'completed';
    else if (outcome?.status === 'failed') status = outcome.error?.category === 'limit' ? 'limit' : 'failed';
    else if (outcome?.status === 'interrupted' && !run.userStopped && (!run.turn.stopped || outcome.error?.category === 'restart')) status = 'cut';
    if (!status) {
      this.syncChildWaiting(entry);
      return;
    }
    void this.mailbox.onTurnFinished(entry.id, run.id, status, reply, outcome?.error?.message ?? null);
  }

  private isActive(chatId: string): boolean {
    const entry = this.host.entries.get(chatId);
    if (!entry || entry.meta.archived) return false;
    if (entry.run) return true;
    if (!entry.meta.followUpsPaused && entry.meta.followUps.some(each => each.state === 'queued')) return true;
    return this.waitingKind(entry) !== null;
  }

  private async startWorkerChat(
    senderId: string,
    input: MailboxStartInput,
    hop: number,
    onCreated?: (childId: string) => void,
  ): Promise<MailboxStartResult> {
    const caller = this.reachableEntry(senderId);
    const available = this.host.agents();
    const installedIds = available.filter(info => info.installed).map(info => info.id);
    const callerAgent = caller.run?.agent ?? caller.agent ?? (await this.host.resolve(caller, {})).agent;
    const agentId = (input.agent ?? callerAgent) as Agent;
    const info = available.find(item => item.id === agentId);
    if (!info) {
      throw new Error(`Unknown agent "${agentId}". Installed agents: ${installedIds.join(', ') || 'none'}.`);
    }
    if (!info.installed) {
      throw new Error(`Agent "${info.name}" (${info.id}) is not installed on this machine. Installed agents: ${installedIds.join(', ') || 'none'}.`);
    }
    const project = this.host.project(this.host.projectOf(caller));
    const callerCwd = this.host.cwd(caller);
    let targetFolder = callerCwd;
    let customFolder = false;
    if (input.folder !== undefined) {
      const raw = input.folder.trim();
      const expanded = raw === '~' ? os.homedir() : raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
      if (!path.isAbsolute(expanded)) throw invalid('Give the folder as an absolute path.');
      let real: string;
      try { real = fs.realpathSync(expanded); } catch { throw new PolyError('unavailable', `There is no folder at ${raw}.`); }
      if (!isDirectory(real)) throw new PolyError('unavailable', `${raw} is not a folder.`);
      if (refusedPaths([expanded, real]).length) throw invalid(`${raw} is in a CLI’s own session store, which Poly leaves to its CLI.`);
      if (this.host.holderFor(real) !== project && !foldersOf(project).includes(real) && !(project.standalone && real === callerCwd)) {
        throw invalid("That folder is not one of this project's folders or working trees.");
      }
      targetFolder = real;
      customFolder = real !== callerCwd;
    }
    const selection = settled(this.host.pick(derive([]), { agent: info.id, access: 'edit', approval: 'cli' }));
    checkSelection(selection, agent => this.host.known(agent));

    const uiParent = caller.meta.sideParent && !ofSession(caller) && this.host.entries.has(caller.meta.sideParent)
      ? this.host.entries.get(caller.meta.sideParent)!
      : caller;
    const sides = this.host.sidesEntries(uiParent.id);
    const sideNumber = Math.max(sides.length, ...sides.map(side => side.meta.sideNumber ?? 0)) + 1;
    const callerProjectId = caller.meta.projectId !== undefined
      ? caller.meta.projectId
      : project.standalone ? null : this.host.projectIdOf(project);
    const inheritWorktree = !customFolder && caller.worktree && callerCwd === caller.worktree.path
      ? { ...caller.worktree, owner: caller.worktree.owner ?? caller.id }
      : null;
    const child = this.host.newChat(inheritWorktree ? caller.project : targetFolder, inheritWorktree);
    try {
      const callerTitle = this.host.title(caller) || 'New chat';
      const callerAgentName = this.agentOf(caller);
      this.host.append(child, {
        type: 'message', id: randomUUID(), turn: null, role: 'notice', agent: null, displayOnly: true,
        text: `Started by "${callerTitle}" (${callerAgentName}).`,
      });
      this.host.append(child, { type: 'selection', ...selection });
      const cleanTitle = input.title ? input.title.trim().slice(0, 200) : '';
      this.host.setMeta(child, {
        projectId: callerProjectId,
        sideParent: uiParent.id,
        sideNumber,
        ...(input.worker ? { factoryWorker: true } : {}),
        ...(cleanTitle ? { title: { text: cleanTitle, by: 'agent' } } : {}),
        ...(customFolder || (!inheritWorktree && targetFolder !== this.host.ownFolder(caller)) ? { followed: null } : {}),
      });
      this.host.touched(uiParent);
      this.host.touched(child);
      this.host.onIndex();
      onCreated?.(child.id);
      const delivered = await this.deliver(senderId, child.id, input.text, hop);
      const childTitle = this.host.title(child) || 'New chat';
      const notifyNote = input.notify ? ' You will be notified when it finishes or waits on the user.' : '';
      return {
        chatId: child.id,
        reply: `Started chat ${child.id} ("${childTitle}", ${info.name})${customFolder ? ` in ${targetFolder}` : ''}. ${delivered}${notifyNote}`,
      };
    } catch (error) {
      await this.host.discardChat(child.id);
      throw error;
    }
  }
}
