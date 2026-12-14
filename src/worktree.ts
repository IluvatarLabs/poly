// A chat's own Git worktree: created with the chat under the data folder, or under Settings' "Worktree root", detached
// at the commit the project's folder has checked out, or at a chosen branch with or without the folder's uncommitted
// changes, as the Codex app creates its worktrees ("Codex creates worktrees in `$CODEX_HOME/worktrees`. The starting
// commit is the `HEAD` commit of the branch selected ... It's in a detached HEAD state"), with the ignored files
// `.worktreeinclude` names copied in (`.env` and other credential files among them); removed only after a snapshot of it
// is kept in the project's repository as `refs/poly/snapshots/<chat id>`, and brought back from that snapshot at the
// same path. The chat's agent, terminals, Files and Review work in it, and Review's "Create branch here" puts it on
// a branch (`gitBranch`). Making, copying, keeping and removing it use the user's own Git, as `git worktree` in a
// terminal; whether one can be made is read as Review reads. A chat can be handed between its project's folder and its
// worktree with its uncommitted changes (`handOffToWorktree`, `handOffToLocal`).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PolyError, type Worktree, type WorktreeRecovery, type WorktreeStart } from './contract.ts';
import { filterOverrides, gitIn, ownGh, ownGit, refusal, type GitResult } from './git.ts';
import { moveToTrash } from '../server/explorer.ts';

const out = (result: { stdout: Buffer }) => result.stdout.toString('utf8').trim();
// What a Git run with `-z` lists, one path to a NUL.
const listed = (result: GitResult) => result.stdout.toString('utf8').split('\0').filter(Boolean);
const conflict = (message: string) => Object.assign(new Error(message), { status: 409 });
const isDirectory = (folder: string) => {
  try { return fs.statSync(folder).isDirectory(); } catch { return false; }
};
// A checkout, a listing of every file and a snapshot of them run the user's filters over the whole worktree, so each
// has a commit's timeout (5 minutes, `ownGit`).
const LONG = 5 * 60_000;

/** Error message returned for requests on a chat while its worktree is being removed. */
export const CLEANUP = 'Worktree cleanup is in progress. Retry when it finishes.';
// Messages returned when a submodule or nested repository is in the worktree, or when the worktree cannot be listed.
const NESTED = 'Worktree snapshots cannot preserve initialized submodules or embedded Git repositories. Keep this checkout.';
const UNLISTED = 'Could not inspect nested repositories before saving the worktree.';

/** The repository the folder is in, by its top folder, and its HEAD's commit: Review's reads; each null where there is none. */
async function startOf(folder: string): Promise<{ top: string | null; head: string | null }> {
  const read = gitIn(folder);
  const top = await read(['rev-parse', '--show-toplevel']);
  if (top.status !== 0) return { top: null, head: null };
  const head = await read(['rev-parse', '--verify', '--quiet', 'HEAD']);
  return { top: out(top), head: head.status === 0 ? out(head) : null };
}

/** A new chat in the folder may start in its own worktree where the folder is in a Git repository that has a commit. */
export async function worktreeStartOf(folder: string): Promise<WorktreeStart> {
  const { top, head } = isDirectory(folder) ? await startOf(folder) : { top: null, head: null };
  return top !== null && head !== null ? { available: true, repository: path.basename(top) } : { available: false, repository: null };
}

/**
 * Creates the chat's worktree at `<root>/<chat id>/<the repository's folder name>`, so the checkout keeps the
 * repository's name, then copies in the ignored files named by `.worktreeinclude` (`copyIgnored`). `path` is the
 * project's folder inside it, since a project can be a folder within its repository; `branch` is the branch the project
 * was on, which the worktree starts from, and empty when it was on none. `refused` is always empty (every file Git
 * lists is copied) and kept for `notCopied`. Where Git or the copy refuses, what was made is removed and the error
 * thrown. `root` is Settings' "Worktree root" where the user set one, else `<data folder>/worktrees`.
 *
 * `start.branch`: a local branch of the repository (`/api/git/branches` lists them); the worktree starts at that
 * branch's commit, still detached, and `branch` names it. `start.carry`: starts at the folder's HEAD and carries the
 * folder's uncommitted changes — tracked changes as one binary diff applied by `git apply` in the new checkout, and
 * untracked files copied into it; the source folder itself is only read. Refused before anything is created if `carry`
 * names a branch other than the one currently checked out.
 */
