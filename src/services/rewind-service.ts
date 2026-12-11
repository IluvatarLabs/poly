// Checkpoints, code/conversation rewind & undo, turn-patch undo/reapply, and conversation navigation.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  PolyError, type Checkpoint, type ConversationNavigation, type FileChange, type LogRecord, type RecordBody,
  type RewindAnswer, type RewindPreview, type RewoundFile,
} from '../contract.ts';
import { gitIn, refusal, turnTrees } from '../git.ts';
import type { ClaudeRewindFiles } from '../worker-types.ts';
import { invalid, isDirectory, isTranscript, type ChatEntry, type Of } from './engine-types.ts';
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
  /** The data folder: a rewind's files are kept in `rewinds/<chat id>/<rewind>/` while Redo can put them back. */
  root: string;
  /** Claude Code's own `rewindFiles` at `checkpoint` in `session`, by a process that holds it (`engine.ts` `claudeFiles`). */
  claudeFiles: (entry: ChatEntry, session: string, checkpoint: string, dryRun: boolean) => Promise<ClaudeRewindFiles>;
}

/**
 * What a rewind to before a turn does to code. Claude's turns that ran here in the chat's present folder and gave their
 * prompt under a checkpoint (`turn`'s `checkpoint`): Claude Code's own `rewindFiles`, once for each session they ran in,
 * at the first of them in it, as its `/rewind` restores code; it restores the files its edit tools changed and leaves what
 * a shell changed (its docs, "Checkpointing"), so a `!` command of a Claude chat is not undone, as in Claude Code. Of what
 * it restores, only a file those turns' edit tools changed (`claudeAt`) stays restored: Claude Code puts back every file
 * its session tracks, an earlier turn's too, which a hand edit or another chat may have changed since, and such a file is
 * put back as it was (`restoreCode`). Every other withdrawn turn (Codex's, an ACP agent's, a Claude turn of an older
 * Poly's or of a folder the chat has left): the files it changed (`turnFiles`) and those alone, each back to its folder's
 * tree at the start of the first withdrawn turn that changed it, as Git holds them; outside Git these agents have no
 * rewind of code. A file both changed goes back by whichever changed it first.
 */
interface CodePlan {
  /** Each Claude session's first withdrawn checkpoint, in the order the sessions first ran. */
  claude: { session: string; checkpoint: string }[];
  /** Each file Claude's edit tools changed in those turns, absolute: the first withdrawn turn that did, by its index. */
  claudeAt: Map<string, number>;
  /** Each file the other turns changed, absolute: its folder, that folder's tree at the start of the first withdrawn turn that changed it, and that turn's index. */
  git: Map<string, { folder: string; target: string; at: number }>;
}
/** A file kept for Redo: as `RewoundFile`, before the rewind's end says what it left. */
type Kept = Omit<RewoundFile, 'after'> & { backup: number };
const gone = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
/** A file's bytes as a SHA-256, read a piece at a time, so that a large file is never held whole. */
async function hashOf(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}
/** A file's state, for Redo's check: a SHA-256 of a file's bytes, `link:` and a link's target, null for none. */
async function fingerprint(file: string): Promise<string | null> {
  let stat: fs.Stats;
  try { stat = await fsp.lstat(file); } catch (error) { if (gone(error)) return null; throw error; }
  if (stat.isSymbolicLink()) return `link:${await fsp.readlink(file)}`;
  if (!stat.isFile()) return `kind:${stat.mode & fs.constants.S_IFMT}`;
  return hashOf(file);
}
const exists = (file: string) => fsp.lstat(file).then(() => true, error => { if (gone(error)) return false; throw error; });
const named = (files: string[]) => (files.length < 3 ? files.join(' and ') : `${files.slice(0, -1).join(', ')}, and ${files.at(-1)}`);
/** Claude Code's answer to the real rewind never came (a process ended, a request failed): what it wrote is not known. */
class Unsure extends Error {}
/** A rewind's folder whose files' state is not known or not all put back: kept until the person deletes it. */
const UNFINISHED = 'UNFINISHED';

export class RewindService {
  private readonly host: RewindHost;
  private readonly conversationWrites = new Set<string>();

  constructor(host: RewindHost) {
    this.host = host;
  }

  isPatchWriting(cwd: string): boolean {
    return this.conversationWrites.has(cwd);
  }

