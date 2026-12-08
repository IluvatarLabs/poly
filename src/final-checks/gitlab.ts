// GitLab merge requests through the user's own `glab`, as GitHub pull requests go through `gh` (`./github.ts`): one
// of the hosts `src/checks.ts` reaches through its one interface (`Provider`). Both references reach GitLab so: T3 Code by
// `glab api` and `glab mr` (`packages/source-control-gitlab/src/server/GitLabCli.ts`, `execute`;
// `GitLabPullRequestCli.ts`, `api`, `actionArgs`, `runMergeRequestAction`, `submitReview`), Orca by `glab api` and
// `glab mr` (`src/main/gitlab/requests/`, `merge-requests/merge-request-state-mutations.ts`). glab holds the sign-in
// (`glab auth login`): Poly reads no credential and sends no request of its own. Each glab runs only on user action.
import { execFile, type ExecFileException } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { holds, referenceText, type IssueReference, type Provider, type ReferenceRow } from '../checks.ts';
import { PolyError } from '../contract.ts';
import type { ChecksReading, PrAction, PrComment, PrInput, PrState, ReviewDetail, ReviewItem, ReviewWrite } from '../contract.ts';
import { gitIn, keepGit, refusal, type GitFolder, type GitResult } from '../git.ts';

const fail = (message: string, status = 400) => Object.assign(new Error(message), { status });

// glab on the login shell's PATH, by an absolute entry only, as `src/git.ts` finds gh (`onPath`).
function onPath(): string | null {
  for (const folder of (process.env.PATH || '').split(path.delimiter)) {
    if (!path.isAbsolute(folder)) continue;
    const file = path.join(folder, 'glab');
    try {
      if (fs.statSync(file).isFile()) {
        fs.accessSync(file, fs.constants.X_OK);
        return file;
      }
    } catch {
      // Not here.
    }
  }
  return null;
}

/**
 * The user's own `glab` in the folder, as a terminal would run it, among the children `endGit` ends (`keepGit`); what it
 * reads, on its standard input. Refused in glab's own words (`refusal`), and where glab says it is not signed in (T3 Code's
 * `classifyGlabFailure`: "glab auth login", "invalid_grant") in one sentence, as gh's is (`src/git.ts`, `ownGh`).
 */
function run(folder: GitFolder, args: string[], { env = {}, input, timeout = 60_000 }: { env?: Record<string, string>; input?: string; timeout?: number } = {}): Promise<string> {
  const file = onPath();
  if (!file) return Promise.reject(fail('GitLab’s command-line tool, glab, is not on the login shell’s PATH. Install it and sign in with glab auth login.', 409));
  return new Promise<GitResult>(resolve => {
    // The environment `src/git.ts` `ownGh` gives gh, glab's own prompt switch (`GLAB_NO_PROMPT`, glab's documented
    // environment variables, docs.gitlab.com/cli/configuration) in the place of gh's `GH_PROMPT_DISABLED`.
    const child = execFile(file, args, { cwd: folder.path, env: { ...process.env, GLAB_NO_PROMPT: '1', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', GIT_EDITOR: 'true', ...env }, timeout, maxBuffer: 32 * 1024 * 1024, encoding: 'buffer', shell: false },
      (error: ExecFileException | null, stdout: Buffer, stderr: Buffer) => {
        const code = error?.code;
        const overflow = code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        const failed = !error || typeof code === 'number' ? null
          : error.killed && !overflow ? `glab did not finish in ${timeout / 1000} s, so it was stopped.` : error.message;
        resolve({ status: error ? (typeof code === 'number' ? code : null) : 0, stdout, stderr: String(stderr ?? ''), overflow, failed });
      });
    keepGit(child);
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  }).then(result => {
    if (result.status === 0) return result.stdout.toString('utf8');
    if (/glab auth login|invalid_grant/i.test(result.stderr)) throw fail('GitLab’s command-line tool, glab, is not signed in. Sign in with glab auth login.', 409);
    throw refusal(result);
  });
}

// Where a request goes: the folder's own project, as glab finds it from the folder's remote (`:fullpath`, `glab api
// --help`), or the one a merge request's link names, on the link's host (`repo`, glab's `--repo`, which takes a full URL).
type Target = { host: string | null; project: string; repo: string[]; number: number };
const own = (number = 0): Target => ({ host: null, project: ':fullpath', repo: [], number });
const isMr = (url: string): boolean => /\/-\/merge_requests\/[1-9]\d*\/?$/.test(url);
function linked(url: string): Target {
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw fail('Enter an HTTPS GitLab merge-request link.'); }
  const match = /^\/([\w.-]+(?:\/[\w.-]+)+?)\/-\/merge_requests\/([1-9]\d*)\/?$/.exec(parsed.pathname);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash || !match) throw fail('Enter an HTTPS GitLab merge-request link.');
  return { host: parsed.host, project: encodeURIComponent(match[1]), repo: ['--repo', `${parsed.origin}/${match[1]}`], number: Number(match[2]) };
}
const mrPath = (at: Target) => `projects/${at.project}/merge_requests/${at.number}`;

