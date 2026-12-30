// Follow-up queue management: enqueue, edit, delete, undo-restore, steer/send, Send now, pause/resume, and post-turn drain.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { PolyError, type FollowUp, type FollowUpInput, type LogRecord, type Selection, type SendInput } from '../contract.ts';
import type { Turn } from '../turn.ts';
import { invalid, type ChatEntry, type Meta, type Run, type SendAnswer } from './engine-types.ts';
import { copyFollowUp, derive, followUpsOf, sentIds, shellOf } from './log-derive.ts';

export interface FollowUpHost {
  isClosed: () => boolean;
  entries: Map<string, ChatEntry>;
  entry: (chatId: string) => ChatEntry;
  holds: (entry: ChatEntry) => boolean;
  load: (entry: ChatEntry) => Promise<LogRecord[]>;
  /** A send of the message under way, until it is answered. */
  delivering: (chatId: string, id: string) => Promise<void> | undefined;
  resolve: (entry: ChatEntry, input: Partial<Selection>) => Promise<Selection>;
  setMeta: (entry: ChatEntry, patch: Partial<Meta>) => void;
  imageFile: (entry: ChatEntry, file: unknown) => string;
  deliver: (
    chatId: string,
    input: SendInput,
    options?: { wait?: true; turn?: string; queued?: () => boolean; taken?: () => void; rewind?: string; shell?: boolean; from?: FollowUp['from'] },
  ) => Promise<SendAnswer>;
  /** The person's Stop of the chat's running turn. */
  stop: (chatId: string) => void;
}

export class FollowUpService {
  private readonly host: FollowUpHost;

  constructor(host: FollowUpHost) {
    this.host = host;
  }

  /**
   * `from`: a message another chat sent (`src/services/mailbox-service.ts`), queued as the person's own are; `held`, one
   * that waits for the person's Send, which the queue passes over; `later`, answered once queued, its turn started after
   * (a send waits for its turn to start); `made`, told its id before anything starts it.
   */
  async addFollowUp(chatId: string, input: FollowUpInput, from?: FollowUp['from'], options: { held?: boolean; later?: boolean; paused?: boolean; made?: (id: string) => void } = {}): Promise<FollowUp & { given?: { turn: string; message: string } }> {
    const held = options.held === true;
    if (this.host.isClosed()) throw new Error('Poly is shutting down.');
    const entry = this.host.entry(chatId);
    let before = input?.before;
    if (before !== undefined && before !== null && typeof before !== 'string') throw invalid('Name the queued message it goes before.');
    const restore = input?.restore;
    let restoredShell: boolean | undefined;
    let restoredFrom: FollowUp['from'];
    let restoredHeld = false;
    if (restore !== undefined) {
      if (typeof restore !== 'string' || !restore) throw invalid('Name the deleted queued message.');
      if (entry.meta.followUps.some(each => each.id === restore)) throw invalid('That message is still queued.');
      const saved = (await this.host.load(entry)).findLast(record => record.type === 'meta' && record.followUps?.some(each => each.id === restore));
      // As the log keeps it, the words of another chat's message once (`storedFollowUp`), read back whole.
      const previous = saved?.type === 'meta' ? followUpsOf(saved.followUps) : undefined;
      const at = previous?.findIndex(each => each.id === restore) ?? -1;
      if (!previous || at < 0) throw new PolyError('not-found', 'There is no such deleted queued message.');
      input = previous[at];
      restoredShell = previous[at].shell === true;
      restoredFrom = previous[at].from;
      restoredHeld = previous[at].held === true;
      before = previous[at + 1]?.id;
    }
    const sender = from ?? restoredFrom;
    const asked = restore === undefined && !from ? input?.requestId : undefined;
    if (asked !== undefined && (typeof asked !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(asked))) throw invalid('A request id is 1 to 100 letters, digits or _ -');
    const item: FollowUp = {
      id: asked ?? randomUUID(), ...await this.followUpContent(entry, input, null, restoredShell), ...(sender ? { from: sender } : {}),
      ...(held || restoredHeld ? { held: true as const } : {}), state: 'queued',
    };
    // Asked again after an answer that was lost: the agent has it, or was given it (`given`), or it waits here already.
    if (asked !== undefined) {
      const ids = sentIds(asked);
      let records = await this.host.load(entry);
      for (let first; (first = this.host.delivering(chatId, asked)); records = await this.host.load(entry)) await first;
      const sent = records.some(record => (record.type === 'turn' || record.type === 'message') && record.requestId && ids.includes(record.requestId));
      if (sent) return copyFollowUp(item);
      const given = ids.map(id => entry.steers.get(id)).find(steer => steer && steer.turn === entry.run?.id);
      if (given && entry.run?.queued.some(each => each.id === given.message)) return { ...copyFollowUp(item), given: { turn: given.turn, message: given.message } };
      const waiting = entry.meta.followUps.find(each => each.id === asked);
      if (waiting) return copyFollowUp(waiting);
    }
    const queue = [...entry.meta.followUps];
    const at = before ? queue.findIndex(each => each.id === before) : -1;
    queue.splice(at < 0 ? queue.length : at, 0, item);
    options.made?.(item.id);
    // A message put back by Undo or a factory callback arriving after an explicit user Stop waits rather than starting
    // at once: the queue pauses where it holds one that would go by itself.
    const paused = (restore !== undefined || options.paused === true) && !entry.run && queue.some(each => !each.held);
    this.host.setMeta(entry, {
      followUps: queue,
      ...(paused ? { followUpsPaused: true, followUpsPausedReason: entry.meta.followUpsPausedReason ?? 'interrupted' } : {}),
    });
    // A sender is told whether the running turn took its message in: the CLI's answer, which comes at once, waited for a moment.
    if (restore === undefined && options.paused !== true && options.later && entry.run) await Promise.race([this.steerPeers(entry), sleep(2_000, undefined, { ref: false })]);
    else if (restore === undefined && options.paused !== true && options.later) void this.drain(entry);
    else if (restore === undefined && options.paused !== true) await this.drain(entry);
    const now = this.host.entries.get(chatId)?.meta.followUps.find(each => each.id === item.id) ?? item;
    return copyFollowUp(now);
  }

