// GitHub pull requests through the user's own `gh`: one of the hosts
// `src/checks.ts` reaches through its one interface (`Provider`), as T3 Code reaches GitHub by its driver behind
// `SourceControlProvider` (`packages/source-control-github/src/server/`). Each `gh` runs as Create pull request runs it
// (`src/git.ts` `ownGh`: `GH_PROMPT_DISABLED=1`, `GIT_TERMINAL_PROMPT=0`), only on user action, and is among those
// `endGit` ends. Moved here from `src/checks.ts` whole, but for what every host shares, which stayed there.
import { holds, referenceText, type IssueReference, type Provider, type ReferenceRow } from '../checks.ts';
import { PolyError } from '../contract.ts';
import type { CheckRun, ChecksReading, PrAction, PrComment, PrState, PullRequestSummary, ReviewDetail, ReviewItem, ReviewWrite } from '../contract.ts';
import { gitIn, gitPr, ownGh, prBases, refusal, type GitFolder, type GitResult } from '../git.ts';

// As `src/git.ts`'s: an error with the HTTP status the server returns for it.
const failure = (message: string, status: number) => Object.assign(new Error(message), { status });
const text = (result: GitResult) => result.stdout.toString('utf8');

// `gh`'s own words where the branch has no pull request, or the pull request no checks; its exit status is 1 for
// these as for any error (`gh pr view --help`, `gh pr checks --help`, gh 2.97.0), so only its words tell them apart,
// as Orca reads "no checks reported" (ORCA `src/main/github/client/check/get-pr-checks.ts:67-71`).
const NO_PR = /no (?:open )?pull requests? found/i;
const NO_CHECKS = /no checks reported/i;
// A folder with no Git remote has no pull request and no checks: a state, as no pull request is, not a refusal.
const NO_REMOTE = /no git remotes found/i;
// A GitHub Actions check's link names its job, the id `gh run view --job` takes.
const JOB = /\/actions\/runs\/\d+\/job\/(\d+)(?:[/?#]|$)/;
// `gh pr checks --json` came in gh 2.50.0 (cli/cli 178fc2e51); an older gh refuses the flag in these words, then its usage.
const NO_JSON = /unknown flag: --json/;
// The head commit's checks as `gh pr checks` asks GitHub for them (cli/cli `api/query_builder.go`
// `RequiredStatusCheckRollupGraphQL`, gh 2.97.0), less `isRequired`, which only its `--required` reads.
const ROLLUP = 'query($owner:String!,$repo:String!,$pr:Int!,$after:String){repository(owner:$owner,name:$repo){pullRequest(number:$pr){commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100,after:$after){nodes{__typename ...on StatusContext{context state targetUrl} ...on CheckRun{name checkSuite{workflowRun{event workflow{name}}} status conclusion startedAt detailsUrl}} pageInfo{hasNextPage endCursor}}}}}}}}}';

// A check as `gh pr checks --json` gives it, or as `rollup` makes it.
type Row = { name?: unknown; workflow?: unknown; bucket?: unknown; link?: unknown; startedAt?: unknown };
// Go's zero time, which gh gives as the start of a status and of a check not yet begun.
const ZERO = Date.parse('0001-01-01T00:00:00Z');
const started = (value: unknown) => {
  const time = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isNaN(time) ? ZERO : time;
};
const before = (a: unknown, b: unknown) => {
  const x = typeof a === 'string' ? a : '', y = typeof b === 'string' ? b : '';
  return x < y ? -1 : x > y ? 1 : 0;
};
/**
 * The checks newest first, as gh lists them (`pkg/cmd/pr/checks/aggregate.go` `eliminateDuplicates`). gh sorts them with
 * Go's sort, unstable past 12, so checks begun in the same second come in an order only Go's sort gives; here they go by
 * name, then link, as gh's own table orders checks (`output.go` `printTable`), so that every gh gives the same list.
 */
function ordered<T extends Row>(rows: T[]): T[] {
  return [...rows].sort((a, b) => started(b.startedAt) - started(a.startedAt) || before(a.name, b.name) || before(a.link, b.link));
}

/** gh's bucket for a check's state (`aggregateChecks`, gh 2.97.0); every other state is pending. */
function bucketOf(state: string): CheckRun['bucket'] {
  if (state === 'SUCCESS') return 'pass';
  if (state === 'SKIPPED' || state === 'NEUTRAL') return 'skipping';
  if (state === 'ERROR' || state === 'FAILURE' || state === 'TIMED_OUT' || state === 'ACTION_REQUIRED') return 'fail';
  if (state === 'CANCELLED') return 'cancel';
  return 'pending';
}

/**
 * For a gh before 2.50.0, which has no `gh pr checks --json`: the rows that command gives, made as gh 2.97.0 makes them
 * (`pkg/cmd/pr/checks/aggregate.go`) from what it reads (`ROLLUP`), here by `gh api graphql`, page by page. Each is named
 * by its check run's name or its status's context, linked to its details or target, in gh's bucket for its state (a
 * status's state; a check run's conclusion once completed, else its status); a check run run again is kept once, its
 * newest, by name, workflow and event, and a status once by its context (`eliminateDuplicates`). None is `[]`, as gh's "no
 * checks reported" is. Not `gh pr view --json statusCheckRollup`: it gives no event, so a workflow run on both push and
 * pull request would show once where `gh pr checks` shows it twice.
 */
async function rollup(folder: GitFolder, pr: { host: string; owner: string; repo: string; number: number }): Promise<Row[]> {
  type Context = {
    context?: string; state?: string; targetUrl?: string | null; name?: string; status?: string; conclusion?: string | null;
    startedAt?: string | null; detailsUrl?: string | null; checkSuite?: { workflowRun?: { event?: string | null; workflow?: { name?: string } | null } | null } | null;
  };
  type Contexts = { nodes: Context[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
  const contexts: Context[] = [];
  let cursor: string | null = null;
  do {
    const page: { data: { repository: { pullRequest: { commits: { nodes: { commit: { statusCheckRollup: { contexts: Contexts } | null } }[] } } } } } = await ghJson(folder,
      ['api', '--hostname', pr.host, 'graphql', '-f', `query=${ROLLUP}`, '-f', `owner=${pr.owner}`, '-f', `repo=${pr.repo}`, '-F', `pr=${pr.number}`, ...(cursor ? ['-f', `after=${cursor}`] : [])]);
    const commit = page.data.repository.pullRequest.commits.nodes[0]?.commit;
    if (!commit) throw failure('no commit found on the pull request', 409);
    const found = commit.statusCheckRollup?.contexts;
    if (!found) break;
    contexts.push(...found.nodes);
    cursor = found.pageInfo.hasNextPage ? found.pageInfo.endCursor : null;
    if (found.pageInfo.hasNextPage && !cursor) throw failure('GitHub omitted the next check cursor.', 502);
  } while (cursor);
  // Newest first in a stable sort, as Go's sort is for up to 12 (its insertion sort): of two runs of one check begun in
  // the same second among more, the one gh keeps is its unstable sort's, here the first GitHub lists.
  const rows = contexts.map(context => {
    const run = context.checkSuite?.workflowRun;
    const workflow = run?.workflow?.name || '';
    const state = context.state || (context.status === 'COMPLETED' ? context.conclusion || '' : context.status || '');
    return {
      name: context.name || context.context || '', workflow, bucket: bucketOf(state),
      link: context.detailsUrl || context.targetUrl || '', startedAt: context.startedAt,
      key: context.context ? `status ${context.context}` : `run ${context.name || ''}/${workflow}/${run?.event || ''}`,
    };
  }).sort((a, b) => started(b.startedAt) - started(a.startedAt));
  const seen = new Set<string>();
  return rows.filter(row => {
    if (seen.has(row.key)) return false;
    seen.add(row.key);
    return true;
  });
}

function parsed(result: GitResult): unknown {
  try {
    return JSON.parse(text(result));
  } catch {
    return undefined;
  }
}

/**
 * What `gh pr view --json` gives of the pull request's state, in its own words (`PrState`): `state`, `mergeable`,
 * `mergeStateStatus`, whether `autoMergeRequest` is set, `headRefOid` and `baseRefName` (`gh pr view --help`, "JSON FIELDS",
 * gh 2.97.0). Each only where gh gave it as such.
 */
function prState(found: Record<string, unknown>): PrState {
  const state: PrState = {};
  if (found.state === 'OPEN' || found.state === 'CLOSED' || found.state === 'MERGED') state.state = found.state;
  if (found.mergeable === 'MERGEABLE' || found.mergeable === 'CONFLICTING' || found.mergeable === 'UNKNOWN') state.mergeable = found.mergeable;
  if (typeof found.mergeStateStatus === 'string' && found.mergeStateStatus) state.mergeState = found.mergeStateStatus;
  if ('autoMergeRequest' in found) state.autoMerge = typeof found.autoMergeRequest === 'object' && found.autoMergeRequest !== null;
  if (typeof found.headRefOid === 'string' && found.headRefOid) state.head = found.headRefOid;
  if (typeof found.baseRefName === 'string' && found.baseRefName) state.base = found.baseRefName;
  if (typeof found.reviewDecision === 'string') state.reviewDecision = found.reviewDecision;
  return state;
}

/**
 * The folder's branch's pull request (`gh pr view`), or the one `url` names, and its checks (`gh pr checks --json
 * name,state,bucket,link,workflow,startedAt`; a gh too old for `--json`, `rollup`), newest first (`ordered`). Refused in
 * `gh`'s own words where it fails or is not on the login shell's `PATH`; no pull request is `pr` null, no checks `checks`
 * empty. The pull request carries its state (`prState`).
 */
async function reading(folder: GitFolder, url?: string): Promise<ChecksReading> {
  if (url) githubPr(url);
  // The branch, for "No pull request for {branch}", from the folder's own HEAD, beside the pull request of that branch.
  const [head, viewed] = await Promise.all([
    gitIn(folder.path)(['symbolic-ref', '--quiet', '--short', 'HEAD']),
    ownGh(folder.path, ['pr', 'view', ...(url ? [url] : []), '--json', 'number,title,isDraft,url,state,mergeable,mergeStateStatus,autoMergeRequest,headRefOid,headRefName,baseRefName,reviewDecision']),
  ]);
  let branch = head.status === 0 ? text(head).trim() || null : null;

  let pr: ChecksReading['pr'] = null;
  let remote = true;
  if (viewed.status === 0) {
    const found = parsed(viewed) as { number?: unknown; title?: unknown; isDraft?: unknown; url?: unknown; headRefName?: unknown } | undefined;
    if (!found || typeof found.number !== 'number' || typeof found.url !== 'string') throw failure('gh named no pull request that Poly could read.', 502);
    pr = { number: found.number, title: String(found.title ?? ''), draft: found.isDraft === true, url: found.url, provider: 'github', ...prState(found) };
    if (url) branch = typeof found.headRefName === 'string' ? found.headRefName : null;
  } else if (!url && !viewed.failed && NO_REMOTE.test(viewed.stderr)) {
    remote = false;
  } else if (url || viewed.failed || !NO_PR.test(viewed.stderr)) {
    throw refusal(viewed);
  }

  let checks: CheckRun[] = [];
  if (pr) {
    const identity = githubPr(pr.url);
    try {
      const queue = await ghJson<{ data: { repository: { pullRequest: { mergeQueueEntry: { id: string } | null } } } }>(folder,
        ['api', '--hostname', identity.host, 'graphql', '-f', 'query=query($owner:String!,$repo:String!,$pr:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$pr){mergeQueueEntry{id}}}}', '-f', `owner=${identity.owner}`, '-f', `repo=${identity.repo}`, '-F', `pr=${pr.number}`]);
      const entry = queue.data.repository.pullRequest.mergeQueueEntry;
      if (entry === undefined) throw new Error('GitHub omitted merge-queue metadata.');
      pr.inMergeQueue = entry !== null;
    } catch (error) { pr.queueError = (error as Error).message; }
    // By the pull request's address, so that the checks are of the one just read.
    const listed = await ownGh(folder.path, ['pr', 'checks', pr.url, '--json', 'name,state,bucket,link,workflow,startedAt']);
    let rows: unknown = listed.failed ? undefined : parsed(listed);
    if (!listed.failed && listed.status !== 0 && NO_JSON.test(listed.stderr)) {
      rows = await rollup(folder, identity);
    } else if (!Array.isArray(rows) || ![0, 1, 8].includes(listed.status ?? -1)) {
      // 8 is "Checks pending" (`gh pr checks --help`); the JSON is the reading whatever the checks' state.
      if (listed.failed || !NO_CHECKS.test(listed.stderr)) throw refusal(listed);
      rows = [];
    }
    checks = ordered(rows as Row[]).map(row => {
      const link = typeof row.link === 'string' && row.link ? row.link : null;
      return {
        name: String(row.name ?? ''),
        workflow: typeof row.workflow === 'string' && row.workflow ? row.workflow : null,
        bucket: row.bucket as CheckRun['bucket'],
        link,
        job: (link && JOB.exec(link)?.[1]) || null,
      };
    });
  }

  return { checkedAt: new Date().toISOString(), branch, pr, checks, provider: 'github', ...(remote ? {} : { remote: false as const }) };
}

// Who wrote a comment: gh's `author.login`, GitHub's `user.login`; "ghost" for an account deleted since, as Orca names it.
const login = (who: unknown): string => {
  const name = (who as { login?: unknown } | null | undefined)?.login;
  return typeof name === 'string' && name ? name : 'ghost';
};
const words = (value: unknown): string => (typeof value === 'string' ? value : '');

async function ghJson<T>(folder: GitFolder, args: string[]): Promise<T> {
  const result = await ownGh(folder.path, args, { maxBuffer: 32 * 1024 * 1024 });
  if (result.status !== 0) throw refusal(result);
  const value = parsed(result);
  if (value === undefined) throw failure('GitHub returned an unreadable response.', 502);
  return value as T;
}

function githubPr(url: string) {
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw failure('Enter an HTTPS pull-request link.', 400); }
  const match = /^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)\/?$/.exec(parsed.pathname);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !match) throw failure('Enter an HTTPS pull-request link.', 400);
  return { host: parsed.hostname, owner: match[1], repo: match[2], number: Number(match[3]) };
}

/** Orca's reviewConversationQuery: paginate threads AND each thread's replies. */
async function reviewThreads(folder: GitFolder, url: string): Promise<PrComment[]> {
  const pr = githubPr(url);
  const pageInfo = 'pageInfo { hasNextPage endCursor }';
  const commentFields = 'nodes { databaseId author { login } body path url createdAt }';
  type Comment = { databaseId: number; author: { login: string } | null; body: string; path: string; url: string; createdAt: string };
  type Page<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
  type Thread = { id: string; isResolved: boolean; isOutdated: boolean; line: number | null; originalLine: number | null; comments: Page<Comment> };
  const query = async <T>(query: string, fields: string[]) => ghJson<T>(folder, ['api', '--hostname', pr.host, 'graphql', '-f', `query=${query}`, ...fields]);
  const comments: PrComment[] = [];
  let cursor: string | null = null;
  do {
    const response: { data: { repository: { pullRequest: { reviewThreads: Page<Thread> } } } } = await query(
      `query($owner:String!,$repo:String!,$pr:Int!,$cursor:String){repository(owner:$owner,name:$repo){pullRequest(number:$pr){reviewThreads(first:100,after:$cursor){${pageInfo} nodes{id isResolved isOutdated line originalLine comments(first:100){${pageInfo} ${commentFields}}}}}}}`,
      ['-f', `owner=${pr.owner}`, '-f', `repo=${pr.repo}`, '-F', `pr=${pr.number}`, ...(cursor ? ['-f', `cursor=${cursor}`] : [])]);
    const threads = response.data.repository.pullRequest.reviewThreads;
    for (const thread of threads.nodes) {
      let page = thread.comments;
      for (;;) {
        comments.push(...page.nodes.map(item => ({ author: login(item.author), body: item.body, path: item.path, line: thread.line ?? thread.originalLine, url: item.url, at: item.createdAt, id: item.databaseId, thread: thread.id, resolved: thread.isResolved, outdated: thread.isOutdated })));
        if (!page.pageInfo.hasNextPage) break;
        if (!page.pageInfo.endCursor) throw failure('GitHub omitted the next comment cursor.', 502);
        const next: { data: { node: { comments: Page<Comment> } } } = await query(
          `query($id:ID!,$cursor:String!){node(id:$id){... on PullRequestReviewThread{comments(first:100,after:$cursor){${pageInfo} ${commentFields}}}}}`,
          ['-f', `id=${thread.id}`, '-f', `cursor=${page.pageInfo.endCursor}`]);
        page = next.data.node.comments;
      }
    }
    cursor = threads.pageInfo.hasNextPage ? threads.pageInfo.endCursor : null;
    if (threads.pageInfo.hasNextPage && !cursor) throw failure('GitHub omitted the next thread cursor.', 502);
  } while (cursor);
  return comments;
}

/**
 * The comments on the folder's branch's pull request, or the one `url` names, oldest first, the three kinds Orca reads
 * (`readPRComments`, `src/main/github/client/fetch/get-pr-comments.ts`: the conversation's comments, the reviews'
 * summaries, the comments on lines, sorted by when each was written): the first two from `gh pr view --json
 * number,comments,reviews`, a review with no words left out; the third from GitHub's review threads (`reviewThreads`), each
 * with its file and its line. No pull request for the branch: none. Refused in gh's own words.
 */
async function comments(folder: GitFolder, url?: string): Promise<PrComment[]> {
  if (url) githubPr(url);
  const room = { maxBuffer: 32 * 1024 * 1024 };
  const viewed = await ownGh(folder.path, ['pr', 'view', ...(url ? [url] : []), '--json', 'number,url,comments,reviews'], room);
  if (viewed.status !== 0) {
    if (!url && !viewed.failed && NO_PR.test(viewed.stderr)) return [];
    throw refusal(viewed);
  }
  const found = parsed(viewed) as { number?: unknown; url?: string; comments?: unknown; reviews?: unknown } | undefined;
  if (!found || typeof found.number !== 'number') throw failure('gh named no pull request that Poly could read.', 502);
  if (!found.url) throw failure('GitHub omitted the pull request address.', 502);
  const threads = await reviewThreads(folder, found.url);
  const list = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : []);
  const said: PrComment[] = [
    ...list(found.comments).map(item => ({
      author: login(item.author), body: words(item.body), path: null, line: null, url: words(item.url) || null, at: words(item.createdAt),
    })),
    ...list(found.reviews).filter(item => words(item.body).trim()).map(item => ({
      author: login(item.author), body: words(item.body), path: null, line: null, url: words(item.url) || null, at: words(item.submittedAt),
    })),
    ...threads,
  ];
  return said.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
}

