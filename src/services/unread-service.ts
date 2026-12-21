// Cross-device unread chat state and active client presence tracking.
// Persists unread chat IDs in `<dataDir>/unread.json` (mode 0600) and broadcasts `{ type: 'unread', ids }`
// whenever the unread set changes so Mac and paired mobile browsers stay in sync.
import path from 'node:path';
import { PolyError, type ChatSummary, type EngineEvent } from '../contract.ts';
import { readJson, writeJson } from '../log.ts';

export type SummarySnapshot = Pick<ChatSummary, 'status' | 'waitingFor' | 'waitingRequestId' | 'projectName'>;

interface ClientPresence {
  deviceId?: string;
  chatIds: Set<string>;
  visible: boolean;
  updatedAt: number;
}

const PRESENCE_TTL_MS = 90_000;
const MAX_PRESENCE_CLIENTS = 200;
const MAX_PRESENCE_CHAT_IDS = 64;
const MAX_ID_LENGTH = 200;

function validId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_ID_LENGTH) {
    throw new PolyError('invalid', `Name the ${label}.`);
  }
  return value.trim();
}

export class UnreadService {
  private readonly file: string;
  private readonly emit: (event: EngineEvent) => void;
  private unread: Set<string> | null = null;
  private readonly pending = new Map<string, boolean>();
  private readonly presence = new Map<string, ClientPresence>();
  /** Clients that were already visibly viewing a chat when the user explicitly marked it unread. */
  private readonly pinnedUnread = new Map<string, Set<string>>();

  constructor(dataDir: string, emit: (event: EngineEvent) => void) {
    this.file = path.join(dataDir, 'unread.json');
    this.emit = emit;
  }

  // Read lazily so a damaged or temporarily inaccessible file fails the request, never engine startup.
  // Only publish changes after atomic replacement succeeds. A retry always sees the last committed set.
  private current(): Set<string> {
    if (!this.unread) {
      const raw = readJson(this.file);
      const ids = raw === null ? [] : Array.isArray(raw) ? raw : (raw as { ids?: unknown }).ids;
      if (!Array.isArray(ids)) throw new Error('Poly could not read the chat IDs in unread.json.');
      this.unread = new Set(ids.map(id => validId(id, 'chat')));
    }
    if (this.pending.size) {
      const next = new Set(this.unread);
      for (const [id, on] of this.pending) {
        if (on) next.add(id);
        else next.delete(id);
      }
      this.commit(next);
    }
    return this.unread;
  }

  private commit(next: Set<string>): void {
    const ids = [...next];
    writeJson(this.file, { ids });
    this.unread = next;
    this.pending.clear();
    this.emit({ type: 'unread', ids });
  }

  // A turn completion or chat deletion has no caller to retry the write. Keep the intent until
  // the next successful read, presence heartbeat, or change, without ever interrupting the turn.
  private automatic(id: string, on: boolean): void {
    this.pinnedUnread.delete(id);
    if (this.unread?.has(id) === on && !this.pending.size) return;
    this.pending.set(id, on);
    try { this.current(); }
    catch (error) { console.error('Poly could not update unread.json:', error); }
  }

  forget(id: string): void {
    this.automatic(id, false);
  }

  private removeClientFromPinned(clientId: string): void {
    for (const [chatId, viewers] of this.pinnedUnread) {
      viewers.delete(clientId);
      if (viewers.size === 0) this.pinnedUnread.delete(chatId);
    }
  }

  // Revoking a device or closing the listener ends its presence immediately instead of waiting for the TTL.
  disconnectRemote(deviceId?: string): void {
    for (const [client, state] of this.presence) {
      if (state.deviceId && (!deviceId || state.deviceId === deviceId)) {
        this.presence.delete(client);
        this.removeClientFromPinned(client);
      }
    }
  }

  private prunePresence(now: number): void {
    for (const [clientId, state] of this.presence) {
      if (now - state.updatedAt >= PRESENCE_TTL_MS) {
        this.presence.delete(clientId);
      }
    }
  }

  list(): string[] {
    return [...this.current()];
  }

  isLookedAt(chatId: string, now: number = Date.now()): boolean {
    this.prunePresence(now);
    for (const state of this.presence.values()) {
      if (state.visible && state.chatIds.has(chatId) && now - state.updatedAt < PRESENCE_TTL_MS) {
        return true;
      }
    }
    return false;
  }

