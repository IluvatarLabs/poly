// Checkpoints, code/conversation rewind & undo, turn-patch undo/reapply.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  PolyError, type Checkpoint, type FileChange, type LogRecord, type RecordBody,
  type RewindAnswer, type RewindFile, type RewindPreview, type RewoundFile,
} from '../contract.ts';
import { checkOut, gitIn, gitTurnPatch, refusal, turnTrees } from '../git.ts';
import { onDisk, removeTree } from '../log.ts';
import type { ClaudeRewindFiles } from '../worker-types.ts';
import { invalid, isDirectory, isTranscript, type ChatEntry, type Of } from './engine-types.ts';
import { carried, checkouts, derive, splitTurnPatch, type Derived } from './log-derive.ts';

export interface RewindHost {
  entries: Map<string, ChatEntry>;
  entry: (chatId: string) => ChatEntry;
  unarchivedEntry: (chatId: string) => ChatEntry;
  cwd: (entry: ChatEntry) => string;
  load: (entry: ChatEntry) => Promise<LogRecord[]>;
  append: (entry: ChatEntry, body: RecordBody) => void;
  touched: (entry: ChatEntry) => void;
  writeIn: <T>(chatId: string | null, write: () => Promise<T> | T) => Promise<T>;
  /** The data folder: a rewind's files are kept in `rewinds/<chat id>/<rewind>/` while Redo can put them back. */
  root: string;
  /** Whether the chat's turn, or a sub-agent after it, is at work. */
  working: (chatId: string) => boolean;
  /** Claude Code's own `rewindFiles` at `checkpoint` in `session`, by a process that holds it (`engine.ts` `claudeFiles`). */
  claudeFiles: (entry: ChatEntry, session: string, checkpoint: string, dryRun: boolean) => Promise<ClaudeRewindFiles>;
}

type Action = RewindFile['action'];
/** One change of a file, as the log names it: an edit step's or an earlier rewind's. */
interface Change {
  file: string;
  /** Where in the log it came, and the record naming it: a sub-agent's one step is written at its end, long after some of its changes. */
  seq: number;
  end: number;
  /** The Claude session whose own edit tools made it, which its checkpoints hold; null for any other, and where the file's folder has moved since. */
  session: string | null;
  /** The turn whose checkpoint holds `session`'s copy, when `session` is non-null. */
  turn?: string;
  made: boolean;
  /** A rewind's: where the turn it took the file back to began, which undid what had changed it from there on. */
  back?: number;
}
/** A folder's snapshot as a turn began (`turn-trees`), and that turn's place in the log. `out`: what it leaves out, undefined in an older log. */
interface Snapshot { folder: string; tree: string | null; out?: string | null; seq: number }
/**
 * What a rewind to before a turn does to code: each file the chat's agents edited since goes back to its folder's snapshot
 * from then, and so does any other the person picks. No snapshot tells whether a command of the chat's changed a file, or the
 * person, a merge or another chat: those are `others`, theirs to pick. What no snapshot holds (Git ignored it, or had none of
 * its folder) is Claude Code's to restore, by its own `rewindFiles`, once for each session at its first checkpoint going
 * back, or `lost`. Files are named by their folder's real path (`real`).
 */
interface CodePlan {
  /** In the order the sessions first ran, each with the files Claude Code would restore. */
  claude: { session: string; checkpoint: string; files: string[] }[];
  /** Of those, what is put back as it was: files the chat has not changed since, and any whose copy is not from then. */
  outside: Set<string>;
  /** Claude Code's words for each session it would not restore. */
  refused: string[];
  /** Each folder's files that Git changes, relative to it. */
  git: { folder: string; root: string; tree: string; files: Map<string, Action> }[];
  /** Each file that changes, and what happens to it. */
  changes: Map<string, RewindFile>;
  lost: Set<string>;
  /** Each that goes back by Claude Code's copy alone: to before its own first edit, whatever else changed the file since. */
  own: string[];
  /** What else differs from then in those folders, by its real path, and what picking it would do. */
  others: Map<string, RewindFile>;
  /** The chat's own folder has no snapshot from then. */
  unseen: boolean;
}
/** A file kept for Redo: as `RewoundFile`, before the rewind's end says what it left. */
type Kept = Omit<RewoundFile, 'after'> & { backup: number };
/** What a code preview showed, so execution refuses if files or actions drifted since. */
interface Previewed {
  turn: string;
  files: Map<string, Action>;
  others: Map<string, { key: string; action: Action }>;
}
/** Not there: nor where a folder on its way is a file now. */
const gone = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
/** Canonical folder path for lock keys and checkout matching. */
const canon = (folder: string): string => {
  try { return fs.realpathSync(folder); } catch { return path.resolve(folder); }
};
/** Whether a promise (such as another chat's `listing`) has not yet settled. */
async function pending(promise?: Promise<void>): Promise<boolean> {
  if (!promise) return false;
  return Promise.race([promise.then(() => false, () => false), Promise.resolve().then(() => true)]);
}
/** Whether `inner` lies in the same Git working tree as `outer` (not inside a nested repo or worktree). */
function sameRepo(inner: string, outer: string): boolean {
  if (inner === outer) return true;
  if (!inner.startsWith(`${outer}${path.sep}`)) return false;
  for (let dir = inner; dir.length > outer.length; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return false;
  }
  return true;
}
/** Whether `file` exists with that exact case in its real parent directory (works for both files and symlinks). */
async function realEntry(file: string): Promise<boolean> {
  const dir = path.dirname(file);
  const [canonDir, names] = await Promise.all([fsp.realpath(dir).catch(() => null), fsp.readdir(dir).catch(() => null)]);
  return canonDir === dir && Boolean(names?.includes(path.basename(file)));
}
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
/** The same of a file as it was kept in `dir`. */
const keptPrint = (file: Kept, dir: string) => (file.before === 'file' ? hashOf(path.join(dir, String(file.backup))) : file.before === 'link' ? `link:${file.target ?? ''}` : null);
/** The person's message a turn began with; null for one begun by the agent, a review, a limit's takeover or a Continue. */
function promptOf(records: LogRecord[], turn: Of<'turn'>): Of<'message'> | null {
  const own = records.filter((record): record is Of<'message'> | Of<'step'> => (record.type === 'message' || record.type === 'step') && record.turn === turn.turn);
  const message = own.find((record): record is Of<'message'> => record.type === 'message' && record.role === 'user' && !record.steer);
  return message && (turn.cause === 'send' || message === own[0]) ? message : null;
}
/** A file by its folder's real path, so that one reached by a link is one file; by the nearest folder still there where that is gone. */
const real = async (file: string): Promise<string> => path.join(await fsp.realpath(path.dirname(file)).catch(() => real(path.dirname(file))), path.basename(file));
/** Whether a file or a link is there; a folder in its place is none. */
const exists = (file: string) => fsp.lstat(file).then(stat => !stat.isDirectory(), error => { if (gone(error)) return false; throw error; });
const named = (files: string[]) => (files.length < 3 ? files.join(' and ') : `${files.slice(0, -1).join(', ')}, and ${files.at(-1)}`);
/** Claude Code's answer to the real rewind never came (a process ended, a request failed): what it wrote is not known. */
class Unsure extends Error {}
/** A rewind's folder whose files' state is not known or not all put back: kept until the person deletes it. */
const UNFINISHED = 'UNFINISHED';