  async updateFollowUp(chatId: string, id: string, input: FollowUpInput): Promise<FollowUp> {
    const entry = this.host.entry(chatId);
    const base = this.followUp(entry, id);
    if (base.from) throw invalid('Another chat’s message is sent or deleted, not edited.');
    const item: FollowUp = { id, ...await this.followUpContent(entry, input, base), state: 'queued' };
    this.host.setMeta(entry, { followUps: entry.meta.followUps.map(each => (each.id === id ? item : each)) });
    void this.drain(entry);
    return copyFollowUp(item);
  }

  deleteFollowUp(chatId: string, id: string): void {
    const entry = this.host.entry(chatId);
    this.notGiven(entry, id);
    const queue = entry.meta.followUps.filter(each => each.id !== id);
    // A queue of held messages alone has nothing to resume: each goes only by the person's Send.
    const paused = entry.meta.followUpsPaused && queue.some(each => !each.held);
    this.host.setMeta(entry, { followUps: queue, followUpsPaused: paused, followUpsPausedReason: paused ? entry.meta.followUpsPausedReason : undefined });
    void this.drain(entry);
  }

  async sendFollowUp(chatId: string, id: string): Promise<SendAnswer> {
    this.notGiven(this.host.entry(chatId), id);
    return this.startFollowUp(chatId, id, true);
  }