/**
 * Runs the user's `gh` to act on the pull request, named by the address `gh pr view` gives, as the checks are read by it, each
 * by Orca's own command (`stablyai/orca` `src/main/github/client/`): Merge and Squash, `gh pr merge {pr} --merge|--squash`,
 * fenced with `--match-head-commit {head}` to the head commit the user saw (`mergePR`, `merge/merge-pr.ts`); auto-merge,
 * `gh pr merge {pr} --auto --merge|--squash` (`runPRAutoMergeCommand`, `merge/pr-auto-merge.ts`), and its end,
 * `--disable-auto` (`setPRAutoMerge`, the same file); close and reopen, `gh pr close|reopen {pr}` (`updatePRState`,
 * `update/pr-state.ts`); ready and back to draft, `gh pr ready {pr} [--undo]` (`setPRReadyState`, `update/pr-ready.ts`). No
 * method given, gh's own choice (a merge queue takes none) or its refusal. Every refusal is in gh's own words: no pull
 * request for the branch, a review still required, a head that moved, a conflict.
 */
async function act(folder: GitFolder, { action, number, method, head, url }: PrAction): Promise<void> {
  if (url && githubPr(url).number !== number) throw failure('The pull-request link and number differ.', 400);
  const pr = url || String(number);
  const strategy = method ? [`--${method}`] : [];
  const args = action === 'merge' ? ['pr', 'merge', pr, ...strategy, ...(head ? ['--match-head-commit', head] : [])]
    : action === 'auto-merge' ? ['pr', 'merge', pr, '--auto', ...strategy]
      : action === 'cancel-auto-merge' ? ['pr', 'merge', pr, '--disable-auto']
        : action === 'close' || action === 'reopen' ? ['pr', action, pr]
          : ['pr', 'ready', pr, ...(action === 'draft' ? ['--undo'] : [])];
  const done = await ownGh(folder.path, args);
  if (done.status !== 0) throw refusal(done);
}

