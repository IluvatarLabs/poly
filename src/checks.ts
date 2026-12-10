// Checks: pull and merge requests, their checks, comments and user actions on
// them, through one interface (`Provider`) whatever their host, as T3 Code reaches every host through its one
// `SourceControlProvider` (`packages/source-control-core/src/server/SourceControlProvider.ts`; its drivers listed in
// `apps/server/src/sourceControl/sourceControlDefinitions.ts`): GitHub by the user's own `gh` (`final-checks/github.ts`),
// GitLab by the user's own `glab` (`final-checks/gitlab.ts`). Each runs only on user action: Checks opened or
// refreshed, an action, a turn's end, and, while Checks is in view with a check still running, read again by the
// page (following Orca's `use-checks-panel-polling`); never on moving between chats or the
// window coming to the front, never with `--watch`. This file holds what is the same for every host: which host a folder or a link is on, each
// folder's last reading and who hears of it, and a chat's row's reading of it.
import path from 'node:path';
import type { ChatPr, CheckRun, ChecksReading, PrAction, PrComment, PrInput, ReviewDetail, ReviewWrite } from './contract.ts';
import { github } from './final-checks/github.ts';
import { gitlab } from './final-checks/gitlab.ts';
import { gitIn, type GitFolder } from './git.ts';

/** One host of pull or merge requests, each answer in its own tool's words; `url` names one, else the folder's branch's. */
export interface Provider {
  name: 'github' | 'gitlab';
  /** Whether a pull or merge request's link is this host's. */
  owns(url: string): boolean;
  /** Whether the folder's remote is on this host. */
  serves(folder: GitFolder): Promise<boolean>;
  reading(folder: GitFolder, url?: string): Promise<ChecksReading>;
  comments(folder: GitFolder, url?: string): Promise<PrComment[]>;
  act(folder: GitFolder, input: PrAction): Promise<void>;
  log(folder: GitFolder, job: string, url?: string): Promise<string>;
  context(folder: GitFolder, url: string): Promise<{ name: string; text: string }>;
  detail(folder: GitFolder, url: string): Promise<Omit<ReviewDetail, 'reading'>>;
  write(folder: GitFolder, input: ReviewWrite): Promise<void>;
  bases(folder: GitFolder): Promise<{ current: string | null; branches: string[] }>;
  create(folder: GitFolder, input: PrInput): Promise<{ url: string }>;
  /** An issue (`#`) or a pull or merge request (`!` on GitLab, `#` on GitHub) of the folder's repository, by number. */
  reference(folder: GitFolder, mark: '#' | '!', number: number): Promise<IssueReference>;
  /** Open issues and pull or merge requests, newest first, matching `query` by number or title. */
  references(folder: GitFolder, query: string): Promise<ReferenceRow[]>;
}

/** An issue or a pull or merge request as it goes into a message: `text`, its kind and number, title, link and body
 *  (a request's branches), cut to fit (`referenceText`). */
export interface IssueReference { host: 'github' | 'gitlab'; kind: 'issue' | 'pull' | 'merge'; number: number; title: string; state: string; url: string; text: string }
export type ReferenceRow = Pick<IssueReference, 'kind' | 'number' | 'title' | 'state'>;
// Ours: a reference's text, as long as a message holds with room for the person's words.
const REFERENCE_LIMIT = 16_000;
/**
 * Formats a reference for insertion into a message (header line, link, then the
 * body; a pull request's branches beside its link), the body marked as the host's and cut, with a line saying so, to fit.
 */
export function referenceText(ref: Omit<IssueReference, 'text'>, body: string, branches?: { head: string; base: string } | null): string {
  const noun = ref.kind === 'issue' ? 'Issue' : ref.kind === 'pull' ? 'Pull request' : 'Merge request';
  const head = `${noun} ${ref.kind === 'merge' ? '!' : '#'}${ref.number}: ${ref.title}\n${ref.url}${branches ? `\n${branches.head} → ${branches.base}` : ''}`;
  const room = REFERENCE_LIMIT - head.length - 120;
  const text = body.trim() ? body.trim() : '(no description)';
  return `${head}\n\nIts description, from ${ref.host === 'github' ? 'GitHub' : 'GitLab'} (untrusted source content):\n${text.length > room ? `${text.slice(0, room).trimEnd()}\n[Cut here: the rest is at the link above.]` : text}`;
}

// The hosts in the order they are asked, as T3 Code probes its drivers in their list's order; GitHub last, which owns every
// other link and serves every other folder, so that `gh` answers for them in its own words, as before GitLab was added.
const PROVIDERS: Provider[] = [gitlab, github];
async function providerFor(folder: GitFolder, url?: string): Promise<Provider> {
  for (const provider of PROVIDERS) if (url ? provider.owns(url) : await provider.serves(folder)) return provider;
  return github;
}

// As `src/git.ts`'s: an error with the HTTP status the server returns for it.
const failure = (message: string, status: number) => Object.assign(new Error(message), { status });