export class RewindService {
  private readonly host: RewindHost;
  private readonly conversationWrites = new Set<string>();
  private readonly previews = new Map<string, Previewed>();

  constructor(host: RewindHost) {
    this.host = host;
  }

  isPatchWriting(cwd: string): boolean {
    return this.conversationWrites.has(canon(cwd));
  }

  private async checkoutRunning(folders: Iterable<string>): Promise<boolean> {
    const targets = new Set([...folders].map(canon));
    for (const item of this.host.entries.values()) {
      if (!targets.has(canon(this.host.cwd(item)))) continue;
      if (item.run || await pending(item.listing)) return true;
    }
    return false;
  }

  private lockFolders(folders: Iterable<string>, locked: Set<string>, message: string): void {
    const fresh = [...new Set(folders)].filter(folder => !locked.has(folder));
    for (const folder of fresh) {
      if (this.conversationWrites.has(folder)) throw new PolyError('unavailable', message);
    }
    for (const folder of fresh) {
      this.conversationWrites.add(folder);
      locked.add(folder);
    }
  }

  async applyConversationPatch(chatId: string, turn: string, undo: boolean): Promise<{ skipped: string[] }> {
    if (typeof turn !== 'string' || typeof undo !== 'boolean') throw invalid('Choose a turn and Undo or Reapply.');
    return await this.host.writeIn(chatId, async () => {
      const entry = this.host.entry(chatId);
      const cwd = this.host.cwd(entry);
      const cwdKey = canon(cwd);
      const locked = new Set<string>();
      this.lockFolders([cwdKey], locked, 'Wait for work in this checkout to finish before changing a turn patch.');
      try {
        if (await this.checkoutRunning([cwdKey])) {
          throw new PolyError('unavailable', 'Wait for work in this checkout to finish before changing a turn patch.');
        }
        const record = (await this.host.load(entry)).findLast(item => item.type === 'meta' && item.turnPatch?.turn === turn);
        const patch = record?.type === 'meta' ? record.turnPatch : null;
        if (!patch || patch.undone === undo) throw invalid('This patch is not available for that action.');
        if (canon(patch.cwd) !== cwdKey) throw invalid('This patch belongs to the checkout where the turn ran.');
        const { inside, skipped } = splitTurnPatch(patch.patch);
        if (!inside.trim()) throw new PolyError('unavailable', `Git cannot ${undo ? 'revert' : 'reapply'} ${skipped.join(', ')}: ${skipped.length === 1 ? 'it is' : 'they are'} outside this folder.`);
        await gitTurnPatch(cwd, inside, undo);
        this.host.append(entry, { type: 'meta', turnPatch: { ...patch, undone: undo } });
        return { skipped };
      } finally {
        for (const folder of locked) this.conversationWrites.delete(folder);
      }
    });
  }

  async checkpoints(chatId: string): Promise<Checkpoint[]> {
    const entry = this.host.entry(chatId);
    await entry.listing;
    const records = await this.host.load(entry);
    const { files } = this.changesOf(records, this.host.cwd(entry));
    return derive(records).turns.filter(info => info.rec.cause !== 'import').map(info => {
      const message = promptOf(records, info.rec);
      return {
        turn: info.rec.turn, message: message?.id ?? null, text: (message?.text ?? (info.rec.cause === 'continue' ? 'Continue' : '')).split('\n')[0].slice(0, 200), at: info.rec.at, agent: info.rec.agent,
        files: files(info.rec.turn), ready: !entry.run,
      };
    });
  }

  /** Claude's turns whose code Claude Code's own checkpoints restore, each with the session it ran in, and the turns that ran in the chat's present folder. */
  private claudeNative(records: LogRecord[]): { native: (rec: Of<'turn'>) => boolean; sessionOf: Map<string, string>; here: Set<string> } {
    // The session a Claude turn gave its prompt in: the first its own run reported before its end (a fork's or an
    // import's session is written after the turn it hangs on ended, and holds none of its checkpoints), or, where a
    // resumed turn stopped/failed before writing its own `session` record, the active Claude session it resumed.
    const sessionOf = new Map<string, string>();
    const ownSession = new Set<string>();
    const ended = new Set<string>();
    const turns = new Map<string, Of<'turn'>>();
    // A session's checkpoints name its files from the folder it ran in; a turn from before the chat's last change of
    // folder (`checkout`, which ends its Claude session, or the worktree Claude moved it into, `followed`) goes back by Git,
    // whose paths are whole.
    let here = new Set<string>();
    let followed: string | null = null;
    let active: string | null = null;
    for (const record of records) {
      if (record.type === 'checkout') {
        here = new Set();
        active = null;
      } else if (record.type === 'sessions-deleted') {
        active = null;
      } else if (record.type === 'meta' && record.followed !== undefined && (record.followed?.folder ?? null) !== followed) {
        here = new Set();
        followed = record.followed?.folder ?? null;
      } else if (record.type === 'turn') {
        here.add(record.turn);
        turns.set(record.turn, record);
        if (record.agent === 'claude') {
          if (record.session === 'new') active = null;
          else if (record.session === 'resume' && record.cause !== 'import' && active) sessionOf.set(record.turn, active);
        }
      } else if (record.type === 'turn-end') {
        ended.add(record.turn);
        const rec = turns.get(record.turn);
        if (rec?.agent === 'claude' && record.status === 'failed' && record.error?.category === 'session-gone') {
          if (!ownSession.has(record.turn)) sessionOf.delete(record.turn);
          active = null;
        }
      } else if (record.type === 'session' && record.agent === 'claude' && !isTranscript(record.id)) {
        active = record.id;
        if (!ended.has(record.turn) && !ownSession.has(record.turn)) {
          ownSession.add(record.turn);
          sessionOf.set(record.turn, record.id);
        }
      }
    }
    const native = (rec: Of<'turn'>) => rec.agent === 'claude' && here.has(rec.turn) && Boolean(rec.checkpoint && sessionOf.has(rec.turn));
    return { native, sessionOf, here };
  }

