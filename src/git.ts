// Git integration for workspace folders. Review's reads (working changes, recent commits, file diffs, branches, full
// patches, and side-by-side file contents) disable hooks, fsmonitor, system/global config, and external filters.
// User-initiated writes in Review (stage, unstage, revert, hunk apply, commit, push, pull, sync, force push, merge/
// rebase aborts, branch creation, and pull requests) run the user's own Git and `gh` with their configuration, hooks,
// and credentials. Every Git invocation runs as an async child process (`execFile`), with reads serialized per folder.
// Requested paths must pass the file panel's path restrictions.
import { execFile, type ChildProcess, type ExecFileException } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gitExecutable, onPath } from './binaries.ts';
import type { CloneRepoInput, FileChange, GitCommit, GitContents, GitPatch, GitPatchSource, GitReadingAdded, GitView, GithubRepository, HunkInput, PrInput, TurnTree, UpdateFromBaseResult } from './contract.ts';
import { imageMime as imageType } from './final-files/images.ts';
import { onDisk, removeTree } from './log.ts';
import { checkRelative, confirmAbove, refusedPaths, veryLarge } from '../server/explorer.ts';

// An error with the HTTP status the server returns for it.
export const failure = (message: string, status: number) => Object.assign(new Error(message), { status });

export interface GitFolder { id: string; name: string; displayName?: string; path: string }
/** One Git's end. `status` is null where it did not exit by itself; `failed` says why, where it did not run or finish. */
export interface GitResult { status: number | null; stdout: Buffer; stderr: string; overflow: boolean; failed: string | null }
type Run = (args: string[], extra?: string[]) => Promise<GitResult>;