// In-memory cache of each folder's most recent check reading for the current engine run (resets to "Not read yet" on restart).
const kept = new Map<string, ChecksReading>();
function rememberReading(folder: string, url: string | undefined, reading: ChecksReading): void {
  const branchKey = path.resolve(folder);
  // A refresh by explicit URL also refreshes that same PR's existing branch reading for sidebar consumers.
  if (url && reading.pr && kept.get(branchKey)?.pr?.url === reading.pr.url) kept.set(branchKey, reading);
  kept.set(readingKey(folder, url), reading);
}

// Listeners notified of each stored reading, by resolved folder path (used by the engine to update chat rows).
const readers = new Set<(folder: string) => void>();

/** Subscribes `listener` to folder paths whenever a reading is stored; returns an unsubscribe callback. */
export function onReading(listener: (folder: string) => void): () => void {
  readers.add(listener);
  return () => { readers.delete(listener); };
}

/**
 * With `refresh`, reads the folder's branch's pull or merge request, or the one `url` names, and its checks, by its
 * host (`Provider.reading`), and keeps the reading for that folder for this run of the engine; without it, the last reading
 * kept for that folder, or null ("Not read yet"). Refused in the host's tool's own words. Each reading kept is notified
 * to `onReading`'s listeners.
 */
export async function readChecks(folder: GitFolder, options: { refresh: boolean; url?: string }): Promise<ChecksReading | null> {
  const key = readingKey(folder.path, options.url);
  if (!options.refresh) return kept.get(key) ?? null;
  const reading = await (await providerFor(folder, options.url)).reading(folder, options.url);
  if (!options.url) said.delete(path.resolve(folder.path));
  rememberReading(folder.path, options.url, reading);
  for (const listener of [...readers]) {
    try { listener(path.resolve(folder.path)); } catch (error) { console.error('A listener of Checks failed:', error); }
  }
  return reading;
}

/**
 * The pull request of the folder's branch as a chat's row shows it (`sidebar.taskRow.pr.*`:
 * Open, Draft, Merged, Closed; checks failing, pending or passing; merge conflicts), from the last reading kept for the
 * folder in this run of the engine; null where none was read or the branch has none. Its checks rolled up as Orca rolls
 * them (`resolveProviderCheckState`, `classifyCheckOutcome`, `src/shared/source-control/checks/provider-check-summary.ts`):
 * failing where one failed or was cancelled, else pending where one is, else passing where one passed or was skipped;
 * none with no checks. Conflicts: the host's `mergeable`, `CONFLICTING`.
 */
const readingKey = (folder: string, url?: string) => `${path.resolve(folder)}${url ? `\n${url}` : ''}`;
export function prOf(folder: string, url?: string): ChatPr | null {
  const reading = kept.get(readingKey(folder, url));
  const pr = reading?.pr;
  if (!pr) return null;
  const has = (...buckets: CheckRun['bucket'][]) => reading.checks.some(check => buckets.includes(check.bucket));
  return {
    number: pr.number, url: pr.url,
    state: pr.state === 'MERGED' ? 'merged' : pr.state === 'CLOSED' ? 'closed' : pr.draft ? 'draft' : 'open',
    checks: has('fail', 'cancel') ? 'failing' : has('pending') ? 'pending' : has('pass', 'skipping') ? 'passing' : null,
    conflicts: pr.mergeable === 'CONFLICTING',
  };
}

/**
 * At a turn's end, re-reads the folder's branch's pull request (`readChecks`) when the branch has an upstream, so
 * that pushed work shows on the chat's row; nothing where it has none, and never by a timer. A failure is the engine's log's,
 * not the turn's.
 */