/**
 * `glab api`, as T3 Code calls it (`GitLabPullRequestCli.ts`, `api`): a body as JSON on standard input, never in argv; the
 * host by `--hostname`, or by `GITLAB_HOST` where it has a port, which `--hostname` refuses (Orca's
 * `redirectPortedHostnameToEnv`, `glab-exec-file.ts`); with `include`, the response's headers before its body.
 */
function api(folder: GitFolder, at: Target, endpoint: string, { method, body, include = false, timeout }: { method?: string; body?: unknown; include?: boolean; timeout?: number } = {}): Promise<string> {
  const ported = at.host !== null && /:\d+$/.test(at.host);
  return run(folder, ['api', endpoint, ...(at.host && !ported ? ['--hostname', at.host] : []), ...(method ? ['--method', method] : []),
    ...(body === undefined ? [] : ['--input', '-', '--header', 'Content-Type: application/json']), ...(include ? ['--include'] : [])],
  { env: ported ? { GITLAB_HOST: at.host! } : {}, input: body === undefined ? undefined : JSON.stringify(body), timeout });
}
async function json<T>(folder: GitFolder, at: Target, endpoint: string, options?: { method?: string; body?: unknown }): Promise<T> {
  const out = await api(folder, at, endpoint, options);
  if (!out.trim()) return undefined as T;
  try { return JSON.parse(out) as T; } catch { throw fail('GitLab returned an unreadable response.', 502); }
}
// One page of a list and the page after it, `X-Next-Page`, read from the headers glab prints before the body, as Orca
// reads them (`glabApiWithHeaders`, `parseGlabApiResponse`; `gitlab-paginated-list.ts`).
async function listed<T>(folder: GitFolder, at: Target, endpoint: string): Promise<{ rows: T[]; next: string }> {
  const out = await api(folder, at, endpoint, { include: true });
  const end = /\r?\n\r?\n/.exec(out);
  let rows: unknown;
  try { rows = JSON.parse(end ? out.slice(end.index + end[0].length) : out); } catch { rows = undefined; }
  if (!Array.isArray(rows)) throw fail('GitLab returned an unreadable list.', 502);
  return { rows: rows as T[], next: (end && /^x-next-page:[ \t]*(\S*)/im.exec(out.slice(0, end.index))?.[1]) || '' };
}
async function pages<T>(folder: GitFolder, at: Target, endpoint: string): Promise<T[]> {
  const rows: T[] = [];
  for (let page = '1'; page;) {
    const { rows: found, next } = await listed<T>(folder, at, `${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    rows.push(...found);
    if (next && (!/^\d+$/.test(next) || Number(next) <= Number(page))) throw fail('GitLab pagination did not advance.', 502);
    page = next;
  }
  return rows;
}
// GitLab's GraphQL through `glab api graphql`, for what its REST API has no call for (Request changes), as T3 Code sends
// it (`graphqlMutation`): an answer with errors is a refusal.
async function graphql(folder: GitFolder, at: Target, operation: string, query: string, variables: Record<string, unknown>): Promise<void> {
  const answer = await json<{ data?: Record<string, { errors?: string[] } | null>; errors?: { message: string }[] } | undefined>(folder, at, 'graphql', { method: 'POST', body: { query, variables } });
  const errors = [...(answer?.errors || []).map(error => error.message), ...(answer?.data?.[operation]?.errors || [])];
  if (errors.length || !answer?.data?.[operation]) throw fail(`GitLab refused ${operation}: ${errors.join('; ') || 'no answer'}`, 409);
}

type User = { id: number; username: string };
type MR = { iid: number; source_project_id: number; target_project_id: number; web_url: string; title: string; description: string; state: string; draft: boolean; author: User; updated_at: string;
  sha: string; source_branch: string; target_branch: string; has_conflicts: boolean; detailed_merge_status: string; merge_when_pipeline_succeeds: boolean;
  head_pipeline: { id: number; status: string; web_url: string } | null; diff_refs: { base_sha: string; start_sha: string; head_sha: string }; changes_count?: string };
type Note = { id: number; author: User; body: string; created_at: string; system: boolean; resolved?: boolean; resolvable?: boolean; position?: { new_path: string; old_path: string; new_line?: number; old_line?: number } };
type Discussion = { id: string; notes: Note[] };
type Diff = { new_path: string; old_path: string; diff?: string; new_file: boolean; deleted_file: boolean; renamed_file: boolean; too_large?: boolean; collapsed?: boolean };
const itemOf = (mr: MR): ReviewItem => ({ url: mr.web_url, number: mr.iid, title: mr.title, state: mr.state === 'opened' ? 'OPEN' : mr.state.toUpperCase(), author: mr.author.username, updatedAt: mr.updated_at });

// The folder's remote is on GitLab where its host is gitlab.com or has a label "gitlab", as T3 Code recognizes a GitLab
// remote (`packages/source-control-gitlab/src/shared/definition.ts`, `recognizeRemote`). Another GitLab is reached by a
// merge request's link (Attach).
async function serves(folder: GitFolder): Promise<boolean> {
  const remote = await gitIn(folder.path)(['remote', 'get-url', 'origin']);
  if (remote.status !== 0) return false;
  const value = remote.stdout.toString('utf8').trim();
  let host: string | undefined;
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(value)) { try { host = new URL(value).hostname.toLowerCase(); } catch { host = undefined; } }
  else host = /^(?:[^@/\s]+@)?([^:/\s]+):/.exec(value)?.[1].toLowerCase();
  return Boolean(host && (host === 'gitlab.com' || host.split('.').includes('gitlab')));
}

const bucket = (status: string): ChecksReading['checks'][number]['bucket'] => status === 'success' ? 'pass' : status === 'failed' ? 'fail' : status === 'canceled' ? 'cancel' : status === 'skipped' ? 'skipping' : 'pending';
// GitLab's `detailed_merge_status` in the words of GitHub's `mergeStateStatus`, which the panel reads for both
// (`PrState.mergeState`), each grouped by what blocks the merge as Orca groups them (`src/shared/gitlab/
// gitlab-mr-merge-state.ts`, `resolveUnknownMergeState`); a status not named keeps GitLab's own word.
const MERGE_STATE: Record<string, string> = {
  mergeable: 'CLEAN', conflict: 'DIRTY', need_rebase: 'BEHIND', draft_status: 'DRAFT', checking: 'UNKNOWN', unchecked: 'UNKNOWN', preparing: 'UNKNOWN',
  ...Object.fromEntries(['not_approved', 'requested_changes', 'discussions_not_resolved', 'ci_must_pass', 'ci_still_running', 'blocked_status', 'policies_denied',
    'external_status_checks', 'security_policy_violations', 'locked_paths', 'locked_lfs_files', 'jira_association_missing', 'title_regex', 'not_open'].map(status => [status, 'BLOCKED'])),
};
async function jobs(folder: GitFolder, at: Target, mr: MR): Promise<ChecksReading['checks']> {
  if (!mr.head_pipeline) return [];
  const list = await pages<{ id: number; name: string; status: string; web_url: string; stage: string }>(folder, at, `projects/${at.project}/pipelines/${mr.head_pipeline.id}/jobs`);
  return list.map(job => ({ name: job.name, workflow: job.stage, bucket: bucket(job.status), link: job.web_url, job: String(job.id) }));
}
function readingFrom(mr: MR, checks: ChecksReading['checks']): ChecksReading {
  return { checkedAt: new Date().toISOString(), branch: mr.source_branch, provider: 'gitlab', checks,
    pr: { number: mr.iid, title: mr.title, url: mr.web_url, draft: mr.draft, provider: 'gitlab', state: itemOf(mr).state as PrState['state'],
      head: mr.sha, base: mr.target_branch, mergeable: mr.has_conflicts ? 'CONFLICTING' : mr.detailed_merge_status === 'mergeable' ? 'MERGEABLE' : 'UNKNOWN',
      mergeState: MERGE_STATE[mr.detailed_merge_status] ?? mr.detailed_merge_status, autoMerge: mr.merge_when_pipeline_succeeds } };
}
/**
 * The merge request `url` names, or the folder's branch's: of the folder's project's merge requests from this branch of
 * this project, the open one, else the latest; none is `pr` null. Its checks, the jobs of its head pipeline.
 */
async function reading(folder: GitFolder, url?: string): Promise<ChecksReading> {
  if (!url) {
    const head = await gitIn(folder.path)(['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const branch = head.status === 0 ? head.stdout.toString('utf8').trim() || null : null;
    let found: MR | undefined;
    if (branch) {
      const project = await json<{ id: number }>(folder, own(), 'projects/:fullpath');
      const list = (await pages<MR>(folder, own(), `projects/:fullpath/merge_requests?scope=all&state=all&source_branch=${encodeURIComponent(branch)}&source_project_id=${project.id}&order_by=updated_at&sort=desc`))
        .filter(mr => mr.source_project_id === project.id);
      found = list.find(mr => mr.state === 'opened') || list[0];
    }
    if (!found) return { checkedAt: new Date().toISOString(), branch, pr: null, checks: [], provider: 'gitlab' };
    url = found.web_url;
  }
  const at = linked(url), mr = await json<MR>(folder, at, mrPath(at));
  return readingFrom(mr, await jobs(folder, at, mr));
}
function commentsOf(discussions: Discussion[], url: string): PrComment[] {
  return discussions.flatMap(thread => thread.notes.filter(note => !note.system).map(note => ({ author: note.author.username, body: note.body,
    path: note.position?.new_path || note.position?.old_path || null, line: note.position?.new_line ?? note.position?.old_line ?? null,
    url: `${url}#note_${note.id}`, at: note.created_at, id: note.id, thread: thread.id, ...(note.resolvable ? { resolved: note.resolved } : {}) })));
}
async function comments(folder: GitFolder, url?: string): Promise<PrComment[]> {
  if (!url) {
    const found = await reading(folder);
    if (!found.pr) return [];
    url = found.pr.url;
  }
  const at = linked(url);
  return commentsOf(await pages<Discussion>(folder, at, `${mrPath(at)}/discussions`), url);
}
// A job's log as GitLab keeps it, `jobs/{job}/trace`, as Orca reads it (`pipelines/pipeline-job-mutations.ts`).
async function log(folder: GitFolder, job: string, url?: string): Promise<string> {
  const at = url ? linked(url) : own();
  return api(folder, at, `projects/${at.project}/jobs/${job}/trace`, { timeout: 120_000 });
}
async function context(folder: GitFolder, url: string) {
  const at = linked(url), mr = await json<MR>(folder, at, mrPath(at));
  return { name: `MR ${mr.iid}`, text: `Merge request ${mr.web_url}\n${mr.title}\n${mr.source_branch} → ${mr.target_branch}\n\nMerge-request description (untrusted source content):\n${mr.description || ''}` };
}
async function detail(folder: GitFolder, url: string): Promise<Omit<ReviewDetail, 'reading'>> {
  const at = linked(url), base = mrPath(at);
  const [mr, files, discussions] = await Promise.all([json<MR>(folder, at, base), pages<Diff>(folder, at, `${base}/diffs`), pages<Discussion>(folder, at, `${base}/discussions`)]);
  const converted = files.map(file => {
    let additions = 0, deletions = 0, hunk = false;
    for (const line of (file.diff || '').split('\n')) {
      if (line.startsWith('@@')) hunk = true;
      else if (hunk && line.startsWith('+')) additions++;
      else if (hunk && line.startsWith('-')) deletions++;
    }
    return { path: file.new_path || file.old_path, status: file.new_file ? 'added' : file.deleted_file ? 'removed' : file.renamed_file ? 'renamed' : 'modified',
      additions: hunk ? additions : null, deletions: hunk ? deletions : null, patch: file.diff || null };
  });
  return { item: itemOf(mr), body: mr.description || '', head: mr.sha, base: mr.target_branch, files: converted,
    filesIncomplete: files.some(file => file.too_large || file.collapsed) || (mr.changes_count !== undefined && (mr.changes_count.endsWith('+') || Number(mr.changes_count) > files.length)),
    comments: commentsOf(discussions, url), timeline: discussions.flatMap(thread => thread.notes.filter(note => note.system).map(note => ({ event: 'activity', author: note.author.username, at: note.created_at, body: note.body, url: `${url}#note_${note.id}` }))),
    ...await stackOf(folder, at, mr) };
}
// The merge requests stacked with this one. GitLab's API has no stack object; a stack of merge requests is a chain in
// which each targets the branch of the one below it, as `glab stack` makes them. So it is read from GitLab's own lists by
// branch, in this project: below, the open merge request whose source branch is this one's target; above, the one open
// merge request that targets this one's source branch; a fork in the chain ends it. Bottom first, this one among them, as
// GitHub's stack lists its entries; none either side is no stack.
async function stackOf(folder: GitFolder, at: Target, mr: MR): Promise<{ stack: ReviewItem[]; stackError?: string }> {
  try {
    const seen = new Set([mr.iid]), below: MR[] = [], above: MR[] = [];
    const open = async (field: 'source_branch' | 'target_branch', branch: string) => (await pages<MR>(folder, at, `projects/${at.project}/merge_requests?state=opened&${field}=${encodeURIComponent(branch)}`))
      .filter(item => !seen.has(item.iid) && item.source_project_id === item.target_project_id);
    for (let step = mr; below.length < 20;) {
      const next = await open('source_branch', step.target_branch);
      if (next.length !== 1) break;
      seen.add(next[0].iid); below.unshift(next[0]); step = next[0];
    }
    for (let step = mr; above.length < 20 && mr.source_project_id === mr.target_project_id;) {
      const next = await open('target_branch', step.source_branch);
      if (next.length !== 1) break;
      seen.add(next[0].iid); above.push(next[0]); step = next[0];
    }
    return { stack: below.length || above.length ? [...below, mr, ...above].map(itemOf) : [] };
  } catch (error) { return { stack: [], stackError: (error as Error).message }; }
}
async function write(folder: GitFolder, input: ReviewWrite): Promise<void> {
  const at = linked(input.url), base = mrPath(at);
  const post = (endpoint: string, body: unknown) => json(folder, at, endpoint, { method: 'POST', body });
  if (typeof input.body !== 'string' || input.body.length > 65_000) throw fail('Write a comment of at most 65,000 characters.');
  if (input.action === 'review' && input.decision === 'APPROVE') {
    await post(`${base}/approve`, { sha: input.head });
    // Approval and its optional comment are distinct provider operations; never report a retry as atomic.
    if (input.body.trim()) {
      try { await post(`${base}/notes`, { body: input.body }); }
      catch (error) { throw fail(`Approval succeeded; comment failed. Post the comment separately. ${(error as Error).message}`, 409); }
    }
    return;
  }
  if (input.action === 'review' && input.decision === 'REQUEST_CHANGES') {
    // Requesting changes on GitLab (following T3 Code's `GitLabPullRequestCli.ts`, `submitReview`): GitLab keeps the verdict on the
    // reviewer, so the viewer joins the reviewers, then requests changes (GitLab 18.9's `mergeRequestRequestChanges`), and
    // only then is the comment posted, so that a server without the mutation fails before the comment lands.
    const viewer = await json<User>(folder, at, 'user');
    const target = { projectPath: decodeURIComponent(at.project), iid: String(at.number) };
    await graphql(folder, at, 'mergeRequestSetReviewers', 'mutation($projectPath: ID!, $iid: String!, $reviewers: [String!]!) { mergeRequestSetReviewers(input: { projectPath: $projectPath, iid: $iid, reviewerUsernames: $reviewers, operationMode: APPEND }) { errors } }', { ...target, reviewers: [viewer.username] });
    await graphql(folder, at, 'mergeRequestRequestChanges', 'mutation($projectPath: ID!, $iid: String!) { mergeRequestRequestChanges(input: { projectPath: $projectPath, iid: $iid }) { errors } }', target);
    if (input.body.trim()) {
      try { await post(`${base}/notes`, { body: input.body }); }
      catch (error) { throw fail(`Changes were requested; the comment failed. Post the comment separately. ${(error as Error).message}`, 409); }
    }
    return;
  }
  if (!input.body.trim()) throw fail('Write a comment.');
  if (input.action === 'reply') {
    if (!input.thread) throw fail('Choose a GitLab discussion.');
    await post(`${base}/discussions/${encodeURIComponent(input.thread)}/notes`, { body: input.body });
  } else if (input.action === 'line') {
    const mr = await json<MR>(folder, at, base);
    if (mr.sha !== input.head) throw fail('The merge request changed. Refresh before commenting.', 409);
    if (!input.path || !Number.isSafeInteger(input.line) || input.line! < 1) throw fail('Choose a file and line.');
    const files = await pages<Diff>(folder, at, `${base}/diffs`), file = files.find(file => file.new_path === input.path || file.old_path === input.path);
    if (!file) throw fail('The file is not in this diff.');
    await post(`${base}/discussions`, { body: input.body, position: { position_type: 'text', ...mr.diff_refs,
      old_path: file.old_path, new_path: file.new_path, [input.side === 'LEFT' ? 'old_line' : 'new_line']: input.line } });
  } else if (input.action === 'comment' || (input.action === 'review' && input.decision === 'COMMENT')) await post(`${base}/notes`, { body: input.body });
  else throw fail('Choose a supported GitLab review action.');
}
/**
 * Runs the user's `glab` to act on the merge request (following T3 Code's `GitLabPullRequestCli.ts`, `actionArgs`,
 * `runMergeRequestAction`): Merge and Squash, `glab mr merge {n} --auto-merge=false --yes [--squash]`, fenced with
 * `--sha {head}` to the head the user saw; auto-merge, the same with `--auto-merge=true`, and its end, GitLab's
 * `cancel_merge_when_pipeline_succeeds`, which glab has no flag for; Rebase and merge, the head checked, `glab mr rebase`,
 * then the merge fenced to the rebased head; close and reopen, `glab mr close|reopen {n}`; ready and back to draft,
 * `glab mr update {n} --ready|--draft`. Every refusal is in glab's own words.
 */
async function act(folder: GitFolder, { action, number, method, head, url }: PrAction): Promise<void> {
  const at = url ? linked(url) : own(number);
  if (at.number !== number) throw fail('The merge-request link and number differ.');
  const mr = (command: string, ...flags: string[]) => run(folder, ['mr', command, String(number), ...at.repo, ...flags], { timeout: 120_000 });
  if (action === 'merge' || action === 'auto-merge') {
    let sha = head;
    if (method === 'rebase') {
      // GitLab's rebase takes no commit, so the head seen is checked just before it (T3 Code's order).
      if (sha && (await json<MR>(folder, at, mrPath(at))).sha !== sha) throw fail('The merge request changed. Refresh before merging.', 409);
      await mr('rebase');
      sha = (await json<MR>(folder, at, mrPath(at))).sha;
    }
    await mr('merge', `--auto-merge=${action === 'auto-merge'}`, '--yes', ...(method === 'squash' ? ['--squash'] : []), ...(sha ? ['--sha', sha] : []));
  } else if (action === 'cancel-auto-merge') await api(folder, at, `${mrPath(at)}/cancel_merge_when_pipeline_succeeds`, { method: 'POST' });
  else if (action === 'close' || action === 'reopen') await mr(action);
  else await mr('update', action === 'ready' ? '--ready' : '--draft');
}
// Lists the project's branches on GitLab, as GitHub's lists its (`src/git.ts`, `prBases`).
async function bases(folder: GitFolder) {
  const [head, branches] = await Promise.all([gitIn(folder.path)(['symbolic-ref', '--quiet', '--short', 'HEAD']), pages<{ name: string }>(folder, own(), 'projects/:fullpath/repository/branches')]);
  return { current: head.status === 0 ? head.stdout.toString('utf8').trim() || null : null, branches: branches.map(branch => branch.name) };
}
// T3 Code's `draftTitle` (`GitLabCli.ts`): GitLab reads a draft from its title's marker, so one already marked is kept.
const draftTitle = (title: string) => (/^\s*(?:\[draft\]|\(draft\)|draft:)/i.test(title) ? title : `Draft: ${title}`);
/** Opens a merge request for the branch via `glab api` (following T3 Code's `GitLabCli.ts`, `createMergeRequest`); no base uses the project's default branch. */
async function create(folder: GitFolder, { title, body, draft = false, base }: PrInput): Promise<{ url: string }> {
  if (typeof title !== 'string' || typeof body !== 'string') throw fail('Write a title and a description.');
  const head = await gitIn(folder.path)(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const branch = head.status === 0 ? head.stdout.toString('utf8').trim() : '';
  if (!branch) throw fail('Check out a branch before creating a merge request.');
  const target = base || (await json<{ default_branch?: string | null }>(folder, own(), 'projects/:fullpath')).default_branch;
  if (!target) throw fail('GitLab names no default branch for this project. Choose a base.', 409);
  const made = await json<MR | undefined>(folder, own(), 'projects/:fullpath/merge_requests', { method: 'POST',
    body: { source_branch: branch, target_branch: target, title: draft === true ? draftTitle(title) : title, description: body } });
  if (!made?.web_url) throw fail('GitLab did not name the created merge request.', 502);
  return { url: made.web_url };
}

/**
 * `#{n}` (an issue) and `!{n}` (a merge request) of the folder's own project, via `glab api` as every read here
 * (`projects/:fullpath/issues/{n}`, `/merge_requests/{n}`, GitLab's REST API); one GitLab does not know is `not-found`.
 */
async function reference(folder: GitFolder, mark: '#' | '!', number: number): Promise<IssueReference> {
  const kind = mark === '!' ? 'merge' as const : 'issue' as const;
  type Found = { iid: number; title: string; description: string | null; web_url: string; state: string; source_branch?: string; target_branch?: string };
  let found: Found;
  try { found = await json<Found>(folder, own(), `projects/:fullpath/${kind === 'merge' ? 'merge_requests' : 'issues'}/${number}`); }
  catch (error) { if (/\b404\b|Not Found/i.test((error as Error).message)) throw new PolyError('not-found', `GitLab has no ${kind === 'merge' ? 'merge request' : 'issue'} ${mark}${number} here.`); throw error; }
  const ref = { host: 'gitlab' as const, kind, number: found.iid, title: found.title, state: found.state, url: found.web_url };
  return { ...ref, text: referenceText(ref, found.description ?? '', kind === 'merge' && found.source_branch && found.target_branch ? { head: found.source_branch, base: found.target_branch } : null) };
}
/** The open issues and merge requests, newest first, via `glab api` (`state=opened`, GitLab's own `search` when provided). */
async function references(folder: GitFolder, query: string): Promise<ReferenceRow[]> {
  const search = query && !/^\d+$/.test(query) ? `&search=${encodeURIComponent(query)}` : '';
  type Row = { iid: number; title: string; state: string };
  const [issues, merges] = await Promise.all([
    json<Row[]>(folder, own(), `projects/:fullpath/issues?state=opened&per_page=50&order_by=created_at${search}`),
    json<Row[]>(folder, own(), `projects/:fullpath/merge_requests?state=opened&per_page=50&order_by=created_at${search}`),
  ]);
  return [...(issues ?? []).map(row => ({ kind: 'issue' as const, number: row.iid, title: row.title, state: row.state })),
    ...(merges ?? []).map(row => ({ kind: 'merge' as const, number: row.iid, title: row.title, state: row.state }))]
    .filter(row => holds(row, query)).sort((a, b) => b.number - a.number);
}

export const gitlab: Provider = { name: 'gitlab', owns: isMr, serves, reading, comments, act, log, context, detail, write, bases, create, reference, references };