  private checkoutRunning(cwd: string): boolean {
    return [...this.host.entries.values()].some(item => item.run && this.host.cwd(item) === cwd);
  }

  async applyConversationPatch(chatId: string, turn: string, undo: boolean): Promise<{ skipped: string[] }> {
    if (typeof turn !== 'string' || typeof undo !== 'boolean') throw invalid('Choose a turn and Undo or Reapply.');
    const entry = this.host.entry(chatId);
    const cwd = this.host.cwd(entry);
    if (this.conversationWrites.has(cwd) || this.checkoutRunning(cwd)) {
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
      if (record.type === 'step' && (record.status === 'ok' || record.kind === 'agent')) for (const file of record.files ?? []) if (!row.files.includes(file.to || file.path)) row.files.push(file.to || file.path);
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
    const edited = this.claudeEdits(records);
    const { native } = this.claudeNative(records);
    // Code to restore from a turn on: a file Claude Code checkpointed (one its edit tools changed in a turn of its own,
    // `codePlan`), or one another turn changed in a folder Git kept a tree of.
    const codeIn = (info: Derived['turns'][number]) => (native(info) ? Boolean(info.rec.checkpoint && edited.get(info.rec.turn)) : Boolean(changed.get(info.rec.turn)?.trees.length));
    return d.turns.filter(info => info.rec.cause === 'send' || info.rec.cause === 'continue').map(info => {
      const message = records.find((record): record is Of<'message'> => record.type === 'message' && record.turn === info.rec.turn && record.role === 'user' && !record.steer) ?? null;
      const since = d.turns.slice(d.turns.indexOf(info));
      return {
        turn: info.rec.turn, message: message?.id ?? null, text: (message?.text ?? (info.rec.cause === 'continue' ? 'Continue' : '')).split('\n')[0].slice(0, 200), at: info.rec.at, agent: info.rec.agent,
        files: changed.get(info.rec.turn)?.files.length ?? edited.get(info.rec.turn) ?? 0,
        code: !entry.run && since.some(codeIn),
        conversation: !entry.run,
      };
    });
  }

  /** Each turn's files and Git trees (`turnFiles`). */
  private turnTreesOf(records: LogRecord[]): Map<string, { files: FileChange[]; trees: { folder: string; from: string; to: string }[] }> {
    const found = new Map<string, { files: FileChange[]; trees: { folder: string; from: string; to: string }[] }>();
    for (const record of records) {
      if (record.type !== 'meta' || !record.turnFiles) continue;
      found.set(record.turnFiles.turn, { files: record.turnFiles.files, trees: (record.turnFiles.trees ?? []).map(tree => ({ folder: tree.folder, from: tree.from, to: tree.to })) });
    }
    return found;
  }

  /** How many files each turn's edit tools changed, its sub-agents' with them: its steps' files. */
  private claudeEdits(records: LogRecord[]): Map<string, number> {
    const files = new Map<string, Set<string>>();
    for (const record of records) {
      if (record.type !== 'step' || (record.status !== 'ok' && record.kind !== 'agent') || !record.turn || !record.files?.length) continue;
      const seen = files.get(record.turn) ?? new Set<string>();
      for (const file of record.files) seen.add(file.to || file.path);
      files.set(record.turn, seen);
    }
    return new Map([...files].map(([turn, set]) => [turn, set.size]));
  }

  /** Claude's turns whose code Claude Code's own checkpoints restore (`CodePlan`), each with the session it ran in. */
  private claudeNative(records: LogRecord[]): { native: (info: Derived['turns'][number]) => boolean; sessionOf: Map<string, string> } {
    // The session a Claude turn gave its prompt in: the first its own run reported, before its end (a fork's or an
    // import's session is written after the turn it hangs on ended, and holds none of its checkpoints).
    const sessionOf = new Map<string, string>();
    const ended = new Set<string>();
    const shell = new Set<string>();
    // A session's checkpoints name its files from the folder it ran in; a turn from before the chat's last change of
    // folder (`checkout`, which ends its Claude session, or the worktree Claude moved it into, `followed`) goes back by
    // Git, whose paths are whole.
    let here = new Set<string>();
    let followed: string | null = null;
    for (const record of records) {
      if (record.type === 'checkout') here = new Set();
      else if (record.type === 'meta' && record.followed !== undefined && (record.followed?.folder ?? null) !== followed) {
        here = new Set();
        followed = record.followed?.folder ?? null;
      }
      else if (record.type === 'turn') here.add(record.turn);
      else if (record.type === 'turn-end') ended.add(record.turn);
      else if (record.type === 'session' && record.agent === 'claude' && !isTranscript(record.id) && !ended.has(record.turn) && !sessionOf.has(record.turn)) sessionOf.set(record.turn, record.id);
      else if (record.type === 'message' && record.role === 'user' && record.shell && record.turn) shell.add(record.turn);
    }
    const native = (info: Derived['turns'][number]) => info.rec.agent === 'claude' && here.has(info.rec.turn) && (shell.has(info.rec.turn) || Boolean(info.rec.checkpoint && sessionOf.has(info.rec.turn)));
    return { native, sessionOf };
  }

  private codePlan(records: LogRecord[], later: Derived['turns'], cwd: string): CodePlan {
    const { native, sessionOf } = this.claudeNative(records);
    const claude = new Map<string, string>();
    const claudeTurns = new Map<string, number>();
    const changed = this.turnTreesOf(records);
    const git = new Map<string, { folder: string; target: string; at: number }>();
    later.forEach((info, at) => {
      if (native(info)) {
        const session = sessionOf.get(info.rec.turn);
        // A `!` command's turn: Claude Code's checkpoints hold nothing of it.
        if (!session || !info.rec.checkpoint) return;
        if (!claude.has(session)) claude.set(session, info.rec.checkpoint);
        claudeTurns.set(info.rec.turn, at);
        return;
      }
      const turn = changed.get(info.rec.turn);
      if (!turn) return;
      const trees = [...turn.trees].sort((one, two) => two.folder.length - one.folder.length);
      for (const file of turn.files) {
        for (const one of [file.path, file.to]) {
          const tree = one ? trees.find(item => one.startsWith(`${item.folder}${path.sep}`)) : undefined;
          if (one && tree && !git.has(one)) git.set(one, { folder: tree.folder, target: tree.from, at });
        }
      }
    });
    const claudeAt = new Map<string, number>();
    for (const record of records) {
      const at = record.type === 'step' && (record.status === 'ok' || record.kind === 'agent') && record.turn ? claudeTurns.get(record.turn) : undefined;
      if (at === undefined || record.type !== 'step') continue;
      for (const file of record.files ?? []) {
        for (const one of [file.path, file.to]) {
          if (!one) continue;
          const absolute = path.resolve(cwd, one);
          if ((claudeAt.get(absolute) ?? Infinity) > at) claudeAt.set(absolute, at);
        }
      }
    }
    return { claude: [...claude].map(([session, checkpoint]) => ({ session, checkpoint })), claudeAt, git };
  }

  /** The files these turns' edit tools created (a Write that answered "created"), absolute against `cwd`. */
  private createdIn(records: LogRecord[], turns: Set<string>, cwd: string): Set<string> {
    const made = new Set<string>();
    for (const record of records) {
      if (record.type !== 'step' || (record.status !== 'ok' && record.kind !== 'agent') || !record.turn || !turns.has(record.turn)) continue;
      for (const file of record.files ?? []) if (file.kind === 'add') made.add(path.resolve(cwd, file.path));
    }
    return made;
  }

  /**
   * A folder's files that differ between its tree now and `target`, of `only` where given (relative to it), each with
   * what a rewind does to it; with `patch`, Git's patch that makes them so.
   */
  private async treeDiff(folder: string, target: string, patch: boolean, only?: Set<string>): Promise<{ now: string | null; files: RewindPreview['files']; patch: string }> {
    const [[, now]] = await turnTrees([folder]);
    if (!now || now === target) return { now, files: [], patch: '' };
    const run = gitIn(folder, { timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    const named = await run(['diff', '--relative', '--no-renames', '--name-status', '-z', '--no-ext-diff', '--no-textconv', '--no-color', now, target, '--']);
    if (named.status !== 0) throw refusal(named);
    const parts = named.stdout.toString('utf8').split('\0').filter(Boolean);
    const files: RewindPreview['files'] = [];
    const paths: string[] = [];
    for (let index = 0; index + 1 < parts.length; index += 2) {
      const code = parts[index];
      const relative = parts[index + 1];
      if (only && !only.has(relative)) continue;
      paths.push(relative);
      files.push({ path: path.join(folder, relative), action: code === 'D' ? 'remove' : code === 'A' ? 'recreate' : 'restore' });
    }
    if (!patch || !files.length) return { now, files, patch: '' };
    // Named whole where no file was left out; else in parts, so that no command line grows past what the system takes.
    const diff = ['diff', '--relative', '--binary', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', now, target, '--'];
    const chunks: string[][] = only ? Array.from({ length: Math.ceil(paths.length / 200) }, (_, at) => paths.slice(at * 200, at * 200 + 200)) : [[]];
    let whole = '';
    for (const chunk of chunks) {
      const out = await run([...diff, ...chunk]);
      if (out.status !== 0) throw refusal(out);
      whole += out.stdout.toString('utf8');
    }
    return { now, files, patch: whole };
  }

  /**
   * What the code part of a rewind changes: Claude Code's own dry run for each session (`codePlan`), of which only the
   * files the withdrawn Claude turns changed are shown (`outside`: the rest, which it would restore too and Poly puts
   * back), and each file that goes back by Git, in groups of one folder and one tree; each file once, as it ends. A
   * session Claude Code refuses is left out, its words kept (`refused`), and the rest goes on. `touched`: every file
   * either changes, which the rewind keeps first.
   */
  private async codeChanges(entry: ChatEntry, records: LogRecord[], later: Derived['turns'], plan: CodePlan) {
    const cwd = this.host.cwd(entry);
    const claude: { session: string; checkpoint: string; files: string[]; outside: Set<string> }[] = [];
    const refused: string[] = [];
    for (const { session, checkpoint } of plan.claude) {
      const dry = await this.host.claudeFiles(entry, session, checkpoint, true);
      if (!dry.canRewind) { refused.push(dry.error?.trim() || 'it gave no reason'); continue; }
      const files = (dry.filesChanged ?? []).map(file => path.resolve(cwd, file));
      claude.push({ session, checkpoint, files, outside: new Set(files.filter(file => !plan.claudeAt.has(file))) });
    }
    const byClaude = new Set(claude.flatMap(part => part.files.filter(file => !part.outside.has(file))));
    // A file goes back by Git unless Claude Code restores it and a Claude turn changed it first.
    const groups = new Map<string, { folder: string; target: string; files: Set<string> }>();
    for (const [file, { folder, target, at }] of plan.git) {
      if (byClaude.has(file) && (plan.claudeAt.get(file) ?? Infinity) < at) continue;
      if (!isDirectory(folder)) continue;
      const key = `${folder}\0${target}`;
      const group = groups.get(key) ?? { folder, target, files: new Set<string>() };
      group.files.add(path.relative(folder, file));
      groups.set(key, group);
    }
    const byGit: RewindPreview['files'] = [];
    for (const group of groups.values()) byGit.push(...(await this.treeDiff(group.folder, group.target, false, group.files)).files);
    const gitOwned = new Set([...groups.values()].flatMap(group => [...group.files].map(file => path.join(group.folder, file))));
    const made = this.createdIn(records, new Set(later.map(info => info.rec.turn)), cwd);
    const shown: RewindPreview['files'] = [];
    for (const file of byClaude) if (!gitOwned.has(file)) shown.push({ path: file, action: !(await exists(file)) ? 'recreate' : made.has(file) ? 'remove' : 'restore' });
    const touched = [...new Set([...claude.flatMap(part => part.files), ...byGit.map(file => file.path)])];
    return { claude, refused, groups: [...groups.values()], files: [...shown, ...byGit], touched };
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
    // Not while a turn runs: its files are still changing.
    if (entry.run && (input.code || input.preview !== true)) throw new PolyError('running', 'Stop the turn before you rewind.');
    const cwd = this.host.cwd(entry);
    const plan = input.code ? this.codePlan(records, later, cwd) : null;
    if (input.preview === true) {
      const changes = plan ? await this.codeChanges(entry, records, later, plan) : null;
      return { files: changes?.files ?? [], turns: input.conversation ? later.length : 0, ...(changes?.refused.length ? { refused: changes.refused } : {}) };
    }
    if (this.conversationWrites.has(cwd)) throw new PolyError('unavailable', 'Files are being restored in this checkout. Try again when that is done.');
    if (input.code && this.checkoutRunning(cwd)) {
      throw new PolyError('running', 'Wait for work in this checkout to finish before rewinding code.');
    }
    this.conversationWrites.add(cwd);
    try {
      return await this.host.writeIn(chatId, async () => {
        const id = randomUUID();
        const files = plan ? await this.restoreCode(entry, records, later, plan, id) : [];
        if (input.conversation) for (const info of later) this.host.append(entry, { type: 'rewind', turn: info.rec.turn, by: id });
        this.host.append(entry, { type: 'restore', rewind: id, turn: input.turn, code: input.code, conversation: input.conversation, trees: [], ...(files.length ? { files } : {}) });
        if (plan) {
          const dir = this.keptDir(entry.id, id);
          await fsp.rm(path.join(dir, UNFINISHED), { force: true });
          if (!files.length) await fsp.rm(dir, { recursive: true, force: true });
        }
        // The chat's earlier rewinds, which Redo can no longer reach, go.
        this.forget(entry.id, null, files.length ? id : null);
        this.host.touched(entry);
        const message = records.find((record): record is Of<'message'> => record.type === 'message' && record.turn === input.turn && record.role === 'user' && !record.steer);
        return { rewind: id, text: message?.text ?? null, images: message?.images ?? [], imageNames: message?.imageNames ?? [] };
      });
    } finally {
      this.conversationWrites.delete(cwd);
    }
  }

  /**
   * The code part of a rewind: each file it will change kept as it is now (`keep`), then Claude Code's rewinds, its latest
   * session first so that a file two sessions changed ends as the earliest had it; then each file Claude Code restored
   * that no withdrawn turn changed put back as it was; then Git's patches, read after them. A failure whose outcome is
   * known puts every file back, so nothing is left half done; one whose outcome is not known (Claude Code gave no answer)
   * puts nothing back over what it may still be writing. Either way a kept file whose state is not known or not put back
   * stays kept, its folder marked `UNFINISHED` and named. Answers each file the rewind changed with what it left.
   */
  private async restoreCode(entry: ChatEntry, records: LogRecord[], later: Derived['turns'], plan: CodePlan, id: string): Promise<RewoundFile[]> {
    const cwd = this.host.cwd(entry);
    const { claude, refused, groups, touched } = await this.codeChanges(entry, records, later, plan);
    const dir = this.keptDir(entry.id, id);
    const kept: Kept[] = [];
    try {
      await this.keep(dir, touched, kept);
    } catch (error) {
      // Nothing has changed yet.
      await fsp.rm(path.join(dir, UNFINISHED), { force: true }).catch(() => {});
      await fsp.rm(dir, { recursive: true, force: true });
      throw error;
    }
    const isKept = (file: string) => kept.some(one => one.path === file);
    const outside = new Set(claude.flatMap(part => [...part.outside]));
    const unkept = new Set<string>();
    const byGit = new Set<string>();
    let skipped = 0;
    try {
      for (const part of [...claude].reverse()) {
        if (!part.files.length) continue;
        let done: ClaudeRewindFiles;
        try { done = await this.host.claudeFiles(entry, part.session, part.checkpoint, false); }
        catch (error) { throw new Unsure((error as Error).message); }
        if (!done.canRewind) throw new PolyError('unavailable', `Claude Code did not restore its files: ${done.error?.trim() || 'it gave no reason'}.`);
        skipped += done.skippedLinks ?? 0;
        for (const file of (done.filesChanged ?? []).map(one => path.resolve(cwd, one))) if (!isKept(file)) unkept.add(file);
      }
      if (unkept.size) throw new PolyError('unavailable', `Claude Code also restored ${named([...unkept])}, which its preview did not name.`);
      // Never a file no withdrawn turn changed (`rewind.md`): what Claude Code restored beyond them goes back.
      const back = kept.filter(file => outside.has(file.path));
      const left = await this.putBack(back, dir);
      if (left.length) throw new PolyError('unavailable', `Poly could not put back ${named(left)} after Claude Code's restore.`);
      const { gitTurnPatch } = await import('../git.ts');
      for (const group of groups) {
        const diff = await this.treeDiff(group.folder, group.target, true, group.files);
        if (!diff.patch) continue;
        // A file that changed since the preview is kept too before Git writes it.
        const extra = diff.files.map(file => file.path).filter(file => !isKept(file));
        if (extra.length) await this.keep(dir, extra, kept);
        await gitTurnPatch(group.folder, diff.patch, false);
        for (const file of diff.files) byGit.add(file.path);
      }
    } catch (error) {
      const words = (error as Error).message.replace(/\.?$/, '.');
      if (error instanceof Unsure) {
        await this.unfinished(dir, true);
        throw new PolyError('unavailable', `${words} Claude Code's restore may not have finished, so its files may be part restored. Each file as it was before the rewind is kept in ${dir} (files.json names them).`);
      }
      // A file Claude Code restored with no copy kept is not put back either.
      const left = [...await this.putBack(kept, dir), ...unkept];
      if (left.length) {
        await this.unfinished(dir, true);
        throw new PolyError('unavailable', `${words} Poly could not put back ${named(left)}; each file it kept as it was before the rewind is in ${dir} (files.json names them).`);
      }
      await fsp.rm(path.join(dir, UNFINISHED), { force: true });
      await fsp.rm(dir, { recursive: true, force: true });
      throw new PolyError('unavailable', `${words} Every file is as it was.`);
    }
    // Claude Code's own words where it left linked files (its docs, "Checkpointing"), and where it refused a session.
    if (skipped) this.host.append(entry, { type: 'message', id: randomUUID(), turn: null, role: 'notice', agent: null, text: `Restored the code, but skipped ${skipped} linked ${skipped === 1 ? 'file' : 'files'}.`, displayOnly: true });
    for (const words of refused) this.host.append(entry, { type: 'message', id: randomUUID(), turn: null, role: 'notice', agent: null, text: `Claude Code did not restore its files from before this message: ${words}`, displayOnly: true });
    // What the rewind changed: a file put back as it was is not among them.
    const changed = kept.filter(file => !outside.has(file.path) || byGit.has(file.path));
    return Promise.all(changed.map(async file => ({ ...file, after: await fingerprint(file.path) })));
  }

  private keptDir(chatId: string, rewind: string): string {
    return path.join(this.host.root, 'rewinds', chatId, rewind);
  }

  /**
   * Each file as it is now, kept for Redo in `dir` after those in `kept` (to which it adds them): a file copied (a clone
   * where the disk makes one), a link's target, or none; `files.json` names each. Anything else is refused before
   * anything changes.
   */
  private async keep(dir: string, files: string[], kept: Kept[]): Promise<void> {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    await this.unfinished(dir);
    const added: Kept[] = [];
    for (const file of files) {
      const backup = kept.length + added.length;
      let stat: fs.Stats | null = null;
      try { stat = await fsp.lstat(file); } catch (error) { if (!gone(error)) throw error; }
      if (!stat) added.push({ path: file, before: 'none', backup });
      else if (stat.isSymbolicLink()) added.push({ path: file, before: 'link', target: await fsp.readlink(file), backup });
      else if (!stat.isFile()) throw new PolyError('unavailable', `${file} is not a file, so the rewind would change something Redo cannot put back. Nothing was changed.`);
      else {
        await fsp.copyFile(file, path.join(dir, String(backup)), fs.constants.COPYFILE_FICLONE);
        added.push({ path: file, before: 'file', mode: stat.mode & 0o7777, backup });
      }
    }
    const next = [...kept, ...added];
    await fsp.writeFile(path.join(dir, 'files.json'), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    kept.push(...added);
  }

  /** Puts each kept file back as it was (`keep`), each whole at every moment; answers the files it could not. */
  private async putBack(files: Kept[], dir: string): Promise<string[]> {
    const left: string[] = [];
    for (const file of files) {
      let next: string | null = null;
      try {
        if (file.before === 'none') { await fsp.rm(file.path, { force: true }); continue; }
        await fsp.mkdir(path.dirname(file.path), { recursive: true });
        if (file.before === 'link') {
          await fsp.rm(file.path, { force: true });
          await fsp.symlink(file.target ?? '', file.path);
          continue;
        }
        // Written beside it, then moved over it.
        next = path.join(path.dirname(file.path), `.${path.basename(file.path)}.poly-${process.pid}-${file.backup}`);
        await fsp.copyFile(path.join(dir, String(file.backup)), next, fs.constants.COPYFILE_FICLONE);
        if (file.mode !== undefined) await fsp.chmod(next, file.mode);
        await fsp.rename(next, file.path);
      } catch {
        if (next) await fsp.rm(next, { force: true }).catch(() => {});
        left.push(file.path);
      }
    }
    return left;
  }

  /** A rewind's folder kept whatever comes next (`forget` leaves it): a file's state is not known or not put back. */
  private async unfinished(dir: string, quiet = false): Promise<void> {
    const write = fsp.writeFile(path.join(dir, UNFINISHED), 'A file of this rewind was not put back, or its state is not known: files.json names each file kept here.\n', { mode: 0o600 });
    if (quiet) await write.catch(() => {});
    else await write;
  }

  /** The files kept for the chat's rewinds go: `only` that one, or all but `but`; never a folder marked `UNFINISHED`. */
  forget(chatId: string, only: string | null = null, but: string | null = null): void {
    const root = path.join(this.host.root, 'rewinds', chatId);
    if (!fs.existsSync(root)) return;
    const drop = (name: string) => { if (!fs.existsSync(path.join(root, name, UNFINISHED))) fs.rmSync(path.join(root, name), { recursive: true, force: true }); };
    if (only !== null) drop(only);
    else for (const name of fs.readdirSync(root)) if (name !== but) drop(name);
    if (!fs.readdirSync(root).length) fs.rmdirSync(root);
  }

  async undoRewind(chatId: string, rewind: string): Promise<void> {
    const entry = this.host.unarchivedEntry(chatId);
    if (entry.run) throw new PolyError('running', 'Stop the turn before you undo the rewind.');
    const restore = derive(this.host.load(entry)).restore;
    if (!restore || restore.rewind !== rewind) throw new PolyError('unavailable', 'This rewind can no longer be undone: a message was sent after it.');
    const cwd = this.host.cwd(entry);
    if (this.conversationWrites.has(cwd)) throw new PolyError('unavailable', 'Files are being restored in this checkout. Try again when that is done.');
    if (this.checkoutRunning(cwd)) {
      throw new PolyError('running', 'Wait for work in this checkout to finish before undoing a rewind.');
    }
    this.conversationWrites.add(cwd);
    try {
      await this.host.writeIn(chatId, async () => {
        if (restore.files) {
          const dir = this.keptDir(chatId, rewind);
          const files = restore.files.map((file, index): Kept & { after: string | null } => ({ ...file, backup: file.backup ?? index }));
          // Each file as it was before the rewind: a Redo that stopped part-way has put some back already.
          let before: (string | null)[];
          try {
            before = await Promise.all(files.map(file => (file.before === 'file' ? hashOf(path.join(dir, String(file.backup))) : file.before === 'link' ? `link:${file.target ?? ''}` : null)));
          } catch {
            throw new PolyError('unavailable', 'The files kept for this rewind are gone, so it can no longer be undone.');
          }
          const now = await Promise.all(files.map(file => fingerprint(file.path)));
          // Only what nothing has changed since the rewind goes back; else nothing does, and the person is told which.
          const changed = files.filter((file, index) => now[index] !== file.after && now[index] !== before[index]).map(file => file.path);
          if (changed.length) throw new PolyError('unavailable', `${named(changed)} changed since the rewind, so Redo would lose ${changed.length === 1 ? 'that change' : 'those changes'}. Nothing was put back.`);
          await this.unfinished(dir);
          const left = await this.putBack(files.filter((file, index) => now[index] !== before[index]), dir);
          if (left.length) {
            throw new PolyError('unavailable', `Poly could not put back ${named(left)}; the rest are back. Redo again once that is fixed: each file as it was is kept in ${dir}.`);
          }
        }
        // An older Poly's rewind: each folder back to its whole tree from just before it.
        for (const { folder, tree } of restore.trees) {
          if (!isDirectory(folder)) continue;
          const diff = await this.treeDiff(folder, tree, true);
          if (diff.patch) await (await import('../git.ts')).gitTurnPatch(folder, diff.patch, false);
        }
        this.host.append(entry, { type: 'rewind-undo', rewind });
        if (restore.files) await fsp.rm(path.join(this.keptDir(chatId, rewind), UNFINISHED), { force: true });
        this.host.touched(entry);
      });
    } finally {
      this.conversationWrites.delete(cwd);
    }
    // Done whole: its kept files go, a mark of an earlier part-way Redo with them.
    await fsp.rm(this.keptDir(chatId, rewind), { recursive: true, force: true });
    const root = path.join(this.host.root, 'rewinds', chatId);
    if (fs.existsSync(root) && !fs.readdirSync(root).length) fs.rmdirSync(root);
  }
}
