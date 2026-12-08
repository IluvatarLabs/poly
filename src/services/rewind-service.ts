// Checkpoints, code/conversation rewind & undo, turn-patch undo/reapply, and conversation navigation.
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  PolyError, type Checkpoint, type ConversationNavigation, type LogRecord, type RecordBody,
  type RewindAnswer, type RewindPreview,
} from '../contract.ts';
import { gitIn, refusal, turnTrees } from '../git.ts';
import { invalid, isDirectory, type ChatEntry, type Of } from './engine-types.ts';
import { derive, splitTurnPatch, type Derived } from './log-derive.ts';

/** A reply for the rail's card, which shows three lines of it: cut at the last space within 300 characters (one in its
 * last 100), else at 300, never between a surrogate pair's halves, and marked cut. */
function cutReply(text: string, most = 300): string {
  const words = text.trim();
  if (words.length <= most) return words;
  const space = words.slice(0, most + 1).search(/\s\S*$/);
  const end = space >= most - 100 ? space : /[\uD800-\uDBFF]/.test(words[most - 1]) ? most - 1 : most;
  return `${words.slice(0, end).trimEnd()}…`;
}

export interface RewindHost {
  entries: Map<string, ChatEntry>;
  entry: (chatId: string) => ChatEntry;
  unarchivedEntry: (chatId: string) => ChatEntry;
  cwd: (entry: ChatEntry) => string;
  load: (entry: ChatEntry) => LogRecord[];
  append: (entry: ChatEntry, body: RecordBody) => void;
  touched: (entry: ChatEntry) => void;
  writeIn: <T>(chatId: string | null, write: () => Promise<T> | T) => Promise<T>;
}

export class RewindService {
  private readonly host: RewindHost;
  private readonly conversationWrites = new Set<string>();

  constructor(host: RewindHost) {
    this.host = host;
  }

  isPatchWriting(cwd: string): boolean {
    return this.conversationWrites.has(cwd);
  }

  async applyConversationPatch(chatId: string, turn: string, undo: boolean): Promise<{ skipped: string[] }> {
    if (typeof turn !== 'string' || typeof undo !== 'boolean') throw invalid('Choose a turn and Undo or Reapply.');
    const entry = this.host.entry(chatId);
    const cwd = this.host.cwd(entry);
    if (this.conversationWrites.has(cwd) || [...this.host.entries.values()].some(item => item.run && this.host.cwd(item) === cwd)) {
      throw new PolyError('unavailable', 'Wait for work in this checkout to finish before changing a turn patch.');
    }
    const record = this.host.load(entry).findLast(item => item.type === 'meta' && item.turnPatch?.turn === turn);
    const patch = record?.type === 'meta' ? record.turnPatch : null;
    if (!patch || patch.undone === undo) throw invalid('This patch is not available for that action.');
    if (patch.cwd !== cwd) throw invalid('This patch belongs to the checkout where the turn ran.');
    const { inside, skipped } = splitTurnPatch(patch.patch);
    if (!inside.trim()) throw new PolyError('unavailable', `Git cannot ${undo ? 'revert' : 'reapply'} ${skipped.join(', ')}: ${skipped.length === 1 ? 'it is' : 'they are'} outside this folder.`);
    this.conversationWrites.add(cwd);
    try {
      await this.host.writeIn(chatId, async () => {
        await (await import('../git.ts')).gitTurnPatch(cwd, inside, undo);
        this.host.append(entry, { type: 'meta', turnPatch: { ...patch, undone: undo } });
      });
    } finally {
      this.conversationWrites.delete(cwd);
    }
    return { skipped };
  }

  conversationNavigation(chatId: string): ConversationNavigation[] {
    const records = this.host.load(this.host.entry(chatId));
    const withdrawn = new Set(records.filter(record => record.type === 'rewind').map(record => record.turn));
    const rows = new Map<string, ConversationNavigation>();
    for (const record of records) {
      if (!('turn' in record) || !record.turn || withdrawn.has(record.turn)) continue;
      if (record.type === 'message' && record.role === 'user' && !rows.has(record.turn)) {
        rows.set(record.turn, { turn: record.turn, message: record.id, text: record.from?.text ?? record.text, files: [], images: [] });
      }
      const row = rows.get(record.turn);
      if (!row) continue;
      if (record.type === 'step' && record.status === 'ok') for (const file of record.files) if (!row.files.includes(file.to || file.path)) row.files.push(file.to || file.path);
      if (record.type === 'message' && (record.role === 'assistant' || record.generated)) row.images.push(...(record.images || []));
      // The reply the card shows (the Codex app's, T3 Code's and Orca's rail cards): the turn's last reply with words, a
      // stopped turn's text so far (`partial`) with them; of a running turn, the last reply it has finished, as a
      // reply is logged whole once written (`message` in `contract.ts`).
      if (record.type === 'message' && record.role === 'assistant' && !record.displayOnly && (record.text || '').trim()) row.reply = record.text;
    }
    return [...rows.values()].map(row => (row.reply ? { ...row, reply: cutReply(row.reply) } : row));
  }

  checkpoints(chatId: string): Checkpoint[] {
    const entry = this.host.entry(chatId);
    const records = this.host.load(entry);
    const d = derive(records);
    const changed = this.turnTreesOf(records);
    return d.turns.filter(info => info.rec.cause === 'send' || info.rec.cause === 'continue').map(info => {
      const message = records.find((record): record is Of<'message'> => record.type === 'message' && record.turn === info.rec.turn && record.role === 'user' && !record.steer) ?? null;
      const since = d.turns.slice(d.turns.indexOf(info));
      return {
        turn: info.rec.turn, message: message?.id ?? null, text: (message?.text ?? (info.rec.cause === 'continue' ? 'Continue' : '')).split('\n')[0].slice(0, 200), at: info.rec.at, agent: info.rec.agent,
        files: changed.get(info.rec.turn)?.files ?? 0,
        code: !entry.run && since.some(later => changed.get(later.rec.turn)?.trees.length),
        conversation: !entry.run,
      };
    });
  }