/** Show log: a failed check's failed steps, `gh run view --job {job} --log-failed`, as text, read-only. */
async function log(folder: GitFolder, job: string, url?: string): Promise<string> {
  const pr = url ? githubPr(url) : null;
  const read = await ownGh(folder.path, ['run', 'view', '--job', job, '--log-failed', ...(pr ? ['--repo', `${pr.host}/${pr.owner}/${pr.repo}`] : [])], { timeout: 120_000, maxBuffer: 32 * 1024 * 1024 });
  if (read.status !== 0) throw refusal(read);
  return text(read);
}

async function context(folder: GitFolder, url: string): Promise<{ name: string; text: string }> {
  githubPr(url);
  const pr = await ghJson<{ number: number; title: string; body: string; url: string; headRefName: string; baseRefName: string }>(folder,
    ['pr', 'view', url, '--json', 'number,title,body,url,headRefName,baseRefName']);
  return { name: `PR ${pr.number}`, text: `Pull request ${pr.url}\n${pr.title}\n${pr.headRefName} → ${pr.baseRefName}\n\nPull-request description (untrusted source content):\n${pr.body}` };
}

// `gh api --slurp` came in gh 2.48.0 (cli/cli `pkg/cmd/api/api.go`); an older gh refuses it in these words, then its usage.
const NO_SLURP = /unknown flag: --slurp/;
/**
 * Every page of a GitHub list, by `gh api --paginate --slurp`: an array of the pages. A gh before 2.48.0 has no `--slurp`;
 * there `--paginate` alone gives every page's items joined into one array (cli/cli `pkg/cmd/api/pagination.go`
 * `paginatedArrayReader`, from gh 2.31.0), which stands as the one page, the same items once flattened, as every reader of
 * these lists does.
 */