  /**
   * Every change of a file the log names, withdrawn turns' too. `trees`: every snapshot, `treesAt`: each folder's as a turn
   * found it. `during`: each file Git saw change while a turn ran, whoever changed it, with the turn's place in the log.
   * `files`: how many a turn changed, from Git, else its steps.
   */
  private changesOf(records: LogRecord[], cwd: string) {
    const { native, sessionOf, here } = this.claudeNative(records);
    const turns = new Map<string, Of<'turn'>>();
    const ran = new Map<string, string>();
    const trees: Snapshot[] = [];
    const during: { file: string; seq: number }[] = [];
    const began = new Set<number>();
    const changes: Change[] = [];
    // What the chat's own folder held goes with it at a hand-off; any other folder a turn ran in stays where it is.
    // Pre-populate all snapshot folders before iterating so `now` is never mutated mid-pass.
    const now = checkouts(records);
    for (const record of records) {
      if (record.type === 'turn-trees') {
        for (const { folder } of record.trees) if (!now.has(folder)) now.set(folder, folder);
      } else if (record.type === 'meta' && record.turnFiles?.trees) {
        for (const { folder } of record.turnFiles.trees) if (!now.has(folder)) now.set(folder, folder);
      }
    }
    const add = ({ path: file, to, kind }: FileChange, folder: string, change: Omit<Change, 'file' | 'made'>) => {
      for (const one of to ? [file, to] : [file]) {
        const was = path.resolve(folder, one), at = carried(was, now);
        changes.push({ ...change, file: at, session: at === was ? change.session : null, turn: at === was ? change.turn : undefined, made: kind === 'add' || one === to });
      }
    };
    const read = ({ folder, ...held }: Snapshot) => {
      trees.push({ ...held, folder: now.get(folder) ?? folder });
    };
    // A rewind Redo put back changed nothing.
    const undone = new Set(records.flatMap(record => (record.type === 'rewind-undo' ? [record.rewind] : [])));
    const inGit = new Map<string, number>();
    const inSteps = new Map<string, Set<string>>();
    let latest: { session: string; turn: string } | null = null;
    for (const [index, record] of records.entries()) {
      if (record.type === 'turn') {
        turns.set(record.turn, record);
        if (record.agent === 'claude' && record.cause !== 'agent') {
          const sid = record.checkpoint ? sessionOf.get(record.turn) : undefined;
          latest = sid ? { session: sid, turn: record.turn } : null;
        }
      } else if (record.type === 'turn-trees') {
        if (record.trees.length) ran.set(record.turn, record.trees[0].folder);
        const seq = turns.get(record.turn)?.seq ?? record.seq;
        began.add(seq);
        for (const one of record.trees) read({ ...one, seq });
      } else if (record.type === 'meta' && record.turnFiles) {
        const rec = turns.get(record.turnFiles.turn);
        if (!rec) continue;
        inGit.set(rec.turn, record.turnFiles.files.length);
        for (const { path: file, to } of record.turnFiles.files) for (const one of to ? [file, to] : [file]) during.push({ file: carried(one, now), seq: rec.seq });
        if (!began.has(rec.seq)) for (const { folder, from } of record.turnFiles.trees ?? []) read({ folder, tree: from, seq: rec.seq });
      } else if (record.type === 'restore' && !undone.has(record.rewind)) {
        for (const { path: file, before } of record.files ?? []) add({ path: file, kind: before === 'none' ? 'add' : 'update' }, cwd, { seq: record.seq, end: record.seq, session: null, back: turns.get(record.turn)?.seq });
      } else if (record.type === 'step' && record.turn && record.files?.length && (record.status === 'ok' || record.kind === 'agent')) {
        const rec = turns.get(record.turn);
        if (!rec) continue;
        // A step names its files from the folder its turn ran in: not known for an older turn from before the chat moved,
        // or a forked turn whose followed worktree snapshot was dropped (`began.has(rec.seq)` with empty `trees`).
        const folder = ran.get(record.turn) ?? (!began.has(rec.seq) && here.has(record.turn) ? cwd : undefined);
        if (!folder) continue;
        const sub = Boolean(record.sub) || record.kind === 'agent';
        const ownSession = !sub && rec.agent === 'claude' ? latest : null;
        const seen = inSteps.get(rec.turn) ?? new Set<string>();
        inSteps.set(rec.turn, seen);
        for (const file of record.files) {
          seen.add(file.to || file.path);
          // A sub-agent's change came after the last record before its time; from its turn's start on where that is not known.
          let past = index;
          while (sub && records[past].seq > rec.seq && !(file.at && records[past].at <= file.at)) past -= 1;
          add(file, folder, { seq: ownSession ? record.seq : sub ? records[past].seq + 0.5 : rec.seq, end: record.seq, session: ownSession?.session ?? null, ...(ownSession ? { turn: ownSession.turn } : {}) });
        }
      }
    }
    const files = (turn: string) => inGit.get(turn) ?? inSteps.get(turn)?.size ?? 0;
    // Never as a later turn found it. But an older log has a folder's tree only for a turn that changed something there
    // (`turnFiles`): the next one holds each file nothing in the log changed before it (`codePlan`).
    const treesAt = (seq: number) => {
      const at = new Map<string, Snapshot>();
      for (const one of trees) if (began.has(seq) ? one.seq === seq : one.seq >= seq) if (!at.has(one.folder)) at.set(one.folder, one);
      return at;
    };
    return { changes, trees, treesAt, during, native, sessionOf, files };
  }