  private turnTreesOf(records: LogRecord[]): Map<string, { files: number; trees: { folder: string; from: string; to: string }[] }> {
    const found = new Map<string, { files: number; trees: { folder: string; from: string; to: string }[] }>();
    for (const record of records) {
      if (record.type !== 'meta' || !record.turnFiles) continue;
      found.set(record.turnFiles.turn, { files: record.turnFiles.files.length, trees: (record.turnFiles.trees ?? []).map(tree => ({ folder: tree.folder, from: tree.from, to: tree.to })) });
    }
    return found;
  }

  private rewindTargets(records: LogRecord[], d: Derived, turn: string): Map<string, string> {
    const changed = this.turnTreesOf(records);
    const at = d.turns.findIndex(info => info.rec.turn === turn);
    const targets = new Map<string, string>();
    for (const info of d.turns.slice(at)) for (const tree of changed.get(info.rec.turn)?.trees ?? []) if (!targets.has(tree.folder)) targets.set(tree.folder, tree.from);
    return targets;
  }

  private async treeDiff(folder: string, target: string, patch: boolean): Promise<{ now: string | null; files: RewindPreview['files']; patch: string }> {
    const [[, now]] = await turnTrees([folder]);
    if (!now || now === target) return { now, files: [], patch: '' };
    const run = gitIn(folder, { timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    const named = await run(['diff', '--relative', '--no-renames', '--name-status', '-z', '--no-ext-diff', '--no-textconv', '--no-color', now, target, '--']);
    if (named.status !== 0) throw refusal(named);
    const parts = named.stdout.toString('utf8').split('\0').filter(Boolean);
    const files: RewindPreview['files'] = [];
    for (let index = 0; index + 1 < parts.length; index += 2) {
      const code = parts[index];
      files.push({ path: path.join(folder, parts[index + 1]), action: code === 'D' ? 'remove' : code === 'A' ? 'recreate' : 'restore' });
    }
    if (!patch || !files.length) return { now, files, patch: '' };
    const diff = await run(['diff', '--relative', '--binary', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', now, target, '--']);
    if (diff.status !== 0) throw refusal(diff);
    return { now, files, patch: diff.stdout.toString('utf8') };
  }

  async rewind(chatId: string, input: { turn: string; code: boolean; conversation: boolean; preview?: boolean }): Promise<RewindPreview | RewindAnswer> {
    if (!input || typeof input.turn !== 'string' || typeof input.code !== 'boolean' || typeof input.conversation !== 'boolean') throw invalid('Name the turn, and whether its code and its conversation go back.');
    if (!input.code && !input.conversation) throw invalid('Choose the code, the conversation, or both.');
    const entry = this.host.unarchivedEntry(chatId);
    const records = this.host.load(entry);
    const d = derive(records);
    const at = d.turns.findIndex(info => info.rec.turn === input.turn && (info.rec.cause === 'send' || info.rec.cause === 'continue'));
    if (at < 0) throw new PolyError('not-found', 'That message is no longer in the conversation.');
    const later = d.turns.slice(at);
    const targets = input.code ? this.rewindTargets(records, d, input.turn) : new Map<string, string>();
    if (input.preview === true) {
      const files: RewindPreview['files'] = [];
      for (const [folder, target] of targets) if (isDirectory(folder)) files.push(...(await this.treeDiff(folder, target, false)).files);
      return { files, turns: input.conversation ? later.length : 0 };
    }
    if (entry.run) throw new PolyError('running', 'Stop the turn before you rewind.');
    return this.host.writeIn(chatId, async () => {
      const id = randomUUID();
      const trees: { folder: string; tree: string }[] = [];
      for (const [folder, target] of targets) {
        if (!isDirectory(folder)) continue;
        const diff = await this.treeDiff(folder, target, true);
        if (!diff.now) continue;
        if (diff.patch) await (await import('../git.ts')).gitTurnPatch(folder, diff.patch, false);
        trees.push({ folder, tree: diff.now });
      }
      if (input.conversation) for (const info of later) this.host.append(entry, { type: 'rewind', turn: info.rec.turn, by: id });
      this.host.append(entry, { type: 'restore', rewind: id, turn: input.turn, code: input.code, conversation: input.conversation, trees });
      this.host.touched(entry);
      const message = records.find((record): record is Of<'message'> => record.type === 'message' && record.turn === input.turn && record.role === 'user' && !record.steer);
      return { rewind: id, text: message?.text ?? null, images: message?.images ?? [], imageNames: message?.imageNames ?? [] };
    });
  }

  async undoRewind(chatId: string, rewind: string): Promise<void> {
    const entry = this.host.unarchivedEntry(chatId);
    if (entry.run) throw new PolyError('running', 'Stop the turn before you undo the rewind.');
    const restore = derive(this.host.load(entry)).restore;
    if (!restore || restore.rewind !== rewind) throw new PolyError('unavailable', 'This rewind can no longer be undone: a message was sent after it.');
    await this.host.writeIn(chatId, async () => {
      for (const { folder, tree } of restore.trees) {
        if (!isDirectory(folder)) continue;
        const diff = await this.treeDiff(folder, tree, true);
        if (diff.patch) await (await import('../git.ts')).gitTurnPatch(folder, diff.patch, false);
      }
      this.host.append(entry, { type: 'rewind-undo', rewind });
      this.host.touched(entry);
    });
  }
}