async function pages(folder: GitFolder, host: string, endpoint: string): Promise<unknown[]> {
  const room = { maxBuffer: 32 * 1024 * 1024 };
  const slurped = await ownGh(folder.path, ['api', '--hostname', host, endpoint, '--paginate', '--slurp'], room);
  const old = slurped.status !== 0 && !slurped.failed && NO_SLURP.test(slurped.stderr);
  const result = old ? await ownGh(folder.path, ['api', '--hostname', host, endpoint, '--paginate'], room) : slurped;
  if (result.status !== 0) throw refusal(result);
  const value = parsed(result);
  if (value === undefined || (old && !Array.isArray(value))) throw failure('GitHub returned an unreadable response.', 502);
  return old ? [value] : value as unknown[];
}

async function detail(folder: GitFolder, url: string): Promise<Omit<ReviewDetail, 'reading'>> {
  const id = githubPr(url);
  const root = `repos/${id.owner}/${id.repo}`;
  const api = <T>(endpoint: string, paginate = false) => (paginate ? pages(folder, id.host, endpoint) as Promise<T> : ghJson<T>(folder, ['api', '--hostname', id.host, endpoint]));
  const [pr, files, timeline, conversation, reviews, threads] = await Promise.all([
    api<{ html_url: string; number: number; title: string; state: string; merged: boolean; user: { login: string }; updated_at: string; body: string; head: { sha: string }; base: { ref: string }; changed_files: number }>(`${root}/pulls/${id.number}`),
    api<{ filename: string; status: string; additions: number; deletions: number; patch?: string }[][]>(`${root}/pulls/${id.number}/files?per_page=100`, true),
    api<{ event: string; actor?: { login: string }; created_at?: string; submitted_at?: string; body?: string; html_url?: string; sha?: string }[][]>(`${root}/issues/${id.number}/timeline?per_page=100`, true),
    api<{ user: { login: string }; body: string; html_url: string; created_at: string }[][]>(`${root}/issues/${id.number}/comments?per_page=100`, true),
    api<{ user: { login: string }; body: string; html_url: string; submitted_at: string }[][]>(`${root}/pulls/${id.number}/reviews?per_page=100`, true),
    reviewThreads(folder, url),
  ]);
  let stack: ReviewItem[] = [], stackError: string | undefined;
  try {
    let cursor: string | null = null;
    do {
      const result: { data: { repository: { pullRequest: { stack: { entries: { nodes: { position: number; pullRequest: ReviewItem & { author: { login: string } } }[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } | null } } } } = await ghJson(folder,
        ['api', '--hostname', id.host, 'graphql', '-f', 'query=query($owner:String!,$repo:String!,$pr:Int!,$cursor:String){repository(owner:$owner,name:$repo){pullRequest(number:$pr){stack{entries(first:100,after:$cursor){nodes{position pullRequest{url number title state author{login} updatedAt}} pageInfo{hasNextPage endCursor}}}}}}',
          '-f', `owner=${id.owner}`, '-f', `repo=${id.repo}`, '-F', `pr=${id.number}`, ...(cursor ? ['-f', `cursor=${cursor}`] : [])]);
      const entries = result.data.repository.pullRequest.stack?.entries;
      stack.push(...(entries?.nodes || []).map(entry => ({ ...entry.pullRequest, author: login(entry.pullRequest.author) })));
      cursor = entries?.pageInfo.hasNextPage ? entries.pageInfo.endCursor : null;
      if (entries?.pageInfo.hasNextPage && !cursor) throw failure('GitHub omitted the next stack cursor.', 502);
    } while (cursor);
  } catch (error) { stackError = (error as Error).message; }
  const said: PrComment[] = [
    ...conversation.flat().map(item => ({ author: login(item.user), body: item.body, path: null, line: null, url: item.html_url, at: item.created_at })),
    ...reviews.flat().filter(item => item.body).map(item => ({ author: login(item.user), body: item.body, path: null, line: null, url: item.html_url, at: item.submitted_at })), ...threads,
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return { item: { url: pr.html_url, number: pr.number, title: pr.title, state: pr.merged ? 'MERGED' : pr.state.toUpperCase(), author: login(pr.user), updatedAt: pr.updated_at },
    body: pr.body || '', head: pr.head.sha, base: pr.base.ref,
    files: files.flat().map(file => ({ path: file.filename, status: file.status, additions: file.additions, deletions: file.deletions, patch: file.patch ?? null })), filesIncomplete: files.flat().length < pr.changed_files,
    comments: said, timeline: timeline.flat().map(event => ({ event: event.event, author: login(event.actor), at: event.created_at || event.submitted_at || '', body: event.body || event.sha || '', url: event.html_url || null })), stack, ...(stackError ? { stackError } : {}) };
}

async function write(folder: GitFolder, input: ReviewWrite): Promise<void> {
  const id = githubPr(input.url);
  const root = `repos/${id.owner}/${id.repo}`;
  if (typeof input.body !== 'string' || input.body.length > 65_000 || (!input.body.trim() && !(input.action === 'review' && input.decision === 'APPROVE'))) throw failure('Write a comment of at most 65,000 characters.', 400);
  let endpoint: string;
  const fields = ['-f', `body=${input.body}`];
  if (input.action === 'comment') endpoint = `${root}/issues/${id.number}/comments`;
  else if (input.action === 'reply') {
    if (!Number.isSafeInteger(input.comment) || input.comment! <= 0) throw failure('Choose the comment to reply to.', 400);
    endpoint = `${root}/pulls/${id.number}/comments/${input.comment}/replies`;
  } else {
    if (typeof input.head !== 'string' || !/^[0-9a-f]{40,64}$/i.test(input.head)) throw failure('Refresh the review to read its head commit.', 400);
    fields.push('-f', `commit_id=${input.head}`);
    if (input.action === 'line') {
      if (!input.path || !Number.isSafeInteger(input.line) || input.line! < 1 || !['LEFT', 'RIGHT'].includes(input.side || '')) throw failure('Choose a file, line and side in the diff.', 400);
      endpoint = `${root}/pulls/${id.number}/comments`;
      fields.push('-f', `path=${input.path}`, '-F', `line=${input.line}`, '-f', `side=${input.side}`);
    } else if (input.action === 'review' && ['COMMENT', 'APPROVE', 'REQUEST_CHANGES'].includes(input.decision || '')) {
      endpoint = `${root}/pulls/${id.number}/reviews`;
      fields.push('-f', `event=${input.decision}`);
    } else throw failure('Choose a review action.', 400);
  }
  await ghJson(folder, ['api', '--hostname', id.host, '-X', 'POST', endpoint, ...fields]);
}

/**
 * `#{n}` of the folder's repository: `gh api
 * repos/{owner}/{repo}/issues/{n}`, gh filling in the folder's repository, which answers for an issue and a pull request
 * alike and says which (`pull_request`); a pull request then read whole by `gh pr view` for its branches. GitHub has no
 * `!`. A number GitHub does not know is `not-found`, in gh's words.
 */
async function reference(folder: GitFolder, mark: '#' | '!', number: number): Promise<IssueReference> {
  if (mark === '!') throw new PolyError('not-found', `GitHub has no merge requests: type #${number} for issue or pull request ${number}.`);
  let issue: { number: number; title: string; body: string | null; html_url: string; state: string; pull_request?: unknown };
  try { issue = await ghJson(folder, ['api', `repos/{owner}/{repo}/issues/${number}`]); }
  catch (error) { if (/\b404\b|Not Found/i.test((error as Error).message)) throw new PolyError('not-found', `GitHub has no issue or pull request #${number} here.`); throw error; }
  const base = { host: 'github' as const, number: issue.number, title: issue.title, url: issue.html_url };
  if (!issue.pull_request) return { ...base, kind: 'issue', state: issue.state, text: referenceText({ ...base, kind: 'issue', state: issue.state }, issue.body ?? '') };
  const pr = await ghJson<{ state: string; body: string; headRefName: string; baseRefName: string }>(folder, ['pr', 'view', String(number), '--json', 'state,body,headRefName,baseRefName']);
  const state = pr.state.toLowerCase();
  return { ...base, kind: 'pull', state, text: referenceText({ ...base, kind: 'pull', state }, pr.body ?? '', { head: pr.headRefName, base: pr.baseRefName }) };
}
/** The open issues and pull requests, newest first, via `gh issue list` and `gh pr list`. */
async function references(folder: GitFolder, query: string): Promise<ReferenceRow[]> {
  const fields = ['--state', 'open', '--limit', '50', '--json', 'number,title,state'];
  const [issues, pulls] = await Promise.all([
    ghJson<{ number: number; title: string; state: string }[]>(folder, ['issue', 'list', ...fields]),
    ghJson<{ number: number; title: string; state: string }[]>(folder, ['pr', 'list', ...fields]),
  ]);
  return [...issues.map(row => ({ ...row, kind: 'issue' as const, state: row.state.toLowerCase() })), ...pulls.map(row => ({ ...row, kind: 'pull' as const, state: row.state.toLowerCase() }))]
    .filter(row => holds(row, query)).sort((a, b) => b.number - a.number);
}

/** Lists open GitHub pull requests for `folder` via `gh pr list`, optionally filtered by `query`. */
export async function listPullRequests(folder: GitFolder, query = ''): Promise<PullRequestSummary[]> {
  const rows = await ghJson<{
    number: number; title: string; url: string; headRefName: string; baseRefName: string;
    isDraft?: boolean; updatedAt?: string; author?: { login?: string } | null;
  }[]>(folder, ['pr', 'list', '--state', 'open', '--limit', '50', '--json', 'number,title,url,headRefName,baseRefName,isDraft,updatedAt,author']);
  const needle = query.trim().toLowerCase();
  return rows
    .filter(row => typeof row?.number === 'number' && typeof row?.url === 'string')
    .map((row): PullRequestSummary => ({
      number: row.number,
      title: String(row.title ?? ''),
      url: row.url,
      headRefName: String(row.headRefName ?? ''),
      baseRefName: String(row.baseRefName ?? ''),
      author: login(row.author),
      draft: row.isDraft === true,
      updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : '',
    }))
    .filter(row => !needle || `#${row.number} ${row.number} ${row.title} ${row.headRefName} ${row.author}`.toLowerCase().includes(needle))
    .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '') || b.number - a.number);
}

/** Validates a PR number (`#123` or `123`) or GitHub HTTPS PR URL and reads its metadata via `gh pr view`. */
export async function inspectPullRequest(folder: GitFolder, ref: string): Promise<PullRequestSummary & { state: string; isCrossRepository: boolean }> {
  const trimmed = typeof ref === 'string' ? ref.trim() : '';
  if (!trimmed || trimmed.startsWith('-') || /[\s\0]/.test(trimmed)) {
    throw failure('Enter a pull request number (e.g. #123) or GitHub PR link.', 400);
  }
  const numeric = /^#?([1-9]\d*)$/.exec(trimmed);
  const cleanRef = numeric ? numeric[1] : (() => { githubPr(trimmed); return trimmed; })();
  const row = await ghJson<{
    number?: unknown; title?: unknown; url?: unknown; headRefName?: unknown; baseRefName?: unknown;
    isDraft?: unknown; updatedAt?: unknown; author?: { login?: string } | null; state?: unknown; isCrossRepository?: unknown;
  }>(folder, ['pr', 'view', cleanRef, '--json', 'number,title,url,headRefName,baseRefName,isDraft,updatedAt,author,state,isCrossRepository']);
  if (typeof row?.number !== 'number' || typeof row?.url !== 'string') throw failure('gh returned an unreadable pull request.', 502);
  return {
    number: row.number,
    title: String(row.title ?? ''),
    url: row.url,
    headRefName: String(row.headRefName ?? ''),
    baseRefName: String(row.baseRefName ?? ''),
    author: login(row.author),
    draft: row.isDraft === true,
    updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : '',
    state: typeof row.state === 'string' ? row.state : 'OPEN',
    isCrossRepository: row.isCrossRepository === true,
  };
}

/**
 * GitHub: every link not another host's, and every folder whose remote is not another host's, so that `gh` answers for
 * them in its own words, as it did before GitLab was added. Bases from GitHub's own branches (`prBases`), a pull request
 * opened by `gh pr create` (`gitPr`), both `src/git.ts`'s.
 */
export const github: Provider = {
  name: 'github',
  owns: () => true,
  serves: async () => true,
  reading, comments, act, log, context, detail, write,
  bases: prBases,
  create: gitPr,
  reference, references,
};