  viewingDevices(chatId: string, now: number = Date.now()): { local: boolean; devices: Set<string> } {
    this.prunePresence(now);
    let local = false;
    const devices = new Set<string>();
    for (const state of this.presence.values()) {
      if (!state.visible || !state.chatIds.has(chatId) || now - state.updatedAt >= PRESENCE_TTL_MS) continue;
      if (state.deviceId) devices.add(state.deviceId);
      else local = true;
    }
    return { local, devices };
  }

  observeSummary(prev: SummarySnapshot | undefined, next: ChatSummary): void {
    if (next.archived) this.forget(next.id);
    else if (prev?.status === 'running' && next.status !== 'running' && !this.isLookedAt(next.id)) {
      this.automatic(next.id, true);
    }
  }

  setPresence(clientId: string, chatId: string | null, visible: boolean, chatIds?: string[], deviceId?: string): void {
    const cleanClient = `${deviceId ?? 'local'}:${validId(clientId, 'client')}`;
    if (typeof visible !== 'boolean') {
      throw new PolyError('invalid', 'Presence visible must be a boolean.');
    }
    const nextChats = new Set<string>();
    if (chatId !== null && chatId !== undefined) {
      if (typeof chatId !== 'string' || chatId.length > MAX_ID_LENGTH) {
        throw new PolyError('invalid', 'Invalid chat id.');
      }
      const trimmed = chatId.trim();
      if (trimmed) nextChats.add(trimmed);
    }
    if (chatIds !== undefined && chatIds !== null) {
      if (!Array.isArray(chatIds) || chatIds.length > MAX_PRESENCE_CHAT_IDS) {
        throw new PolyError('invalid', 'Invalid chatIds list.');
      }
      for (const item of chatIds) {
        if (typeof item !== 'string' || item.length > MAX_ID_LENGTH) {
          throw new PolyError('invalid', 'Invalid chat id.');
        }
        const trimmed = item.trim();
        if (trimmed) nextChats.add(trimmed);
      }
    }

    const now = Date.now();
    this.prunePresence(now);

    for (const [pinnedChat, viewers] of this.pinnedUnread) {
      if (!nextChats.has(pinnedChat)) {
        viewers.delete(cleanClient);
        if (viewers.size === 0) this.pinnedUnread.delete(pinnedChat);
      }
    }

    this.presence.set(cleanClient, { deviceId, chatIds: nextChats, visible, updatedAt: now });
    if (this.presence.size > MAX_PRESENCE_CLIENTS) {
      let oldestKey: string | null = null;
      let oldestTime = Infinity;
      for (const [key, state] of this.presence) {
        if (key === cleanClient) continue;
        if (state.updatedAt < oldestTime) {
          oldestTime = state.updatedAt;
          oldestKey = key;
        }
      }
      if (oldestKey) {
        this.presence.delete(oldestKey);
        this.removeClientFromPinned(oldestKey);
      }
    }

    if (this.pending.size || (visible && nextChats.size > 0)) {
      const current = this.current();
      if (!visible) return;
      const read = [...nextChats].filter(id => current.has(id) && !this.pinnedUnread.get(id)?.has(cleanClient));
      if (read.length) {
        const next = new Set(current);
        for (const id of read) next.delete(id);
        this.commit(next);
        for (const id of read) this.pinnedUnread.delete(id);
      }
    }
  }

  markRead(chatId: string): string[] {
    const clean = validId(chatId, 'chat');
    const current = this.current();
    if (current.has(clean)) {
      const next = new Set(current);
      next.delete(clean);
      this.commit(next);
    }
    this.pinnedUnread.delete(clean);
    return this.list();
  }

  setUnread(chatId: string, on: boolean): string[] {
    const clean = validId(chatId, 'chat');
    if (typeof on !== 'boolean') throw new PolyError('invalid', 'Unread state must be a boolean.');
    if (!on) return this.markRead(clean);

    const now = Date.now();
    this.prunePresence(now);
    const currentViewers = new Set<string>();
    for (const [clientId, state] of this.presence) {
      if (state.visible && state.chatIds.has(clean) && now - state.updatedAt < PRESENCE_TTL_MS) {
        currentViewers.add(clientId);
      }
    }
    const current = this.current();
    if (!current.has(clean)) this.commit(new Set(current).add(clean));
    if (currentViewers.size > 0) this.pinnedUnread.set(clean, currentViewers);
    else this.pinnedUnread.delete(clean);
    return this.list();
  }

  clearAll(): string[] {
    if (this.current().size) this.commit(new Set());
    this.pinnedUnread.clear();
    return [];
  }
}