  /**
   * Send now on a queued message, as Zed's queue sends one now (`agent_ui/src/conversation_view/message_queue.rs`,
   * `send_now`, `on_generation_stopped`): while a turn runs, that turn is stopped as Stop stops it (an ACP agent's
   * `session/cancel`), its stop pausing no queue, and the message goes first, as the next turn, once the turn has ended
   * (`afterTurn`); with none running, as its Send. It stays listed until its turn begins; a start that fails marks it
   * failed, as Send's does. Answers Send's answer, or `{ next: true }` while the turn stops.
   */
  async sendFollowUpNow(chatId: string, id: string): Promise<SendAnswer | { next: true }> {
    const entry = this.host.entry(chatId);
    this.notGiven(entry, id);
    const run = entry.run;
    if (!run) return this.startFollowUp(chatId, id, true);
    run.sendNext = id;
    if (!run.ending) this.host.stop(chatId);
    return { next: true };
  }

  async resumeFollowUps(chatId: string): Promise<void> {
    const entry = this.host.entry(chatId);
    if (entry.meta.followUpsPaused) this.host.setMeta(entry, { followUpsPaused: false, followUpsPausedReason: undefined });
    await this.drain(entry);
  }

  private followUp(entry: ChatEntry, id: string): FollowUp {
    const item = typeof id === 'string' ? entry.meta.followUps.find(each => each.id === id) : undefined;
    if (!item) throw new PolyError('not-found', 'There is no such queued message.');
    return item;
  }

  /** The running turn's steer of a queued message: another chat's stays queued until the agent takes it. The turn's end ends it. */
  private given(entry: ChatEntry, id: string): { message: string; refused?: true } | undefined {
    const steer = entry.steers.get(`follow-up:${id}`);
    return entry.run && steer?.turn === entry.run.id ? steer : undefined;
  }

  private notGiven(entry: ChatEntry, id: string): void {
    const steer = this.followUp(entry, id).from && this.given(entry, id);
    if (steer && !steer.refused) throw new PolyError('running', 'The agent has this message already, and reads it at its next step.');
  }

  private async followUpContent(entry: ChatEntry, input: FollowUpInput, base: FollowUp | null, keptShell?: boolean): Promise<Pick<FollowUp, 'text' | 'images' | 'imageNames' | 'shell'>> {
    if (!input || typeof input !== 'object') throw invalid('Send an object.');
    const text = input.text !== undefined ? input.text : base?.text ?? '';
    if (typeof text !== 'string') throw invalid('A message is text.');
    const images = input.images !== undefined ? input.images : base?.images ?? [];
    if (!Array.isArray(images)) throw invalid('Images are a list.');
    for (const image of images) this.host.imageFile(entry, image);
    const imageNames = input.imageNames !== undefined ? input.imageNames : input.images !== undefined ? undefined : base?.imageNames;
    if (imageNames !== undefined && (!Array.isArray(imageNames) || imageNames.length !== images.length
      || !imageNames.every(name => typeof name === 'string' && name.length <= 1000))) {
      throw invalid('Give each image\'s name, in the images\' order.');
    }
    if (!text.trim() && !images.length) throw invalid('Write a message, or add an image.');
    const isShell = keptShell !== undefined ? keptShell : shellOf(entry.run?.agent ?? (await this.host.resolve(entry, {})).agent, text) !== null;
    if (isShell && !(text.startsWith('!') ? text.slice(1) : text).trim()) throw invalid('Write a command after the !.');
    return {
      text,
      ...(images.length ? { images: [...images], ...(imageNames ? { imageNames: [...imageNames] } : {}) } : {}),
      ...(isShell ? { shell: true as const } : {}),
    };
  }

  afterTurn(entry: ChatEntry, run: Run, outcome: ReturnType<Turn['end']> | null): void {
    if (this.host.isClosed() || !this.host.holds(entry) || entry.run || entry.switching) return;
    // Send now: the message the turn was stopped for goes first, as its Send sends it; the stop paused nothing.
    const next = run.sendNext;
    if (next !== undefined && entry.meta.followUps.some(each => each.id === next)) {
      void this.startFollowUp(entry.id, next, true).catch(error => {
        if (!(error instanceof PolyError)) console.error(`Poly could not send a queued message of chat ${entry.id}:`, (error as Error).message);
      });
      return;
    }
    if (!entry.meta.followUps.some(each => !each.held) || entry.meta.followUpsPaused) return;
    const stopPauses = (run.turn.stopped || outcome?.status !== 'completed') && !run.stoppedByParent;
    if (stopPauses) this.host.setMeta(entry, { followUpsPaused: true, followUpsPausedReason: 'interrupted' });
    else void this.drain(entry);
  }