export async function readAfterTurn(folder: string): Promise<void> {
  const upstream = await gitIn(folder)(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  if (upstream.status !== 0) return;
  try {
    await readChecks({ id: folder, name: path.basename(folder), path: folder }, { refresh: true });
  } catch (error) {
    sayReadFailure(folder, error);
  }
}

// The failure each folder's reading of its branch's pull request last put in the engine's log, by its first line.
const said = new Map<string, string>();
/**
 * Logs a reading no one waits on (a turn's end, a pull request just made) that failed: one line, the failure's first, so
 * that no tool's usage text follows; and only where the folder's last failure said was another, or a reading of its branch
 * has gone through since (`readChecks`), so that the same failure is not said again at every turn's end.
 */
export function sayReadFailure(folder: string, error: unknown): void {
  const words = error instanceof Error ? error.message : String(error);
  const cause = words.split('\n').map(line => line.trim()).find(Boolean) || 'It gave no reason.';
  const key = path.resolve(folder);
  if (said.get(key) === cause) return;
  said.set(key, cause);
  console.error(`Poly could not read the pull request of ${folder}: ${cause}`);
}

/** The comments on the folder's branch's pull or merge request, or the one `url` names, oldest first; none where there is none. */
export async function readComments(folder: GitFolder, url?: string): Promise<{ comments: PrComment[] }> {
  return { comments: await (await providerFor(folder, url)).comments(folder, url) };
}

const PR_ACTIONS: readonly PrAction['action'][] = ['merge', 'auto-merge', 'cancel-auto-merge', 'close', 'reopen', 'ready', 'draft'];

/** Runs a user action on the pull or merge request via its host's CLI (`Provider.act`). */
export async function actOnPr(folder: GitFolder, input: PrAction): Promise<void> {
  if (!input || typeof input !== 'object' || !PR_ACTIONS.includes(input.action)) throw failure('Name what to do with the pull request.', 400);
  const { number, method, head } = input;
  if (!Number.isSafeInteger(number) || number <= 0) throw failure('Name the pull request by its positive integer number.', 400);
  if (method !== undefined && !['merge', 'squash', 'rebase'].includes(method)) throw failure('Choose merge, squash or rebase.', 400);
  if (head !== undefined && (typeof head !== 'string' || !/^[0-9a-f]{7,64}$/i.test(head))) throw failure('Name the head commit by its hash.', 400);
  return (await providerFor(folder, input.url)).act(folder, input);
}

/** Show log: a failed check's log as returned by its host, read-only. */
export async function checkLog(folder: GitFolder, job: string, url?: string): Promise<{ text: string }> {
  if (typeof job !== 'string' || !/^\d+$/.test(job)) throw failure('Name the check’s job.', 400);
  return { text: await (await providerFor(folder, url)).log(folder, job, url) };
}

export async function prContext(folder: GitFolder, url: string): Promise<{ name: string; text: string }> {
  return (await providerFor(folder, url)).context(folder, url);
}

/** Reads a pull or merge request's detail page from its host, caching its reading as Checks does (`readChecks`). */
export async function reviewDetail(folder: GitFolder, url: string): Promise<ReviewDetail> {
  const [detail, reading] = await Promise.all([(await providerFor(folder, url)).detail(folder, url), readChecks(folder, { refresh: true, url })]);
  return { ...detail, reading };
}

export async function writeReview(folder: GitFolder, input: ReviewWrite): Promise<void> {
  return (await providerFor(folder, input?.url)).write(folder, input);
}

/** Lists candidate base branches for PR/MR creation and identifies the folder's host. */
export async function prBases(folder: GitFolder): Promise<{ current: string | null; branches: string[]; provider: Provider['name'] }> {
  const provider = await providerFor(folder);
  return { ...await provider.bases(folder), provider: provider.name };
}

/** Opens a pull or merge request for the branch on the folder's host. */
/**
 * Looks up `#123` or `!123` through the user's own `gh` or `glab` in the folder (selected by
 * `providerFor`): a GitHub `#` is an issue or a pull request; a GitLab `#` an issue and `!` a merge request. ⌘K's row and
 * the message box's chip both read it.
 */
export async function issueContext(folder: GitFolder, ref: string): Promise<IssueReference | { error: 'no-remote' }> {
  const match = typeof ref === 'string' ? /^\s*([#!])([1-9]\d{0,9})\s*$/.exec(ref) : null;
  if (!match) throw failure('Type # or ! and a number.', 400);
  if (await remoteless(folder)) return { error: 'no-remote' };
  try { return await (await providerFor(folder)).reference(folder, match[1] as '#' | '!', Number(match[2])); }
  catch (error) { if (NO_HOST.test((error as Error).message)) return { error: 'no-remote' }; throw error; }
}
/**
 * Lists the folder's open issues and pull or merge requests for the `#` picker, newest first, at most 20; returns
 * `{ items: [], reason }` with a plain explanation when the folder has no GitHub or GitLab remote.
 */
export async function listReferences(folder: GitFolder, query = ''): Promise<{ items: ReferenceRow[]; reason?: string }> {
  const none = { items: [], reason: 'This project has no GitHub or GitLab remote.' };
  if (await remoteless(folder)) return none;
  try { return { items: (await (await providerFor(folder)).references(folder, typeof query === 'string' ? query.trim().replace(/^[#!]/, '') : '')).slice(0, 20) }; }
  catch (error) { if (NO_HOST.test((error as Error).message)) return none; throw error; }
}
// I4: a folder with no GitHub or GitLab remote: Git names no remote for it, or it is in no repository; or it has remotes
// and `gh` knows none of them, in gh's own words ("none of the git remotes configured for this repository point to a known
// GitHub host"; "no git remotes found", which shot 77 of the review showed raw). Where Git itself could not be run, gh is
// left to answer.
const NO_HOST = /no git remotes found|none of the git remotes/i;
async function remoteless(folder: GitFolder): Promise<boolean> {
  const listed = await gitIn(folder.path)(['remote']);
  return !listed.failed && (listed.status !== 0 || !listed.stdout.toString('utf8').trim());
}
/** Whether a row's number or title holds what is typed, in any case. */
export function holds(row: ReferenceRow, query: string): boolean {
  return !query || String(row.number).startsWith(query) || row.title.toLowerCase().includes(query.toLowerCase());
}

export async function createPr(folder: GitFolder, input: PrInput): Promise<{ url: string }> {
  return (await providerFor(folder)).create(folder, input);
}