  /** The code part of a rewind to before the first of `later`, with the `others` picked (`also`), read before anything changes (`CodePlan`). */
  private async codePlan(entry: ChatEntry, records: LogRecord[], later: Derived['turns'], also: Set<string> = new Set()): Promise<CodePlan> {
    const cwd = this.host.cwd(entry);
    const cwdReal = canon(cwd);
    const { changes, trees, treesAt, during, native, sessionOf } = this.changesOf(records, cwd);
    const since = later[0].rec.seq;
    const meanwhile = new Set(during.filter(one => one.seq >= since).map(one => one.file));
    // Each file's changes since then, and each session's own first of a file ever.
    const all = new Map<string, Change[]>();
    const own = new Map<string, number>();
    const keys = new Map<string, string>();
    for (const change of changes) {
      const key = keys.get(change.file) ?? await real(change.file);
      keys.set(change.file, key);
      const mine = `${change.session}\0${key}`;
      if (change.session && !own.has(mine)) own.set(mine, change.seq);
      if (change.end < since) continue;
      const { back } = change;
      const seen = all.get(key) ?? [];
      all.set(key, back !== undefined && back >= since ? seen.filter(one => one.seq < back) : [...seen, { ...change, seq: Math.max(change.seq, since) }]);
    }
    const first = new Map([...all].flatMap(([key, list]) => (list.length ? [[key, list.reduce((one, two) => (two.seq < one.seq ? two : one))] as const] : [])));
    const made = new Set([...all].filter(([, list]) => list.some(change => change.made)).map(([key]) => key));
    const plan: CodePlan = { claude: [], outside: new Set(), refused: [], git: [], changes: new Map(), lost: new Set(), own: [], others: new Map(), unseen: true };
    // Each Claude session since then, with its first checkpoint (including withdrawn Claude turns that still have edits in `all`).
    const activeTurns = new Set(later.map(({ rec }) => rec.turn));
    for (const list of all.values()) for (const change of list) if (change.turn && change.session) activeTurns.add(change.turn);
    const sessions = new Map<string, Of<'turn'>>();
    for (const record of records) {
      if (record.type !== 'turn' || record.seq < since || !activeTurns.has(record.turn)) continue;
      const session = native(record) && record.checkpoint ? sessionOf.get(record.turn) : undefined;
      if (session && !sessions.has(session)) sessions.set(session, record);
    }
    // The session whose checkpoint a file goes back by; '' for Git.
    const by = new Map<string, string>();
    const absent = new Set<string>();
    // By Git: the earliest snapshot first, as an older log's are not all from then, and an inner folder before the one it is in.
    for (const [folder, snapshot] of [...treesAt(since)].sort(([one, { seq }], [two, { seq: other }]) => seq - other || two.length - one.length)) {
      if (!snapshot.tree || !isDirectory(folder)) continue;
      const folderReal = await fsp.realpath(folder);
      const root = `${folderReal}${path.sep}`;
      const then = await this.held(folder, snapshot.tree, snapshot.out);
      const nowTree = then ? (await turnTrees([folder]))[0][1]?.tree ?? null : null;
      const diff = then && nowTree ? await this.diffTrees(folder, nowTree, snapshot.tree) : null;
      // Git has pruned the tree, or cannot read the folder now: nothing holds its files.
      if (!then || !nowTree || !diff) continue;
      if (sameRepo(cwdReal, folderReal) && (cwdReal === folderReal || !then.leftOut(`${cwdReal.slice(root.length)}/`))) plan.unseen = false;
      const diffs = new Map<string, Map<string, Action>>([[snapshot.tree, diff]]);
      const diffOf = async (target: string) => {
        const cached = diffs.get(target);
        if (cached) return cached;
        const computed = await this.diffTrees(folder, nowTree, target);
        diffs.set(target, computed);
        return computed;
      };
      const back = new Map<string, Map<string, Action>>();
      const take = (key: string, name: string, action: Action, tree = snapshot.tree!) => {
        by.set(key, '');
        back.set(tree, (back.get(tree) ?? new Map()).set(name, action));
        plan.changes.set(key, { path: path.join(folder, name), action });
      };
      for (const [name, action] of diff) {
        const key = root + name, file = path.join(folder, name), change = first.get(key);
        // Another folder's already; or, in an older log, changed by the chat before the snapshot, which is not from then.
        if (by.has(key) || plan.others.has(key) || (change && change.seq < snapshot.seq)) continue;
        // One Git ignored then and sees now.
        if (then.leftOut(name)) { if (!change) plan.lost.add(file); }
        else if (also.has(file)) { first.delete(key); take(key, name, action); }
        else plan.others.set(key, { path: file, action, ...(meanwhile.has(file) ? { during: true as const } : {}) });
      }
      const edited = [...first].map(([key, change]) => ({ key, change, name: key.slice(root.length) }))
        .filter(({ key, change, name }) => key.startsWith(root) && !then.leftOut(name) && change.seq >= snapshot.seq);
      // One not there then: as the turn that first changed it found it, where someone else had made it by then, whatever its
      // agent calls it (Antigravity's `write_file` is always a new file).
      const found = await this.found(folder, edited.map(({ change, name }) => (then.files.has(name) ? null
        : { name, tree: trees.findLast(one => one.folder === folder && one.tree && one.seq > snapshot.seq && one.seq <= change.seq)?.tree })));
      for (const [index, { key, change, name }] of edited.entries()) {
        const there = await exists(key), tree = found[index];
        if (tree) {
          plan.others.delete(key);
          if (there) {
            // Claude Code's copy is from right before its own edit.
            if (change.session && sessions.has(change.session)) continue;
            first.delete(key);
            if ((await diffOf(tree)).has(name)) take(key, name, 'restore', tree);
          } else {
            first.delete(key);
            take(key, name, 'recreate', tree);
          }
          continue;
        }
        // Not there then: there now, with nothing to say that the chat made it; or gone, and as then, unless Git ignored it
        // then, which an older log does not say (it is as then where a rewind took it away).
        if (!then.files.has(name) && !made.has(key) && (there || snapshot.out === undefined)) {
          if (!there && change.back !== undefined) absent.add(key);
          continue;
        }
        first.delete(key);
        plan.others.delete(key);
        // One Git ignores now is there and in no diff.
        const action = then.files.has(name) ? diff.get(name) && (there ? 'restore' : 'recreate') : there && 'remove';
        if (action) take(key, name, action);
      }
      for (const [tree, files] of back) plan.git.push({ folder, root, tree, files });
    }
    // By Claude Code: its checkpoint holds a file its session's own edit tools changed before as it was then, any other as it
    // was before their first change of it (measured, 2.1.356), with whatever anyone else had changed in it by then.
    for (const [key, change] of first) {
      const [session, from] = [...sessions].find(([id]) => own.has(`${id}\0${key}`)) ?? [];
      const stat = await fsp.lstat(key).catch(() => null);
      if (from && (own.get(`${session}\0${key}`)! < from.seq ? change.seq >= from.seq : change.session === session)) by.set(key, session!);
      else if (!plan.others.has(key) && !absent.has(key) && (stat ? !stat.isDirectory() : !change.made && isDirectory(path.dirname(key)))) plan.lost.add(change.file);
    }
    const wanted = new Map<string, Set<string>>();
    for (const [key, owner] of by) {
      if (!owner) continue;
      const set = wanted.get(owner) ?? new Set<string>();
      set.add(key);
      wanted.set(owner, set);
    }
    const restoredByClaude = new Set<string>();
    for (const [session, { checkpoint }] of sessions) {
      const owned = wanted.get(session);
      if (!owned?.size) continue;
      const dry = await this.host.claudeFiles(entry, session, checkpoint!, true);
      if (!dry.canRewind) {
        plan.refused.push(dry.error?.trim() || 'it gave no reason');
        for (const key of owned) {
          const change = first.get(key);
          if (change) plan.lost.add(change.file);
        }
        continue;
      }
      const files: string[] = [];
      for (const file of (dry.filesChanged ?? []).map(one => path.resolve(cwd, one))) {
        const key = await real(file);
        files.push(key);
        if (by.get(key) === session && !restoredByClaude.has(key)) {
          restoredByClaude.add(key);
          plan.others.delete(key);
          plan.own.push(file);
          plan.changes.set(key, { path: file, action: !(await exists(key)) ? 'recreate' : first.get(key)!.made ? 'remove' : 'restore' });
        }
      }
      for (const key of owned) {
        if (!restoredByClaude.has(key)) {
          const change = first.get(key);
          if (change) plan.lost.add(change.file);
        }
      }
      if (files.length) plan.claude.push({ session, checkpoint: checkpoint!, files });
    }
    // Any file a Claude session will touch that neither Claude restored as its owner nor Git will restore must be put back.
    for (const part of plan.claude) {
      for (const key of part.files) {
        if (!restoredByClaude.has(key) && by.get(key) !== '') plan.outside.add(key);
      }
    }
    return plan;
  }