const SAFE = ['--no-pager', '--literal-pathspecs', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];
// Same read-only Git flags without `--literal-pathspecs` so callers may pass pathspec magic such as `:(exclude,literal)`.
export const SAFE_MAGIC = SAFE.filter(flag => flag !== '--literal-pathspecs');
// Nothing a read runs waits for a terminal either: no credential prompt, pager or editor.
export const ISOLATED = { GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' };
// How much of a refusal's output reaches the user, from its end.
const OUTPUT_LIMIT = 6000;
export const text = (result: GitResult) => result.stdout.toString('utf8');

// Every Git and `gh` still running, so that none outlives the engine (terminated by `endGit`).
const live = new Set<ChildProcess>();

// `input`: what the program reads on its standard input (e.g., a hunk patch), else nothing.
export function exec(file: string, cwd: string, args: string[], env: NodeJS.ProcessEnv, { timeout = 5000, maxBuffer = 1024 * 1024, input }: { timeout?: number; maxBuffer?: number; input?: string } = {}): Promise<GitResult> {
  return new Promise(resolve => {
    const child = execFile(file, args, { cwd, env, timeout, maxBuffer, encoding: 'buffer', shell: false }, (error: ExecFileException | null, stdout: Buffer, stderr: Buffer) => {
      live.delete(child);
      const code = error?.code;
      const overflow = code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      const failed = !error || typeof code === 'number' ? null
        : error.killed && !overflow ? `${path.basename(file)} did not finish in ${timeout / 1000} s, so it was stopped.` : error.message;
      resolve({ status: error ? (typeof code === 'number' ? code : null) : 0, stdout, stderr: String(stderr ?? ''), overflow, failed });
    });
    live.add(child);
    // Nothing waits for input that never comes. A program that ends before it has read its input is reported by its
    // own exit, so the pipe's EPIPE says nothing more.
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

/** Keeps a Git the engine's process started elsewhere (the file panel's reads) among those `endGit` ends, until it has gone. */
export function keepGit(child: ChildProcess): void {
  live.add(child);
  child.once('exit', () => live.delete(child));
}

/** Ends every Git and `gh` still running, with SIGTERM, on which Git removes its own lock files, and waits until each has gone. */
export function endGit(): Promise<void> {
  return Promise.all([...live].map(child => new Promise<void>(done => {
    if (child.exitCode !== null || child.signalCode !== null) return done();
    child.once('exit', () => done());
    child.kill('SIGTERM');
  }))).then(() => {});
}

// Review's reads of one folder, one Git at a time. A read never rejects, so one that fails does not hold the next.
const reads = new Map<string, Promise<GitResult>>();
export function gitIn(folderPath: string, { timeout = 5000, maxBuffer = 1024 * 1024, input }: { timeout?: number; maxBuffer?: number; input?: string } = {}): Run {
  const key = path.resolve(folderPath);
  return (args, extra = []) => {
    const turn = (reads.get(key) ?? Promise.resolve(null)).then(() =>
      exec(gitExecutable(), key, [...SAFE, ...extra, ...args], { ...process.env, ...ISOLATED }, { timeout, maxBuffer, input }));
    reads.set(key, turn);
    void turn.then(() => { if (reads.get(key) === turn) reads.delete(key); });
    return turn;
  };
}

/**
 * The user's own Git, as their terminal runs it; nothing waits for a terminal: no credential prompt, pager or editor.
 * Default timeout is 30 s (a commit 5 minutes, a push 3). For a chat's worktree: `env` passes `GIT_INDEX_FILE` or
 * `GIT_DIR`; `literal: false` lets pathspecs use magic (`:(glob)`, `:(exclude,…)`); `whole` lifts the output buffer
 * cap. For hunk operations: `input` is the patch `git apply` reads.
 */
export function ownGit(folderPath: string, args: string[], timeout = 30_000, { env = {}, literal = true, whole = false, input }: { env?: Record<string, string>; literal?: boolean; whole?: boolean; input?: string } = {}): Promise<GitResult> {
  return exec(gitExecutable(), folderPath, ['--no-pager', ...(literal ? ['--literal-pathspecs'] : []), ...args],
    { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', GIT_EDITOR: 'true', ...env }, { timeout, maxBuffer: whole ? Infinity : 8 * 1024 * 1024, input });
}

/** A refusal in Git's or `gh`'s own words, keeping the tail when long. */
export function refusal(result: GitResult): Error {
  const words = result.failed ?? (result.stderr.trim() || text(result).trim() || `It exited with status ${result.status}.`);
  return failure(words.slice(-OUTPUT_LIMIT), 409);
}

export function githubRepository(remote = ''): string | null {
  const match = /^(?:git@github\.com:|https:\/\/github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(remote.trim());
  return match ? `https://github.com/${match[1]}/${match[2]}` : null;
}

/**
 * Null where the folder is in no working tree; else the folder's place under the repository's top, as
 * `git rev-parse --show-prefix` names it ("sub/", or "" at the top), read by the same call. Every path this file gives
 * or takes is the folder's own: Git's diffs give them so by `--relative`, pathspecs and `<rev>:./<path>` take them so
 * from the folder (gitglossary, "pathspec": `top` is the magic that would read them from the top), and status, whose
 * porcelain format names them from the top whatever the folder and has no option for it (git-status, "Porcelain Format
 * Version 1"), has this prefix taken off (`workingChanges`).
 */
async function repository(run: Run): Promise<string | null> {
  const read = await run(['rev-parse', '--is-inside-work-tree', '--show-prefix']);
  const out = text(read);
  const end = out.indexOf('\n');
  if (read.status !== 0 || end < 0 || out.slice(0, end) !== 'true') return null;
  return out.slice(end + 1).replace(/\n$/, '');
}

/** The folder's place (`repository`), refused where it is in no working tree. */
async function placeIn(run: Run): Promise<string> {
  const prefix = await repository(run);
  if (prefix === null) throw failure('No Git repository in this folder.', 404);
  return prefix;
}

// Status and diff can run configured attribute filters; each one found is switched off for this read.
export async function filterOverrides(run: Run): Promise<{ overrides: string[]; error?: undefined } | { error: string; overrides?: undefined }> {
  const listed = await run(['config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process|required)$']);
  if (listed.failed || ![0, 1].includes(listed.status ?? -1)) return { error: 'Could not inspect Git filter settings safely.' };
  const overrides: string[] = [];
  for (const key of text(listed).split('\0').filter(Boolean)) {
    const driver = /^filter\.(.+)\.(?:clean|smudge|process|required)$/.exec(key)?.[1];
    if (!driver || !/^[\w.-]{1,200}$/.test(driver)) return { error: 'Unsupported Git filter configuration.' };
    for (const setting of ['clean', 'smudge', 'process', 'required']) {
      overrides.push('-c', `filter.${driver}.${setting}=${setting === 'required' ? 'false' : ''}`);
    }
  }
  return { overrides };
}
/** The settings that switch the filters off (`filterOverrides`), refused where they cannot be read. */
async function filtersOff(run: Run): Promise<string[]> {
  const { overrides, error } = await filterOverrides(run);
  if (error !== undefined) throw failure(error, 409);
  return overrides;
}

/** `added` and `removed`: the file's lines, where `git diff --numstat HEAD` counts it. */
export interface GitChange {
  path: string; code: string; staged: boolean; originalPath?: string; added?: number; removed?: number;
  stagedLines?: { added: number; removed: number } | null;
  unstagedLines?: { added: number; removed: number } | null;
}

async function workingChanges(run: Run, overrides: string[], prefix: string, untracked = 'normal'): Promise<{ ok: boolean; changes: GitChange[] }> {
  const status = await run(['status', '--porcelain=v1', '-z', `--untracked-files=${untracked}`, '--', '.'], overrides);
  const entries = text(status).split('\0');
  // Under `-- .` each path, a rename's original among them, begins with the folder's prefix (`repository`).
  const own = (file: string) => (prefix && file.startsWith(prefix) ? file.slice(prefix.length) : file);
  const changes: GitChange[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    // A rename or copy is followed by its original path.
    const originalPath = /[RC]/.test(code) ? entries[++index] : undefined;
    changes.push({ path: own(entry.slice(3)), code, staged: code[0] !== ' ' && code[0] !== '?', ...(originalPath ? { originalPath: own(originalPath) } : {}) });
  }
  return { ok: status.status === 0, changes };
}

// `git diff --numstat -z`: each file's lines added and removed, null for a binary file, by its path; a rename is
// `added TAB removed TAB NUL old NUL new` (git-diff's documentation, "-z").
interface Counted { path: string; originalPath?: string; added: number | null; removed: number | null }
function numstat(output: string): Counted[] {
  const fields = output.split('\0');
  const rows: Counted[] = [];
  const count = (value: string) => (value === '-' ? null : Number(value));
  for (let index = 0; index < fields.length; index++) {
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(fields[index]);
    if (!match) continue;
    let file = match[3];
    let originalPath: string | undefined;
    if (!file) {
      originalPath = fields[++index];
      file = fields[++index];
    }
    if (file) rows.push({ path: file, ...(originalPath ? { originalPath } : {}), added: count(match[1]), removed: count(match[2]) });
  }
  return rows;
}

// `git diff --name-status -z`: each file's status letter and path; a rename or copy, its score and both paths.
interface Named { path: string; code: string; originalPath?: string }
function nameStatus(output: string): Named[] {
  const fields = output.split('\0');
  const rows: Named[] = [];
  for (let index = 0; index < fields.length; index++) {
    const code = fields[index]?.[0];
    if (!code) continue;
    const originalPath = /[RC]/.test(code) ? fields[++index] : undefined;
    const file = fields[++index];
    if (file) rows.push({ path: file, code, ...(originalPath ? { originalPath } : {}) });
  }
  return rows;
}

export async function gitTurnPatch(cwd: string, patch: string, undo: boolean): Promise<void> {
  const prefix = await placeIn(gitIn(cwd));
  const directory = prefix ? [`--directory=${prefix}`] : [];
  const input = patch.endsWith('\n') ? patch : `${patch}\n`;
  for (const reverse of [[], ['--reverse']]) {
    const result = await exec(gitExecutable(), cwd, [...SAFE, 'apply', ...directory, ...reverse, '--numstat', '-z', '-'], { ...process.env, ...ISOLATED }, { input });
    if (result.status !== 0) throw refusal(result);
    const files = numstat(text(result));
    if (!files.length) throw failure('This turn has no applicable patch.', 409);
    for (const file of files) {
      if (prefix && !file.path.startsWith(prefix)) throw failure('The patch names a file outside this checkout.', 409);
      checkPath(file.path.slice(prefix.length));
    }
  }
  // No --reject: Git either applies the whole patch or refuses it without partial changes.
  await must(ownGit(cwd, ['apply', '--whitespace=nowarn', ...(undo ? ['--reverse'] : []), ...directory, '-'], 30_000, { input }));
}

/** Scratch files' end, waited for by no one. */
export function removed(scratch: string): void {
  removeTree(scratch).catch(error => console.error(`Poly could not remove ${scratch}:`, (error as Error).message));
}

/**
 * This process's own folder for what every turn needs, made once and not a turn: each change is one more to wait for on a
 * saturated disk. Made again where the system cleared it away.
 */
const SCRATCH = path.join(os.tmpdir(), `poly-git-${randomUUID()}`);
async function scratchFolder(name: string): Promise<string> {
  const folder = path.join(SCRATCH, name);
  if (!fs.existsSync(folder)) await onDisk(() => fs.promises.mkdir(folder, { recursive: true, mode: 0o700 }));
  return folder;
}
process.on('exit', () => { try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch { /* The system clears it. */ } });

/** A copy of the person's index to work on, its time set back for Git's racy check (`treeOf`); by the system, as a large repository's runs to many megabytes. */
export async function copyIndex(own: string, index: string): Promise<void> {
  const time = Math.floor(fs.statSync(own).mtimeMs / 1000) - 1;
  await onDisk(async () => { await fs.promises.copyFile(own, index); await fs.promises.utimes(index, time, time); });
}

/** A folder as Git saw it: its tree, and `out`, a blob naming what the tree leaves out of it, null where that is nothing (`treeOf`). */
export interface FolderTree { tree: string; out: string | null }

/**
 * A folder's whole working tree as Git would commit it (tracked and untracked files, ignored ones left out), written as
 * a tree object through a scratch index, as T3 Code's turn checkpoints capture it (`apps/server/src/vcs/GitVcsDriver.ts`,
 * `captureCheckpoint`: a copy of the user's index, its time set back for Git's racy check, under `GIT_INDEX_FILE`, then
 * `add -A` and `write-tree`); the user's own index is never touched. By the person's own settings and filters, as `checkOut`
 * writes it back. `out`: what was there and is not in the tree, the ignored files and folders and the repositories inside it,
 * each folder ending in `/`. Null where the folder is in no repository; a Git that fails throws.
 */
async function treeOf(folderPath: string): Promise<FolderTree | null> {
  const run = gitIn(folderPath);
  if (await repository(run) === null) return null;
  const own = text(await run(['rev-parse', '--path-format=absolute', '--git-path', 'index'])).trim();
  const index = path.join(await scratchFolder('indexes'), randomUUID());
  try {
    if (own && fs.existsSync(own)) await copyIndex(own, index);
    const root = path.resolve(folderPath);
    const git = (args: string[], { flags = SAFE, env = {}, input }: { flags?: string[]; env?: Record<string, string>; input?: string } = {}) =>
      exec(gitExecutable(), root, [...flags, '-c', 'core.splitIndex=false', '-c', 'splitIndex.sharedIndexExpire=never', '-c', 'core.safecrlf=false', '-c', 'core.sparseCheckout=false', ...args],
        { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_INDEX_FILE: index, ...env }, { timeout: 60_000, maxBuffer: 64 * 1024 * 1024, input });
    const [others, ignored] = (await Promise.all([[], ['--ignored', '--directory']].map(more => git(['ls-files', '--others', '--exclude-standard', ...more, '-z'])))).map(listed => {
      if (listed.status !== 0) throw refusal(listed);
      return text(listed).split('\0').filter(Boolean);
    });
    // An untracked nested Git repo with no commits yet cannot be added as a gitlink and makes `git add -A` fail;
    // detect any such unborn nested repos (`ls-files --others` lists nested repos with a trailing `/`) and exclude them.
    const nested = others.filter(entry => entry.endsWith('/'));
    const unborn: string[] = [];
    const nestedEnv: NodeJS.ProcessEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))), ...ISOLATED };
    for (const entry of nested) {
      const head = await exec(gitExecutable(), path.join(root, entry), [...SAFE, 'rev-parse', '--verify', '-q', 'HEAD'], nestedEnv, { timeout: 10_000 });
      if (head.status !== 0) unborn.push(entry);
    }
    const all = (extra: string[]) => (unborn.length
      ? git([...extra, 'add', '-A', '--', '.', ...unborn.map(entry => `:(exclude,literal)${entry.replace(/\/+$/, '')}`)], { flags: SAFE_MAGIC, env: { GIT_LITERAL_PATHSPECS: '0' } })
      : git([...extra, 'add', '-A', '--', '.']));
    let off: string[] = [];
    let add = await all(off);
    // A filter that cannot run here (its program gone) is left out, rather than the whole folder; `write-tree` runs them too.
    if (add.status !== 0) add = await all(off = (await filterOverrides(args => git(args))).overrides ?? []);
    if (add.status !== 0) throw refusal(add);
    const written = await git([...off, 'write-tree']);
    if (written.status !== 0) throw refusal(written);
    // Git names a folder that holds only ignored files, then each of them: they alone are left out.
    const out = [...ignored, ...nested].sort().filter((one, at, all) => !(one.endsWith('/') && all[at + 1]?.startsWith(one)));
    const kept = out.length ? await git(['hash-object', '-w', '--stdin'], { input: out.join('\0') }) : null;
    if (kept && kept.status !== 0) throw refusal(kept);
    return { tree: text(written).trim(), out: kept && text(kept).trim() };
  } finally {
    removed(index);
  }
}

/** A turn's start, as T3 Code checkpoints it: each folder's tree (`treeOf`), null for one in no repository. */
export function turnTrees(folders: string[]): Promise<[string, FolderTree | null][]> {
  return Promise.all(folders.map(async (folder): Promise<[string, FolderTree | null]> => [folder, await treeOf(folder).catch(error => {
    console.error(`Poly could not read ${folder} at a turn's start:`, (error as Error).message);
    return null;
  })]));
}

/**
 * Files of a folder's tree (`treeOf`), named from the folder, written under `dir` as the person's own Git checks them out,
 * by the attributes the tree itself holds; hooks off. Answers the folder's place there.
 */
export async function checkOut(folderPath: string, tree: string, names: string[], dir: string): Promise<string> {
  const run = gitIn(folderPath);
  const prefix = await placeIn(run);
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  if (!names.length) return path.join(dir, prefix);
  const gitDir = await run(['rev-parse', '--path-format=absolute', '--git-dir']);
  if (gitDir.status !== 0) throw refusal(gitDir);
  const env = { GIT_DIR: text(gitDir).trim(), GIT_WORK_TREE: dir, GIT_INDEX_FILE: path.join(dir, randomUUID()) };
  const runOut = (args: string[], input?: string) => ownGit(dir, [...SAFE, '-c', 'core.splitIndex=false', ...args], 300_000, { env, input });
  let off: string[] = [];
  const git = async (args: string[], input?: string) => {
    let result = await runOut([...off, ...args], input);
    // A filter that cannot run here (its program gone) is left out, as `treeOf` does, rather than failing the checkout.
    if (result.status !== 0 && !off.length) {
      const { overrides } = await filterOverrides(check => runOut(check));
      if (overrides?.length) {
        off = overrides;
        result = await runOut([...off, ...args], input);
      }
    }
    if (result.status !== 0) throw refusal(result);
  };
  await git(['read-tree', tree]);
  await git(['checkout-index', '-f', '-z', '--stdin'], names.map(name => `${prefix}${name}\0`).join(''));
  return path.join(dir, prefix);
}

/**
 * Every file a turn changed in its folders, however it was changed (its agent's edit tool or a shell command): each
 * folder's tree at the turn's end against its tree at the start, as T3 Code diffs two checkpoints (`git diff` of the
 * two, `GitVcsDriver.ts`, the checkpoint diff), with Git's own status and line counts; each path absolute. `trees`:
 * each changed folder's two trees, kept so that a file's own change in the turn is diffed from them (`sourceOf`, `turn`).
 */
export async function turnFiles(start: Promise<[string, FolderTree | null][]>): Promise<{ files: FileChange[]; trees: TurnTree[] }> {
  const files: FileChange[] = [];
  const trees: TurnTree[] = [];
  for (const [folder, began] of await start) {
    if (!began) continue;
    const from = began.tree;
    const to = (await treeOf(folder))?.tree;
    if (!to || to === from) continue;
    trees.push({ folder, from, to });
    const run = gitIn(folder, { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
    const diff = ['diff', '--relative', '-z', '--no-ext-diff', '--no-textconv', '--no-color'];
    const named = await run([...diff, '--name-status', from, to, '--']);
    const counted = await run([...diff, '--numstat', from, to, '--']);
    if (named.status !== 0 || counted.status !== 0) throw refusal(named.status !== 0 ? named : counted);
    const counts = new Map(numstat(text(counted)).map(row => [row.path, row]));
    for (const row of nameStatus(text(named))) {
      const lines = counts.get(row.path);
      const at = (file: string) => path.join(folder, file);
      files.push({
        path: at(row.code === 'R' && row.originalPath ? row.originalPath : row.path), kind: row.code === 'A' || row.code === 'C' ? 'add' : row.code === 'D' ? 'delete' : 'update',
        ...(row.code === 'R' && row.originalPath ? { to: at(row.path) } : {}),
        ...(typeof lines?.added === 'number' ? { added: lines.added } : {}), ...(typeof lines?.removed === 'number' ? { removed: lines.removed } : {}),
      });
    }
  }
  return { files, trees };
}
// Commit log format, and a commit's URL where the repository is on GitHub.
const LOG_FORMAT = '--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s%x00';
function commitsOf(log: GitResult, githubURL: string | null): GitCommit[] {
  return text(log).split('\0').map(row => row.trim()).filter(Boolean).map(row => {
    const [hash, shortHash, author, date, ...subject] = row.split('\x1f');
    const url = githubURL && /^[a-f0-9]{40,64}$/.test(hash) ? `${githubURL}/commit/${hash}` : null;
    return { hash, shortHash, author, date, subject: subject.join('\x1f'), url };
  });
}

/**
 * What the changes add and remove against HEAD, by one `git diff --numstat HEAD` over the folder (which leaves
 * untracked and binary files out) and, for the untracked files, `untrackedLines`; each change counted gains its own.
 * Null with no commit yet, or where Git gave no count.
 */
async function countLines(run: Run, overrides: string[], root: string, changes: GitChange[]): Promise<GitReadingAdded['lines']> {
  const counted = await run(['diff', '--relative', '--numstat', '-z', '--no-ext-diff', '--no-textconv', 'HEAD', '--', '.'], overrides);
  if (counted.status !== 0) return null;
  const byPath = new Map(changes.map(change => [change.path, change]));
  const lines = { added: 0, removed: 0 };
  for (const row of numstat(text(counted))) {
    if (row.added === null || row.removed === null) continue;
    lines.added += row.added;
    lines.removed += row.removed;
    const change = byPath.get(row.path);
    if (change) Object.assign(change, { added: row.added, removed: row.removed });
  }
  // An untracked folder, listed whole, and a binary file (no count) add nothing.
  const untracked = changes.filter(change => change.code === '??' && !change.path.endsWith('/'));
  const counts = await untrackedLines(run, overrides, root, untracked.map(change => change.path));
  for (const change of untracked) {
    const added = counts.get(change.path);
    if (added === undefined || added === null) continue;
    lines.added += added;
    Object.assign(change, { added, removed: 0 });
  }
  return lines;
}

/**
 * Counts lines in untracked files in batches: up to 256 paths, or 16,000 bytes of paths, in one
 * `git diff --no-index --numstat` of an empty folder against the folder (with literal pathspecs via `SAFE`). Falls
 * back to diffing each file against `/dev/null` for a single path, after a batch failure, or permanently if Git
 * rejects `--no-index` pathspecs (exit 129).
 */
let noIndexPathspecs = true;
async function untrackedLines(run: Run, overrides: string[], root: string, files: string[]): Promise<Map<string, number | null>> {
  const counts = new Map<string, number | null>();
  const batches: string[][] = [];
  let batch: string[] = [];
  let bytes = 0;
  for (const file of files) {
    const cost = 10 + Math.max(file.length, Buffer.byteLength(file)) + 1;
    if (batch.length && (batch.length >= 256 || bytes + cost > 16_000)) { batches.push(batch); batch = []; bytes = 0; }
    batch.push(file);
    bytes += cost;
  }
  if (batch.length) batches.push(batch);
  const diff = ['diff', '--no-index', '--numstat', '-z', '--no-ext-diff', '--no-textconv', '--'];
  const counted = (result: GitResult) => result.status === 0 || result.status === 1;
  let batched = noIndexPathspecs;
  let empty: string | null = null;
  for (const paths of batches) {
    if (batched && paths.length > 1) {
      try { empty ??= await scratchFolder('empty'); } catch { batched = false; }
    }
    if (batched && empty && paths.length > 1) {
      const result = await run([...diff, empty, root, ...paths], overrides);
      if (counted(result)) {
        for (const row of numstat(text(result))) counts.set(path.relative(root, row.path), row.added);
        continue;
      }
      if (result.status === 129 && /Limiting comparison with pathspecs|usage: git diff --no-index/.test(result.stderr)) noIndexPathspecs = false;
      batched = false;
    }
    for (const file of paths) {
      const result = await run([...diff, '/dev/null', file], overrides);
      const row = counted(result) ? numstat(text(result))[0] : undefined;
      if (row) counts.set(file, row.added);
    }
  }
  return counts;
}

/** `git rev-list --left-right --count HEAD...@{upstream}`: the commits HEAD is ahead and behind; null where it gave none. */
function aheadBehind(result: GitResult): { ahead: number; behind: number } | null {
  const match = result.status === 0 ? /^(\d+)\s+(\d+)\s*$/.exec(text(result)) : null;
  return match ? { ahead: Number(match[1]), behind: Number(match[2]) } : null;
}
const AHEAD_BEHIND = ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'];

// The base is the branch origin/HEAD names, else the first of these that exists, as Orca finds it
// (`src/shared/git/refs/git-default-base-ref.ts:3-37`).
const ORIGIN_HEAD = 'refs/remotes/origin/HEAD';
const BASES = ['refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master'];
// A character class matches the ref itself and not the refs under it.
const exactly = (ref: string) => `${ref.slice(0, -1)}[${ref.slice(-1)}]`;
const shortRef = (ref: string) => ref.replace(/^refs\/(?:heads|remotes)\//, '');

/**
 * One `git for-each-ref` over origin/HEAD and the four names: the base, as a full ref; and, given the branch, its
 * upstream's name from the same listing. Null where Git listed nothing.
 */
async function refsOf(run: Run, branch: string | null): Promise<{ base: string | null; upstream: string | null } | null> {
  const mine = branch ? `refs/heads/${branch}` : null;
  const patterns = [...new Set([ORIGIN_HEAD, ...BASES, ...(mine ? [mine] : [])])].map(exactly);
  const listed = await run(['for-each-ref', '--format=%(refname)%00%(symref)%00%(upstream:short)', ...patterns]);
  if (listed.status !== 0) return null;
  const refs = new Map(text(listed).split('\n').filter(Boolean).map(line => {
    const [ref, symref = '', upstream = ''] = line.split('\0');
    return [ref, { symref, upstream }] as const;
  }));
  return {
    base: refs.get(ORIGIN_HEAD)?.symref || BASES.find(ref => refs.has(ref)) || null,
    upstream: (mine && refs.get(mine)?.upstream) || null,
  };
}

/** The base to read against, a full ref: none on the base itself (the branch the base names), or with no base. */
function baseAgainst(refs: { base: string | null } | null, branch: string | null): string | null {
  const base = refs?.base ?? null;
  return base && branch !== base.replace(/^refs\/(?:remotes\/origin|heads)\//, '') ? base : null;
}

/**
 * The full ref of a base branch named by the page: the base found (`baseAgainst`), by the short name the reading gives
 * it, else a local branch `gitBranches` lists, chosen by the user (`refs/heads/<name>` where the branch exists).
 * Null for neither. `show-ref --verify` takes one exact ref's path, never an option or a pattern.
 */
async function baseNamed(run: Run, refs: { base: string | null } | null, branch: string | null, base: string): Promise<string | null> {
  const found = baseAgainst(refs, branch);
  if (found && shortRef(found) === base) return found;
  const local = `refs/heads/${base}`;
  if (!base) return null;
  const read = await run(['show-ref', '--verify', '--quiet', local]);
  if (read.status !== 0 && read.status !== 1) throw refusal(read);
  return read.status === 0 ? local : null;
}
const notABase = (base: string) => failure(`${base} is not a branch of this repository. Choose another base.`, 404);

// Git's codes for a file a merge or rebase left unmerged (git-status's documentation, "Short Format").
export const UNMERGED = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

/** The merge or rebase the folder is in the middle of: a merge first, as Orca tells them apart (`git-conflict-operation.ts:33-38`). */
async function underWay(run: Run, folderPath: string): Promise<'merge' | 'rebase' | null> {
  const read = await run(['rev-parse', '--git-dir']);
  if (read.status !== 0) throw refusal(read);
  const gitDir = path.resolve(folderPath, text(read).replace(/\r?\n$/, ''));
  const there = (name: string) => fs.existsSync(path.join(gitDir, name));
  return there('MERGE_HEAD') ? 'merge' : there('rebase-merge') || there('rebase-apply') ? 'rebase' : null;
}

/**
 * The reads made while Changes is in view (`view`), for the chat's folder alone: upstream ahead/behind, base branch
 * (with its files and commits when Commits is in front), and any in-progress merge or rebase. Each from local refs and
 * files; nothing reaches the network. The base's paths are the folder's own (`--relative`), as the diff against it
 * takes them. With `chosen`, the base is that branch (`baseNamed`), or Automatic if it is gone; `baseChoice` reports
 * the choice still valid.
 */
async function inView(run: Run, folder: GitFolder, overrides: string[], branch: string | null, changes: GitChange[], view: GitView, githubURL: string | null, chosen?: string): Promise<Omit<GitReadingAdded, 'lines'> & { baseChoice: string | null }> {
  // A file in both lists needs each side's own numstat; HEAD's counts remain the folder's total.
  const partial = changes.filter(change => change.staged && change.code[1] !== ' ');
  if (partial.length) {
    for (const [key, range] of [['stagedLines', ['--cached']], ['unstagedLines', []]] as const) {
      for (const change of partial) change[key] = null;
      const counted = await run(['diff', '--relative', '--numstat', '-z', '-M', '--no-ext-diff', '--no-textconv', ...range, '--', ...pathsOf(partial)], overrides);
      if (counted.status !== 0) continue;
      const rows = new Map(numstat(text(counted)).map(row => [row.path, row]));
      for (const change of partial) {
        const row = rows.get(change.path);
        if (row && row.added !== null && row.removed !== null) change[key] = { added: row.added, removed: row.removed };
      }
    }
  }
  const counts = branch ? aheadBehind(await run(AHEAD_BEHIND)) : null;
  const refs = await refsOf(run, branch);
  const upstream = counts ? { name: refs?.upstream || '@{upstream}', ...counts } : null;

  let base: GitReadingAdded['base'] = null;
  const selected = chosen === undefined ? null : await baseNamed(run, refs, branch, chosen);
  const against = selected ?? baseAgainst(refs, branch);
  if (against) {
    const range = `${against}...HEAD`;
    // Fails where the two share no commit, and then no base is shown.
    const counted = await run(['diff', '--relative', '--numstat', '-z', '-M', '--no-ext-diff', '--no-textconv', range, '--', '.'], overrides);
    if (counted.status === 0) {
      const rows = numstat(text(counted));
      const numbers = rows.filter(row => row.added !== null && row.removed !== null);
      base = { ref: shortRef(against), added: numbers.reduce((sum, row) => sum + (row.added ?? 0), 0), removed: numbers.reduce((sum, row) => sum + (row.removed ?? 0), 0) };
      if (view === 'commits') {
        const named = await run(['diff', '--relative', '--name-status', '-z', '-M', range, '--', '.'], overrides);
        const log = await run(['log', LOG_FORMAT, `${against}..HEAD`, '--', '.']);
        const byPath = new Map(rows.map(row => [row.path, row]));
        if (named.status === 0) {
          base.files = nameStatus(text(named)).map(file => ({ ...file, added: byPath.get(file.path)?.added ?? null, removed: byPath.get(file.path)?.removed ?? null }));
        }
        if (log.status === 0) base.commits = commitsOf(log, githubURL);
      }
    }
  }

  const kind = await underWay(run, folder.path).catch(() => null);
  const operation = kind && { kind, conflicts: changes.filter(change => UNMERGED.has(change.code)).length };
  return { upstream, base, operation, baseChoice: selected ? chosen! : null };
}

/** The folder's uncommitted changes, as Review lists them; throws where Git cannot read them. */
export async function uncommitted(folderPath: string): Promise<GitChange[]> {
  const run = gitIn(folderPath);
  const prefix = await placeIn(run);
  const overrides = await filtersOff(run);
  const status = await workingChanges(run, overrides, prefix);
  if (!status.ok) throw failure('Could not read working changes.', 500);
  return status.changes;
}

/**
 * Changes and the last 15 commits for each folder, at most 100 changes listed per folder. Each available repository gains
 * `GitReadingAdded` (`src/contract.ts`): `lines` (`countLines`), null with `count` false; with `view`, for the first
 * folder alone, `upstream`, `base` (with its `files` and `commits` for `commits`) and `operation`; with `base` too,
 * that branch is the base (`inView`). The folders after the first are a project's additional folders, read for their
 * changes.
 */
export async function workspaceGit(folders: GitFolder[], { untracked = 'normal', view, base: chosen, count = true }: { untracked?: string; view?: GitView; base?: string; count?: boolean } = {}) {
  const checkedAt = new Date().toISOString();
  return {
    checkedAt,
    repositories: await Promise.all(folders.map(async (folder, index) => {
      const run = gitIn(folder.path);
      const base = { folderId: folder.id, name: folder.displayName || folder.name, alias: folder.name };
      const prefix = await repository(run);
      if (prefix === null) return { ...base, available: false as const, error: 'No Git repository in this folder.' };
      const filters = await filterOverrides(run);
      if (filters.error !== undefined) return { ...base, available: false as const, error: filters.error };
      const status = await workingChanges(run, filters.overrides, prefix, untracked);
      const branch = await run(['symbolic-ref', '--quiet', '--short', 'HEAD']);
      const log = await run(['log', '-15', LOG_FORMAT, '--', '.']);
      const origin = await run(['config', '--get', 'remote.origin.url']);
      const githubURL = githubRepository(text(origin));
      const commits = log.status !== 0 ? [] : commitsOf(log, githubURL);
      const changes = status.changes;
      const branchName = branch.status === 0 ? text(branch).trim() : null;
      const added: GitReadingAdded = {
        // The brief, which reads no count, asks for none (`count: false`, `readWorkspace`).
        lines: count ? await countLines(run, filters.overrides, path.resolve(folder.path), changes) : null,
        ...(view && index === 0 ? await inView(run, folder, filters.overrides, branchName, changes, view, githubURL, chosen) : {}),
      };
      return {
        ...base,
        available: true as const,
        branch: branchName ?? 'Detached HEAD',
        githubURL,
        // Whether the folder has the `origin` remote that Push sets an upstream on and pull requests target.
        origin: origin.status === 0,
        changes: changes.slice(0, 100),
        totalChanges: changes.length,
        changesClipped: changes.length > 100,
        stagedPaths: changes.filter(change => change.staged).flatMap(change => [change.path, change.originalPath].filter((item): item is string => Boolean(item))),
        commits,
        error: status.ok ? null : 'Could not read working changes.',
        ...added,
      };
    })),
  };
}

/** The short hash of the folder's HEAD, or null when it has none. */
export async function gitHead(folder: GitFolder): Promise<string | null> {
  const head = await gitIn(folder.path)(['rev-parse', '--short', 'HEAD']);
  return head.status === 0 ? text(head).trim() || null : null;
}

/**
 * The folder's local branches, the current branch (null on a detached HEAD), and `dirty` (whether the folder has
 * uncommitted changes, including untracked files, via `git status --porcelain`), so "with local edits" is offered only
 * when there are changes to carry.
 */
export async function gitBranches(folder: GitFolder): Promise<{ current: string | null; branches: string[]; dirty: boolean }> {
  const run = gitIn(folder.path);
  await placeIn(run);
  const current = await run(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const listed = await run(['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
  if (listed.status !== 0) throw failure('Could not read the branches.', 500);
  const status = await run(['status', '--porcelain=v1', '--untracked-files=normal', '-z']);
  return { current: current.status === 0 ? text(current).trim() || null : null, branches: text(listed).split('\n').filter(Boolean), dirty: status.status === 0 && status.stdout.length > 0 };
}

// A changed file named as an image is shown as pictures, before and after, as Files picks its image viewer by the name
// (`public/final-files/pane.js`, `IMAGE`); each side is the image its bytes are, whatever the name says, as Files shows
// one (`server/explorer.ts`, `readRaw`), and is said unreadable only where its bytes are no image.
const IMAGE_NAMES = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif']);
export const IMAGE_PREVIEW_BYTES = 4 * 1024 * 1024;

type ReviewPatchOptions = { source: GitPatchSource; ref?: string; binary?: boolean; path?: string; ignoreWhitespace?: boolean; words?: boolean };
const reviewPatchArgs = (options: ReviewPatchOptions): string[] => [
  ...(options.binary ? ['--binary'] : []), ...(options.ignoreWhitespace ? ['--ignore-all-space'] : []),
  ...(options.words ? ['--word-diff=porcelain'] : []),
];
export async function gitReviewDisplay(folder: GitFolder, query: import('./contract.ts').ReviewDisplayQuery): Promise<import('./contract.ts').ReviewDisplay> {
  const patch = await gitPatch(folder, { ...query, words: false });
  if (!query.words) return patch;
  const words = await gitPatch(folder, { ...query, words: true });
  return { ...patch, words: words.diff, wordsTruncated: words.truncated };
}
async function reviewIdent(folder: string, file: string, contents: string): Promise<string> {
  if (!contents.includes('$Id:')) return contents;
  const attribute = await gitIn(folder)(['check-attr', '-z', 'ident', '--', file]);
  if (attribute.status !== 0) throw refusal(attribute);
  // Git's ident_to_git, also used by T3's working-tree diff reader. Review disables external filters.
  return text(attribute).split('\0')[2] === 'set' ? contents.replace(/\$Id:[^$\n]*\$/g, () => '$Id$') : contents;
}
export async function gitApplyCommand(folder: GitFolder, query: { source: GitPatchSource; ref?: string }): Promise<{ command: string }> {
  const patch = await gitPatch(folder, { ...query, binary: true });
  if (patch.truncated) throw failure('This patch is too large to copy completely. Narrow the changes before copying.', 409);
  if (!patch.diff) throw failure('There are no changes to copy.', 409);
  const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
  return { command: `printf '%s' ${quote(patch.diff)} | git apply` };
}
export async function gitReviewPdf(folder: GitFolder, query: import('./contract.ts').ReviewPdfQuery): Promise<Buffer | null> {
  checkPath(query.path);
  if (query.oldPath) checkPath(query.oldPath);
  if (query.side !== 'old' && query.side !== 'new') throw failure('Choose the before or after side.', 400);
  // A PDF of a change shows as a file opens, up to the 1,024 MB limit (`server/explorer.ts`, `confirmAbove`).
  const limit = confirmAbove();
  const run = gitIn(folder.path, { maxBuffer: limit + 1 });
  await placeIn(run);
  const source = await sourceOf(run, query.source, query.ref);
  const side = source[query.side];
  const file = query.side === 'old' ? query.oldPath || query.path : query.path;
  let data: Buffer;
  if (side === 'files') {
    const { readRaw } = await import('../server/explorer.ts');
    try { data = (await readRaw(folder, file)).data; }
    catch (error) { if ((error as { status?: number }).status === 404) return null; throw error; }
  } else {
    const found = await run(['rev-parse', '--verify', '--quiet', `${side === 'index' ? '' : side}:./${file}`]);
    if (found.status === 1) return null;
    if (found.status !== 0) throw refusal(found);
    const blob = text(found).trim();
    // Check the blob size before reading so oversized blobs fail fast with their actual size.
    const sized = await run(['cat-file', '-s', blob]);
    if (sized.status !== 0) throw refusal(sized);
    const size = Number(text(sized).trim());
    if (size > limit) throw failure(veryLarge(size), 413);
    const read = await run(['cat-file', 'blob', blob]);
    if (read.status !== 0) throw refusal(read);
    data = read.stdout;
  }
  if (data.length > limit) throw failure(veryLarge(data.length), 413);
  if (data.subarray(0, 5).toString('latin1') !== '%PDF-') throw failure('This side is not a PDF.', 415);
  return data;
}
export async function gitReviewCommit(folder: GitFolder, input: import('./contract.ts').ReviewCommitOptions & { amend?: boolean }, force: boolean): Promise<import('./contract.ts').ReviewCommitResult> {
  const amend = input.amend === true;
  // Amend: an empty message keeps the last commit's message (`--no-edit`).
  if (typeof input.message !== 'string' || (!amend && !input.message.trim())) throw failure('Write a commit message.', 400);
  for (const key of ['includeUnstaged', 'push', 'amend'] as const) if (input[key] !== undefined && typeof input[key] !== 'boolean') throw failure(`${key} is on or off.`, 400);
  if (input.branch !== undefined && (typeof input.branch !== 'string' || !input.branch.trim())) throw failure('Name the new branch.', 400);
  if (input.branch) await gitBranch(folder, input.branch, true);
  if (input.includeUnstaged) {
    const run = gitIn(folder.path);
    const prefix = await placeIn(run);
    const overrides = await filtersOff(run);
    const status = await workingChanges(run, overrides, prefix, 'all');
    if (!status.ok) throw failure('Could not read working changes.', 409);
    const paths = pathsOf(status.changes.filter(file => file.code[1] !== ' ' && shown(file.path) && (!file.originalPath || shown(file.originalPath))));
    if (paths.length) await must(ownGit(folder.path, ['add', '-A', '--', ...paths]));
  }
  if (amend) await gitAmend(folder, input.message);
  else await gitCommit(folder, input.message);
  if (input.push) {
    try { await gitReviewRemote(folder, 'push', force); }
    catch (error) { return { committed: true, pushed: false, pushError: (error as Error).message }; }
  }
  return { committed: true, pushed: input.push === true };
}
export async function gitReviewRemote(folder: GitFolder, action: 'push' | 'sync', force: boolean): Promise<void> {
  if (!force) return action === 'sync' ? gitSync(folder) : gitPush(folder);
  if (action === 'sync') {
    await gitPull(folder);
    const counted = await gitIn(folder.path)(AHEAD_BEHIND);
    const counts = aheadBehind(counted);
    if (!counts) throw refusal(counted);
    if (!counts.ahead) return;
  }
  const upstream = await ownGit(folder.path, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  if (upstream.failed) throw refusal(upstream);
  await must(ownGit(folder.path, ['push', '--force-with-lease', ...(upstream.status === 0 ? [] : ['--set-upstream', 'origin', 'HEAD'])], 3 * 60_000));
}
export async function gitInit(folder: GitFolder): Promise<void> {
  await must(ownGit(folder.path, ['init']));
}
type ImageSide = { src: string; bytes: number } | { bytes: number; tooLarge: true } | { bytes: number; unreadable: true };
function imageSide(bytes: Buffer | null): ImageSide | null {
  if (!bytes) return null;
  if (bytes.length > IMAGE_PREVIEW_BYTES) return { bytes: bytes.length, tooLarge: true };
  const type = imageType(bytes);
  return type ? { src: `data:${type};base64,${bytes.toString('base64')}`, bytes: bytes.length } : { bytes: bytes.length, unreadable: true };
}

async function imagePreview(folder: GitFolder, file: GitChange, hasHead: boolean) {
  if (!IMAGE_NAMES.has(path.extname(file.path).slice(1).toLowerCase())) return null;
  let before: ImageSide | null = null;
  if (hasHead && file.code !== '??' && !file.code.includes('A')) {
    // `./`: the path is the folder's own (gitrevisions, "<rev>:<path>").
    const read = await gitIn(folder.path, { timeout: 10000, maxBuffer: IMAGE_PREVIEW_BYTES + 1 })(['cat-file', 'blob', `HEAD:./${file.originalPath || file.path}`]);
    if (read.overflow) before = { bytes: IMAGE_PREVIEW_BYTES + 1, tooLarge: true };
    else if (read.status === 0) before = imageSide(read.stdout);
  }
  let after: ImageSide | null = null;
  const target = path.resolve(folder.path, file.path);
  const relative = path.relative(path.resolve(folder.path), target);
  if (!file.code.includes('D') && relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
    try {
      const stat = fs.lstatSync(target);
      if (stat.isFile()) after = stat.size > IMAGE_PREVIEW_BYTES ? { bytes: stat.size, tooLarge: true } : imageSide(fs.readFileSync(target));
    } catch {
      after = null;
    }
  }
  return before || after ? { before, after } : null;
}

// A folder Git lists as untracked ends with a slash; the refusals read its name without it.
const checkPath = (value: string) => checkRelative(value.replace(/\/$/, ''));

// One currently changed file's diff: against HEAD, or the staged or unstaged half of it. Only a path Git reports as
// changed is accepted, and both it and any rename source must pass the file panel's path restrictions.
async function diffOf(folder: GitFolder, filePath: string, against: 'head' | 'staged' | 'unstaged', limit: number) {
  checkPath(filePath);
  const run = gitIn(folder.path, { timeout: 10000, maxBuffer: 8 * 1024 * 1024 });
  const prefix = await placeIn(run);
  const off = await filtersOff(run);
  const file = (await workingChanges(run, off, prefix)).changes.find(entry => entry.path === filePath)
    || (await workingChanges(run, off, prefix, 'all')).changes.find(entry => entry.path === filePath);
  if (!file) throw failure('This file has no current changes. Refresh Git activity.', 404);
  if (file.originalPath) checkPath(file.originalPath);
  const base = { folderId: folder.id, path: file.path, code: file.code, ...(file.originalPath ? { originalPath: file.originalPath } : {}) };
  if (file.path.endsWith('/')) return { ...base, diff: '', directory: true, truncated: false };
  const options = PATCH;
  const overrides = [...off, ...PATCH_CONFIG];
  const head = await run(['rev-parse', '--verify', '--quiet', 'HEAD']);
  const hasHead = head.status === 0;
  // A file Git does not track is diffed as files, by the folder's own path.
  const againstNothing = ['diff', '--no-index', ...options, '--', '/dev/null', file.path];
  const paths = ['--', ...(file.originalPath ? [file.originalPath] : []), file.path];
  let result: GitResult;
  if (against === 'staged') {
    // Before the first commit, Git compares the index with an empty tree.
    result = await run(['diff', '--cached', '--relative', ...options, ...paths], overrides);
  } else if (file.code === '??') {
    result = await run(againstNothing, overrides);
  } else if (against === 'unstaged') {
    result = await run(['diff', '--relative', ...options, ...paths], overrides);
  } else {
    // Before the first commit the base is empty; a deleted file then has nothing to show.
    if (!hasHead && file.code.includes('D')) return { ...base, diff: '', truncated: false };
    result = await run(hasHead ? ['diff', 'HEAD', '--relative', ...options, ...paths] : againstNothing, overrides);
  }
  // --no-index exits 1 when the files differ; an overflow keeps what was read so far.
  if ((result.failed && !result.overflow) || (!result.overflow && ![0, 1].includes(result.status ?? -1))) throw failure('Could not read this file’s changes.', 500);
  const diff = text(result);
  const images = /^Binary files /m.test(diff) ? await imagePreview(folder, file, hasHead) : null;
  return { ...base, diff: diff.slice(0, limit), truncated: result.overflow || diff.length > limit, ...(images ? { images } : {}) };
}

/** One changed file's unstaged changes (the working tree against the index), or with `staged` its staged ones (the
 *  index against HEAD). An untracked file is all unstaged. */
export function gitDiff(folder: GitFolder, filePath: string, { staged = false, limit = 400 * 1024 } = {}) {
  return diffOf(folder, filePath, staged ? 'staged' : 'unstaged', limit);
}

/**
 * One file the branch changed since its base, `git diff {base}...HEAD` for it, in `diffOf`'s shape; only a path that
 * `base`'s `files` lists is taken, and only the detected base (`base.ref`) or a chosen local branch (`baseNamed`),
 * subject to the file panel's path restrictions.
 */
export async function gitDiffBase(folder: GitFolder, filePath: string, base: string): Promise<Awaited<ReturnType<typeof diffOf>>> {
  checkPath(filePath);
  const limit = 400 * 1024;
  const run = gitIn(folder.path, { timeout: 10000, maxBuffer: 8 * 1024 * 1024 });
  await placeIn(run);
  const overrides = await filtersOff(run);
  const branch = await run(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  // Only the base the reading names, or a branch of the repository's, reaches Git as a revision.
  const against = await baseNamed(run, await refsOf(run, null), branch.status === 0 ? text(branch).trim() : null, base);
  if (!against) throw failure('The branch’s base has changed. Refresh Git activity.', 409);
  const range = `${against}...HEAD`;
  const named = await run(['diff', '--relative', '--name-status', '-z', '-M', range, '--', '.'], overrides);
  const file = named.status === 0 ? nameStatus(text(named)).find(entry => entry.path === filePath) : undefined;
  if (!file) throw failure('This file has no changes since the base. Refresh Git activity.', 404);
  if (file.originalPath) checkPath(file.originalPath);
  const result = await run(['diff', '--relative', '--no-color', '--no-ext-diff', '--no-textconv', '-M', range,
    '--', ...(file.originalPath ? [file.originalPath] : []), file.path], overrides);
  if ((result.failed && !result.overflow) || (!result.overflow && result.status !== 0)) throw failure('Could not read this file’s changes.', 500);
  const diff = text(result);
  return {
    folderId: folder.id, path: file.path, code: file.code, ...(file.originalPath ? { originalPath: file.originalPath } : {}),
    diff: diff.slice(0, limit), truncated: result.overflow || diff.length > limit,
  };
}

// ---- Full-source patches --------------------------------------------------------------------------------------------

// As T3 Code reads a review's patch (`apps/server/src/vcs/GitVcsDriverCore.ts`, `REVIEW_DIFF_ARGS`): `a/` and `b/`
// whatever the repository's `diff.noprefix`, so that a hunk taken from it applies again, and blank context lines kept.
const PATCH_CONFIG = ['-c', 'diff.suppressBlankEmpty=false'];
const PATCH = ['--no-color', '--no-ext-diff', '--no-textconv', '-M', '--src-prefix=a/', '--dst-prefix=b/'];
// Path-restriction predicate: excluded files are omitted from whole patches, just as `git grep` omits them from searches.
const shown = (file: string) => {
  try { checkPath(file); return true; } catch { return false; }
};

/**
 * A commit by its whole id, and its first parent, else an empty tree, as T3 resolves a selected commit
 * (`GitVcsDriverCore.ts`, `resolveReviewCommit`): the commit's own object names its parent, so that a shallow clone's
 * edge is not taken for a first commit, and a parent the clone does not hold is refused.
 */
async function commitOf(run: Run, ref: string | undefined): Promise<{ sha: string; parent: string }> {
  if (typeof ref !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(ref)) throw failure('Choose a commit by its whole id.', 400);
  if ((await run(['cat-file', '-e', `${ref}^{commit}`])).status !== 0) throw failure('This commit is not in the repository. Refresh Git activity.', 404);
  const object = await run(['cat-file', 'commit', ref]);
  if (object.status !== 0) throw failure('Could not read this commit.', 500);
  const second = text(object).split('\n', 2)[1] ?? '';
  if (!second.startsWith('parent ')) {
    const empty = await run(['hash-object', '-t', 'tree', '/dev/null']);
    if (empty.status !== 0) throw failure('Could not read this commit.', 500);
    return { sha: ref.toLowerCase(), parent: text(empty).trim() };
  }
  const parent = second.slice('parent '.length);
  if ((await run(['cat-file', '-e', `${parent}^{commit}`])).status !== 0) throw failure('This commit’s parent is not in this clone.', 409);
  return { sha: ref.toLowerCase(), parent };
}

/**
 * What a source compares: `range`, as `git diff` takes it (empty for working files against the index); `old` and `new`,
 * its two sides as a revision, `index` (stage 0), or `files` (the folder's own files).
 */
type Side = string | 'index' | 'files';
interface Source { range: string[]; old: Side; new: Side }
async function sourceOf(run: Run, source: GitPatchSource, ref: string | undefined): Promise<Source> {
  switch (source) {
    case 'unstaged': return { range: [], old: 'index', new: 'files' };
    // Before the first commit, Git compares the index with an empty tree, and HEAD holds no file (`sideOf`).
    case 'staged': return { range: ['--cached'], old: 'HEAD', new: 'index' };
    case 'base': {
      // `ref`: the detected base by its short name, or a chosen branch; omitted uses the detected base.
      const branch = await run(['symbolic-ref', '--quiet', '--short', 'HEAD']);
      const name = branch.status === 0 ? text(branch).trim() : null;
      const refs = await refsOf(run, null);
      const against = ref ? await baseNamed(run, refs, name, ref) : baseAgainst(refs, name);
      if (!against) throw ref ? notABase(ref) : failure('This branch has no base to compare with. Refresh Git activity.', 404);
      // `git diff A...B` is `git diff $(git merge-base A B) B` (git-diff, "Description").
      const parted = await run(['merge-base', against, 'HEAD']);
      const at = text(parted).trim();
      if (parted.status !== 0 || !at) throw failure(`This branch shares no commit with ${shortRef(against)}.`, 409);
      return { range: [at, 'HEAD'], old: at, new: 'HEAD' };
    }
    case 'commit': {
      const { sha, parent } = await commitOf(run, ref);
      return { range: [parent, sha], old: parent, new: sha };
    }
    case 'turn': {
      // A turn's own change, `ref` its folder's tree at the start and at the end (`turnFiles`), as T3 Code diffs a turn's
      // two checkpoints (`GitVcsDriver.ts`, `diffCheckpoints`: `git diff <from> <to>`).
      const [, from, to] = /^([0-9a-f]{40,64})\.\.([0-9a-f]{40,64})$/.exec(ref || '') ?? [];
      if (!from || !to) throw failure('Choose a turn.', 400);
      for (const tree of [from, to]) if ((await run(['cat-file', '-e', `${tree}^{tree}`])).status !== 0) throw failure('This turn’s files are no longer in the repository.', 404);
      return { range: [from, to], old: from, new: to };
    }
    default: throw failure('A source is unstaged, staged, base, commit or turn.', 400);
  }
}

/**
 * Every file of one source in one unified diff, as T3's `ReviewDiffPreviewSource` gives it (`diff`, `truncated`;
 * `getReviewDiffPreview`): the files against the index, the index against HEAD, the branch since it left its base or
 * a chosen base, or one commit against its first parent (`commitOf`).
 * `unstaged` adds each untracked file against `/dev/null` until the patch exceeds the size limit. Only paths allowed by
 * the file panel's path restrictions are diffed (both paths for a rename); output is capped at the same limit as
 * `gitDiff`, with `truncated` set when clipped.
 */
export async function gitPatch(folder: GitFolder, options: ReviewPatchOptions): Promise<GitPatch> {
  const { source, ref, path: onlyPath } = options;
  if (onlyPath) checkPath(onlyPath);
  const limit = 400 * 1024;
  const run = gitIn(folder.path, { timeout: 10000, maxBuffer: 8 * 1024 * 1024 });
  const prefix = await placeIn(run);
  const overrides = await filtersOff(run);
  const { range } = await sourceOf(run, source, ref);
  const named = await run(['diff', '--relative', '--name-status', '-z', '-M', ...range, '--', '.'], overrides);
  if (named.status !== 0) throw failure('Could not read these changes.', 500);
  const paths = [...new Set(nameStatus(text(named))
    .filter(file => !onlyPath || file.path === onlyPath)
    .filter(file => shown(file.path) && (!file.originalPath || shown(file.originalPath)))
    .flatMap(file => (file.originalPath ? [file.originalPath, file.path] : [file.path])))];
  let diff = '';
  let overflow = false;
  // With no path, `git diff` would diff every file, including restricted paths.
  if (paths.length) {
    const result = await run(['diff', '--relative', ...PATCH, ...reviewPatchArgs(options), ...range, '--', ...paths], [...overrides, ...PATCH_CONFIG]);
    if ((result.failed && !result.overflow) || (!result.overflow && result.status !== 0)) throw failure('Could not read these changes.', 500);
    diff = text(result);
    overflow = result.overflow;
  }
  if (source === 'unstaged') {
    const status = await workingChanges(run, overrides, prefix, 'all');
    if (!status.ok) throw failure('Could not read working changes.', 500);
    for (const file of status.changes) {
      if (overflow || diff.length > limit) break;
      if (file.code !== '??' || !shown(file.path) || (onlyPath && file.path !== onlyPath)) continue;
      // --no-index exits 1 when the files differ.
      const result = await run(['diff', '--no-index', ...PATCH, ...reviewPatchArgs(options), '--', '/dev/null', file.path], [...overrides, ...PATCH_CONFIG]);
      if ((result.failed && !result.overflow) || (!result.overflow && ![0, 1].includes(result.status ?? -1))) throw failure('Could not read these changes.', 500);
      diff += text(result);
      overflow = result.overflow;
    }
  }
  return { diff: diff.slice(0, limit), truncated: overflow || diff.length > limit };
}

// T3's limit for a file read whole, and its refusal of a binary one (`GitVcsDriverCore.ts`,
// `REVIEW_DIFF_FILE_MAX_OUTPUT_BYTES`, `readReviewFileAtRevision`).
const WHOLE_LIMIT = 1024 * 1024;
function wholeText(file: string, bytes: Buffer): string {
  if (bytes.length > WHOLE_LIMIT) throw failure(`${file} is over 1 MB, too large to show whole.`, 409);
  if (bytes.includes(0)) throw failure(`${file} is a binary file, so its lines are not shown.`, 409);
  return bytes.toString('utf8');
}

/**
 * The file in the folder itself, as T3 reads a working-tree side (`readWorkingTreeReviewFile`): by its real path,
 * which must lie in the folder's, and no larger than 1 MB. A symbolic link gives the path it names, which is what Git
 * keeps and diffs for one. Null where there is no file: it is deleted.
 */
async function workingFile(folderPath: string, file: string): Promise<string | null> {
  const gone = (error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return null;
    throw error;
  };
  const root = await fs.promises.realpath(folderPath);
  const target = path.join(root, file);
  const parent = await fs.promises.realpath(path.dirname(target)).catch(gone);
  if (parent === null) return null;
  const inside = path.relative(root, parent);
  if (inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) throw failure(`${file} lies outside this folder.`, 400);
  const at = path.join(parent, path.basename(target));
  const stat = await fs.promises.lstat(at).catch(gone);
  if (stat === null) return null;
  if (stat.isSymbolicLink()) return fs.promises.readlink(at);
  if (!stat.isFile()) throw failure(`${file} is not a file.`, 409);
  if (stat.size > WHOLE_LIMIT) throw failure(`${file} is over 1 MB, too large to show whole.`, 409);
  return reviewIdent(folderPath, file, wholeText(file, await fs.promises.readFile(at)));
}

/** One side of a file whole (`sourceOf`), null where that side holds no such file (a new or a deleted one). */
async function sideOf(run: Run, folderPath: string, side: Side, file: string): Promise<string | null> {
  if (side === 'files') return workingFile(folderPath, file);
  // `./`: the path is the folder's own (gitrevisions, "<rev>:<path>"); `:./<path>`, the index's (stage 0).
  const found = await run(['rev-parse', '--verify', '--quiet', `${side === 'index' ? '' : side}:./${file}`]);
  // With --quiet, Git exits 1 where the side has no such path, before the first commit's HEAD among them.
  if (found.status === 1) return null;
  if (found.status !== 0) throw failure(`Could not read ${file}.`, 500);
  const blob = await run(['cat-file', 'blob', text(found).trim()]);
  if (blob.overflow) throw failure(`${file} is over 1 MB, too large to show whole.`, 409);
  if (blob.status !== 0) throw failure(`Could not read ${file}.`, 500);
  return wholeText(file, blob.stdout);
}

/**
 * A changed file's two sides whole, so that the page can show any unchanged line around a hunk, or the whole file,
 * as T3's `getReviewDiffFileContents` gives them (`oldContents`, `newContents`): for the source's two sides
 * (`sourceOf`), `oldPath` (a rename's original, else `path`) in the old and `path` in the new; a side with no such file
 * is empty, and a file in neither is refused. Each path must pass the file panel's path restrictions.
 */
export async function gitContents(folder: GitFolder, { path: file, oldPath, source, ref }: { path: string; oldPath?: string; source: GitPatchSource; ref?: string }): Promise<GitContents> {
  if (typeof file !== 'string') throw failure('Choose a changed file.', 400);
  checkPath(file);
  if (oldPath !== undefined) checkPath(oldPath);
  const run = gitIn(folder.path, { timeout: 10000, maxBuffer: WHOLE_LIMIT + 1 });
  await placeIn(run);
  const sides = await sourceOf(run, source, ref);
  const oldContents = await sideOf(run, folder.path, sides.old, oldPath || file);
  const newContents = await sideOf(run, folder.path, sides.new, file);
  if (oldContents === null && newContents === null) throw failure(`${file} is in neither side of these changes. Refresh Git activity.`, 404);
  return { oldContents: oldContents ?? '', newContents: newContents ?? '' };
}

// ---- User Git writes ------------------------------------------------------------------------------------------------

// Only paths Git reports as changed now are staged, unstaged or reverted, and a rename takes both its paths.
/** Remote branches are authoritative, including bases not fetched locally. */
export async function prBases(folder: GitFolder): Promise<{ current: string | null; branches: string[] }> {
  const current = await gitIn(folder.path)(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const branches = await ownGh(folder.path, ['api', 'repos/{owner}/{repo}/branches', '--paginate', '--jq', '.[].name']);
  if (branches.status !== 0) throw refusal(branches);
  return { current: current.status === 0 ? text(current).trim() : null, branches: text(branches).split('\n').filter(Boolean) };
}

/** Explicitly requested in Create PR; use the same protected paths and user Git as Changes. */
export async function preparePr(folder: GitFolder, message: string): Promise<void> {
  if (typeof message !== 'string' || !message.trim()) throw failure('Write a commit message.', 400);
  const run = gitIn(folder.path);
  const prefix = await placeIn(run);
  const overrides = await filtersOff(run);
  const status = await workingChanges(run, overrides, prefix, 'all');
  if (!status.ok) throw failure('Could not read working changes.', 500);
  const changes = status.changes;
  // Validate every path before staging; a protected change must not be silently committed.
  for (const change of changes) { checkPath(change.path); if (change.originalPath) checkPath(change.originalPath); }
  if (changes.length) {
    await must(ownGit(folder.path, ['add', '-A', '--', ...pathsOf(changes)]));
    await gitCommit(folder, message);
  }
  await gitPush(folder);
}
async function targets(folder: GitFolder, paths: unknown): Promise<GitChange[]> {
  if (!Array.isArray(paths) || !paths.length || paths.some(item => typeof item !== 'string' || !item)) throw failure('Choose the changed files.', 400);
  const changes = await uncommitted(folder.path);
  return (paths as string[]).map(item => {
    checkPath(item);
    const change = changes.find(entry => entry.path === item || entry.originalPath === item);
    if (!change) throw failure(`${item} has no current changes. Refresh Git activity.`, 409);
    if (change.originalPath) checkPath(change.originalPath);
    return change;
  });
}
const pathsOf = (changes: GitChange[]) => [...new Set(changes.flatMap(change => [change.path, change.originalPath].filter((item): item is string => Boolean(item))))];
const hasHead = async (folder: GitFolder) => (await gitIn(folder.path)(['rev-parse', '--verify', '--quiet', 'HEAD'])).status === 0;
async function must(result: Promise<GitResult>): Promise<void> {
  const done = await result;
  if (done.status !== 0) throw refusal(done);
}

/** Stages the files, as `git add -A` does for each (Codeshi's `stageChanges`). */
export async function gitStage(folder: GitFolder, paths: string[]): Promise<void> {
  await must(ownGit(folder.path, ['add', '-A', '--', ...pathsOf(await targets(folder, paths))]));
}

/** Unstages the files; before the first commit, takes them out of the index (Codeshi's `unstageChanges`). */
export async function gitUnstage(folder: GitFolder, paths: string[]): Promise<void> {
  const chosen = pathsOf(await targets(folder, paths));
  await must(ownGit(folder.path, await hasHead(folder) ? ['restore', '--staged', '--', ...chosen] : ['rm', '-r', '--cached', '--quiet', '--ignore-unmatch', '--', ...chosen]));
}

/**
 * Discards the files' uncommitted changes, staged and unstaged: each goes back to HEAD, and one HEAD does not have,
 * untracked or newly added, is removed. The page asks for confirmation first.
 */
export async function gitRevert(folder: GitFolder, paths: string[]): Promise<void> {
  const chosen = await targets(folder, paths);
  const tracked = pathsOf(chosen.filter(change => change.code !== '??'));
  const untracked = chosen.filter(change => change.code === '??').map(change => change.path);
  if (tracked.length) {
    await must(ownGit(folder.path, await hasHead(folder)
      ? ['restore', '--source=HEAD', '--staged', '--worktree', '--', ...tracked]
      // Before the first commit every tracked file is new.
      : ['rm', '-r', '-f', '--quiet', '--', ...tracked]));
  }
  if (untracked.length) await must(ownGit(folder.path, ['clean', '-f', '-d', '--quiet', '--', ...untracked]));
}

// Git's own way of applying one hunk: `git apply` with `--cached` to stage, `--cached --reverse` to unstage, and
// `--reverse` to discard from the working tree (git-apply documentation, "--cached", "-R, --reverse").
const HUNK: Record<HunkInput['action'], string[]> = { stage: ['--cached'], unstage: ['--cached', '--reverse'], revert: ['--reverse'] };

/**
 * Stages, unstages, or reverts one hunk of a changed file with the user's own Git, passing the patch on `git apply`'s
 * stdin. `path` must be a file Git reports as changed now (passing path restrictions, as `diffOf` requires); the patch
 * must name that file alone (and any rename's original), verified via `git apply --numstat` (forward and `--reverse`).
 * `git apply` is all-or-nothing: where the hunk no longer applies, it changes nothing and its words are the refusal.
 * Git reads a patch's paths from the repository's top, and run in a folder below it silently skips every path outside
 * that folder; `--directory` gives the folder's own paths their place (`repository`).
 */
export async function gitHunk(folder: GitFolder, { path: file, patch, action }: HunkInput): Promise<void> {
  if (!Object.hasOwn(HUNK, action)) throw failure('Stage, unstage or revert a hunk.', 400);
  if (typeof file !== 'string' || typeof patch !== 'string' || !patch.trim()) throw failure('Send the hunk and its file.', 400);
  checkPath(file);
  const run = gitIn(folder.path);
  const prefix = await placeIn(run);
  const overrides = await filtersOff(run);
  const change = (await workingChanges(run, overrides, prefix)).changes.find(entry => entry.path === file)
    || (await workingChanges(run, overrides, prefix, 'all')).changes.find(entry => entry.path === file);
  if (!change) throw failure(`${file} has no current changes. Refresh Git activity.`, 409);
  if (change.originalPath) checkPath(change.originalPath);
  // Git ends a patch with a newline, which a hunk cut from one by its lines may have lost; `git apply` refuses one without.
  const input = patch.endsWith('\n') ? patch : `${patch}\n`;
  const directory = prefix ? [`--directory=${prefix}`] : [];
  const own = new Set([change.path, change.originalPath].filter((item): item is string => Boolean(item)).map(item => prefix + item));
  for (const reverse of [[], ['--reverse']]) {
    const read = await exec(gitExecutable(), folder.path, [...SAFE, 'apply', ...reverse, ...directory, '--numstat', '-z', '-'], { ...process.env, ...ISOLATED }, { input });
    if (read.status !== 0) throw refusal(read);
    const named = numstat(text(read));
    if (!named.length || named.some(row => !own.has(row.path))) throw failure(`This hunk is not of ${file} alone.`, 400);
  }
  await must(ownGit(folder.path, ['apply', '--whitespace=nowarn', ...HUNK[action], ...directory, '-'], 30_000, { input }));
}

/** Commits what is staged, with the user's identity, signing and commit hooks. */
export async function gitCommit(folder: GitFolder, message: string): Promise<void> {
  if (typeof message !== 'string') throw failure('Write a commit message.', 400);
  await must(ownGit(folder.path, ['commit', '--quiet', '-m', message], 5 * 60_000));
}

/** Amend: `git commit --amend` with the user's identity, signing and hooks, using the message given or keeping the last commit's (`--no-edit`). */
export async function gitAmend(folder: GitFolder, message: string): Promise<void> {
  const words = typeof message === 'string' ? message.trim() : '';
  await must(ownGit(folder.path, ['commit', '--quiet', '--amend', ...(words ? ['-m', message] : ['--no-edit'])], 5 * 60_000));
}

/** Fetch: `git fetch --prune` with the user's Git; refused in Git's words. */
export async function gitFetch(folder: GitFolder): Promise<void> {
  await must(ownGit(folder.path, ['fetch', '--prune'], 3 * 60_000));
}

/** Continue a merge or a rebase stopped on conflicts once they are resolved and staged (`git merge --continue`, `git rebase --continue`), without opening an editor (`GIT_EDITOR=true`, `ownGit`). */
export async function gitContinue(folder: GitFolder, kind: 'merge' | 'rebase'): Promise<void> {
  if (kind !== 'merge' && kind !== 'rebase') throw failure('Continue a merge or a rebase.', 400);
  const done = await ownGit(folder.path, [kind, '--continue'], 5 * 60_000);
  // A merge's or a rebase's words come on stdout as often as on stderr.
  if (done.status !== 0) throw refusal({ ...done, stderr: [done.stderr.trim(), text(done).trim()].filter(Boolean).join('\n') });
}

/**
 * Pushes the branch to its upstream, as `git push` in a terminal does; on a branch with no upstream, pushes to `origin`
 * with `--set-upstream origin HEAD`.
 */
export async function gitPush(folder: GitFolder): Promise<void> {
  // Git exits 128 where the branch has no upstream; a Git that did not run or finish is not taken for that.
  const upstream = await ownGit(folder.path, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  if (upstream.failed) throw refusal(upstream);
  await must(ownGit(folder.path, upstream.status === 0 ? ['push'] : ['push', '--set-upstream', 'origin', 'HEAD'], 3 * 60_000));
}

/** `git pull`, using the user's Git configuration (merge or rebase), with `ownGit`; refused in Git's words. */
export async function gitPull(folder: GitFolder): Promise<void> {
  const pulled = await ownGit(folder.path, ['pull'], 3 * 60_000);
  // `git pull` writes the fetch to stderr and the merge's or the rebase's words, a conflict among them, to stdout.
  if (pulled.status !== 0) throw refusal({ ...pulled, stderr: [pulled.stderr.trim(), text(pulled).trim()].filter(Boolean).join('\n') });
}

/**
 * `git pull`, then `git push` only if the branch is still ahead of its upstream; never a forced push.
 */
export async function gitSync(folder: GitFolder): Promise<void> {
  await gitPull(folder);
  const counted = await gitIn(folder.path)(AHEAD_BEHIND);
  const counts = aheadBehind(counted);
  if (!counts) throw refusal(counted);
  if (counts.ahead > 0) await must(ownGit(folder.path, ['push'], 3 * 60_000));
}

/** `git push --force-with-lease` to the upstream. */
export async function gitForcePush(folder: GitFolder): Promise<void> {
  await must(ownGit(folder.path, ['push', '--force-with-lease'], 3 * 60_000));
}

/** `git merge --abort` or `git rebase --abort`, with the user's Git; refused in Git's words. */
export async function gitAbort(folder: GitFolder, kind: 'merge' | 'rebase'): Promise<void> {
  if (kind !== 'merge' && kind !== 'rebase') throw failure('Abort a merge or a rebase.', 400);
  await must(ownGit(folder.path, [kind, '--abort']));
}

/**
 * Pure native Git update from base: fetches the base branch when it is a remote-tracking ref and merges it into the
 * current checkout (`git merge --no-edit <base>`). Never sends prompts or messages to any agent. When merge conflicts
 * occur (`MERGE_HEAD` present), returns `{ status: 'conflicts', ... }` so Poly's existing Review conflicts UI takes over.
 */
export async function gitUpdateFromBase(folder: GitFolder, chosen?: string): Promise<UpdateFromBaseResult> {
  const run = gitIn(folder.path);
  await placeIn(run);
  if (await underWay(run, folder.path)) throw failure('Finish or abort the current merge or rebase before updating from base.', 409);

  const branchRes = await run(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const branchName = branchRes.status === 0 ? text(branchRes).trim() : null;
  const refs = await refsOf(run, branchName);
  const trimmed = typeof chosen === 'string' && chosen.trim() ? chosen.trim() : undefined;
  const against = trimmed ? await baseNamed(run, refs, branchName, trimmed) : baseAgainst(refs, branchName);
  if (!against) throw trimmed ? notABase(trimmed) : failure('This branch has no base branch to update from.', 409);

  if (against.startsWith('refs/remotes/')) {
    const rest = against.slice('refs/remotes/'.length);
    const remotesRes = await run(['remote']);
    if (remotesRes.status !== 0) throw refusal(remotesRes);
    const remotes = text(remotesRes).split('\n').map(line => line.trim()).filter(Boolean).sort((a, b) => b.length - a.length);
    const remote = remotes.find(name => rest.startsWith(`${name}/`));
    if (remote) {
      const remoteBranch = rest.slice(remote.length + 1);
      if (remoteBranch) {
        const fetched = await ownGit(folder.path, ['fetch', '--prune', '--', remote, `+refs/heads/${remoteBranch}:${against}`], 3 * 60_000);
        if (fetched.status !== 0) throw refusal(fetched);
      }
    }
  }

  const baseLabel = shortRef(against);
  const merged = await ownGit(folder.path, ['merge', '--no-edit', against], 5 * 60_000);
  if (merged.status === 0) {
    const outText = text(merged).trim();
    const upToDate = /\bAlready up[- ]to[- ]date\b/i.test(outText);
    return {
      status: upToDate ? 'up-to-date' : 'merged',
      base: baseLabel,
      conflicts: 0,
      message: outText || (upToDate ? `Already up to date with ${baseLabel}.` : `Updated from ${baseLabel}.`),
    };
  }
  if (await underWay(run, folder.path) === 'merge') {
    const unmergedRes = await run(['diff', '--name-only', '--diff-filter=U', '-z']);
    const conflicted = unmergedRes.status === 0 ? text(unmergedRes).split('\0').filter(Boolean) : [];
    return {
      status: 'conflicts',
      base: baseLabel,
      conflicts: conflicted.length,
      message: `Merge conflicts with ${baseLabel}. Resolve them in Changes or abort the merge.`,
    };
  }
  throw refusal({ ...merged, stderr: [merged.stderr.trim(), text(merged).trim()].filter(Boolean).join('\n') });
}

const withoutUrlCredentials = (value: string): string => value.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s]+)@/gi, '$1***@');
const redactResult = (result: GitResult): GitResult => ({
  ...result,
  stdout: Buffer.from(withoutUrlCredentials(text(result)), 'utf8'),
  stderr: withoutUrlCredentials(result.stderr),
  failed: result.failed ? withoutUrlCredentials(result.failed) : null,
});

/** Lists repositories accessible to the user's `gh` account via `gh repo list`, newest pushed first. */
export async function listGithubRepos(limit = 100): Promise<GithubRepository[]> {
  const safeLimit = Math.max(1, Math.min(200, Math.round(Number(limit) || 100)));
  const result = await ownGh(os.homedir(), [
    'repo', 'list', '--limit', String(safeLimit),
    '--json', 'nameWithOwner,name,description,isPrivate,isArchived,url,pushedAt',
  ], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
  if (result.status !== 0) throw refusal(result);
  let rows: unknown;
  try { rows = JSON.parse(text(result)); } catch { throw failure('gh returned an unreadable repository list.', 502); }
  if (!Array.isArray(rows)) throw failure('gh returned an unreadable repository list.', 502);
  return rows
    .filter((row): row is Record<string, unknown> => Boolean(row && typeof row === 'object' && typeof (row as { nameWithOwner?: unknown }).nameWithOwner === 'string'))
    .map(row => ({
      nameWithOwner: String(row.nameWithOwner),
      name: typeof row.name === 'string' && row.name ? row.name : String(row.nameWithOwner).split('/').pop() || String(row.nameWithOwner),
      description: typeof row.description === 'string' ? row.description : '',
      isPrivate: row.isPrivate === true,
      isArchived: row.isArchived === true,
      url: typeof row.url === 'string' ? row.url : `https://github.com/${String(row.nameWithOwner)}`,
      pushedAt: typeof row.pushedAt === 'string' && row.pushedAt ? row.pushedAt : null,
    }))
    .sort((a, b) => (b.pushedAt || '').localeCompare(a.pushedAt || ''));
}

const GITHUB_SLUG = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SCP_GIT_URL = /^[A-Za-z0-9._-]+@[A-Za-z0-9][A-Za-z0-9.-]*:.+$/;
const ALLOWED_CLONE_SCHEMES = new Set(['https:', 'http:', 'ssh:', 'git:', 'file:']);

/**
 * Clones a GitHub repository (`gh repo clone`) or any standard Git URL (`git clone`) into `destination`, using the
 * user's own `gh` and `git`. Rejects unsafe URL schemes, option injection, and existing or refused destinations, and
 * strips URL credentials from any error output.
 */
export async function cloneRepository(input: CloneRepoInput): Promise<{ path: string }> {
  if (!input || (input.source !== 'github' && input.source !== 'url')) throw failure('Choose a GitHub repository or Git URL to clone.', 400);
  if (typeof input.destination !== 'string' || !input.destination.trim()) throw failure('Choose a destination folder.', 400);
  const rawDest = input.destination.trim();
  if (!path.isAbsolute(rawDest)) throw failure('Give the destination folder as an absolute path.', 400);
  const dest = path.resolve(rawDest);

  const branch = typeof input.branch === 'string' && input.branch.trim() ? input.branch.trim() : null;
  if (branch !== null && (branch.startsWith('-') || /[\s\0]/.test(branch))) throw failure('That is not a valid branch name.', 400);

  let githubTarget = '';
  let cloneUrl = '';
  if (input.source === 'github') {
    const raw = typeof input.repository === 'string' ? input.repository.trim() : '';
    if (!raw || raw.startsWith('-') || /[\s\0]/.test(raw)) throw failure('Choose a GitHub repository (owner/name).', 400);
    githubTarget = raw;
    if (!GITHUB_SLUG.test(raw)) {
      const normalized = githubRepository(raw);
      if (!normalized) throw failure('Enter a GitHub repository as owner/name or a GitHub URL.', 400);
      githubTarget = normalized.replace(/^https:\/\/github\.com\//, '');
    }
  } else {
    const rawUrl = typeof input.url === 'string' ? input.url.trim() : '';
    if (!rawUrl || rawUrl.startsWith('-') || /[\s\0]/.test(rawUrl)) throw failure('Enter a valid Git repository URL.', 400);
    if (!SCP_GIT_URL.test(rawUrl)) {
      let parsedUrl: URL;
      try { parsedUrl = new URL(rawUrl); } catch { throw failure('Enter a valid Git repository URL (https://, ssh://, git://, or git@host:owner/repo).', 400); }
      if (!ALLOWED_CLONE_SCHEMES.has(parsedUrl.protocol)) throw failure(`Unsupported Git URL scheme: ${parsedUrl.protocol}`, 400);
    }
    cloneUrl = rawUrl;
  }

  const parent = path.dirname(dest);
  // Resolve the nearest existing ancestor before creating directories so symlinked ancestors cannot bypass session-store guards.
  const tail: string[] = [];
  let ancestor = parent;
  let realAncestor: string | null = null;
  for (;;) {
    try {
      realAncestor = fs.realpathSync(ancestor);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
      try {
        if (fs.lstatSync(ancestor).isSymbolicLink()) throw failure(`${ancestor} is a broken symbolic link.`, 400);
      } catch (lstatError) {
        if (typeof (lstatError as { status?: unknown }).status === 'number') throw lstatError;
        const lcode = (lstatError as NodeJS.ErrnoException).code;
        if (lcode !== 'ENOENT' && lcode !== 'ENOTDIR') throw lstatError;
      }
      const up = path.dirname(ancestor);
      if (up === ancestor) break;
      tail.unshift(path.basename(ancestor));
      ancestor = up;
    }
  }
  const realParentBefore = realAncestor ? path.join(realAncestor, ...tail) : parent;
  const realDestBefore = path.join(realParentBefore, path.basename(dest));
  let realExistingDest: string | null = null;
  try { realExistingDest = fs.realpathSync(dest); } catch { /* Missing or dangling; handled below. */ }
  const preCheck = [
    dest, parent, realDestBefore, realParentBefore,
    ...(realAncestor ? [realAncestor] : []),
    ...(realExistingDest ? [realExistingDest] : []),
  ];
  if (refusedPaths(preCheck).length) throw failure('Choose a destination outside CLI session stores.', 400);
  if (realAncestor && !fs.statSync(realAncestor).isDirectory()) throw failure(`${ancestor} is not a folder.`, 400);

  // Use lstatSync so dangling symlinks at dest are also caught as existing entries.
  let destExists = false;
  try {
    fs.lstatSync(dest);
    destExists = true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
  }
  if (destExists) throw failure(`There is already a file or folder at ${dest}.`, 409);

  if (fs.existsSync(parent)) {
    if (!fs.statSync(parent).isDirectory()) throw failure(`${parent} is not a folder.`, 400);
  } else {
    fs.mkdirSync(parent, { recursive: true });
  }
  const realParent = fs.realpathSync(parent);
  const realDest = path.join(realParent, path.basename(dest));
  if (refusedPaths([dest, parent, realParent, realDest]).length) {
    throw failure('Choose a destination outside CLI session stores.', 400);
  }

  if (input.source === 'github') {
    const result = await ownGh(realParent, ['repo', 'clone', githubTarget, realDest, ...(branch ? ['--', '--branch', branch] : [])], { timeout: 30 * 60_000 });
    if (result.status !== 0) throw refusal(redactResult(result));
  } else {
    const result = await ownGit(realParent, ['clone', ...(branch ? ['--branch', branch] : []), '--', cloneUrl, realDest], 30 * 60_000, { literal: false });
    if (result.status !== 0) throw refusal(redactResult(result));
  }

  if (!fs.existsSync(realDest) || !fs.statSync(realDest).isDirectory()) throw failure('The repository was not cloned to the destination folder.', 500);
  return { path: fs.realpathSync.native(realDest) };
}

/** Switches to a branch, or with `create` creates it here first. */
export async function gitBranch(folder: GitFolder, name: string, create = false): Promise<void> {
  // Git's own rule: no branch name begins with a dash; one that did would be read as an option.
  if (typeof name !== 'string' || !name.trim() || name.startsWith('-')) throw failure('That is not a branch name.', 400);
  await must(ownGit(folder.path, ['switch', ...(create ? ['-c'] : []), name]));
}

/**
 * The user's own `gh` in the folder, as a terminal would run it, without interactive prompts: used by Create PR and
 * Checks reads. Refused where `gh` is not on the login shell's PATH. Tracked so `endGit` ends it on shutdown.
 */
export async function ownGh(folderPath: string, args: string[], { timeout = 60_000, maxBuffer = 1024 * 1024 } = {}): Promise<GitResult> {
  const gh = onPath('gh');
  if (!gh) throw failure('GitHub’s command-line tool, gh, is not on the login shell’s PATH. Install it and sign in with gh auth login.', 409);
  const result = await exec(gh, folderPath, args,
    { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', GIT_EDITOR: 'true' }, { timeout, maxBuffer });
  // gh exits with code 4 when authentication is needed (`gh help exit-codes`); surface a clear single-sentence error.
  if (result.status === 4) throw failure('GitHub’s command-line tool, gh, is not signed in. Sign in with gh auth login.', 409);
  return result;
}

export interface FileBlameLine { line: number; hash: string; author: string; date: string; summary: string; text: string }
export async function fileBlame(folder: GitFolder, relative: string): Promise<FileBlameLine[]> {
  const run = gitIn(folder.path, { timeout: 15000, maxBuffer: 16 * 1024 * 1024 });
  const overrides = await filtersOff(run);
  const read = await run(['blame', '--line-porcelain', '--no-textconv', '--', relative], overrides);
  if (read.status !== 0 || read.overflow) throw refusal(read);
  const rows: FileBlameLine[] = [];
  let row: FileBlameLine | null = null;
  for (const line of text(read).split('\n')) {
    const header = /^([0-9a-f]{40,64}) \d+ (\d+)(?: \d+)?$/.exec(line);
    if (header) row = { hash: header[1], line: Number(header[2]), author: '', date: '', summary: '', text: '' };
    else if (row && line.startsWith('author ')) row.author = line.slice(7);
    else if (row && line.startsWith('author-time ')) { const time = Number(line.slice(12)); if (Number.isFinite(time)) row.date = new Date(time * 1000).toISOString(); }
    else if (row && line.startsWith('summary ')) row.summary = line.slice(8);
    else if (row && line.startsWith('\t')) { row.text = line.slice(1); rows.push(row); row = null; }
  }
  return rows;
}
export async function fileGithub(folder: GitFolder, relative: string): Promise<string> {
  const run = gitIn(folder.path);
  const remote = await run(['config', '--get', 'remote.origin.url']);
  const url = githubRepository(text(remote));
  if (!url) throw failure('This repository has no GitHub origin.', 404);
  const head = await run(['rev-parse', '--verify', 'HEAD']);
  if (head.status !== 0) throw refusal(head);
  const hash = text(head).trim();
  const file = await repositoryPath(folder, relative);
  const exists = await run(['cat-file', '-e', `${hash}:${file}`]);
  if (exists.status !== 0) throw failure('This file is not in the current commit on GitHub.', 404);
  return `${url}/blob/${hash}/${file.split('/').map(encodeURIComponent).join('/')}`;
}
export async function repositoryPath(folder: GitFolder, relative: string): Promise<string> {
  return await placeIn(gitIn(folder.path)) + relative;
}
/**
 * Opens a pull request for the branch with the user's own `gh` and returns its URL; supports `--draft` and `--base`.
 */
export async function gitPr(folder: GitFolder, { title, body, draft = false, base }: PrInput): Promise<{ url: string }> {
  if (typeof title !== 'string' || typeof body !== 'string') throw failure('Write a title and a description.', 400);
  const into = base === undefined || base === null || base === '' ? null : base;
  // As `gitBranch` takes a name: none begins with a dash, which `gh` would read as an option.
  if (into !== null && (typeof into !== 'string' || !into.trim() || into.startsWith('-'))) throw failure('That is not a branch name.', 400);
  const result = await ownGh(folder.path, ['pr', 'create', '--title', title, '--body', body, ...(draft === true ? ['--draft'] : []), ...(into !== null ? ['--base', into] : [])]);
  if (result.status !== 0) throw refusal(result);
  const url = text(result).trim().split('\n').reverse().map(line => line.trim()).find(line => /^https:\/\/\S+$/.test(line));
  if (!url) throw failure('gh opened no pull request that it named. Check GitHub.', 502);
  return { url };
}