export async function createWorktree(projectPath: string, chatId: string, root: string, start: { branch?: string; carry?: boolean; fetch?: boolean } = {}): Promise<{ worktree: Worktree; refused: string[]; fetchWarning?: string }> {
  if (!/^[\w-]{1,100}$/.test(chatId)) throw new PolyError('invalid', 'That is not a chat’s id.');
  const { branch: chosen, carry } = start ?? {};
  if (chosen !== undefined && (typeof chosen !== 'string' || !chosen.trim() || chosen.length > 255)) throw new PolyError('invalid', 'Name the branch the worktree starts from.');
  if (carry !== undefined && typeof carry !== 'boolean') throw new PolyError('invalid', 'Local code changes are carried or not.');
  const fetchWarning = start.fetch ? await refreshUpstream(projectPath) : undefined;
  const { top, head } = await startOf(projectPath);
  if (top === null) throw new PolyError('invalid', 'This project is not in a Git repository, so a chat cannot have its own worktree.');
  if (head === null) throw new PolyError('invalid', 'This repository has no commit yet, so a worktree has nothing to start from.');
  const read = gitIn(projectPath);
  const prefix = out(await read(['rev-parse', '--show-prefix']));
  const branch = await read(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  // The commit it starts at, and the branch that names it: the folder's own, else the one chosen.
  let from = branch.status === 0 ? out(branch) : '';
  let commit = head;
  if (chosen !== undefined && chosen !== from) {
    if (carry === true) throw new PolyError('invalid', 'Local code changes go only with the branch the project’s folder has checked out.');
    const found = await read(['rev-parse', '--verify', '--quiet', `refs/heads/${chosen}^{commit}`]);
    if (found.status !== 0) throw new PolyError('invalid', `Branch '${chosen}' was not found.`);
    commit = out(found);
    from = chosen;
  }
  const changes = carry === true ? await localChanges(top) : null;
  const container = path.join(path.resolve(root), chatId);
  const checkout = path.join(container, path.basename(top));
  fs.mkdirSync(container, { recursive: true, mode: 0o700 });
  // A checkout runs the user's filters and hooks, as a commit does, so it uses a commit timeout (5 minutes).
  const made = await ownGit(projectPath, ['worktree', 'add', '--detach', checkout, commit], LONG);
  if (made.status !== 0) {
    try { fs.rmdirSync(container); } catch { /* Git left something there; it says what. */ }
    throw refusal(made);
  }
  let refused: string[];
  try {
    refused = await copyIgnored(top, checkout);
    if (changes) await carryChanges(top, checkout, changes);
  } catch (error) {
    // Nothing of the user's is in it yet, only copies: remove the checkout along with what was copied and its container.
    await ownGit(projectPath, ['worktree', 'remove', '--force', checkout], LONG);
    try { fs.rmdirSync(container); } catch { /* Git left something there. */ }
    throw typeof (error as { status?: unknown }).status === 'number' ? error : conflict((error as Error).message);
  }
  const folder = path.join(checkout, prefix);
  fs.mkdirSync(folder, { recursive: true });
  return { worktree: { path: fs.realpathSync.native(folder), branch: from }, refused, ...(fetchWarning ? { fetchWarning } : {}) };
}

/**
 * Checks out a GitHub pull request into a dedicated worktree under `<root>/<chatId>/<repoName>` using the user's own
 * `gh pr checkout` on a fresh local branch (`pr/<number>`, or `pr/<number>-<shortId>` if `pr/<number>` already exists)
 * so the project's main checkout and existing local branches are never touched. Copies `.worktreeinclude` ignored files
 * and cleans up cleanly on failure.
 */
export async function createPrWorktree(
  projectPath: string, chatId: string, root: string, pr: { number: number; url: string },
): Promise<{ worktree: Worktree; refused: string[] }> {
  if (!/^[\w-]{1,100}$/.test(chatId)) throw new PolyError('invalid', 'That is not a chat’s id.');
  if (!Number.isSafeInteger(pr.number) || pr.number <= 0) throw new PolyError('invalid', 'Enter a valid pull request number.');
  const { top, head } = await startOf(projectPath);
  if (top === null) throw new PolyError('invalid', 'This project is not in a Git repository, so a PR worktree cannot be created.');
  if (head === null) throw new PolyError('invalid', 'This repository has no commit yet, so a worktree has nothing to start from.');
  const read = gitIn(projectPath);
  const prefix = out(await read(['rev-parse', '--show-prefix']));

  const baseBranch = `pr/${pr.number}`;
  const fallbackBranch = `${baseBranch}-${chatId.slice(0, 8)}`;
  const refExists = async (name: string) => (await read(['show-ref', '--verify', '--quiet', `refs/heads/${name}`])).status === 0;
  const pickFallback = async () => ((await refExists(fallbackBranch)) ? `${baseBranch}-${chatId}` : fallbackBranch);
  let branchName = (await refExists(baseBranch)) ? await pickFallback() : baseBranch;

  const container = path.join(path.resolve(root), chatId);
  const checkout = path.join(container, path.basename(top));
  fs.mkdirSync(container, { recursive: true, mode: 0o700 });
  const made = await ownGit(projectPath, ['worktree', 'add', '--detach', checkout, head], LONG);
  if (made.status !== 0) {
    try { fs.rmdirSync(container); } catch { /* Git left something there. */ }
    throw refusal(made);
  }
  const currentBranch = async () => {
    const headRef = await gitIn(checkout)(['symbolic-ref', '--quiet', '--short', 'HEAD']);
    return headRef.status === 0 ? out(headRef) : null;
  };
  let refused: string[];
  try {
    let checked = await ownGh(checkout, ['pr', 'checkout', pr.url || String(pr.number), '--branch', branchName], { timeout: LONG });
    // If `pr/<number>` was created concurrently before checkout, retry on a unique per-chat branch instead of clobbering it.
    if (checked.status !== 0 && branchName === baseBranch && (await currentBranch()) !== baseBranch && await refExists(baseBranch)) {
      branchName = await pickFallback();
      checked = await ownGh(checkout, ['pr', 'checkout', pr.url || String(pr.number), '--branch', branchName], { timeout: LONG });
    }
    if (checked.status !== 0) throw refusal(checked);
    refused = await copyIgnored(top, checkout);
  } catch (error) {
    const ownsBranch = (await currentBranch()) === branchName;
    await ownGit(projectPath, ['worktree', 'remove', '--force', checkout], LONG);
    // Only delete the branch if this worktree actually created and checked it out.
    if (ownsBranch) {
      await ownGit(projectPath, ['branch', '-D', branchName]);
    }
    try { fs.rmdirSync(container); } catch { /* Git left something there. */ }
    throw typeof (error as { status?: unknown }).status === 'number' ? error : conflict((error as Error).message);
  }
  const folder = path.join(checkout, prefix);
  fs.mkdirSync(folder, { recursive: true });
  return { worktree: { path: fs.realpathSync.native(folder), branch: branchName }, refused };
}

/**
 * Copies from the repository's top folder into the new worktree's top folder every ignored `AGENTS.override.md`, and,
 * where the top folder holds `.worktreeinclude`, each file Git ignores that its `.gitignore`-style patterns match
 * (the intersection of both Git listings), using the user's own Git and settings with pathspec magic enabled and no
 * output cap. Symbolic links are skipped, existing checkout files are not overwritten, and symlinked directories in the
 * worktree are not traversed. Every matching file Git lists is copied, including `.env` and keys. Any failure throws.
 */
async function copyIgnored(top: string, root: string): Promise<string[]> {
  const list = async (args: string[]) => {
    const result = await ownGit(top, ['ls-files', '--others', '--ignored', ...args], LONG, { literal: false, whole: true });
    if (result.status !== 0) throw refusal(result);
    return listed(result);
  };
  const files = new Set(await list(['--exclude-standard', '-z', '--', ':(glob)**/AGENTS.override.md']));
  let include = false;
  try { include = fs.statSync(path.join(top, '.worktreeinclude')).isFile(); } catch { /* none */ }
  if (include) {
    const ignored = new Set(await list(['--exclude-standard', '-z']));
    for (const file of await list(['--exclude-from=.worktreeinclude', '-z'])) if (ignored.has(file)) files.add(file);
  }
  // Ignored symlinks are skipped here; untracked symlinks when carrying local edits are handled by copyFiles.
  copyFiles(top, root, [...files].sort().filter(file => !fs.lstatSync(path.join(top, file)).isSymbolicLink()));
  return [];
}

/** On macOS, use APFS copy-on-write clones when supported (automatically falls back to a regular copy otherwise). */
const COPY_FLAGS = process.platform === 'darwin'
  ? (fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE)
  : fs.constants.COPYFILE_EXCL;

/**
 * Copies each file from the repository's top folder `top` into the checkout `root` at the same path, used for
 * `.worktreeinclude` copies and carried untracked files. Untracked symlinks preserve their link target verbatim.
 */
function copyFiles(top: string, root: string, files: string[]): void {
  for (const file of files) {
    const from = path.join(top, file);
    const stat = fs.lstatSync(from);
    if (!stat.isFile() && !stat.isSymbolicLink()) continue;
    let into = root;
    let through = true;
    for (const part of file.split('/').slice(0, -1)) {
      into = path.join(into, part);
      let stat: fs.Stats | null = null;
      try { stat = fs.lstatSync(into); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      if (stat?.isSymbolicLink()) { through = false; break; }
      if (!stat) fs.mkdirSync(into);
    }
    if (!through) continue;
    try {
      if (stat.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from, { encoding: 'buffer' }), path.join(root, file));
      else fs.copyFileSync(from, path.join(root, file), COPY_FLAGS);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

/** The checkout's changed tracked files against HEAD and its untracked ones Git does not ignore, by their paths from `top`. */
async function changedFiles(top: string): Promise<{ changed: string[]; untracked: string[] }> {
  const list = async (args: string[]) => {
    const result = await ownGit(top, args, LONG, { whole: true });
    if (result.status !== 0) throw refusal(result);
    return listed(result);
  };
  const [changed, untracked] = await Promise.all([
    list(['diff', '--name-only', '--no-renames', '-z', 'HEAD']),
    list(['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  return { changed, untracked };
}

async function refreshUpstream(folder: string): Promise<string | undefined> {
  try { await fetchUpstream(folder); }
  catch (error) { return `Could not fetch upstream; continued without updating. ${(error as Error).message}`; }
  return undefined;
}
export async function fetchUpstream(folder: string): Promise<void> {
  const remotes = await gitIn(folder)(['remote']);
  if (remotes.status !== 0) throw refusal(remotes);
  if (!out(remotes)) return;
  const fetched = await ownGit(folder, ['fetch', '--all', '--prune'], LONG);
  if (fetched.status !== 0) throw refusal(fetched);
}
/**
 * Reads local uncommitted edits from the repository's top folder `top` before the worktree is created: tracked changes
 * against HEAD (staged and unstaged) as a single binary diff with canonical prefixes and unquoted paths so `git apply`
 * accepts it regardless of the user's Git config, plus all untracked non-ignored files.
 */
async function localChanges(top: string): Promise<{ patch: Buffer; untracked: string[] }> {
  const files = await changedFiles(top);
  const diff = await ownGit(top, [
    '-c', 'diff.mnemonicPrefix=false', '-c', 'diff.noprefix=false', '-c', 'core.quotePath=false',
    'diff', '--no-ext-diff', '--no-textconv', '--color=never', '--src-prefix=a/', '--dst-prefix=b/', '--binary', 'HEAD', '--', '.',
  ], LONG, { whole: true });
  if (diff.status !== 0) throw refusal(diff);
  return { patch: diff.stdout, untracked: files.untracked };
}

/**
 * Applies the source folder's uncommitted changes to the new checkout `root`: applies the diff via `git apply` with
 * `--whitespace=nowarn` so the user's `apply.whitespace` neither rejects nor rewrites lines, then copies untracked
 * files (`copyFiles`). Throws in Git's words if `git apply` fails.
 */
async function carryChanges(top: string, root: string, { patch, untracked }: { patch: Buffer; untracked: string[] }): Promise<void> {
  if (patch.length) {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-carry-'));
    try {
      const file = path.join(scratch, 'changes.patch');
      fs.writeFileSync(file, patch, { mode: 0o600 });
      const applied = await ownGit(root, ['apply', '--whitespace=nowarn', file], LONG);
      if (applied.status !== 0) throw refusal(applied);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }
  copyFiles(top, root, untracked);
}

/** Formats a notice for any files skipped during `.worktreeinclude` copy (currently empty, since all listed files are copied). */
export function notCopied(refused: string[]): string {
  const more = refused.length - 5;
  return `Not copied from .worktreeinclude, since Poly does not read files of these names: ${refused.slice(0, 5).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

/**
 * Checks whether a nested Git repository exists anywhere inside the worktree — a submodule checkout, a repository
 * initialized inside a tracked folder, or one inside a gitignored folder — detected by any `.git` entry (directory or
 * file) below the worktree root without following symlinks. Snapshots cannot preserve nested repository histories, so a
 * worktree containing one is kept intact (`NESTED`). Returns null if a directory could not be read.
 */
async function nestedRepository(top: string): Promise<boolean | null> {
  const folders = [top];
  while (folders.length) {
    const folder = folders.pop()!;
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(folder, { withFileTypes: true }); } catch { return null; }
    for (const entry of entries) {
      if (entry.name === '.git') {
        if (folder !== top) return true;
        continue;
      }
      if (entry.isDirectory()) folders.push(path.join(folder, entry.name));
    }
  }
  return false;
}

/**
 * Tells Git to forget only the worktrees registered in `container` whose folder is gone, via `git worktree remove` on
 * each (which deletes nothing when the directory is already absent). Never runs `git worktree prune`, which would
 * prune unrelated worktrees of the repository whose paths happen to be unmounted, losing their staging and detached
 * commits. Locked worktrees remain registered. Returns Git's error message on failure, or null on success.
 */
async function forget(container: string, run: (args: string[]) => Promise<GitResult>): Promise<string | null> {
  const list = await run(['worktree', 'list', '--porcelain', '-z']);
  if (list.status !== 0) return refusal(list).message;
  let real = container;
  try { real = fs.realpathSync.native(container); } catch { /* Gone: its name as it was given. */ }
  for (const field of listed(list)) {
    const top = field.startsWith('worktree ') ? field.slice('worktree '.length) : null;
    if (!top || (path.dirname(top) !== real && path.dirname(top) !== container) || fs.existsSync(top)) continue;
    const gone = await run(['worktree', 'remove', top]);
    if (gone.status !== 0) return refusal(gone).message;
  }
  return null;
}

// The snapshot's subject, and how Restore tells one that keeps the staging (parents HEAD, the index and the untracked
// files, as `git stash` records a stash) from one made before it (one parent: HEAD).
const SNAPSHOT = 'Poly worktree snapshot';

/**
 * Removes a worktree whose processes have ended and been waited for: runs safety checks, saves a snapshot at
 * `refs/poly/snapshots/<id>` in the shared repository, moves the worktree folder to the Trash (`moveToTrash`), and
 * unregisters the worktree in Git (`forget`). Nothing is permanently deleted — gitignored files (`.env`, `build/`) and
 * everything else in the folder go to the Trash with it. `top` is the worktree's top folder inside `container`
 * (`<root>/<id>`). Returns null on success, or an error message leaving the worktree intact. Poly never deletes snapshot refs.
 */
export async function removeCheckout(top: string, container: string, id: string, reason: 'archive' | 'delete' | 'cleanup'): Promise<string | null> {
  // A folder whose `.git` names no linked worktree cannot be listed as one: Git would read the repository around it.
  if (!isLinkedWorktree(top)) return UNLISTED;
  // A `.removing` still there is an earlier removal of this chat's, cut short, which the next start finishes.
  const aside = path.join(container, '.removing');
  if (fs.existsSync(aside)) return CLEANUP;
  // Refuse removal of a Git-locked worktree before snapshotting or moving it to the Trash.
  const realTop = (() => { try { return fs.realpathSync.native(top); } catch { return path.resolve(top); } })();
  const listedTrees = await workingTrees(top).catch(() => null);
  const lockedTree = listedTrees?.find(tree => {
    try { return fs.realpathSync.native(tree.top) === realTop; } catch { return path.resolve(tree.top) === realTop; }
  });
  if (lockedTree?.locked) {
    return lockedTree.lockReason
      ? `This worktree is locked (${lockedTree.lockReason}). Unlock it in Git before removing it.`
      : 'This worktree is locked. Unlock it in Git before removing it.';
  }
  const git = async (args: string[], options: Parameters<typeof ownGit>[3] = {}) => {
    const result = await ownGit(top, args, LONG, options);
    if (result.status !== 0) throw refusal(result);
    return result;
  };
  // Refuse removal if a nested repository or submodule exists anywhere inside, since snapshots cannot preserve it.
  const nested = await nestedRepository(top);
  if (nested === null) return UNLISTED;
  if (nested) return NESTED;
  // Conflicts not resolved cannot be written as a tree, which `git stash` refuses too ("needs merge"): the worktree stays.
  const unmerged = await ownGit(top, ['ls-files', '--unmerged', '-z'], LONG, { whole: true });
  if (unmerged.status !== 0) return refusal(unmerged).message;
  if (unmerged.stdout.length) return 'This worktree has merge conflicts. Resolve them or end the merge first.';
  // Save a snapshot in Git's stash commit format using temporary index files so neither the worktree's index nor the
  // shared stash list is touched: the index as a commit on HEAD, untracked non-ignored files as a separate commit, and
  // the tracked working tree as a commit whose parents are HEAD, the index commit, and the untracked commit (or HEAD if
  // clean), stored under `refs/poly/snapshots/<id>`.
  let scratch: string | null = null;
  let common: string;
  try {
    common = fs.realpathSync.native(path.resolve(top, out(await git(['rev-parse', '--git-common-dir']))));
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-snapshot-'));
    const own = path.resolve(top, out(await git(['rev-parse', '--git-path', 'index'])));
    const index = path.join(scratch, 'index');
    if (fs.existsSync(own)) fs.copyFileSync(own, index);
    else await git(['read-tree', 'HEAD'], { env: { GIT_INDEX_FILE: index } });
    const head = out(await git(['rev-parse', 'HEAD']));
    const headTree = out(await git(['rev-parse', 'HEAD^{tree}']));
    const author = ['-c', 'user.name=Poly', '-c', 'user.email=noreply@poly.invalid'];
    const staged = out(await git(['write-tree'], { env: { GIT_INDEX_FILE: index } }));
    await git(['add', '-u', '--', '.'], { env: { GIT_INDEX_FILE: index } });
    const working = out(await git(['write-tree'], { env: { GIT_INDEX_FILE: index } }));
    const others = listed(await git(['ls-files', '--others', '--exclude-standard', '-z'], { whole: true }));
    let untracked: string | null = null;
    if (others.length) {
      const loose = path.join(scratch, 'untracked');
      await git(['read-tree', '--empty'], { env: { GIT_INDEX_FILE: loose } });
      await git(['update-index', '--add', '-z', '--stdin'], { env: { GIT_INDEX_FILE: loose }, input: `${others.join('\0')}\0` });
      const tree = out(await git(['write-tree'], { env: { GIT_INDEX_FILE: loose } }));
      untracked = out(await git([...author, 'commit-tree', tree, '-m', `untracked files: ${SNAPSHOT.toLowerCase()}`]));
    }
    let commit = head;
    if (staged !== headTree || working !== headTree || untracked) {
      const indexCommit = out(await git([...author, 'commit-tree', staged, '-p', head, '-m', `index: ${SNAPSHOT.toLowerCase()}`]));
      commit = out(await git([...author, 'commit-tree', working, '-p', head, '-p', indexCommit, ...(untracked ? ['-p', untracked] : []), '-m', `${SNAPSHOT}: ${reason}`]));
    }
    await git(['update-ref', '--no-deref', `refs/poly/snapshots/${id}`, commit]);
  } catch (error) {
    return (error as Error).message;
  } finally {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  }
  // Move the folder to the Trash whole (`moveToTrash`), then tell Git to forget this worktree (`forget`, run with
  // `GIT_DIR` set to the shared repository). If the Trash rejects it, nothing is removed and the worktree stays.
  const trashed = await moveToTrash(top);
  if (!trashed.trashed) return trashed.reason ?? 'It couldn’t be moved to the Trash.';
  const kept = await forget(container, args => ownGit(container, args, LONG, { env: { GIT_DIR: common } }));
  if (kept !== null) console.error(`Poly moved the worktree of ${id} to the Trash; Git still lists it: ${kept}`);
  try { fs.rmdirSync(container); } catch { /* Not empty. */ }
  return null;
}

/**
 * Finishes an interrupted worktree removal at startup: renames `<container>/.removing` to a recognizable name and moves
 * it to the Trash (`moveToTrash`), unregisters it from Git (`forget` in `projectPath` if present; otherwise Git's own
 * `gc.worktreePruneExpire` cleans it up), and removes the container if empty. Nothing is permanently deleted: if moving
 * to Trash fails, it stays for the next startup. Nothing except `.removing` is touched.
 */
export async function finishRemoval(container: string, projectPath: string | null): Promise<void> {
  const aside = path.join(container, '.removing');
  if (!fs.lstatSync(aside).isDirectory()) return;
  let named = path.join(container, `Poly worktree ${path.basename(container)}`);
  for (let count = 2; fs.existsSync(named); count++) named = path.join(container, `Poly worktree ${path.basename(container)} ${count}`);
  fs.renameSync(aside, named);
  const trashed = await moveToTrash(named);
  if (!trashed.trashed) {
    fs.renameSync(named, aside);
    throw new Error(`it couldn't be moved to the Trash, and stays at ${aside}. ${trashed.reason ?? ''}`.trim());
  }
  if (projectPath && isDirectory(projectPath)) await forget(container, args => ownGit(projectPath, args, LONG));
  try { fs.rmdirSync(container); } catch { /* Not empty: a worktree restored there since. */ }
}

/**
 * Normalizes a path whose leaf (or tail) does not exist on disk by resolving its longest existing ancestor with
 * `realpathSync.native` (so macOS `/tmp/...` matches Git's `/private/tmp/...` in `git worktree list` and Codex's SHA-1
 * snapshot refs). Purely read-only.
 */
function canonicalMissingPath(target: string): string {
  const abs = path.resolve(target);
  const tail: string[] = [];
  let cur = abs;
  while (cur && !fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  try { cur = fs.realpathSync.native(cur); } catch { /* Leave as resolved. */ }
  return tail.length ? path.join(cur, ...tail) : cur;
}

const sameMissingPath = (a: string, b: string): boolean => path.resolve(a) === path.resolve(b) || canonicalMissingPath(a) === canonicalMissingPath(b);

const insideMissingPath = (parent: string, child: string): boolean => {
  for (const [p, c] of [[path.resolve(parent), path.resolve(child)], [canonicalMissingPath(parent), canonicalMissingPath(child)]]) {
    const rel = path.relative(p, c);
    if (rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))) return true;
  }
  return false;
};

/**
 * Tells Git to forget only the single exact missing worktree `targetTop`, never sibling worktrees and never
 * `git worktree prune`.
 */
async function forgetExact(targetTop: string, run: (args: string[]) => Promise<GitResult>): Promise<string | null> {
  const list = await run(['worktree', 'list', '--porcelain', '-z']);
  if (list.status !== 0) return refusal(list).message;
  for (const field of listed(list)) {
    const top = field.startsWith('worktree ') ? field.slice('worktree '.length) : null;
    if (!top || !sameMissingPath(top, targetTop) || fs.existsSync(top)) continue;
    const gone = await run(['worktree', 'remove', top]);
    if (gone.status !== 0) return refusal(gone).message;
  }
  return null;
}

/**
 * Read-only inspection of a chat's missing folder to find whether it was a Git worktree (Poly's, Codex's, or another
 * linked Git worktree) whose parent repository still holds a snapshot, prunable worktree registration, or branch.
 * Never creates, moves, or prunes anything on disk.
 *
 * Codex keys its worktree snapshots by `refs/codex/snapshots/<sha1(worktreePath)>` (direct commit or symref to
 * `refs/codex/archives/<sha1>/<uuid>`).
 */
export async function inspectRecovery(options: {
  cwd: string; polyTop?: string | null; polySnapshotId?: string | null; candidates: string[];
}): Promise<{ kind: 'restorable' | 'gone' | 'unavailable'; recovery?: WorktreeRecovery }> {
  const { cwd, polyTop = null, polySnapshotId = null, candidates } = options;
  // If a Poly worktree's top exists while the chat's subfolder inside it does not, never silently recreate the subfolder.
  if (polyTop !== null && isDirectory(polyTop)) return { kind: 'gone' };
  const existing = [...new Set(candidates.filter(isDirectory))];
  if (!existing.length) return { kind: polyTop !== null ? 'unavailable' : 'gone' };

  // Deduplicate candidate Git repositories by their common Git directory (read-only).
  const repos: { top: string; common: string }[] = [];
  const seenCommon = new Set<string>();
  let hadGitError = false;
  for (const folder of existing) {
    const read = gitIn(folder);
    const [topRes, commonRes] = await Promise.all([
      read(['rev-parse', '--show-toplevel']),
      read(['rev-parse', '--git-common-dir']),
    ]);
    if (topRes.status !== 0 || commonRes.status !== 0) continue;
    const repoTop = out(topRes);
    const commonRaw = path.resolve(folder, out(commonRes));
    let common = commonRaw;
    try { common = fs.realpathSync.native(commonRaw); } catch { /* Keep resolved. */ }
    if (seenCommon.has(common)) continue;
    seenCommon.add(common);
    repos.push({ top: repoTop, common });
  }
  if (!repos.length) return { kind: 'gone' };

  // 1. Poly's own snapshot ref (`refs/poly/snapshots/<id>`).
  if (polyTop && polySnapshotId) {
    const ref = `refs/poly/snapshots/${polySnapshotId}`;
    for (const repo of repos) {
      const read = gitIn(repo.top);
      const verify = await read(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
      if (verify.status === 0) {
        const sha = out(verify);
        const shape = await read(['log', '-1', '--format=%P%n%s', ref]);
        const [parents = '', subject = ''] = shape.status === 0 ? shape.stdout.toString('utf8').split('\n') : [];
        const stashed = subject.startsWith(SNAPSHOT) && parents.trim().split(/\s+/).length >= 2;
        return {
          kind: 'restorable',
          recovery: {
            source: stashed ? 'poly-stash' : 'poly-snapshot',
            repository: repo.top,
            top: polyTop,
            ref,
            branch: null,
            commit: sha.slice(0, 7),
            detached: true,
            detail: stashed
              ? 'Restores committed, staged, unstaged, and untracked files from Poly’s snapshot at the same path. Git-ignored files (such as .env or build outputs) are not in the snapshot.'
              : 'Restores tracked and untracked files from Poly’s snapshot at the same path. Git-ignored files and separate staging state are not in the snapshot.',
          },
        };
      }
      if (verify.status !== 1) hadGitError = true;
    }
  }

  // Helper: candidate worktree root paths for Codex snapshot / pruned branch lookup (handles subfolder cwds & macOS /tmp).
  const candidateTopsFor = (repoTop: string): string[] => {
    const base = path.basename(repoTop);
    const raw: string[] = [];
    if (polyTop) raw.push(polyTop);
    raw.push(cwd);
    let cur = path.dirname(path.resolve(cwd));
    const home = os.homedir();
    for (let depth = 0; depth < 6 && cur && cur !== path.dirname(cur) && cur !== home; depth += 1) {
      if (path.basename(cur) === base) raw.push(cur);
      cur = path.dirname(cur);
    }
    const all: string[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      for (const variant of [path.resolve(item), canonicalMissingPath(item)]) {
        if (!seen.has(variant)) { seen.add(variant); all.push(variant); }
      }
    }
    return all;
  };

  // 2. Codex app snapshot refs (`refs/codex/snapshots/<sha1(top)>` and `refs/codex/archives/<sha1(top)>/*`).
  for (const repo of repos) {
    const read = gitIn(repo.top);
    for (const top of candidateTopsFor(repo.top)) {
      if (fs.existsSync(top)) continue;
      const hash = crypto.createHash('sha1').update(top).digest('hex');
      const snapRef = `refs/codex/snapshots/${hash}`;
      const verify = await read(['rev-parse', '--verify', '--quiet', `${snapRef}^{commit}`]);
      if (verify.status === 0) {
        const sha = out(verify);
        return {
          kind: 'restorable',
          recovery: {
            source: 'codex-snapshot',
            repository: repo.top,
            top,
            ref: snapRef,
            branch: null,
            commit: sha.slice(0, 7),
            detached: true,
            detail: 'Restores tracked and untracked files from Codex’s snapshot at the same path. Git-ignored files (such as .env or build outputs) are not in the snapshot.',
          },
        };
      }
      if (verify.status !== 1) hadGitError = true;
      const archives = await read(['for-each-ref', '--sort=-committerdate', '--count=1', '--format=%(refname) %(objectname)', `refs/codex/archives/${hash}`]);
      if (archives.status === 0 && out(archives)) {
        const [archiveRef, sha = ''] = out(archives).split(/\s+/);
        if (archiveRef && sha) {
          return {
            kind: 'restorable',
            recovery: {
              source: 'codex-snapshot',
              repository: repo.top,
              top,
              ref: archiveRef,
              branch: null,
              commit: sha.slice(0, 7),
              detached: true,
              detail: 'Restores tracked and untracked files from Codex’s archived snapshot at the same path. Git-ignored files (such as .env or build outputs) are not in the snapshot.',
            },
          };
        }
      }
    }
  }

  // 3. Registered missing Git worktree (`git worktree list --porcelain -z`) — branch or detached commit.
  const repoTrees = new Map<string, WorkingTree[]>();
  for (const repo of repos) {
    let trees: WorkingTree[];
    try { trees = await workingTrees(repo.top); } catch { hadGitError = true; continue; }
    repoTrees.set(repo.top, trees);
    const match = trees.find(tree => !tree.primary && !fs.existsSync(tree.top)
      && (sameMissingPath(tree.top, cwd) || insideMissingPath(tree.top, cwd) || (polyTop !== null && sameMissingPath(tree.top, polyTop))));
    if (!match) continue;
    const read = gitIn(repo.top);
    if (match.branch) {
      const verify = await read(['rev-parse', '--verify', '--quiet', `refs/heads/${match.branch}^{commit}`]);
      if (verify.status === 0) {
        const sha = out(verify);
        const elsewhere = trees.some(other => other !== match && fs.existsSync(other.top) && other.branch === match.branch);
        return {
          kind: 'restorable',
          recovery: {
            source: 'git-branch',
            repository: repo.top,
            top: match.top,
            ref: `refs/heads/${match.branch}`,
            branch: match.branch,
            commit: sha.slice(0, 7),
            detached: elsewhere,
            detail: elsewhere
              ? `Restores committed files from branch “${match.branch}” (detached, since the branch is checked out elsewhere) at the same path. Uncommitted edits, untracked files, and Git-ignored files were not saved.`
              : `Restores committed files on branch “${match.branch}” at the same path. Uncommitted edits, untracked files, and Git-ignored files were not saved.`,
          },
        };
      }
    }
    if (match.head) {
      const verify = await read(['rev-parse', '--verify', '--quiet', `${match.head}^{commit}`]);
      if (verify.status === 0) {
        const sha = out(verify);
        return {
          kind: 'restorable',
          recovery: {
            source: 'git-commit',
            repository: repo.top,
            top: match.top,
            ref: sha,
            branch: null,
            commit: sha.slice(0, 7),
            detached: true,
            detail: `Restores committed files at ${sha.slice(0, 7)} (detached HEAD) at the same path. Uncommitted edits, untracked files, and Git-ignored files were not saved.`,
          },
        };
      }
    }
  }

  // 4. Pruned worktree path (`.../worktrees/<slug>/<repoName>`) whose branch still exists in its parent repo.
  for (const repo of repos) {
    const repoName = path.basename(repo.top);
    const read = gitIn(repo.top);
    const trees = repoTrees.get(repo.top) ?? [];
    for (const top of candidateTopsFor(repo.top)) {
      if (fs.existsSync(top) || path.basename(top) !== repoName) continue;
      const parent = path.dirname(top);
      const slug = path.basename(parent);
      const grand = path.basename(path.dirname(parent));
      if (grand !== 'worktrees' || !slug || slug === 'worktrees') continue;
      for (const candidateBranch of [slug, `codex/${slug}`]) {
        const verify = await read(['rev-parse', '--verify', '--quiet', `refs/heads/${candidateBranch}^{commit}`]);
        if (verify.status !== 0) continue;
        const sha = out(verify);
        const elsewhere = trees.some(other => fs.existsSync(other.top) && other.branch === candidateBranch);
        return {
          kind: 'restorable',
          recovery: {
            source: 'git-branch',
            repository: repo.top,
            top,
            ref: `refs/heads/${candidateBranch}`,
            branch: candidateBranch,
            commit: sha.slice(0, 7),
            detached: elsewhere,
            detail: elsewhere
              ? `Restores committed files from branch “${candidateBranch}” (detached, since the branch is checked out elsewhere) at the same path. Uncommitted edits, untracked files, and Git-ignored files were not saved.`
              : `Restores committed files on branch “${candidateBranch}” at the same path. Uncommitted edits, untracked files, and Git-ignored files were not saved.`,
          },
        };
      }
    }
  }

  return { kind: hadGitError ? 'unavailable' : 'gone' };
}

/**
 * Restores a missing worktree from a verified `WorktreeRecovery` at its exact path (`recovery.top`),
 * ensuring `folder` inside it exists. Only runs on the user's explicit click; never prunes other worktrees and never
 * overwrites existing files. On failure, cleans up only what this call created.
 */
export async function restoreRecoveredWorktree(recovery: WorktreeRecovery, folder: string): Promise<void> {
  const { repository, top, ref, source, branch } = recovery;
  if (fs.existsSync(top)) {
    if (isDirectory(folder)) return;
    throw conflict(`Something already exists at ${top}. Remove it or choose another folder.`);
  }
  const relFolder = path.relative(top, folder);
  if (relFolder.startsWith(`..${path.sep}`) || relFolder === '..' || path.isAbsolute(relFolder)) {
    // Allow symlinked equivalent (e.g. /tmp vs /private/tmp) by checking canonical form.
    if (!insideMissingPath(top, folder)) throw conflict(`Cannot restore ${folder} inside ${top}.`);
  }
  const container = path.dirname(top);
  // Track newly created parent directories so rollback leaves nothing behind if Git fails.
  const createdDirs: string[] = [];
  for (let cur = container; cur && !fs.existsSync(cur) && cur !== path.dirname(cur); cur = path.dirname(cur)) {
    createdDirs.push(cur);
  }
  fs.mkdirSync(container, { recursive: true, mode: 0o700 });
  const forgetError = await forgetExact(top, args => ownGit(repository, args, LONG));
  if (forgetError) {
    for (const dir of createdDirs) try { fs.rmdirSync(dir); } catch { /* Not empty. */ }
    throw conflict(forgetError);
  }
  const undo = async () => {
    if (fs.existsSync(top)) {
      fs.rmSync(top, { recursive: true, force: true });
      await forgetExact(top, args => ownGit(repository, args, LONG));
    }
    for (const dir of createdDirs) try { fs.rmdirSync(dir); } catch { /* Not empty. */ }
  };
  let args: string[];
  if (source === 'poly-stash') {
    args = ['worktree', 'add', '--detach', top, `${ref}^1`];
  } else if (source === 'git-branch' && branch) {
    const elsewhere = await checkedOutElsewhere(repository, branch, [top]);
    args = elsewhere ? ['worktree', 'add', '--detach', top, `refs/heads/${branch}`] : ['worktree', 'add', top, branch];
  } else {
    args = ['worktree', 'add', '--detach', top, ref];
  }
  const made = await ownGit(repository, args, LONG);
  if (made.status !== 0) { await undo(); throw refusal(made); }
  if (source === 'poly-stash') {
    const applied = await ownGit(top, ['stash', 'apply', '--index', ref], LONG);
    if (applied.status !== 0) { await undo(); throw refusal(applied); }
  }
  if (!isDirectory(folder)) fs.mkdirSync(folder, { recursive: true });
}

/**
 * Where a folder's own `.git` keeps its Git files: the `.git` folder, or the folder a `.git` file names (a linked
 * worktree's, a submodule's); null where the folder holds no `.git` of its own. One small file read, no process.
 */
export async function reviewWorktreeInfo(folder: string): Promise<{ repository: string; branch: string | null; locked: boolean }> {
  const run = gitIn(folder);
  const listed = await run(['worktree', 'list', '--porcelain', '-z']);
  if (listed.status !== 0) throw refusal(listed);
  const fields = listed.stdout.toString('utf8').split('\0');
  let repository: string | null = null;
  let locked = false;
  const realFolder = (() => { try { return fs.realpathSync.native(folder); } catch { return path.resolve(folder); } })();
  let currentMatches = false;
  for (const field of fields) {
    if (!field) { currentMatches = false; continue; }
    if (field.startsWith('worktree ')) {
      const top = field.slice('worktree '.length);
      if (repository === null) repository = top;
      const realTop = (() => { try { return fs.realpathSync.native(top); } catch { return path.resolve(top); } })();
      currentMatches = realTop === realFolder;
    } else if (currentMatches && (field === 'locked' || field.startsWith('locked '))) {
      locked = true;
    }
  }
  if (!repository) throw conflict('Git did not identify the repository for this worktree.');
  const branch = await run(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (branch.status !== 0 && branch.status !== 1) throw refusal(branch);
  return { repository, branch: branch.status === 0 ? out(branch) : null, locked };
}

// ---- Managed worktree status, squash-merge detection, and cross-worktree conflict analysis ----------------------------

export interface ReviewWorktreeAnalysisInput {
  id: string;
  path: string;
  repository: string;
  name: string;
}
export interface ReviewWorktreeConflict {
  withId: string;
  withName: string;
  files: string[];
}
export interface ReviewWorktreeAnalysis {
  uncommitted?: number;
  merged?: boolean;
  conflicts?: ReviewWorktreeConflict[];
}

const REVIEW_BASE_COMMITS = 24;
const REVIEW_CONFLICT_PAIRS = 24;
const REVIEW_SNAP_MAX_BYTES = 1024 * 1024;
const REVIEW_SNAP_MAX_UNTRACKED = 500;
const REVIEW_GIT_TIMEOUT = 10_000;
const REVIEW_GIT_CONCURRENCY = 4;
const UNMERGED_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
const REFLOG_WORK = /^(?:commit(?:\s*\([^)]*\))?|merge\b|cherry-pick\b|revert\b|rebase\s*\(finish\))/i;
const READONLY_ARGS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];
const READONLY_ENV: Record<string, string> = {
  GIT_OPTIONAL_LOCKS: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};

type AnalysisGit = (
  folder: string,
  args: string[],
  options?: { env?: Record<string, string>; input?: string; whole?: boolean; extra?: string[] },
) => Promise<GitResult>;

/**
 * Lightweight read-only Git runner with bounded concurrency for bulk worktree analysis so Settings › Worktrees
 * never starves `gitIn(repository)`'s serial interactive read queue used by the Changes/Git panel.
 */
function createAnalysisGit(concurrency = REVIEW_GIT_CONCURRENCY): AnalysisGit {
  let active = 0;
  const queue: (() => void)[] = [];
  const acquire = () => new Promise<void>(resolve => {
    if (active < concurrency) { active += 1; resolve(); }
    else queue.push(() => { active += 1; resolve(); });
  });
  const release = () => {
    active -= 1;
    const next = queue.shift();
    if (next) next();
  };
  return async (folder, args, { env = {}, input, whole = false, extra = [] } = {}) => {
    await acquire();
    try {
      return await ownGit(folder, [...READONLY_ARGS, ...extra, ...args], REVIEW_GIT_TIMEOUT, {
        env: { ...READONLY_ENV, ...env },
        whole,
        input,
      });
    } finally {
      release();
    }
  };
}

const defaultAnalysisGit: AnalysisGit = createAnalysisGit();

interface ScratchObjectStore {
  dir: string;
  objects: string;
  env: Record<string, string>;
  cleanup: () => void;
}

function formatAlternateObjectDirs(commonObjects: string, existing = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES): string {
  const quoted = commonObjects.includes(path.delimiter) || commonObjects.includes('"')
    ? `"${commonObjects.replace(/(["\\])/g, '\\$1')}"`
    : commonObjects;
  return existing ? `${quoted}${path.delimiter}${existing}` : quoted;
}

/**
 * Opens an isolated temporary object directory backed by the repository's real `.git/objects` via
 * `GIT_ALTERNATE_OBJECT_DIRECTORIES` so `merge-tree --write-tree` and temporary conflict snapshots never write
 * loose objects into the user's real repository.
 */
async function openScratchObjectStore(repository: string, runGit: AnalysisGit): Promise<ScratchObjectStore | null> {
  const commonRes = await runGit(repository, ['rev-parse', '--git-common-dir']);
  if (commonRes.status !== 0) return null;
  const raw = out(commonRes);
  if (!raw) return null;
  let commonDir = path.resolve(repository, raw);
  try { commonDir = fs.realpathSync.native(commonDir); } catch { /* Keep resolved. */ }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-wt-obj-'));
  const objects = path.join(dir, 'objects');
  fs.mkdirSync(objects, { recursive: true });
  const env: Record<string, string> = {
    GIT_OBJECT_DIRECTORY: objects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: formatAlternateObjectDirs(path.join(commonDir, 'objects')),
  };
  return {
    dir,
    objects,
    env,
    cleanup: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Best effort. */ } },
  };
}

/**
 * Resolves the repository's primary/base branch commit in priority order:
 * `origin/HEAD`, `main`, `master`, `init.defaultBranch`, `trunk`, `develop` (comparing local vs `origin/<name>`
 * and preferring whichever is ahead). Returns `null` when no default/base ref exists — never falls back to an
 * arbitrary feature branch checked out at primary `HEAD`.
 */
async function resolveBaseCommit(repository: string, runGit: AnalysisGit = defaultAnalysisGit): Promise<string | null> {
  const verify = async (ref: string): Promise<string | null> => {
    const res = await runGit(repository, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    return res.status === 0 ? out(res) || null : null;
  };
  const resolvePair = async (name: string): Promise<string | null> => {
    const [localSha, remoteSha] = await Promise.all([
      verify(`refs/heads/${name}`),
      verify(`refs/remotes/origin/${name}`),
    ]);
    if (localSha && remoteSha) {
      if (localSha === remoteSha) return localSha;
      const remoteAhead = await runGit(repository, ['merge-base', '--is-ancestor', localSha, remoteSha]);
      return remoteAhead.status === 0 ? remoteSha : localSha;
    }
    return localSha ?? remoteSha;
  };
  const seen = new Set<string>();
  const tryBranch = async (name: string | null): Promise<string | null> => {
    if (!name || seen.has(name) || name.startsWith('-') || /[\s\0]/.test(name)) return null;
    seen.add(name);
    return resolvePair(name);
  };
  const originHead = await runGit(repository, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  if (originHead.status === 0) {
    const ref = out(originHead);
    const name = ref.startsWith('refs/remotes/origin/') ? ref.slice('refs/remotes/origin/'.length) : null;
    const sha = await tryBranch(name);
    if (sha) return sha;
  }
  for (const name of ['main', 'master']) {
    const sha = await tryBranch(name);
    if (sha) return sha;
  }
  const initBranch = await ownGit(repository, [...READONLY_ARGS, 'config', '--get', 'init.defaultBranch'], REVIEW_GIT_TIMEOUT, {
    env: { GIT_OPTIONAL_LOCKS: '0' },
  });
  if (initBranch.status === 0) {
    const sha = await tryBranch(out(initBranch));
    if (sha) return sha;
  }
  for (const name of ['trunk', 'develop']) {
    const sha = await tryBranch(name);
    if (sha) return sha;
  }
  return null;
}

/**
 * Whether `head` lies on `base`'s first-parent chain (e.g. a worktree started at an older commit of `main`).
 * Fails closed (returns `true`) on git errors, overflow, empty output, or hitting `--max-count=1000` without
 * finding `head`, so uncertain ancestry never produces a false `merged: true`.
 */
async function isFirstParentAncestor(
  repository: string,
  head: string,
  base: string,
  runGit: AnalysisGit = defaultAnalysisGit,
): Promise<boolean> {
  if (head === base) return true;
  const parent = await runGit(repository, ['rev-parse', '--verify', '--quiet', `${head}^1`]);
  if (parent.status !== 0 && parent.status !== 1) return true;
  const args = ['rev-list', '--first-parent', '--max-count=1000', base];
  if (parent.status === 0 && out(parent)) args.push(`^${out(parent)}`);
  const walk = await runGit(repository, args);
  if (walk.status !== 0 || walk.overflow) return true;
  const lines = out(walk).split('\n').filter(Boolean);
  if (!lines.length) return true;
  if (lines.includes(head)) return true;
  if (lines.length >= 1000) return true;
  return false;
}

/**
 * Checks whether `head` has already landed in `base`, covering regular/fast-forward merges (`merge-base --is-ancestor`)
 * and squash/rebase merges (via `git merge-tree --write-tree` against `<base>` first, then up to 23 older first-parent
 * commits of `base` batched in one `--stdin` call inside an isolated scratch object directory).
 * For an ancestor `head`, marks merged only if `head` is cleanly off `base`'s first-parent line (non-FF merge commit)
 * or if the worktree's HEAD reflog records actual work (`commit`/`merge`/`cherry-pick`/`revert`/`rebase (finish)`) on
 * a commit differing from the worktree's initial checkout commit that is an ancestor of `head`.
 */
export async function isMergedIntoBase(
  repository: string,
  head: string | null,
  base: string | null,
  worktreeFolder?: string,
  options?: { runGit?: AnalysisGit; objectStore?: ScratchObjectStore | null },
): Promise<boolean> {
  if (!head || !base) return false;
  const runGit = options?.runGit ?? defaultAnalysisGit;
  const ancestor = await runGit(repository, ['merge-base', '--is-ancestor', head, base]);
  if (ancestor.status === 0) {
    if (head !== base && !(await isFirstParentAncestor(repository, head, base, runGit))) return true;
    if (!worktreeFolder) return false;
    const reflog = await runGit(worktreeFolder, ['log', '-g', '--format=%H%x09%gs', '--max-count=64', 'HEAD']);
    if (reflog.status !== 0) return false;
    const entries = reflog.stdout.toString('utf8').split('\n').filter(Boolean).map(line => {
      const tab = line.indexOf('\t');
      return tab >= 0
        ? { oid: line.slice(0, tab).trim(), subject: line.slice(tab + 1).trim() }
        : { oid: line.trim(), subject: '' };
    }).filter(entry => /^[0-9a-f]{40,64}$/i.test(entry.oid));
    if (!entries.length) return false;
    const initial = entries[entries.length - 1].oid;
    const checked = new Set<string>();
    for (const entry of entries) {
      if (entry.oid === initial || checked.has(entry.oid) || !REFLOG_WORK.test(entry.subject)) continue;
      checked.add(entry.oid);
      if (entry.oid === head) return true;
      const inHead = await runGit(repository, ['merge-base', '--is-ancestor', entry.oid, head]);
      if (inHead.status === 0) return true;
    }
    return false;
  }
  if (ancestor.status !== 1) return false;
  const mbRes = await runGit(repository, ['merge-base', base, head]);
  if (mbRes.status !== 0) return false;
  const mb = out(mbRes);
  if (!mb) return false;
  // Guard against empty-diff branches (`head^{tree} === mb^{tree}`), which would otherwise match any commit's tree.
  const [headTreeRes, mbTreeRes] = await Promise.all([
    runGit(repository, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`]),
    runGit(repository, ['rev-parse', '--verify', '--quiet', `${mb}^{tree}`]),
  ]);
  if (headTreeRes.status !== 0 || mbTreeRes.status !== 0) return false;
  const headTree = out(headTreeRes);
  const mbTree = out(mbTreeRes);
  if (!headTree || headTree === mbTree) return false;
  const commitsRes = await runGit(repository, ['log', '--first-parent', '-n', String(REVIEW_BASE_COMMITS), '--format=%H %T', `${mb}..${base}`]);
  if (commitsRes.status !== 0) return false;
  const commits = out(commitsRes).split('\n').filter(Boolean).map(line => {
    const [commit, tree] = line.split(' ', 2);
    return commit && tree ? { commit, tree } : null;
  }).filter((item): item is { commit: string; tree: string } => item !== null);
  if (!commits.length) return false;
  const ownedStore = options?.objectStore === undefined ? await openScratchObjectStore(repository, runGit) : null;
  const store = options?.objectStore !== undefined ? options.objectStore : ownedStore;
  if (!store) return false;
  try {
    const [latest, ...older] = commits;
    const firstMerge = await runGit(repository, ['merge-tree', '--write-tree', '--no-messages', latest.commit, head], { env: store.env });
    if (firstMerge.status === 0 && out(firstMerge) === latest.tree) return true;
    if (!older.length) return false;
    const input = older.map(item => `${item.commit} ${head}\n`).join('');
    const batch = await runGit(repository, ['merge-tree', '--write-tree', '--no-messages', '--stdin'], { env: store.env, input });
    if (batch.status !== 0 || batch.overflow) return false;
    const records = batch.stdout.toString('utf8').split('\0\0');
    for (let i = 0; i < older.length && i < records.length; i += 1) {
      const record = records[i];
      if (!record) continue;
      const [status, tree] = record.split('\0');
      if (status === '1' && tree === older[i].tree) return true;
    }
    return false;
  } finally {
    ownedStore?.cleanup();
  }
}

interface InspectedWorktree {
  item: ReviewWorktreeAnalysisInput;
  head: string | null;
  uncommitted: number | undefined;
  merged: boolean;
  touched: Set<string>;
  untracked: string[];
  unmerged: boolean;
}

/** Reads HEAD, uncommitted count/paths, and committed paths changed vs `diffBase` for one worktree without touching its index. */
async function inspectWorktreeChanges(
  folder: string,
  base: string | null,
  diffBase: string | null,
  runGit: AnalysisGit,
  filterArgs: string[] | null,
): Promise<{
  head: string | null; uncommitted: number | undefined; touched: Set<string>; untracked: string[]; unmerged: boolean;
}> {
  const headRes = await runGit(folder, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  const head = headRes.status === 0 ? out(headRes) || null : null;
  const touched = new Set<string>();
  const untracked: string[] = [];
  let uncommitted: number | undefined;
  let unmerged = false;
  if (filterArgs !== null) {
    const statusRes = await runGit(folder, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { extra: filterArgs });
    if (statusRes.status === 0 && !statusRes.overflow) {
      uncommitted = 0;
      const entries = statusRes.stdout.toString('utf8').split('\0');
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        if (entry.length < 4) continue;
        const code = entry.slice(0, 2);
        const file = entry.slice(3);
        const orig = /[RC]/.test(code) ? entries[++index] : undefined;
        uncommitted += 1;
        if (file) touched.add(file);
        if (orig) touched.add(orig);
        if (code === '??' && file) untracked.push(file);
        if (UNMERGED_CODES.has(code)) unmerged = true;
      }
    }
  }
  if (diffBase && head && head !== diffBase) {
    const diffRes = await runGit(folder, ['diff', '--name-only', '-z', `${diffBase}...${head}`]);
    if (diffRes.status === 0 && !diffRes.overflow) {
      for (const file of listed(diffRes)) touched.add(file);
    }
  } else if (!base && head) {
    const diffRes = await runGit(folder, ['diff', '--name-only', '-z', `${head}~1..${head}`]);
    if (diffRes.status === 0 && !diffRes.overflow) {
      for (const file of listed(diffRes)) touched.add(file);
    }
  }
  return { head, uncommitted, touched, untracked, unmerged };
}

/**
 * Builds an unreferenced snapshot commit representing a dirty worktree's working state using a temporary private index
 * (`GIT_INDEX_FILE`) and isolated scratch object store (`GIT_OBJECT_DIRECTORY` + `GIT_ALTERNATE_OBJECT_DIRECTORIES`)
 * with repo-local attribute filters and split-index disabled, so neither the worktree's `.git/index` nor the
 * repository's `.git/objects` is ever modified. Returns `head` directly for clean/unmerged worktrees or on any failure.
 */
async function snapshotWorktree(
  inspected: InspectedWorktree,
  runGit: AnalysisGit,
  store: ScratchObjectStore,
  filterArgs: string[] | null,
): Promise<string | null> {
  const { item, head, uncommitted, untracked, unmerged } = inspected;
  if (!head) return null;
  if (!uncommitted || unmerged || filterArgs === null) return head;
  let scratch: string | null = null;
  try {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-wt-snap-'));
    const tmpIndex = path.join(scratch, 'index');
    const config = ['-c', 'core.splitIndex=false', '-c', 'splitIndex.sharedIndexExpire=never', ...filterArgs];
    const objEnv = store.env;
    const idxEnv = { ...objEnv, GIT_INDEX_FILE: tmpIndex };
    const idxPathRes = await runGit(item.path, ['rev-parse', '--git-path', 'index']);
    if (idxPathRes.status !== 0) return head;
    const ownIndex = path.resolve(item.path, out(idxPathRes));
    if (fs.existsSync(ownIndex)) {
      const time = Math.floor(fs.statSync(ownIndex).mtimeMs / 1000) - 1;
      fs.copyFileSync(ownIndex, tmpIndex);
      fs.utimesSync(tmpIndex, time, time);
    } else {
      const readRes = await runGit(item.path, ['read-tree', head], { env: idxEnv, extra: config });
      if (readRes.status !== 0) return head;
    }
    const addTracked = await runGit(item.path, ['add', '-u', '--', '.'], { env: idxEnv, extra: config });
    if (addTracked.status !== 0) return head;
    const smallUntracked: string[] = [];
    for (const rel of untracked) {
      if (smallUntracked.length >= REVIEW_SNAP_MAX_UNTRACKED) break;
      try {
        const st = fs.lstatSync(path.join(item.path, rel));
        if ((st.isFile() || st.isSymbolicLink()) && st.size <= REVIEW_SNAP_MAX_BYTES) smallUntracked.push(rel);
      } catch { /* File vanished or unreadable; skip. */ }
    }
    if (smallUntracked.length) {
      const addUntracked = await runGit(item.path, ['update-index', '--add', '-z', '--stdin'], {
        env: idxEnv,
        extra: config,
        input: `${smallUntracked.join('\0')}\0`,
      });
      if (addUntracked.status !== 0) return head;
    }
    const treeRes = await runGit(item.path, ['write-tree'], { env: idxEnv, extra: config });
    if (treeRes.status !== 0) return head;
    const tree = out(treeRes);
    const headTreeRes = await runGit(item.path, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`], { env: objEnv });
    if (headTreeRes.status === 0 && out(headTreeRes) === tree) return head;
    const commitRes = await runGit(item.path, [
      '-c', 'user.name=Poly', '-c', 'user.email=noreply@poly.invalid',
      'commit-tree', tree, '-p', head, '-m', 'Poly worktree conflict snapshot',
    ], { env: objEnv });
    return commitRes.status === 0 ? out(commitRes) || head : head;
  } catch {
    return head;
  } finally {
    if (scratch) try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* Best effort. */ }
  }
}

/** Whether two path sets share at least one relative file path. */
function sharesPath(a: Set<string>, b: Set<string>): boolean {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const file of small) if (large.has(file)) return true;
  return false;
}

/**
 * Computes pairwise cross-worktree file collisions for active worktrees in one repository using `git merge-tree`
 * against the repo's isolated scratch object store. Only pairs with overlapping touched paths are tested (capped at
 * `REVIEW_CONFLICT_PAIRS`), and dirty worktrees are snapshotted lazily into the same scratch object store.
 */
async function detectWorktreeConflicts(
  repository: string,
  group: InspectedWorktree[],
  conflictsById: Map<string, ReviewWorktreeConflict[]>,
  runGit: AnalysisGit,
  store: ScratchObjectStore,
  filterArgs: string[] | null,
): Promise<void> {
  const active = group.filter(entry => entry.head !== null && !(entry.merged && entry.uncommitted === 0));
  if (active.length < 2) return;
  const pairs: [InspectedWorktree, InspectedWorktree][] = [];
  for (let i = 0; i < active.length && pairs.length < REVIEW_CONFLICT_PAIRS; i += 1) {
    for (let j = i + 1; j < active.length && pairs.length < REVIEW_CONFLICT_PAIRS; j += 1) {
      if (sharesPath(active[i].touched, active[j].touched)) pairs.push([active[i], active[j]]);
    }
  }
  if (!pairs.length) return;
  const snapshots = new Map<string, Promise<string | null>>();
  const snapshotOf = (entry: InspectedWorktree): Promise<string | null> => {
    let pending = snapshots.get(entry.item.id);
    if (!pending) {
      pending = snapshotWorktree(entry, runGit, store, filterArgs);
      snapshots.set(entry.item.id, pending);
    }
    return pending;
  };
  for (const [a, b] of pairs) {
    const [snapA, snapB] = await Promise.all([snapshotOf(a), snapshotOf(b)]);
    if (!snapA || !snapB || snapA === snapB) continue;
    const merged = await runGit(repository, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', snapA, snapB], { env: store.env });
    if (merged.status !== 1 || merged.overflow) continue;
    const files = [...new Set(merged.stdout.toString('utf8').split('\0').slice(1).filter(Boolean))].sort();
    if (!files.length) continue;
    const push = (id: string, conflict: ReviewWorktreeConflict) => {
      const list = conflictsById.get(id) ?? [];
      list.push(conflict);
      conflictsById.set(id, list);
    };
    push(a.item.id, { withId: b.item.id, withName: b.item.name, files });
    push(b.item.id, { withId: a.item.id, withName: a.item.name, files });
  }
}

/**
 * On-demand analysis of managed worktrees: uncommitted counts, regular & squash-merge detection against each
 * repository's base branch, and pairwise cross-worktree file conflict detection. Never throws; sub-check failures
 * degrade gracefully per worktree. Runs via a bounded-concurrency read-only Git runner and an isolated scratch
 * object store so interactive Changes/Git reads never starve and `.git/objects` is never polluted.
 */
export async function analyzeReviewWorktrees(items: ReviewWorktreeAnalysisInput[]): Promise<Map<string, ReviewWorktreeAnalysis>> {
  const results = new Map<string, ReviewWorktreeAnalysis>();
  if (!items.length) return results;
  const runGit = createAnalysisGit();
  const canonicalRepo = (folder: string) => {
    try { return fs.realpathSync.native(folder); } catch { return path.resolve(folder); }
  };
  const groups = new Map<string, { repository: string; items: ReviewWorktreeAnalysisInput[] }>();
  for (const item of items) {
    const key = canonicalRepo(item.repository);
    const group = groups.get(key) ?? { repository: item.repository, items: [] };
    group.items.push(item);
    groups.set(key, group);
  }
  await Promise.all([...groups.values()].map(async ({ repository, items: repoItems }) => {
    const store = await openScratchObjectStore(repository, runGit).catch(() => null);
    try {
      const [base, filters] = await Promise.all([
        resolveBaseCommit(repository, runGit).catch(() => null),
        filterOverrides((args, extra) => runGit(repository, args, { extra })).catch(() => ({ error: 'filter check failed', overrides: undefined })),
      ]);
      const filterArgs = filters.overrides ?? null;
      let diffBase = base;
      if (diffBase === null) {
        const primaryHead = await runGit(repository, ['rev-parse', '--verify', '--quiet', 'HEAD']).catch(() => null);
        diffBase = primaryHead?.status === 0 ? out(primaryHead) || null : null;
      }
      const inspected = await Promise.all(repoItems.map(async (item): Promise<InspectedWorktree> => {
        try {
          const changes = await inspectWorktreeChanges(item.path, base, diffBase, runGit, filterArgs);
          const merged = await isMergedIntoBase(repository, changes.head, base, item.path, { runGit, objectStore: store }).catch(() => false);
          return { item, ...changes, merged };
        } catch {
          return { item, head: null, uncommitted: undefined, merged: false, touched: new Set(), untracked: [], unmerged: false };
        }
      }));
      const conflictsById = new Map<string, ReviewWorktreeConflict[]>();
      if (inspected.length >= 2 && store) {
        await detectWorktreeConflicts(repository, inspected, conflictsById, runGit, store, filterArgs).catch(() => {});
      }
      for (const entry of inspected) {
        const conflicts = conflictsById.get(entry.item.id);
        results.set(entry.item.id, {
          ...(entry.uncommitted !== undefined ? { uncommitted: entry.uncommitted } : {}),
          merged: entry.merged,
          ...(conflicts?.length ? { conflicts } : {}),
        });
      }
    } catch { /* Repository-level failure: degrade gracefully without failing reviewWorktrees. */ }
    finally {
      store?.cleanup();
    }
  }));
  return results;
}
function gitDirOf(folder: string): string | null {
  const dotGit = path.join(folder, '.git');
  try {
    const stat = fs.statSync(dotGit);
    if (stat.isDirectory()) return dotGit;
    if (!stat.isFile() || stat.size > 4096) return null;
    return namedGitDir(folder, fs.readFileSync(dotGit, 'utf8'));
  } catch {
    return null;
  }
}
/** The folder a `.git` file's `gitdir:` line names, from the folder that holds it; null where it names none. */
const namedGitDir = (folder: string, text: string): string | null => {
  const named = /^gitdir:\s*(.+?)\s*$/m.exec(text)?.[1];
  return named ? path.resolve(folder, named) : null;
};
/** A linked worktree's Git files are a folder under its repository's `.git/worktrees/`. */
const WORKTREE_GIT_DIR = /[\\/]\.git[\\/]worktrees[\\/][^\\/]+[\\/]?$/;

/**
 * Reads the branch that `HEAD` of the folder's working tree points to, or the first seven characters of its commit when
 * detached, directly from Git's files (following a linked worktree's `.git` file). Walks upward from `folder` as Git
 * does, so a subfolder of a repository shows its branch too; returns null if no parent folder holds a `.git`.
 */
export function readHead(folder: string): { branch: string | null; commit: string | null } | null {
  const tree = treeOf(folder);
  if (!tree) return null;
  let head: string;
  try { head = fs.readFileSync(path.join(tree.gitDir, 'HEAD'), 'utf8').trim(); } catch { return null; }
  const ref = /^ref:\s*(\S+)$/.exec(head)?.[1];
  if (ref) return { branch: ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref, commit: null };
  return /^[0-9a-f]{7,64}$/i.test(head) ? { branch: null, commit: head.slice(0, 7).toLowerCase() } : null;
}

// ---- Working trees, project membership, and display names ------------------------------------------------------------

/** Where a folder stands in Git: `top`, the top folder of its working tree; `gitDir`, that tree's own Git files; `main`,
 *  the top folder of the repository's main checkout (the parent of its common Git folder), which is `top` itself unless
 *  `linked`, a linked worktree of it. */
export interface TreeOf { top: string; gitDir: string; main: string; linked: boolean }

/**
 * Finds the working tree `folder` belongs to directly from Git's files without spawning Git: the nearest ancestor
 * holding a `.git` (directory, or file whose `gitdir:` names one), resolving a linked worktree's main checkout via its
 * `commondir` (gitrepository-layout). Returns null if none is found. A `.git` directory without `HEAD` is skipped.
 */
export function treeOf(folder: string): TreeOf | null {
  for (let at = path.resolve(folder); ; at = path.dirname(at)) {
    const gitDir = gitDirOf(at);
    if (gitDir && fs.existsSync(path.join(gitDir, 'HEAD'))) {
      let common = gitDir;
      try { common = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()); } catch { /* Its own. */ }
      const linked = common !== gitDir && WORKTREE_GIT_DIR.test(gitDir);
      // A common Git folder named `.git` sits in its main checkout; a bare one has none, and the tree stands for itself.
      const main = linked && path.basename(common) === '.git' ? path.dirname(common) : at;
      return { top: at, gitDir, main, linked };
    }
    if (path.dirname(at) === at) return null;
  }
}

/**
 * Finds which folder among `folders` (the projects' folders) holds `folder`: the longest path matching or containing it;
 * if none matches and `folder` is in a linked worktree, resolves the equivalent path in that worktree's main checkout so
 * worktrees created anywhere (Codex, Orca, Claude Code, `git worktree add`, Poly) map to their repository's project.
 * Compares both given and real paths. Returns null if nothing matches.
 */
export function holderFolder(folder: string, folders: readonly string[]): string | null {
  return holderFinder(folders)(folder);
}

/** `holderFolder` for many folders against the same `folders`: those resolved once (`realpathSync` each), then one
 *  answer per folder asked. History's listing asks it for every session (`ProjectService.holderResolver`). */
export function holderFinder(folders: readonly string[]): (folder: string) => string | null {
  const real = (value: string) => { try { return fs.realpathSync(value); } catch { return path.resolve(value); } };
  const candidates = folders.flatMap(item => { const resolved = path.resolve(item); const actual = real(item); return actual === resolved ? [[item, resolved]] : [[item, resolved], [item, actual]]; });
  const longest = (at: string): string | null => {
    let best: [string, string] | null = null;
    for (const [item, place] of candidates) {
      if ((at === place || at.startsWith(`${place}${path.sep}`)) && (!best || place.length > best[1].length)) best = [item, place];
    }
    return best ? best[0] : null;
  };
  return folder => {
    const given = path.resolve(folder);
    const found = longest(given) ?? longest(real(folder));
    if (found) return found;
    const tree = treeOf(folder);
    if (!tree?.linked) return null;
    const inside = path.relative(tree.top, real(folder));
    const there = inside && !inside.startsWith('..') ? path.join(tree.main, inside) : tree.main;
    return longest(there) ?? longest(real(there));
  };
}

/** One working tree of a repository, as `git worktree list --porcelain` gives it, with its one name (`treeName`). */
export interface WorkingTree { top: string; branch: string | null; head: string | null; primary: boolean; name: string; prunable: boolean; locked: boolean; lockReason: string | null }

/**
 * Computes a consistent display name for a working tree: its branch name; else, for a Poly-created chat worktree, that
 * chat's title (`made`); else its folder name. The main checkout is marked `primary` alongside its name.
 */
export function treeName(tree: { top: string; branch: string | null }, made?: string | null): string {
  return tree.branch?.replace(/^refs\/heads\//, '') || made?.trim() || path.basename(tree.top) || tree.top;
}

/**
 * Lists a repository's working trees via `git worktree list --porcelain -z`, with the main checkout first and marked
 * `primary`, each with its branch, commit, and display name (`made` maps a Poly worktree top path to its chat title).
 * Throws in Git's words on failure. Preserves symlinked path prefixes from `folder` (e.g. `/tmp/x` vs `/private/tmp/x`)
 * so returned paths stay consistent with the project's configured path.
 */
export async function workingTrees(folder: string, made: (top: string) => string | null = () => null): Promise<WorkingTree[]> {
  const listedTrees = await gitIn(folder)(['worktree', 'list', '--porcelain', '-z']);
  if (listedTrees.status !== 0) throw refusal(listedTrees);
  // Each folder from `folder` up whose real path is another, nearest first: the forms a top is written back in.
  const forms: [string, string][] = [];
  for (let at = path.resolve(folder); ; at = path.dirname(at)) {
    let real = at;
    try { real = fs.realpathSync.native(at); } catch { /* Not there: as named. */ }
    if (real !== at) forms.push([real, at]);
    if (at === path.dirname(at)) break;
  }
  const asNamed = (top: string) => {
    const form = forms.find(([real]) => top === real || top.startsWith(`${real}/`));
    return form ? form[1] + top.slice(form[0].length) : top;
  };
  const trees: WorkingTree[] = [];
  let tree: Partial<WorkingTree> & { bare?: boolean } | null = null;
  // Git lists the main working tree first (git-worktree, "list"); a bare one has no checkout, and is not a tree to show.
  let first = true;
  const done = () => {
    if (tree?.top && !tree.bare) {
      tree.top = asNamed(tree.top);
      const named = { top: tree.top, branch: tree.branch ?? null };
      trees.push({
        ...named, head: tree.head ?? null, primary: first, prunable: tree.prunable === true,
        locked: tree.locked === true, lockReason: tree.lockReason ?? null, name: treeName(named, made(tree.top)),
      });
    }
    if (tree) first = false;
    tree = null;
  };
  for (const field of listedTrees.stdout.toString('utf8').split('\0')) {
    if (!field) { done(); continue; }
    if (field.startsWith('worktree ')) { done(); tree = { top: field.slice('worktree '.length) }; continue; }
    if (!tree) continue;
    if (field.startsWith('HEAD ')) tree.head = field.slice('HEAD '.length);
    else if (field.startsWith('branch ')) tree.branch = field.slice('branch '.length).replace(/^refs\/heads\//, '');
    else if (field === 'bare') tree.bare = true;
    else if (field === 'locked') { tree.locked = true; tree.lockReason = null; }
    else if (field.startsWith('locked ')) { tree.locked = true; tree.lockReason = field.slice('locked '.length) || null; }
    else if (field.startsWith('prunable')) tree.prunable = true;
  }
  done();
  return trees;
}

/** Whether `folder` is a linked Git worktree of another folder (its `.git` is a file pointing under `.git/worktrees/`). */
export function isLinkedWorktree(folder: string): boolean {
  const dotGit = path.join(folder, '.git');
  try { if (!fs.statSync(dotGit).isFile()) return false; } catch { return false; }
  const gitDir = gitDirOf(folder);
  return gitDir !== null && WORKTREE_GIT_DIR.test(gitDir);
}

/**
 * Asynchronous version of `isLinkedWorktree`, used when scanning many folders concurrently (`src/importer.ts`, `look`)
 * where some may reside on slow disks or network shares.
 */
export async function isLinkedWorktreeAsync(folder: string): Promise<boolean> {
  const dotGit = path.join(folder, '.git');
  const stat = await fs.promises.stat(dotGit).catch(() => null);
  if (!stat?.isFile() || stat.size > 4096) return false;
  const gitDir = namedGitDir(folder, await fs.promises.readFile(dotGit, 'utf8').catch(() => ''));
  return gitDir !== null && WORKTREE_GIT_DIR.test(gitDir);
}

// ---- Handing a chat and its uncommitted changes between its project's folder and its worktree ------------------------

/** Runs the user's own Git in `folder` with a checkout timeout; throws in Git's words on failure. */
const gitAt = (folder: string) => async (args: string[], options: Parameters<typeof ownGit>[3] = {}): Promise<GitResult> => {
  const result = await ownGit(folder, args, LONG, options);
  if (result.status !== 0) throw refusal(result);
  return result;
};
/** The checkout's top folder, by its real path. */
const topFolder = async (folder: string): Promise<string> => fs.realpathSync.native(out(await gitAt(folder)(['rev-parse', '--show-toplevel'])));
/** The checkout's HEAD commit, null where it has none; the branch it is on, null where it is on none. */
const headOf = async (folder: string): Promise<string | null> => {
  const read = await ownGit(folder, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  return read.status === 0 ? out(read) || null : null;
};
const branchOf = async (folder: string): Promise<string | null> => {
  const read = await ownGit(folder, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  return read.status === 0 ? out(read) || null : null;
};
/** The repository's shared Git folder, by its real path, from a checkout's top: every checkout of one repository has the same. */
const commonDirOf = async (top: string): Promise<string> => fs.realpathSync.native(path.resolve(top, out(await gitAt(top)(['rev-parse', '--git-common-dir']))));
/** Whether the checkout holds anything staged, changed, or untracked that Git does not ignore. */
const hasChanges = async (top: string): Promise<boolean> =>
  (await gitAt(top)(['status', '--porcelain=v1', '--untracked-files=normal', '-z'], { whole: true })).stdout.length > 0;

/** Before stash resets the source or checkout/apply writes the destination, protect files outside each index,
 * including ignored files. Git's checkout (and read-tree dry-run) permits overwriting ignored files. Read names
 * only, including file/directory collisions; unrelated ignored files do not prevent a hand-off. */
async function protectHandoffFiles(source: string, destination: string | null): Promise<void> {
  const head = listed(await gitAt(source)(['ls-tree', '-r', '--name-only', '-z', 'HEAD'], { whole: true }));
  const incoming = destination === null ? [] : listed(await gitAt(source)(['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { whole: true }));
  for (const [top, writes] of [[source, head], ...(destination === null ? [] : [[destination, [...head, ...incoming]]])] as [string, string[]][]) {
    const files = listed(await gitAt(top)(['ls-files', '--others', '-z'], { whole: true }));
    const ignoreCase = await ownGit(top, ['config', '--bool', '--get', 'core.ignorecase']);
    if (ignoreCase.status !== 0 && ignoreCase.status !== 1) throw refusal(ignoreCase);
    const key = (file: string) => out(ignoreCase) === 'true' ? file.replace(/\/$/, '').toLowerCase() : file.replace(/\/$/, '');
    const paths = new Set(writes.map(key));
    const parents = new Set<string>();
    for (const file of paths) for (let parent = path.posix.dirname(file); parent !== '.'; parent = path.posix.dirname(parent)) parents.add(parent);
    for (const file of files) {
      let at = key(file);
      let overlaps = parents.has(at);
      for (; at !== '.' && !overlaps; at = path.posix.dirname(at)) overlaps = paths.has(at);
      if (overlaps) throw conflict(`A hand-off would overwrite or remove ${file} in ${top}, which Git does not track. Move it out of the way before handing off.`);
    }
  }
}

/** Whether `branch` is checked out in a checkout of the repository other than those of `except` (`git worktree list --porcelain`). */
async function checkedOutElsewhere(top: string, branch: string, except: string[]): Promise<boolean> {
  const real = (folder: string) => { try { return fs.realpathSync.native(folder); } catch { return folder; } };
  const list = out(await gitAt(top)(['worktree', 'list', '--porcelain'], { whole: true }));
  return list.split(/\n\n+/).some(block => {
    const lines = block.split('\n');
    const place = lines.find(line => line.startsWith('worktree '))?.slice('worktree '.length);
    return place !== undefined && lines.includes(`branch refs/heads/${branch}`) && !except.includes(real(place));
  });
}

/** Finds the stash entry (`stash@{n}`) holding `commit` via `git stash list`, or null if not found. */
async function stashEntry(top: string, commit: string): Promise<string | null> {
  const list = await ownGit(top, ['stash', 'list', '--format=%H %gd'], LONG, { whole: true });
  if (list.status !== 0) return null;
  for (const line of out(list).split('\n')) {
    const [held, entry] = line.trim().split(/\s+/, 2);
    if (held === commit && entry) return entry;
  }
  return null;
}
/** Message noting where the user's uncommitted changes are saved in Git's stash. */
const keptIn = (commit: string) => `Your uncommitted changes are kept in Git's stash as ${commit.slice(0, 7)} (git stash list).`;

/**
 * Stashes uncommitted changes via `git stash push --include-untracked` in the checkout's top folder, checking `refs/stash`
 * before and after so "nothing to stash" needs no text parsing. Returns the stash commit, or null if nothing was stashed.
 * On failure, includes where the changes are if Git created a stash before stopping.
 */
async function stashPush(top: string, message: string): Promise<string | null> {
  const ref = async () => {
    const read = await ownGit(top, ['rev-parse', '--verify', '--quiet', 'refs/stash']);
    return read.status === 0 ? out(read) : null;
  };
  const before = await ref();
  // Without `--literal-pathspecs`, which Git hands to the `git clean` the push runs: under it that clean matches nothing,
  // and the untracked files, stashed, would stay behind as well.
  const pushed = await ownGit(top, ['stash', 'push', '--include-untracked', '-m', message], LONG, { literal: false });
  const after = await ref();
  const made = after !== null && after !== before ? after : null;
  if (pushed.status !== 0) throw conflict([refusal(pushed).message, ...(made ? [keptIn(made)] : [])].join(' '));
  return made;
}

/**
 * Applies a stashed commit with `git stash apply --index` onto a clean index, refusing if staged changes already exist.
 */
async function stashApply(top: string, commit: string): Promise<void> {
  const staged = await ownGit(top, ['diff-index', '--cached', '--quiet', '--ignore-submodules=none', 'HEAD', '--']);
  if (staged.status === 1) throw conflict('Commit or stash the existing staged changes before restoring the saved index.');
  if (staged.status !== 0) throw refusal(staged);
  await gitAt(top)(['stash', 'apply', '--index', commit]);
}
/** Pops the stash entry holding `commit` during rollback via `git stash pop --index`; returns an error message or null. */
async function stashPop(top: string, commit: string): Promise<string | null> {
  const entry = await stashEntry(top, commit);
  if (entry === null) return `Git's stash no longer holds ${commit.slice(0, 7)}.`;
  const popped = await ownGit(top, ['stash', 'pop', '--index', entry], LONG);
  return popped.status === 0 ? null : refusal(popped).message;
}
/** After the changes were applied, the stash entry that held them dropped; a drop that fails leaves a second copy, and is logged. */
async function stashDrop(top: string, commit: string): Promise<void> {
  const entry = await stashEntry(top, commit);
  const dropped = entry === null ? null : await ownGit(top, ['stash', 'drop', entry]);
  if (dropped && dropped.status !== 0) console.error(`Poly applied the stash ${commit} and could not drop it: ${refusal(dropped).message}`);
}

/**
 * Builds the error for an aborted hand-off after rollback: the failing step's message, any rollback failures, and
 * where the user's uncommitted changes remain if still held in Git's stash.
 */
async function stopped(words: string, problems: string[], top: string, stash: string | null): Promise<Error> {
  const held = stash !== null && await stashEntry(top, stash) !== null;
  return conflict([words, ...(problems.length ? [`Some cleanup steps could not be completed. ${problems.join(' ')}`] : []), ...(held ? [keptIn(stash)] : [])].join(' '));
}

/**
 * Hands off work from a chat's worktree at `worktreePath` to its project's local folder on `branch`, ordered so that
 * the user's changes always live either in a checkout or in Git's stash:
 * (0) Pre-flight checks without mutating anything: resolve worktree HEAD and branch, ensure `branch` is not checked out
 *     in a third worktree, ensure the local folder is clean, and ensure an existing `branch` points to the worktree's commit.
 * (1) Stash uncommitted changes in the worktree (`stashPush`).
 * (2) Detach the worktree (`git checkout --detach`) if it is on a branch so the local folder can check it out.
 * (3) Create `branch` at the worktree's commit if needed and check it out locally.
 * (4) Apply uncommitted changes locally (`stashApply`) and drop the stash entry.
 * Any failed step rolls back prior steps (local folder first, then worktree branch and stash). The worktree remains
 * detached and clean for a future hand-off back.
 */
export async function handOffToLocal(projectPath: string, worktreePath: string, chatId: string, branch: string): Promise<void> {
  const name = typeof branch === 'string' ? branch.trim() : '';
  if (!name) throw new PolyError('invalid', 'Enter a branch name');
  if (name.endsWith('/')) throw new PolyError('invalid', 'Branch name cannot end with “/”');
  if (name.startsWith('-') || name.length > 255) throw new PolyError('invalid', `${name} is not a branch name Poly can check out.`);
  if (!isDirectory(projectPath)) throw new PolyError('unavailable', 'No local workspace found for this worktree');
  if (!isDirectory(worktreePath)) throw new PolyError('unavailable', 'Unable to resolve the current worktree');
  const [source, local] = await Promise.all([topFolder(worktreePath), topFolder(projectPath)]);
  if (source === local || await commonDirOf(source) !== await commonDirOf(local)) throw new PolyError('invalid', 'No local workspace found for this worktree');
  if ((await ownGit(local, ['check-ref-format', `refs/heads/${name}`])).status !== 0) throw new PolyError('invalid', `${name} is not a valid branch name.`);
  // (0)
  const commit = await headOf(source);
  if (commit === null) throw conflict('Unable to resolve worktree HEAD commit');
  const [sourceBranch, localBranch, localHead] = await Promise.all([branchOf(source), branchOf(local), headOf(local)]);
  if (await checkedOutElsewhere(local, name, [source, local])) throw conflict('Branch is already checked out in another worktree.');
  if (await hasChanges(local)) throw conflict('Stash or commit your local changes to hand off.');
  const existing = await ownGit(local, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]);
  if (existing.status === 0 && out(existing) !== commit) throw conflict(`Branch “${name}” already exists at a different commit.`);
  await protectHandoffFiles(source, local);
  // (1)
  const stash = await stashPush(source, `Poly hand-off of chat ${chatId} to local`);
  const problems: string[] = [];
  const back = async (folder: string, args: string[]) => {
    const undone = await ownGit(folder, args, LONG);
    if (undone.status !== 0) problems.push(refusal(undone).message);
  };
  const backInWorktree = async () => {
    if (sourceBranch !== null) await back(source, ['checkout', sourceBranch, '--']);
    if (stash !== null) {
      const popped = await stashPop(source, stash);
      if (popped) problems.push(popped);
    }
  };
  // (2)
  if (sourceBranch !== null) {
    const detached = await ownGit(source, ['checkout', '--detach', commit], LONG);
    if (detached.status !== 0) {
      await backInWorktree();
      throw await stopped(refusal(detached).message, problems, local, stash);
    }
  }
  // (3)
  let switched = false;
  if (localBranch !== name) {
    const made = existing.status === 0 ? null : await ownGit(local, ['branch', name, commit]);
    const checkedOut = made && made.status !== 0 ? made : await ownGit(local, ['checkout', name, '--'], LONG);
    if (checkedOut.status !== 0) {
      await backInWorktree();
      throw await stopped(refusal(checkedOut).message, problems, local, stash);
    }
    switched = true;
  }
  // (4)
  if (stash !== null) {
    try {
      await stashApply(local, stash);
    } catch (error) {
      if (switched && localBranch !== null) await back(local, ['checkout', localBranch, '--']);
      else if (switched && localHead !== null) await back(local, ['checkout', '--detach', localHead]);
      await backInWorktree();
      throw await stopped((error as Error).message, problems, local, stash);
    }
    await stashDrop(local, stash);
  }
}

/**
 * Hands off work from the chat's project folder to its worktree (reusing `had` if its directory still exists, else
 * creating a new one):
 * (0) Pre-flight checks: resolve the local folder's commit; if reusing a worktree at another commit, ensure that commit
 *     is reachable from a ref or is an ancestor of local HEAD so no commits are orphaned.
 * (1) Create a new worktree (`createWorktree`) or reuse the existing one.
 * (2) Stash uncommitted changes in the local folder (`stashPush`).
 * (3) If reusing a worktree that has its own uncommitted changes, stash them there and report where they were saved
 *     (`stashed`) on success.
 * (4) If the reused worktree is at a different commit, `git checkout --detach` to the local folder's commit.
 * (5) Apply the local folder's stashed changes to the worktree (`stashApply`) and drop that stash entry.
 * Any failure rolls back prior steps (restoring the reused worktree or removing a newly created one, then popping the
 * local stash). Returns the worktree, whether it was newly created, any skipped copy list, and any stashed note.
 */
export async function handOffToWorktree(projectPath: string, chatId: string, root: string, had: Worktree | null, start: { fetch?: boolean } = {}): Promise<{ worktree: Worktree; made: boolean; refused: string[]; fetchWarning?: string; stashed?: string }> {
  if (!isDirectory(projectPath)) throw new PolyError('unavailable', `The folder ${projectPath} is missing.`);
  const { top, head } = await startOf(projectPath);
  if (top === null) throw new PolyError('invalid', 'This project is not in a Git repository, so a chat cannot have its own worktree.');
  if (head === null) throw new PolyError('invalid', 'This repository has no commit yet, so a worktree has nothing to start from.');
  const local = fs.realpathSync.native(top);
  // (0)
  const branch = await branchOf(local) ?? '';
  // The checkout the work goes to: its top, the chat's folder in it, its commit.
  let target: { top: string; folder: string; at: string | null } | null = null;
  if (had !== null && isDirectory(had.path)) {
    const wt = await topFolder(had.path);
    if (wt === local || !isLinkedWorktree(wt) || await commonDirOf(wt) !== await commonDirOf(local)) throw conflict('This chat’s worktree is not a worktree of its project’s repository.');
    const at = await headOf(wt);
    if (at !== null && at !== head && (await ownGit(wt, ['merge-base', '--is-ancestor', at, head])).status !== 0
      && !out(await gitAt(wt)(['for-each-ref', '--count=1', '--format=%(refname)', '--contains', at]))) {
      throw conflict('This chat’s worktree has commits that no branch holds. Create a branch there before handing the chat to it.');
    }
    target = { top: wt, folder: had.path, at };
  }
  await protectHandoffFiles(local, target?.top ?? null);
  // (1)
  let made: Awaited<ReturnType<typeof createWorktree>> | null = null;
  if (target === null) {
    made = await createWorktree(projectPath, chatId, root, start);
    target = { top: await topFolder(made.worktree.path), folder: made.worktree.path, at: head };
  }
  const into = target;
  const problems: string[] = [];
  let moved = false;
  const undoTarget = async () => {
    const undone = made ? await ownGit(projectPath, ['worktree', 'remove', '--force', into.top], LONG)
      : moved && into.at !== null ? await ownGit(into.top, ['checkout', '--quiet', '--detach', into.at], LONG) : null;
    if (undone && undone.status !== 0) problems.push(refusal(undone).message);
    else if (made) try { fs.rmdirSync(path.dirname(into.top)); } catch { /* Not empty. */ }
  };
  // (2)
  let stash: string | null;
  try {
    stash = await stashPush(local, `Poly hand-off of chat ${chatId} to its worktree`);
  } catch (error) {
    await undoTarget();
    throw await stopped((error as Error).message, problems, local, null);
  }
  const backInFolder = async () => {
    if (stash === null) return;
    const popped = await stashPop(local, stash);
    if (popped) problems.push(popped);
  };
  // (3)
  let kept: string | null = null;
  if (!made && await hasChanges(into.top)) {
    try {
      kept = await stashPush(into.top, `Poly hand-off of chat ${chatId}: the changes that were in its worktree`);
    } catch (error) {
      await backInFolder();
      throw await stopped((error as Error).message, problems, local, stash);
    }
  }
  const keptWords = (commit: string) => `The changes that were in this chat’s worktree are kept in Git’s stash as ${commit.slice(0, 7)} (git stash list).`;
  const backInTarget = async () => {
    await undoTarget();
    if (kept === null) return;
    const popped = await stashPop(into.top, kept);
    if (popped) problems.push(popped, ...(await stashEntry(into.top, kept) !== null ? [keptWords(kept)] : []));
  };
  // (4)
  if (into.at !== null && into.at !== head) {
    const checkedOut = await ownGit(into.top, ['checkout', '--quiet', '--detach', head], LONG);
    if (checkedOut.status !== 0) {
      await backInTarget();
      await backInFolder();
      throw await stopped(refusal(checkedOut).message, problems, local, stash);
    }
    moved = true;
  }
  // (5)
  if (stash !== null) {
    try {
      await stashApply(into.top, stash);
    } catch (error) {
      // The failed apply's own writes go first, so that the worktree's changes pop back onto the tree they came from.
      const cleaned = await ownGit(into.top, ['reset', '--hard', '--quiet'], LONG);
      if (cleaned.status !== 0) problems.push(refusal(cleaned).message);
      await backInTarget();
      await backInFolder();
      throw await stopped((error as Error).message, problems, local, stash);
    }
    await stashDrop(local, stash);
  }
  fs.mkdirSync(into.folder, { recursive: true });
  return { worktree: { path: into.folder, branch }, made: made !== null, refused: made?.refused ?? [], ...(made?.fetchWarning ? { fetchWarning: made.fetchWarning } : {}),
    ...(kept !== null ? { stashed: keptWords(kept) } : {}) };
}