  /**
   * What a folder's snapshot says of its files, by their names from it: those its tree holds, and whether one is left out of
   * it, which says nothing of that file: Git ignored it, it was in a repository inside the folder, or the person has told Git
   * not to look at it (`--skip-worktree`, `--assume-unchanged`). Null where Git no longer has the tree.
   */
  private async held(folder: string, tree: string, out?: string | null): Promise<{ files: Set<string>; leftOut: (name: string) => boolean } | null> {
    const git = gitIn(folder, { timeout: 60_000, maxBuffer: 1024 * 1024 * 1024 });
    const lines = async (args: string[]) => {
      const listed = await git(args);
      return listed.status === 0 ? listed.stdout.toString('utf8').split('\0').filter(Boolean) : null;
    };
    const [entries, names, index] = [await lines(['ls-tree', '-r', '-z', tree]), out ? await lines(['cat-file', 'blob', out]) : [], await lines(['ls-files', '-v', '-z'])];
    if (!entries || !names || !index) return null;
    const files = new Set<string>(), left = new Set(names);
    for (const line of entries) {
      const name = line.slice(line.indexOf('\t') + 1);
      if (/^\d+ commit /.test(line)) left.add(`${name}/`);
      else files.add(name);
    }
    for (const line of index) if (/^[a-zS] /.test(line)) left.add(line.slice(2));
    const leftOut = (name: string) => left.has(name) || Array.from(name.matchAll(/\//g), ({ index: at }) => name.slice(0, at + 1)).some(up => left.has(up));
    return { files, leftOut };
  }

  /** For each file asked of, the snapshot named with it if that holds the file, else null. */
  private async found(folder: string, asked: ({ name: string; tree?: string | null } | null)[]): Promise<(string | null)[]> {
    // One line a file; a name with a line break in it is not asked.
    const lines = asked.map(one => (one?.tree && !one.name.includes('\n') ? `${one.tree}:./${one.name}` : ''));
    if (!lines.some(Boolean)) return asked.map(() => null);
    const told = await gitIn(folder, { timeout: 60_000, maxBuffer: 64 * 1024 * 1024, input: `${lines.join('\n')}\n` })(['cat-file', '--batch-check']);
    if (told.status !== 0) throw refusal(told);
    const answers = told.stdout.toString('utf8').split('\n');
    return asked.map((one, index) => (/^[0-9a-f]+ blob \d+$/.test(answers[index]) ? one!.tree! : null));
  }

  private async diffTrees(folder: string, now: string, target: string): Promise<Map<string, Action>> {
    const named = await gitIn(folder, { timeout: 60_000, maxBuffer: 64 * 1024 * 1024 })(['diff', '--relative', '--no-renames', '--ignore-submodules=all', '--no-ext-diff', '--no-textconv', '--no-color', '--name-status', '-z', now, target, '--']);
    if (named.status !== 0) throw refusal(named);
    return new Map(Array.from(named.stdout.toString('utf8').matchAll(/([A-Z])\0([^\0]+)\0/g), ([, code, name]) => [name, code === 'D' ? 'remove' : code === 'A' ? 'recreate' : 'restore']));
  }

  /**
   * What a rewind to `target` does to each of a folder's files that differ from it (relative to it); null where Git cannot
   * read the folder now. Never a repository or worktree within it.
   */
  private async treeDiff(folder: string, target: string): Promise<Map<string, Action> | null> {
    const now = (await turnTrees([folder]))[0][1]?.tree;
    return now ? this.diffTrees(folder, now, target) : null;
  }

  /**
   * Git's part of a rewind: what still differs after Claude Code's, whose copy has a file's own mode and line endings. It is
   * written in `dir` first, so that where Git cannot write a file, none has changed. A file there now keeps who may read and
   * write it, which Git does not hold. Answers the files not put in place.
   */
  private async byGit({ folder, root, tree, files }: CodePlan['git'][number], dir: string): Promise<string[]> {
    const diff = await this.treeDiff(folder, tree);
    const due = [...files].filter(([name, action]) => action === 'remove' || !diff || diff.has(name));
    if (!due.length) return [];
    const restore = due.filter(([, action]) => action !== 'remove').map(([name]) => name);
    const scratch = path.join(dir, 'git');
    try {
      const from = restore.length ? await checkOut(folder, tree, restore, scratch) : '';
      return await this.putBack(await Promise.all(due.map(async ([name, action]) => {
        const file = { path: root + name, backup: name };
        if (action === 'remove') return { ...file, before: 'none' as const };
        const [then, now] = [await fsp.lstat(path.join(from, name)), await fsp.lstat(root + name).catch(() => null)];
        if (then.isSymbolicLink()) return { ...file, before: 'link' as const, target: await fsp.readlink(path.join(from, name)) };
        return { ...file, before: 'file' as const, ...(now?.isFile() ? { mode: (then.mode & 0o111 ? now.mode | ((now.mode & 0o444) >> 2) : now.mode & ~0o111) & 0o7777 } : {}) };
      })), from, [root]);
    } finally {
      if (restore.length) await fsp.rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * The messages a rewind takes out of the conversation, as it draws them: each user message of the withdrawn turns (a
   * prompt, a note sent while the agent worked, one from another device or chat) and a same-agent Continue's words
   * (`turn` `words`). A turn with none (one the agent started, a review) adds none.
   */
  private messagesIn(records: LogRecord[], later: Derived['turns']): number {
    const turns = new Set(later.map(info => info.rec.turn));
    const spoken = new Set<string>();
    let count = 0;
    for (const record of records) {
      if (record.type !== 'message' || record.role !== 'user' || !record.turn || !turns.has(record.turn)) continue;
      count += 1;
      spoken.add(record.turn);
    }
    return count + later.filter(info => !spoken.has(info.rec.turn) && typeof info.rec.words === 'string').length;
  }

  async rewind(chatId: string, input: { turn: string; code: boolean; conversation: boolean; preview?: boolean; also?: string[]; expected?: string[] }): Promise<RewindPreview | RewindAnswer> {
    if (!input || typeof input.turn !== 'string' || typeof input.code !== 'boolean' || typeof input.conversation !== 'boolean') throw invalid('Name the turn, and whether its code and its conversation go back.');
    if (input.also !== undefined && !(Array.isArray(input.also) && input.also.every(file => typeof file === 'string'))) throw invalid('Name the other files to put back.');
    if (input.expected !== undefined && !(Array.isArray(input.expected) && input.expected.every(file => typeof file === 'string'))) throw invalid('Name the previewed files.');
    if (!input.code && !input.conversation) throw invalid('Choose the code, the conversation, or both.');
    if (input.preview === true) {
      const entry = this.host.unarchivedEntry(chatId);
      await entry.listing;
      const records = await this.host.load(entry);
      const d = derive(records);
      const at = d.turns.findIndex(info => info.rec.turn === input.turn && info.rec.cause !== 'import');
      if (at < 0) throw new PolyError('not-found', 'That message is no longer in the conversation.');
      const later = d.turns.slice(at);
      // Not while a turn runs: its files are still changing.
      if (entry.run && input.code) throw new PolyError('running', 'Stop the turn before you rewind.');
      const plan = input.code ? await this.codePlan(entry, records, later) : null;
      if (plan) {
        this.previews.set(chatId, {
          turn: input.turn,
          files: new Map([...plan.changes].map(([key, { action }]) => [key, action])),
          others: new Map([...plan.others].map(([key, { path: file, action }]) => [file, { key, action }])),
        });
      } else this.previews.delete(chatId);
      return { files: [...plan?.changes.values() ?? []], messages: input.conversation ? this.messagesIn(records, later) : 0, ...(plan?.refused.length ? { refused: plan.refused } : {}), ...(plan?.lost.size ? { lost: [...plan.lost] } : {}), ...(plan?.others.size ? { others: [...plan.others.values()] } : {}), ...(plan?.unseen ? { unseen: true as const } : {}), ...(plan && this.host.working(chatId) ? { working: true as const } : {}), ...(plan?.own.length ? { own: plan.own } : {}) };
    }
    return await this.host.writeIn(chatId, async () => {
      const entry = this.host.unarchivedEntry(chatId);
      await entry.listing;
      const records = await this.host.load(entry);
      const d = derive(records);
      const at = d.turns.findIndex(info => info.rec.turn === input.turn && info.rec.cause !== 'import');
      if (at < 0) throw new PolyError('not-found', 'That message is no longer in the conversation.');
      const later = d.turns.slice(at);
      // Not while a turn runs: its files are still changing.
      if (entry.run) throw new PolyError('running', 'Stop the turn before you rewind.');
      const cwd = this.host.cwd(entry);
      const cwdKey = canon(cwd);
      const locked = new Set<string>();
      this.lockFolders([cwdKey], locked, 'Files are being restored in this checkout. Try again when that is done.');
      try {
        if (input.code && await this.checkoutRunning([cwdKey])) {
          throw new PolyError('running', 'Wait for work in this checkout to finish before rewinding code.');
        }
        const id = randomUUID();
        let files: RewoundFile[] = [];
        if (input.code) {
          const plan = await this.codePlan(entry, records, later, new Set(input.also));
          const extra = [...new Set(plan.git.map(part => canon(part.folder)))].filter(folder => !locked.has(folder));
          this.lockFolders(extra, locked, 'Files are being restored in this checkout. Try again when that is done.');
          if (extra.length && await this.checkoutRunning(extra)) {
            throw new PolyError('running', 'Wait for work in this checkout to finish before rewinding code.');
          }
          if (input.expected !== undefined) {
            const allowed = new Set(await Promise.all([...input.expected, ...(input.also ?? [])].map(file => real(file))));
            for (const key of plan.changes.keys()) {
              if (!allowed.has(key)) throw new PolyError('unavailable', 'Files changed since the preview. Preview again before rewinding.');
            }
          }
          const cached = this.previews.get(chatId);
          if (cached && cached.turn === input.turn) {
            const expected = new Map(cached.files);
            for (const file of input.also ?? []) {
              const picked = cached.others.get(file);
              if (picked) expected.set(picked.key, picked.action);
            }
            if (plan.changes.size !== expected.size || [...plan.changes].some(([key, { action }]) => expected.get(key) !== action)) {
              throw new PolyError('unavailable', 'Files changed since the preview. Preview again before rewinding.');
            }
          }
          files = await this.restoreCode(entry, plan, id);
        }
        if (input.conversation) for (const info of later) this.host.append(entry, { type: 'rewind', turn: info.rec.turn, by: id });
        this.host.append(entry, { type: 'restore', rewind: id, turn: input.turn, code: input.code, conversation: input.conversation, trees: [], ...(files.length ? { files } : {}) });
        if (input.code) {
          const dir = this.keptDir(entry.id, id);
          await fsp.rm(path.join(dir, UNFINISHED), { force: true });
          if (!files.length) await fsp.rm(dir, { recursive: true, force: true });
        }
        // The chat's earlier rewinds, which Redo can no longer reach, go.
        this.forget(entry.id, files.length ? id : null);
        this.host.touched(entry);
        const message = promptOf(records, d.turns[at].rec);
        return { rewind: id, text: message?.text ?? null, images: message?.images ?? [], imageNames: message?.imageNames ?? [] };
      } finally {
        for (const folder of locked) this.conversationWrites.delete(folder);
      }
    });
  }

  /**
   * The code part of a rewind: each file it will change kept as it is now (`keep`), then Claude Code's rewinds, its latest
   * session first so that a file two sessions changed ends as the earliest had it; then what it restored beyond the plan
   * put back; then Git's. A failure whose outcome is known puts every file back, so nothing is left half done; one whose
   * outcome is not known (Claude Code gave no answer) puts nothing back over what it may still be writing. Either way a kept
   * file whose state is not known or not put back stays kept, its folder marked `UNFINISHED` and named. Answers each file the
   * rewind changed with what it left.
   */
  private async restoreCode(entry: ChatEntry, plan: CodePlan, id: string): Promise<RewoundFile[]> {
    const come = [...plan.changes].filter(([, { action }]) => action !== 'remove');
    for (const [otherKey, { path: other, action }] of plan.others) {
      const match = action === 'remove' && come.find(([key]) => key.startsWith(`${otherKey}${path.sep}`) || otherKey.startsWith(`${key}${path.sep}`));
      if (match) throw new PolyError('unavailable', `${other} is where ${match[1].path} goes. Tick it too. Nothing was changed.`);
    }
    const cwd = this.host.cwd(entry);
    const dir = this.keptDir(entry.id, id);
    const roots = await this.rootsOf(entry);
    const touched = new Set([...plan.claude.flatMap(part => part.files), ...plan.changes.keys()]);
    let kept: Kept[];
    try {
      kept = await this.keep(dir, [...touched]);
    } catch (error) {
      // Nothing has changed yet.
      await fsp.rm(path.join(dir, UNFINISHED), { force: true }).catch(() => {});
      await fsp.rm(dir, { recursive: true, force: true });
      throw error;
    }
    const unkept = new Set<string>();
    let skipped = 0;
    try {
      for (const part of [...plan.claude].reverse()) {
        if (!part.files.length) continue;
        let done: ClaudeRewindFiles;
        try { done = await this.host.claudeFiles(entry, part.session, part.checkpoint, false); }
        catch (error) { throw new Unsure((error as Error).message); }
        if (!done.canRewind) throw new PolyError('unavailable', `Claude Code did not restore its files: ${done.error?.trim() || 'it gave no reason'}.`);
        skipped += done.skippedLinks ?? 0;
        for (const file of done.filesChanged ?? []) {
          const key = await real(path.resolve(cwd, file));
          if (!touched.has(key)) unkept.add(key);
        }
      }
      if (unkept.size) throw new PolyError('unavailable', `Claude Code also restored ${named([...unkept])}, which its preview did not name.`);
      const left = await this.putBack(kept.filter(file => plan.outside.has(file.path)), dir, roots);
      for (const part of plan.git) left.push(...await this.byGit(part, dir));
      if (left.length) throw new PolyError('unavailable', `Poly could not write ${named(left)}.`);
    } catch (error) {
      const words = (error as Error).message.replace(/\.?$/, '.');
      if (error instanceof Unsure) {
        await this.unfinished(dir, true);
        throw new PolyError('unavailable', `${words} Claude Code's restore may not have finished, so its files may be part restored. Each file as it was before the rewind is kept in ${dir} (files.json names them).`);
      }
      // A file Claude Code restored with no copy kept is not put back either.
      const failed = new Set(await this.putBack(kept, dir, roots));
      const left = [...unkept];
      for (const file of kept) {
        if (!failed.has(file.path)) continue;
        const [nowPrint, wasPrint] = await Promise.all([
          fingerprint(file.path).catch(() => Symbol()),
          Promise.resolve(keptPrint(file, dir)).catch(() => Symbol()),
        ]);
        if (nowPrint !== wasPrint) left.push(file.path);
      }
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
    for (const words of plan.refused) this.host.append(entry, { type: 'message', id: randomUUID(), turn: null, role: 'notice', agent: null, text: `Claude Code did not restore its files from before this message: ${words}`, displayOnly: true });
    return Promise.all(kept.filter(file => plan.changes.has(file.path)).map(async file => ({ ...file, after: await fingerprint(file.path) })));
  }

  private keptDir(chatId: string, rewind: string): string {
    return path.join(this.host.root, 'rewinds', chatId, rewind);
  }

  /** The chat's folders by their real paths, each ending in `/`. */
  private async rootsOf(entry: ChatEntry): Promise<string[]> {
    const records = await this.host.load(entry);
    const folders = new Set([
      this.host.cwd(entry),
      ...records.flatMap(record => (record.type === 'turn-trees' ? record.trees.map(one => one.folder)
        : record.type === 'meta' && record.turnFiles?.trees ? record.turnFiles.trees.map(one => one.folder) : [])),
    ]);
    return [...new Set(await Promise.all([...folders].filter(isDirectory).map(async folder => `${await fsp.realpath(folder)}${path.sep}`)))];
  }

  /**
   * Each file as it is now, kept for Redo in `dir`: a file copied (a clone where the disk makes one), a link's target, or
   * none, a folder's place too; `files.json` names each. Anything else is refused before anything changes.
   */
  private async keep(dir: string, files: string[]): Promise<Kept[]> {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    await this.unfinished(dir);
    const kept: Kept[] = [];
    for (const [backup, file] of files.entries()) {
      let stat: fs.Stats | null = null;
      try { stat = await fsp.lstat(file); } catch (error) { if (!gone(error)) throw error; }
      // On a disk that takes `a` for `A`, one of two such names is not there.
      const twin = (stat?.isFile() || stat?.isSymbolicLink()) && files.some(other => other !== file && other.toLowerCase() === file.toLowerCase()) && !(await realEntry(file));
      if (!stat || twin || stat.isDirectory()) kept.push({ path: file, before: 'none', backup });
      else if (stat.isSymbolicLink()) kept.push({ path: file, before: 'link', target: await fsp.readlink(file), backup });
      else if (!stat.isFile()) throw new PolyError('unavailable', `${file} is not a file, so the rewind would change something Redo cannot put back. Nothing was changed.`);
      else {
        await fsp.copyFile(file, path.join(dir, String(backup)), fs.constants.COPYFILE_FICLONE);
        kept.push({ path: file, before: 'file', mode: stat.mode & 0o7777, backup });
      }
    }
    await fsp.writeFile(path.join(dir, 'files.json'), `${JSON.stringify(kept, null, 2)}\n`, { mode: 0o600 });
    return kept;
  }

  /**
   * Puts each file in place from its copy in `dir` (`keep`, `byGit`), each whole at every moment; answers the files it could
   * not. First those that go, and as Git does the folders they leave empty inside `roots`: another file may take the place.
   */
  private async putBack(files: (Omit<Kept, 'backup'> & { backup: number | string })[], dir: string, roots: string[]): Promise<string[]> {
    const left: string[] = [];
    for (const file of files) {
      if (file.before !== 'none') continue;
      try {
        const there = await fsp.lstat(file.path).catch(error => { if (gone(error)) return null; throw error; });
        if (there?.isDirectory()) continue;
        await fsp.rm(file.path, { force: true });
        for (let up = path.dirname(file.path); roots.some(root => up.startsWith(root)) && !roots.includes(`${up}${path.sep}`) && await fsp.rmdir(up).then(() => true, () => false);) up = path.dirname(up);
      } catch { left.push(file.path); }
    }
    for (const file of files) {
      if (file.before === 'none') continue;
      let next: string | null = null;
      try {
        await fsp.mkdir(path.dirname(file.path), { recursive: true });
        // Written beside it, then moved over it atomically (both symlinks and regular files).
        next = path.join(path.dirname(file.path), `.${path.basename(file.path)}.poly-${process.pid}-${randomUUID().slice(0, 8)}`);
        if (file.before === 'link') {
          await fsp.symlink(file.target ?? '', next);
          await fsp.rename(next, file.path);
          continue;
        }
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

  /** The files kept for the chat's rewinds go, all but `but`'s; never a folder marked `UNFINISHED`. */
  forget(chatId: string, but: string | null = null): void {
    this.previews.delete(chatId);
    const root = path.join(this.host.root, 'rewinds', chatId);
    if (!fs.existsSync(root)) return;
    // Named now, removed as the disk takes it: a rewind kept meanwhile is not among them.
    const gone = fs.readdirSync(root).filter(name => name !== but && !fs.existsSync(path.join(root, name, UNFINISHED)));
    void (async () => {
      for (const name of gone) await removeTree(path.join(root, name));
      // Left where it holds others.
      await onDisk(() => fsp.rmdir(root)).catch(() => {});
    })().catch(error => console.error(`Poly could not remove the files kept for a rewind of chat ${chatId}:`, (error as Error).message));
  }

  async undoRewind(chatId: string, rewind: string): Promise<void> {
    await this.host.writeIn(chatId, async () => {
      const entry = this.host.unarchivedEntry(chatId);
      await entry.listing;
      if (entry.run) throw new PolyError('running', 'Stop the turn before you undo the rewind.');
      const restore = derive(await this.host.load(entry)).restore;
      if (!restore || restore.rewind !== rewind) throw new PolyError('unavailable', 'This rewind can no longer be undone: a message was sent after it.');
      const cwd = this.host.cwd(entry);
      const roots = await this.rootsOf(entry);
      const targets = new Set<string>([canon(cwd), ...restore.trees.map(one => canon(one.folder))]);
      for (const file of restore.files ?? []) {
        for (const root of roots) {
          if (file.path.startsWith(root)) targets.add(root.slice(0, -1));
        }
      }
      const locked = new Set<string>();
      this.lockFolders(targets, locked, 'Files are being restored in this checkout. Try again when that is done.');
      const dir = this.keptDir(chatId, rewind);
      try {
        if (await this.checkoutRunning(targets)) {
          throw new PolyError('running', 'Wait for work in this checkout to finish before undoing a rewind.');
        }
        if (restore.files) {
          const files = restore.files.map((file, index): Kept & { after: string | null } => ({ ...file, backup: file.backup ?? index }));
          // Each file as it was before the rewind: a Redo that stopped part-way has put some back already.
          let before: (string | null)[];
          try {
            before = await Promise.all(files.map(file => keptPrint(file, dir)));
          } catch {
            throw new PolyError('unavailable', 'The files kept for this rewind are gone, so it can no longer be undone.');
          }
          const now = await Promise.all(files.map(file => fingerprint(file.path)));
          // Only what nothing has changed since the rewind goes back; else nothing does, and the person is told which.
          const changed = files.filter((file, index) => now[index] !== file.after && now[index] !== before[index]).map(file => file.path);
          if (changed.length) throw new PolyError('unavailable', `${named(changed)} changed since the rewind, so Redo would lose ${changed.length === 1 ? 'that change' : 'those changes'}. Nothing was put back.`);
          await this.unfinished(dir);
          const left = await this.putBack(files, dir, roots);
          if (left.length) {
            throw new PolyError('unavailable', `Poly could not put back ${named(left)}; the rest are back. Redo again once that is fixed: each file as it was is kept in ${dir}.`);
          }
        }
        // An older Poly's rewind: each folder back to its whole tree from just before it.
        for (const { folder, tree } of restore.trees) {
          if (!isDirectory(folder)) continue;
          const diff = await this.treeDiff(folder, tree);
          if (!diff) throw new PolyError('unavailable', `Git could not read ${folder} to undo this rewind.`);
          const root = `${await fsp.realpath(folder)}${path.sep}`;
          const left = await this.byGit({ folder, root, tree, files: diff }, dir);
          if (left.length) throw new PolyError('unavailable', `Poly could not write ${named(left)}.`);
        }
        this.host.append(entry, { type: 'rewind-undo', rewind });
        if (restore.files) await fsp.rm(path.join(dir, UNFINISHED), { force: true });
        this.previews.delete(chatId);
        this.host.touched(entry);
      } finally {
        for (const folder of locked) this.conversationWrites.delete(folder);
        if (!restore.files) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    });
    // Done whole: its kept files go, a mark of an earlier part-way Redo with them.
    await fsp.rm(this.keptDir(chatId, rewind), { recursive: true, force: true });
    // Left where it holds others; `forget` may be taking it away too.
    await fsp.rmdir(path.join(this.host.root, 'rewinds', chatId)).catch(() => {});
  }
}