  /** The queued message that goes next by itself. A held message goes only by the person's Send: the queue passes over it. */
  due(entry: ChatEntry): FollowUp | undefined {
    const head = entry.meta.followUps.find(each => !each.held);
    return !entry.meta.followUpsPaused && head?.state === 'queued' ? head : undefined;
  }

  async drain(entry: ChatEntry): Promise<void> {
    if (entry.run) void this.steerPeers(entry);
    // While Poly carries the chat on by itself (a switch at a limit, the next key), the queue waits for that turn's end.
    else if (!entry.switching) await this.goOn(entry, this.due(entry));
  }

  /**
   * Gives the running turn the oldest message of another chat it has not been given, one at a time: the next goes once the
   * CLI has said yes (`steer-result`). One it refuses, or has not taken by the turn's end, is still queued, and goes as any other.
   */
  async steerPeers(entry: ChatEntry): Promise<void> {
    const { run } = entry;
    if (!run?.turn.live.steerable || entry.meta.followUpsPaused) return;
    const peers = entry.meta.followUps.filter(each => each.from && !each.held && each.state === 'queued');
    if (peers.some(each => run.steers.has(this.given(entry, each.id)?.message ?? ''))) return;
    await this.goOn(entry, peers.find(each => !this.given(entry, each.id)));
  }

  private async goOn(entry: ChatEntry, item: FollowUp | undefined): Promise<void> {
    if (this.host.isClosed() || !this.host.holds(entry) || !item) return;
    try {
      await this.startFollowUp(entry.id, item.id, false);
    } catch (error) {
      if (!(error instanceof PolyError)) console.error(`Poly could not send a queued message of chat ${entry.id}:`, (error as Error).message);
    }
  }

  /** Out of the queue, as its message reached a turn or its agent. `release`: the person's Send, which the pause does not outlast. */
  taken(chatId: string, id: string, release = false): void {
    const held = this.host.entries.get(chatId);
    if (!held?.meta.followUps.some(each => each.id === id)) return;
    const queue = held.meta.followUps.filter(each => each.id !== id);
    const paused = held.meta.followUpsPaused && queue.some(each => !each.held) && !release;
    this.host.setMeta(held, { followUps: queue, followUpsPaused: paused, followUpsPausedReason: paused ? held.meta.followUpsPausedReason : undefined });
  }

  private async startFollowUp(chatId: string, id: string, now: boolean): Promise<SendAnswer> {
    const entry = this.host.entry(chatId);
    const item = this.followUp(entry, id);
    const steering = entry.run !== null;
    const requestId = `follow-up:${id}`;
    const { text, images, imageNames, shell, from } = copyFollowUp(item);
    const message: SendInput = { text, ...(images ? { images, ...(imageNames ? { imageNames } : {}) } : {}), requestId };
    try {
      return await this.host.deliver(chatId, message, { queued: () => this.host.entries.get(chatId)?.meta.followUps.some(each => each.id === id) === true, taken: () => this.taken(chatId, id, now && !steering), ...(now ? {} : { wait: true as const, turn: entry.run?.id }), shell: shell === true, ...(from ? { from } : {}) });
    } catch (error) {
      const code = error instanceof PolyError ? error.code : null;
      if (steering || code === 'not-steerable' || (!now && code === 'running')) throw error;
      const held = this.host.entries.get(chatId);
      if (held?.meta.followUps.some(each => each.id === id)) {
        if (derive(await this.host.load(held)).turns.some(info => info.rec.requestId === requestId)) this.taken(chatId, id);
        else this.host.setMeta(held, { followUps: held.meta.followUps.map((each): FollowUp => (each.id === id ? { ...each, state: 'failed', error: (error as Error).message } : each)) });
      }
      throw error;
    }
  }
}
