// Codex through one `codex app-server` per process. The thread is started or resumed once; choices are applied with
// `thread/settings/update` before a turn, review or compaction. Stop is `turn/interrupt`, and the app-server is closed
// only when the process is to end. Its sub-agents are threads of the same app-server, whose notices and requests come
// under their own thread ids, between turns too. Status probes launch isolated; a turn always launches with the user's
// own setup.
import { spawn } from 'node:child_process';
import os from 'node:os';
import { resolveBinary, withBinaryPath } from './binaries.ts';
import type { HookInventory, HookMetadata, HookTrust, OwnSettings, PlanUsage, SubagentRecord } from './contract.ts';
import {
  cannotShow, codexAnswers, codexQuestions, commandOffers, elicitationCancelled, elicitationQuestions, fileChangeOffers, isToolApproval,
  isToolApprovalQuestion, permissionsOffers, permissionsRequest, toolApprovalOffers, toolApprovalRequest, toolCallOutcome, toolQuestionOffers,
  toolQuestionRequest, type CommandParams, type ElicitationParams, type Offer, type PermissionsParams,
} from './questions.ts';
import { JsonRpcStdioClient, type RpcError, type RpcMessage as Message } from './json-rpc-stdio.ts';
import { codexConfigMode, codexModeOf, codexStartingSettings } from './final-machines/permissions.ts';
import { codexApproveForMe, codexPermissions, codexPlanEffort } from './permission-modes.ts';
import { isTimeoutError, withTccTimeoutHint } from './tcc-check.ts';
import { POLY_VERSION } from './version.ts';
import type { AgentCommand, ApprovalAsk, RunMetadata, TaskInfo, TurnInput, WorkerCallbacks, WorkerConfig } from './worker-types.ts';

import type { ComposeGoal, ComposeGoalInput } from './contract.ts';
function composeGoalTurns(callbacks: WorkerCallbacks, hooks: { start(id: string): void; stop(): void; takesNotes(turn: string): void }) {
  let autonomous = false;
  let settling: Promise<void> | null = null;
  let settled = () => {};
  return {
    wait() { return settling; },
    before(method: string | undefined, params: CodexParams, owned: boolean) {
      if (method !== 'turn/started' || !params.turn?.id || owned) return;
      autonomous = true;
      callbacks.turnStarted();
      hooks.start(params.turn.id);
      callbacks.stopped(hooks.stop);
      hooks.takesNotes(params.turn.id);
    },
    complete(params: CodexParams, owned: boolean): boolean {
      if (autonomous) {
        autonomous = false;
        if (params.turn?.status === 'completed') callbacks.event({ type: 'turn.completed' });
        callbacks.autonomousEnded?.(params.turn?.status === 'completed' ? null : new Error(params.turn?.error?.message || `Codex turn ${params.turn?.status}`));
        callbacks.stopped(null);
        return true;
      }
      if (owned) settling = new Promise(resolve => { settled = resolve; });
      return false;
    },
    idle() { const release = settled; settling = null; release(); },
  };
}
async function startNativeGoal(client: CodexClient, goal: ReturnType<typeof goalControl>, thread: string, next: TurnInput): Promise<void> {
  if (next.prompt) await client.request('thread/inject_items', { threadId: thread, items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: next.prompt }] }] });
  await goal({ action: 'set', ...next.nativeGoal, status: 'active' });
}
function goalControl(client: CodexClient, thread: () => string | undefined, callbacks: WorkerCallbacks) {
  const publish = (goal: ComposeGoal | null) => callbacks.scheduled(goal?.status === 'active' ? 1 : 0);
  client.on('message', ({ method, params }: RpcMessage) => {
    if (params?.threadId !== thread()) return;
    if (method === 'thread/goal/updated') publish(params?.goal as ComposeGoal);
    if (method === 'thread/goal/cleared') publish(null);
  });
  return async (input: ComposeGoalInput) => {
    const { action, ...params } = input;
    const result = await client.request<{ goal?: ComposeGoal | null }>(`thread/goal/${action}`, { threadId: thread(), ...params, ...(action === 'get' ? {} : { origin: 'user' }) });
    if (action === 'clear') publish(null); else if ('goal' in result) publish(result.goal ?? null);
    return result;
  };
}
/**
 * Codex's goal of a thread no Codex of Poly's holds now, read or changed as Codex's own screen does it for its thread
 * (`/goal`), by `thread/goal/*` of an app-server started for it alone and ended once it answers.
 */
export async function storedGoal(cwd: string, threadId: string, input: ComposeGoalInput): Promise<{ goal?: ComposeGoal | null; cleared?: boolean }> {
  const bin = resolveBinary('codex');
  if (!bin) throw new Error('Codex is not installed.');
  const client = new CodexClient({ bin, cwd, isolated: true });
  try {
    await client.initialize();
    const { action, ...params } = input;
    return await client.request(`thread/goal/${action}`, { threadId, ...params, ...(action === 'get' ? {} : { origin: 'user' }) });
  } finally { client.close(); }
}
/**
 * A chat's thread named while no Codex of Poly's holds it, as Codex's own `/rename` names one (`thread/name/set`), by an
 * app-server started for it alone and ended once it answers, as `storedGoal` (`src/engine.ts`, `nameSessions`).
 */
export async function nameThread(cwd: string, threadId: string, name: string): Promise<void> {
  const bin = resolveBinary('codex');
  if (!bin) throw new Error('Codex is not installed.');
  const client = new CodexClient({ bin, cwd, isolated: true });
  try {
    await client.initialize();
    await client.request('thread/name/set', { threadId, name });
  } finally { client.close(); }
}
/** The status probes' launch: Codex's hooks and notify program stay off. Never used for a turn. */
const ISOLATED_ARGS = ['-c', 'features.hooks=false', '-c', 'notify=[]'];
const CLIENT_INFO = { name: 'poly', title: 'Poly', version: POLY_VERSION };

export interface CodexParams {
  threadId?: string;
  turnId?: string;
  item?: CodexItem;
  itemId?: string;
  delta?: string;
  tokenUsage?: unknown;
  plan?: { step?: string; status?: string }[];
  explanation?: string | null;
  willRetry?: boolean;
  error?: { message?: string } | null;
  turn?: { id?: string; status?: string; error?: { message?: string } | null };
  status?: { type?: string; activeFlags?: unknown[] } | null;
  rateLimits?: RateLimits | null;
  [field: string]: unknown;
}

export interface CodexItem {
  id?: string;
  type?: string;
  text?: string;
  aggregatedOutput?: string | null;
  exitCode?: number;
  exit_code?: number;
  status?: string;
  tool?: string;
  error?: { message?: unknown } | null;
  result?: { content?: unknown } | null;
  arguments?: unknown;
  command?: unknown;
  content?: { type?: string; text?: string }[];
  changes?: { path?: string }[];
  /** `webSearch` and `imageView` (`v2/item.rs:470-476`). */
  query?: string;
  path?: string;
  /** `subAgentActivity` and `collabAgentToolCall` (`v2/item.rs:437-468`). */
  kind?: string;
  agentThreadId?: string;
  agentPath?: string;
  model?: string | null;
  reasoningEffort?: string | null;
  receiverThreadIds?: string[];
  /** `collabAgentToolCall`'s prompt, the task a spawned sub-agent was given (`v2/item.rs:449-450`). */
  prompt?: string | null;
  [field: string]: unknown;
}

/** `account/rateLimits/updated` (`v2/account.rs:687-797`): a window's use is a percentage, its reset whole Unix seconds. */
interface RateLimitWindow { usedPercent?: number; windowDurationMins?: number | null; resetsAt?: number | null }
interface RateLimits { limitId?: string | null; primary?: RateLimitWindow | null; secondary?: RateLimitWindow | null; credits?: Credits | null }
/** A snapshot's `credits` (`v2/account.rs:803-807`). */
interface Credits { hasCredits?: unknown; unlimited?: unknown; balance?: unknown }

/**
 * Codex's `credits` as its snapshot gives them, which its CLI writes as "Credits": a balance, "Unlimited", or
 * "Available" where it hides the balance, and nothing with no credits (`tui/src/status/rate_limits.rs:393-415`). Both
 * readings take them from here: a Refresh (`src/providers.ts`) and a live session's (`planUsage`).
 */
export function codexCredits(credits: Credits | null | undefined): PlanUsage['credits'] | undefined {
  if (!credits || typeof credits !== 'object' || (credits.unlimited !== true && credits.hasCredits !== true)) return undefined;
  return { balance: typeof credits.balance === 'string' ? credits.balance : null, hasCredits: credits.hasCredits === true, unlimited: credits.unlimited === true };
}

/**
 * A server's state as Codex's own `/mcp` words it from `mcpServerStatus/list` (`tui/src/history_cell/mcp.rs:664-690`
 * at `rust-v0.167.0`), by the list's `runtimeStatus` and `authStatus` (`v2/mcp.rs:19-44`, camel case on the wire).
 */
const MCP_WORDS: Record<string, string> = {
  connected: 'connected', starting: 'starting', authenticationRequired: 'authentication required', failed: 'failed',
  notStarted: 'not started', disabled: 'disabled', cancelled: 'cancelled',
};
const mcpWord = (runtime: unknown, auth: unknown): string => (typeof runtime === 'string' && Object.hasOwn(MCP_WORDS, runtime) ? MCP_WORDS[runtime]
  : typeof runtime === 'string' ? runtime : auth === 'notLoggedIn' ? 'authentication required' : 'unknown');

import { conversationHook } from './final-conversation/hooks.ts';
// A kept side chat is Codex's own fork of the main chat's thread, as its `thread/fork` makes one (`forkThread`), and
// sends nothing that fork does not: none of the temporary `/side`'s instructions or boundary. Its thread is saved as any is.
// A side chat's fork, up to the last turn its main chat keeps where the main chat withdrew a later one (`rewind.keep`,
// the turn id: `thread/fork`'s `lastTurnId`, as Fork chat forks at a turn, `forkThread`).
const sideFork = (config: WorkerConfig): Record<string, unknown> => (config.sessionId
  ? { threadId: config.sessionId, cwd: config.workspace, ...(config.rewind?.keep ? { lastTurnId: config.rewind.keep } : {}) } : {});
/**
 * A Codex thread forked (Fork chat, `src/importer.ts` `forkNative`; a busy thread's Fork chat, `forkConflictedConversation`)
 * by an app-server started for it alone and ended once it answers, as Codex's own `/fork` runs in the app-server of its
 * screen: a pooled one would hold the new thread open as its writer, and the fork's first turn would be refused ("thread
 * ... already has an active writer") until it let go. Into `cwd`, up to `lastTurnId`, on the provider its source thread
 * runs on (`modelProvider`, a maker's): Codex saves a fork asked none on its configured default, and then refuses to
 * resume it on the source's ("Cannot change this thread's model provider").
 */
export async function forkThread(threadId: string, cwd: string, lastTurnId?: string, modelProvider: string | null = null): Promise<string> {
  const bin = resolveBinary('codex');
  if (!bin) throw new Error("Codex's CLI was not found.");
  const client = new CodexClient({ bin, cwd, isolated: false });
  try {
    await client.initialize();
    // Omit turn history from the reply (`excludeTurns`), since nothing here reads it.
    const result = await client.request<{ thread: { id: string } }>('thread/fork', {
      threadId, cwd, excludeTurns: true, ...(lastTurnId ? { lastTurnId } : {}), ...(modelProvider ? { modelProvider } : {}),
    });
    if (!result.thread?.id) throw new Error('Codex did not return the forked thread.');
    return result.thread.id;
  } finally { client.close(); }
}
function conversationNotice(method: string, params: CodexParams): string | null {
  if (method === 'model/rerouted' && typeof params.toModel === 'string') return `Your request was routed to ${params.toModel}.`;
  if (method === 'deprecationNotice' && typeof params.summary === 'string') {
    return [params.summary, typeof params.details === 'string' ? params.details : ''].filter(Boolean).join('\n');
  }
  return null;
}
/** `opening`: the turn's own message is not yet in the thread. A refused message never is (no `userMessage` item), and one
 *  refused after it goes back to the box, never a record of the chat's. */
function emitConversationEvent(method: string, params: CodexParams, opening: boolean, emit: WorkerCallbacks['event']): void {
  const notice = conversationNotice(method, params);
  if (notice) emit({ type: 'relay.notice', text: notice, displayOnly: true });
  if (method === 'turn/diff/updated' && typeof params.diff === 'string') emit({ type: 'conversation.patch', text: params.diff });
  if (method === 'hook/started' || method === 'hook/completed') {
    const hook = conversationHook(params.run, 'codex');
    if (hook) {
      if (hook.event.toLowerCase() === 'userpromptsubmit' && ['blocked', 'stopped'].includes(hook.status)) hook.message = opening ? 'prompt' : null;
      if (method === 'hook/started') hook.status = 'running';
      emit({ type: 'conversation.hook', hook });
    }
  }
}
function emitConversationImage(method: string, item: CodexItem, emit: WorkerCallbacks['event']): void {
  if (method !== 'item/completed' || item.status !== 'completed' || item.failure || !item.id) return;
  if (typeof item.savedPath === 'string' && item.savedPath) emit({ type: 'conversation.image', generated: { id: item.id, path: item.savedPath } });
  else if (typeof item.result === 'string' && item.result) emit({ type: 'conversation.image', generated: { id: item.id, data: item.result } });
  else emit({ type: 'relay.notice', text: 'Generated image unavailable: the CLI returned only a file reference.', displayOnly: true });
}
/** Codex's own `/compact`, in its screen's list (`tui/src/slash_command.rs:41`). */
export const CODEX_COMPACT: AgentCommand = { name: 'compact', description: "Compact the current chat's context", hint: '', aliases: [] };

/** A skill as `skills/list` names it (`v2/plugin.rs:471-489`, camel case on the wire). */
export interface CodexSkill {
  name: string; description: string; shortDescription?: string | null; interface?: { shortDescription?: string | null } | null; path: string; enabled: boolean;
}
/** The skills Codex lists as enabled for one folder: `skills/list` with that folder alone (`v2/plugin.rs:21-29`, `:553-557`). */
export async function enabledSkills(client: CodexClient, cwd: string): Promise<CodexSkill[]> {
  const { data } = await client.request<{ data?: { skills?: CodexSkill[] }[] }>('skills/list', { cwds: [cwd] });
  return (data ?? []).flatMap(entry => entry.skills ?? []).filter(skill => skill?.enabled === true && typeof skill.name === 'string' && typeof skill.path === 'string');
}

/** A message that is "/compact" and nothing else: Codex's own compaction of the thread, as its screen runs `/compact`. */
const isCompact = (turn: Pick<TurnInput, 'prompt' | 'images'>) => turn.prompt.trim() === '/compact' && !turn.images.length;

/** The text of a `userMessage` item (`v2/item.rs:302-306`), as the user's text inputs give it. */
const userText = (item: CodexItem) => (Array.isArray(item.content) ? item.content : []).filter(part => part?.type === 'text').map(part => part.text ?? '').join('\n');

/** What `thread/read` says of a thread (`v2/thread.rs`): a sub-agent's nickname, and where it was spawned. */
interface ThreadInfo {
  agentNickname?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  source?: { subAgent?: { thread_spawn?: { agent_path?: string | null } } } | string | null;
  turns?: { items?: CodexItem[] }[];
  /** How Codex keeps the thread's history (`v2/thread_data.rs`, `ThreadHistoryMode`): `legacy` or `paginated`. */
  historyMode?: string;
}

/** A background terminal as `thread/backgroundTerminals/list` names it (`v2/thread.rs:1273-1281`). */
interface BackgroundTerminal { itemId: string; command: string; cwd?: string | null }

interface RpcMessage extends Message { params?: CodexParams }

/** One app-server process over stdio: newline-delimited JSON-RPC (`JsonRpcStdioClient`). */
export class CodexClient extends JsonRpcStdioClient {
  /** Working directory this app-server was launched in, for macOS TCC timeout diagnosis. */
  private readonly cwd: string;
  protected readonly says = {
    who: 'Codex app-server',
    closed: 'Codex app-server is closed.',
    timedOut: (method: string) => `Codex protocol timed out: ${method}`,
  };

  /**
   * `settings`: Codex's own `-c key=value` overrides for this process alone (a maker's model list, `runCodex`).
   * `timeout`: 20 s by default, for an app-server started for one read or act and ended after it, so that one that never
   * answers is not left running; null for a chat's own (`runCodex`), whose requests wait for Codex as its TUI's do (its
   * client sets no limit, `tui/src/app_server_session.rs`), and whose app-server's end fails what still waits (`end`).
   */
  constructor({ bin, cwd = os.homedir(), isolated, settings = [], timeout = 20_000 }: { bin: string; cwd?: string; isolated: boolean; settings?: string[]; timeout?: number | null }) {
    super();
    this.cwd = cwd;
    this.timeout = timeout;
    const args = [...(isolated ? ISOLATED_ARGS : []), ...settings.flatMap(setting => ['-c', setting]), 'app-server'];
    this.attach(spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], shell: false, env: withBinaryPath(bin, { ...process.env }) }));
  }

  /** A message with an `id` and no `method` answers a request; any other is the app-server's own (`message`). */
  protected isReply(message: RpcMessage): boolean {
    return message.id !== undefined && !message.method;
  }

  protected heardMessage(message: RpcMessage): void {
    this.emit('message', message);
  }

  protected refused(error: RpcError): Error {
    return Object.assign(new Error(error.message || 'Codex protocol error'), { data: error.data });
  }

  protected notMessage(_line: string, error: Error): Error {
    return new Error(`Invalid Codex JSON-RPC protocol: ${error.message}`);
  }

  protected exitError(code: number | null, signal: NodeJS.Signals | null): Error {
    return new Error(this.heard || `Codex app-server closed (${code ?? signal}).`);
  }

  async initialize(): Promise<void> {
    // The experimental API is where Codex 0.167 keeps the requests that list and end a thread's running commands (`thread/backgroundTerminals/*`).
    try {
      configServerInfo.set(this, await this.request('initialize', { clientInfo: CLIENT_INFO, capabilities: { experimentalApi: true, requestAttestation: false } }));
    } catch (error) {
      throw isTimeoutError(error) ? await withTccTimeoutHint(error, this.cwd) : error;
    }
    this.send({ method: 'initialized', params: {} });
  }

  /** Every row of a listing that Codex gives in pages. */
  async list<T>(method: string, params: Record<string, unknown> = {}): Promise<T[]> {
    const rows: T[] = [];
    let cursor: string | null | undefined;
    do {
      const page: { data?: T[]; nextCursor?: string | null } = await this.request(method, { limit: 100, ...params, ...(cursor ? { cursor } : {}) });
      rows.push(...page.data ?? []);
      cursor = page.nextCursor === cursor ? null : page.nextCursor;
    } while (cursor);
    return rows;
  }

  close(): void {
    if (this.closed) return;
    this.child.stdin.end();
    this.child.kill('SIGTERM');
  }
}

const UNSUPPORTED = { code: -32601, message: 'This interaction is not supported here; use the native Codex client.' };

async function approveThreadReview(client: CodexClient, parent: string, subs: Map<string, SubAgent>, event: Record<string, unknown>, target = parent): Promise<unknown> {
  if (target !== parent) {
    const sub = subs.get(target);
    if (!sub || sub.closed || !sub.canMessage) throw new Error('Codex does not allow direct approval input to this sub-agent.');
  }
  return client.request('thread/approveGuardianDeniedAction', { threadId: target, event });
}
interface ThreadInfo { canAcceptDirectInput?: boolean | null }
interface SubAgent { canMessage?: boolean }
function taskEvent(method: string, p: CodexParams): import('./worker-types.ts').ProviderEvent | null {
  if (method === 'item/autoApprovalReview/completed') {
    const review = nativeReview(p);
    return review ? { type: 'relay.auto-review', autoReview: review } : null;
  }
  if (method === 'guardianWarning') return { type: 'relay.notice', text: String(p.message || ''), displayOnly: true };
  const code = (p.error as { codexErrorInfo?: unknown } | undefined)?.codexErrorInfo;
  if (method === 'error' && code === 'tooManyDenials') return { type: 'relay.notice', text: `Turn ended by Auto-review. ${p.error?.message || ''}`, displayOnly: true };
  return null;
}
type HookTarget = { threadId: string } | { cwds: [string] };
const folderHook = (hook: HookMetadata) => hook.source === 'user' || hook.source === 'project' || hook.source === 'plugin' || Boolean(hook.pluginId);
async function listHooks(client: CodexClient, target: HookTarget) {
  const { data } = await client.request<HookInventory>('hooks/list', target);
  if (data?.length !== 1 || !data[0]?.cwd || !Array.isArray(data[0].hooks)) throw new Error('Codex returned no hook inventory.');
  return data[0];
}

// Only the folder lookup reads current declarations and plugin contents (0.177.4 hooks/src/engine/discovery.rs).
// Use it for display and verification alike, retaining the thread's environment and session hooks.
async function hookList(client: CodexClient, target: HookTarget) {
  const entry = await listHooks(client, target);
  if (!('threadId' in target) || !entry.hooks.some(folderHook)) return entry;
  const folder = await listHooks(client, { cwds: [entry.cwd] });
  const warnings = new Set([...entry.warnings, ...folder.warnings]);
  const hooks = [...entry.hooks.filter(hook => !folderHook(hook)), ...folder.hooks.filter(folderHook)];
  return { ...entry, hooks, warnings: [...warnings], errors: [...entry.errors, ...folder.errors] };
}

export async function reviewCodexHooks(client: CodexClient, target: HookTarget, selected?: HookTrust[]): Promise<HookInventory> {
  const entry = await hookList(client, target);
  if (selected === undefined) return { data: [entry] };
  if (!Array.isArray(selected) || !selected.length) throw new Error('Select hooks to allow.');
  const value = Object.fromEntries(selected.map(picked => {
    const hook = entry.hooks.find(hook => hook.key === picked?.key && hook.currentHash === picked.currentHash);
    if (!hook) throw new Error('A hook changed since you reviewed it. Refresh and inspect it again.');
    if (!hook.key || !hook.currentHash || !hook.enabled || hook.isManaged || !['untrusted', 'modified'].includes(hook.trustStatus)) {
      throw new Error('This hook is no longer available for approval. Refresh the list.');
    }
    return [hook.key, { trusted_hash: hook.currentHash }];
  }));
  // Codex persists both parts of a plugin approval from this opaque value (tui/src/hooks_rpc.rs).
  const write = await client.request<NonNullable<HookInventory['write']>>('config/batchWrite', {
    edits: [{ keyPath: 'hooks.state', value, mergeStrategy: 'upsert' }], filePath: null, expectedVersion: null, reloadUserConfig: true,
  });
  const after = await hookList(client, target);
  if (!selected.every(picked => after.hooks.some(hook => hook.key === picked.key && hook.currentHash === picked.currentHash
      && hook.enabled && !hook.isManaged && hook.trustStatus === 'trusted'))) {
    throw new Error(write.status === 'okOverridden' ? 'Another Codex config layer overrides this approval.'
      : 'Codex did not confirm trust for the reviewed hook. Refresh and inspect it again.');
  }
  return { data: [after], write };
}
export async function codexHookInventory(cwd: string, selected?: HookTrust[]): Promise<HookInventory> {
  const bin = resolveBinary('codex');
  if (!bin) throw new Error('Codex is not installed.');
  const client = new CodexClient({ bin, cwd, isolated: false });
  try { await client.initialize(); return await reviewCodexHooks(client, { cwds: [cwd] }, selected); }
  finally { client.close(); }
}
// Images go with the message as Codex's own input takes them (`localImage`, before text, as `inputOf` sends for turns),
// letting the user attach images to a sub-agent's thread.
async function messageCodexSubagent(client: CodexClient, sub: SubAgent | undefined, text: string, images: string[] = []): Promise<unknown> {
  if (!sub || sub.closed) throw new Error('Ask the parent to resume this sub-agent before messaging it.');
  await sub.named;
  if (!sub.canMessage) throw new Error('Codex does not allow direct messages to this sub-agent.');
  const input = [...images.map(path => ({ type: 'localImage', path })), ...(text ? [{ type: 'text', text }] : [])];
  return sub.turn ? client.request('turn/steer', { threadId: sub.id, expectedTurnId: sub.turn, input })
    : client.request('turn/start', { threadId: sub.id, input });
}
// Same conversion as the TUI's on_guardian_review_notification before /approve serializes the core event.
function coreReviewValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(coreReviewValue);
  if (!value || typeof value !== 'object') return value;
  const snake = (text: string) => text.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [snake(key),
    (key === 'type' || key === 'source') && typeof item === 'string' ? snake(item) : coreReviewValue(item)]));
}
function nativeReview(p: CodexParams): import('./contract.ts').AutoReview | null {
  const review = p.review as { status?: string; rationale?: string | null; riskLevel?: string; userAuthorization?: string } | undefined;
  if (typeof p.reviewId !== 'string' || !p.threadId || !review?.status) return null;
  return { id: p.reviewId, threadId: p.threadId, status: review.status, rationale: review.rationale ?? null,
    event: { id: p.reviewId, turn_id: p.turnId, started_at_ms: p.startedAtMs, completed_at_ms: p.completedAtMs,
      target_item_id: p.targetItemId, status: review.status.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`),
      risk_level: review.riskLevel, user_authorization: review.userAuthorization, rationale: review.rationale,
      decision_source: p.decisionSource, action: coreReviewValue(p.action) } };
}
export async function approveCodexDenial(cwd: string, threadId: string, event: Record<string, unknown>): Promise<void> {
  const bin = resolveBinary('codex');
  if (!bin) throw new Error('Codex is not installed.');
  const client = new CodexClient({ bin, cwd, isolated: false });
  try {
    await client.initialize();
    await client.request('thread/resume', { threadId, cwd, excludeTurns: true });
    await client.request('thread/approveGuardianDeniedAction', { threadId, event });
    // The request queues a native operation. EOF drains native background work and shuts threads down gracefully
    // (app-server/src/lib.rs), unlike SIGTERM immediately after the queue acknowledgement.
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Codex did not finish saving the approval.')), 10_000);
      client.child.once('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error('Codex stopped before confirming shutdown.')); });
      client.child.stdin.end();
    });
  } finally { client.close(); }
}
/** Both the live account notification and the explicit usage probe use this reading. Missing counters stay unknown. */
export function codexUsageWindows(limits: { primary?: { usedPercent?: unknown; windowDurationMins?: number | null; resetsAt?: unknown } | null;
  secondary?: { usedPercent?: unknown; windowDurationMins?: number | null; resetsAt?: unknown } | null } | null | undefined): PlanUsage['windows'] {
  return ([[limits?.primary, false], [limits?.secondary, true]] as const).flatMap(([period, secondary]) => {
    if (!period) return [];
    const reset = typeof period.resetsAt === 'number' && Number.isFinite(period.resetsAt) ? new Date(period.resetsAt * 1000) : null;
    return [{ name: windowName(period.windowDurationMins, secondary),
      used: typeof period.usedPercent === 'number' && Number.isFinite(period.usedPercent) ? period.usedPercent : null,
      resetsAt: reset && Number.isFinite(reset.getTime()) ? reset.toISOString() : null, status: null, scope: null }];
  });
}
// A completed command cannot reappear through an older background-terminal snapshot. InProgress is a yielded
// command, not an end (Codex v2/item.rs CommandExecutionStatus), and must stay listed.
class CommandEnds {
  private ended = new Set<string>();
  accept(method: string, item: CodexItem): boolean {
    if (method !== 'item/completed' || item.type !== 'commandExecution' || !item.id
      || !['completed', 'failed', 'declined', 'interrupted'].includes(String(item.status))) return false;
    this.ended.add(item.id);
    return true;
  }
  live(task: TaskInfo): boolean { return task.kind !== 'command' || !this.ended.has(task.id); }
}
/**
 * A thread's permission settings, for `thread/settings/update`: Codex's own permission profile with its approval and
 * reviewer, as its `/permissions` sends them (`permission-modes.ts` `codexPermissions`), so `:workspace` is the person's own
 * `[sandbox_workspace_write]` and the project's other folders its runtime workspace roots (`runtimeWorkspaceRoots`, at the
 * thread's opening); Approve for me, where Codex does not take it (`approveForMe`), its Ask for approval. CLI settings gives
 * none, so the thread keeps what it holds; where that is a setting Poly gave, the turn gives the thread its own back
 * (`runCodex`, `readLivePerms`). Every request Codex then makes reaches the person.
 */
const permissions = (turn: Pick<TurnInput, 'mode' | 'approvalPolicy'>, approveForMe = true): Record<string, string> => codexPermissions(turn, approveForMe);

/** What a thread holds of Poly's choices when it was started with none: edit, CLI settings, no model, no effort. */
const NOTHING = { mode: 'edit', approvalPolicy: 'cli', model: null, effort: null } as const;

/**
 * What a turn that asks for the CLI's own is to give back, where the thread holds something Poly gave (`WorkerConfig.held`):
 * the permissions, where the turn is edit with CLI settings and the thread holds read only or another approval;
 * the model, where the turn names none and the thread holds one; the effort, where the turn names none and the thread
 * holds one. The engine asks the same of a thread whose own settings are not known (`sessionFor`).
 */
export function toGiveBack(turn: Pick<TurnInput, 'mode' | 'approvalPolicy' | 'model' | 'effort'>, held: WorkerConfig['held']) {
  return {
    permissions: turn.mode === 'edit' && turn.approvalPolicy === 'cli' && !!held && (held.mode === 'read' || held.approvalPolicy !== 'cli'),
    model: !turn.model && !!held?.model,
    effort: !turn.effort && !!held?.effort,
  };
}

// The title thread, as Codex's TUI makes one (`tui/src/app/thread_title.rs:31-34`, `:85-97`, `:259-300`, `:409-433`;
// `tui/src/temporary_structured_request.rs:33-206` at `rust-v0.167.0`).
const TITLE_MODEL = 'gpt-5.6-luna';
const TITLE_MAX_CHARS = 36;
const TITLE_PROMPT_MAX_BYTES = 960;
const TITLE_ANSWER_MAX_BYTES = 8 * 1024;
const TITLE_TIMEOUT_MS = 30_000;
const TITLE_INSTRUCTIONS = `Generate a concise, single-line task title of at most ${TITLE_MAX_CHARS} characters and under five words where possible. Start with an imperative verb. Capitalize only the first word unless the user's language, proper nouns, acronyms, or code terms require otherwise. Preserve ticket references exactly. Write in the user's language. Do not use quotes, markdown, or trailing punctuation. Do not answer the request.`;
const TITLE_SCHEMA = {
  type: 'object', properties: { title: { type: 'string', minLength: 1, maxLength: TITLE_MAX_CHARS } }, required: ['title'], additionalProperties: false,
};
// What the TUI turns off for a temporary thread, beside each MCP server Codex names.
const TITLE_OFF = [
  'features.apps', 'features.code_mode', 'features.code_mode_only', 'features.context_management', 'features.current_time_reminder',
  'features.deferred_executor', 'features.enable_fanout', 'features.goals', 'features.hooks', 'features.image_generation',
  'features.memories', 'features.multi_agent', 'features.multi_agent_v2', 'features.plugins', 'features.request_permissions_tool',
  'features.shell_snapshot', 'features.shell_tool', 'features.standalone_web_search', 'features.token_budget', 'features.tool_suggest',
  'features.unified_exec', 'features.view_image', 'cloud.skills.enabled', 'skills.include_instructions',
  'tools.experimental_request_user_input.enabled', 'tools.update_plan.enabled',
];

/** The title request: the instructions, then the message, cut to 960 bytes in all without splitting a character. */
function titlePrompt(message: string): string {
  const prefix = `${TITLE_INSTRUCTIONS}\n\nUser prompt:\n`;
  let room = TITLE_PROMPT_MAX_BYTES - Buffer.byteLength(prefix);
  let kept = '';
  for (const character of message.trim()) {
    const size = Buffer.byteLength(character);
    if (size > room) break;
    room -= size;
    kept += character;
  }
  return prefix + kept;
}

/** The title in the answer, normalized as the TUI does it; null where the answer is not one. */
function parseTitle(answer: string): string | null {
  if (Buffer.byteLength(answer) > TITLE_ANSWER_MAX_BYTES || !answer.trimStart().startsWith('{')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(answer);
  } catch {
    return null;
  }
  const title = (parsed as { title?: unknown } | null)?.title;
  if (typeof title !== 'string' || Object.keys(parsed as object).length !== 1) return null;
  const normalized = title.trim().replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, '').split(/\s+/).filter(Boolean).join(' ').replace(/[.?!]+$/, '').trimEnd();
  return normalized ? [...normalized].slice(0, TITLE_MAX_CHARS).join('') : null;
}

// A limit window named as Codex's CLI names it, by its length (`tui/src/chatwidget/rate_limits.rs:20-21`, `:102-145`), its
// first letter capitalised as its `/status` shows it (`tui/src/status/rate_limits.rs:261-272`): the one name a turn's
// reading and the probe's (`src/providers.ts`) both give a window.
const WINDOWS: [number, string][] = [[300, '5h'], [1440, 'Daily'], [10_080, 'Weekly'], [43_200, 'Monthly'], [525_600, 'Annual']];
export const windowName = (minutes: number | null | undefined, secondary: boolean) =>
  WINDOWS.find(([length]) => typeof minutes === 'number' && minutes >= length * 0.95 && minutes <= length * 1.05)?.[1] ?? (secondary ? 'Secondary usage' : 'Usage');

/**
 * A plan-usage reading from `account/rateLimits/updated`: the account's own limit, `codex`, as Codex's CLI shows it;
 * a limit of one model is Codex's to show beside it (`tui/src/chatwidget/rate_limits.rs:201-204`). Includes credits
 * when present. Null with no window and no credits.
 */
function planUsage(limits: RateLimits | null | undefined): PlanUsage | null {
  if (!limits || (limits.limitId && limits.limitId !== 'codex')) return null;
  const windows = codexUsageWindows(limits);
  const credits = codexCredits(limits.credits);
  return windows.length || credits ? { at: new Date().toISOString(), windows, ...(credits ? { credits } : {}) } : null;
}

/** `thread/tokenUsage/updated`'s usage (`v2/thread.rs:2045-2080`): the thread's last request, and the model's window. */
interface TokenUsage { last?: { totalTokens?: number; inputTokens?: number } | null; modelContextWindow?: number | null }
// The tokens Codex counts as always in context, taken out of both the window and the use (`protocol/src/protocol.rs:2659`).
const BASELINE_TOKENS = 12_000;

const configServerInfo = new WeakMap<CodexClient, { userAgent?: string }>();
export const codexConfigUserAgent = (client: CodexClient): string => configServerInfo.get(client)?.userAgent || '';
/** The app-server's own `$CODEX_HOME`, as its `initialize` answers it (`InitializeResponse.codexHome`). */
export const codexHomeOf = (client: CodexClient): string | null => (configServerInfo.get(client) as { codexHome?: string } | undefined)?.codexHome || null;
/**
 * The context reading of a token usage: Codex's own percentage of the context left, by its formula on the last
 * request's tokens (`percent_of_context_window_remaining`, `protocol/src/protocol.rs:2690-2700`), as its TUI shows it
 * (`tui/src/chatwidget.rs:1161-1166`); null where Codex gave no usage or no window. Nothing where it gave neither.
 */
function codexContext(tokenUsage: unknown): Pick<RunMetadata, 'contextUsage'> {
  const usage = tokenUsage as TokenUsage | null | undefined;
  const window = typeof usage?.modelContextWindow === 'number' ? usage.modelContextWindow : null;
  if (!usage?.last && window === null) return {};
  const total = typeof usage?.last?.totalTokens === 'number' ? usage.last.totalTokens : null;
  let percent: number | null = null;
  if (window !== null && total !== null) {
    const effective = window - BASELINE_TOKENS;
    const remaining = Math.max(effective - Math.max(total - BASELINE_TOKENS, 0), 0);
    percent = window <= BASELINE_TOKENS ? 0 : Math.round(Math.min(Math.max((remaining / effective) * 100, 0), 100));
  }
  return {
    contextUsage: {
      used: null, capacity: window, lastRequestInput: typeof usage?.last?.inputTokens === 'number' ? usage.last.inputTokens : null,
      source: 'codex-token-usage', percent, ...(percent === null ? {} : { sense: 'left' as const }),
    },
  };
}

/**
 * A sub-agent's conversation: its thread, read as Codex's own client reads one (Codex 0.167,
 * `tui/src/app_server_session.rs`, `thread_read`, and `app_server_session/history.rs`, `hydrate_initial_thread_history`)
 * by History's own reader (`src/session-records.ts`, `threadItems`: its metadata first; a paginated thread's items page by page
 * through `thread/items/list`; a legacy thread whole), and turned into records as History reads a thread
 * (`codexRecords`), each step with its item's id, for a tab that draws it as the chat is drawn. Codex
 * warns of a whole read of a paginated thread on the connection that asked (`app-server/src/request_processors/
 * thread_processor.rs`, `thread_read`: "Full-history hydration is deprecated for paginated threads"), which the chat's
 * process passes into its conversation; reading it this way leaves Codex nothing to warn of.
 */
async function readSteps(client: CodexClient, threadId: string, cwd: string): Promise<SubagentRecord[]> {
  const { codexRecords, threadItems } = await import('./session-records.ts');
  return codexRecords((await threadItems(client, threadId)).items, cwd, { own: true });
}

/**
 * What a sub-agent did, where the chat has no live Codex process to ask: read through a `codex app-server` of its own,
 * started as Poly starts a chat's (the same program, arguments and environment) in `cwd`, and ended when the read is
 * done. It starts no thread, sends no turn, and changes nothing.
 */
export async function readCodexSubagent(threadId: string, cwd: string): Promise<SubagentRecord[]> {
  const bin = resolveBinary('codex');
  if (!bin) throw new Error("Codex's CLI was not found. Install it, or set POLY_CODEX_BIN to its path.");
  const client = new CodexClient({ bin, cwd, isolated: false });
  try {
    await client.initialize();
    return await readSteps(client, threadId, cwd);
  } finally {
    client.close();
  }
}

/** A sub-agent of the chat's agent: a thread of the same app-server. */
interface SubAgent {
  id: string; name: string; path: string | null; model: string | null; effort: string | null;
  state: TaskInfo['state'];
  /** Its running turn, which its Stop interrupts. */
  turn: string | null;
  /** Codex unloaded its thread. */
  closed: boolean;
  /** Settles once its name is read. */
  named: Promise<void>;
  /** The list holds it: from the event of its start until the event of its end has been passed on (`tasks`). */
  held: boolean;
  /** When it was first seen, its task (the spawn's prompt), its tool uses and latest tool, and its thread's tokens. */
  startedAt: string; task: string | null; tools: number; latest: string | null; tokens: number | null;
}
const working = (sub: SubAgent) => sub.state === 'running' || sub.state === 'waiting';
/**
 * A sub-agent's task, where Codex holds it in words: the prompt of the spawn that started it (`collabAgentToolCall`,
 * multi-agent v1), else its task name, the path it was spawned at (multi-agent v2: `spawn_agent`'s `task_name`, which
 * Codex returns as the path, `core/src/tools/handlers/multi_agents_v2/spawn.rs`). A v2 spawn's message reaches no client:
 * the model writes it encrypted (`multi_agents_spec.rs`, `spawn_agent_common_properties_v2`, `with_encrypted`), its spawn
 * item carries no prompt (`spawn.rs`, `prompt: None`), and the child's thread leaves the message out of its items
 * (`app-server-protocol/src/protocol/thread_history.rs`, `handle_rollout_item`); Codex's own `/subagents` heads each
 * sub-agent with that path (`tui/src/app/agent_status_feed.rs`, `title_line`).
 */
const taskOf = (sub: SubAgent): string | null => sub.task ?? sub.path;

/**
 * One Codex process: start or resume the thread, then run on it each turn the worker gives, until the process is to end.
 * A turn that fails or is interrupted ends that turn, as does one whose effort Codex cannot name; the app-server going
 * away, or its refusing the thread or a turn, ends the process.
 */
export async function runCodex(config: WorkerConfig, callbacks: WorkerCallbacks): Promise<void> {
  const { event, approval, question, metadata, cancelled, stopped, steerable, turnEnded, tasks, controls, usage, mcp, taken } = callbacks;
  // A chat on a maker's model: that maker's model list for this process alone, by Codex's own `-c model_catalog_json`, which
  // "replaces the bundled catalog for the current process" (`core/src/config/mod.rs`), so its thread has the models'
  // metadata and every other process keeps Codex's own list.
  // Its requests wait for Codex's answer as its TUI's do, with no limit of Poly's (`CodexClient`, `timeout`); only a count
  // no turn needs (`report`) and the title thread, which no turn waits for, keep one.
  const client = new CodexClient({ bin: config.bin, cwd: config.workspace, isolated: false, timeout: null,
    settings: config.modelCatalog ? [`model_catalog_json=${JSON.stringify(config.modelCatalog)}`] : [] });
  // Each MCP server of the chat's thread by its name, with its state as Codex last announced it
  // (`mcpServer/startupStatus/updated`: starting, ready, failed, cancelled; `v2/mcp.rs:357-376`), sent whole at each change.
  const servers = new Map<string, string>();
  metadata({ cliStartedAt: new Date().toISOString() });
  let threadId: string | undefined;
  // Codex checks plugin contents against its in-memory approval at execution. Another process may have
  // saved a newer approval. Refresh the user layer once before the next turn, without editing trust.
  let staleHooks = false;
  const reloadHooks = () => client.request('config/batchWrite', { edits: [], reloadUserConfig: true }, 15_000);
  const composeGoal = goalControl(client, () => threadId, callbacks);
  const goalTurns = composeGoalTurns(callbacks, {
    start: id => { turnId = id; stopping = false; stopSent = false; metadata({ ...running }); },
    stop: () => { stopping = true; interrupt(); },
    takesNotes: turn => takesNotes(turn),
  });
  // Notes may be sent into this turn of the thread from here to its end; set once the thread is open (below).
  let takesNotes: (turn: string) => void = () => {};
  // The turn being started is one Codex starts itself for the goal Poly gave it (`startNativeGoal`): its id comes with `turn/started`.
  let goalOpens = false;
  let turnId: string | undefined;
  let compactionId: string | null = null;
  let compactionNumber = 0;
  // The app-server closing, or a message this adapter could not handle, ends the process.
  let die!: (error: Error) => void;
  const dead = new Promise<never>((_, reject) => { die = reject; });
  // It can happen before anything awaits it.
  dead.catch(() => {});
  client.on('closed', die);
  // Ends the running turn: with null when it completed, else with what Codex said. Set from just before Poly's
  // `turn/start` until its `turn/completed`, so it is null while no turn of Poly's runs.
  let endTurn: ((failure: Error | null) => void) | null = null;
  // Stop is Codex's own interrupt, sent when Stop arrives (`stopped`), once, as soon as the running turn's id is known;
  // the app-server stays alive. Nothing wakes on a timer for it.
  let stopping = false;
  let stopSent = false;
  const interrupt = () => {
    if (!stopping || stopSent || !turnId || !threadId) return;
    stopSent = true;
    client.request('turn/interrupt', { threadId, turnId }).catch(() => {});
  };
  // What the thread runs with: as it was opened, then as Codex announces each change a turn makes.
  const running = { effectiveModel: 'unknown', effectiveEffort: null as string | null, transport: 'app-server' };
  // The thread's service tier, and whether it is in plan mode, as Codex last named them: when the thread opens
  // (`thread/resume` answers both, from the thread's own saved settings; `thread/start` its tier, a new thread being
  // in Default mode), then as a `turn/start` that gave either is accepted, and at each change Codex reports
  // (`thread/settings/updated`: `v2/thread.rs`, `ThreadSettings.serviceTier`, `.collaborationMode`).
  let threadTier: string | null = null;
  let inPlan = false;
  // The next time the running commands are listed, while any is left or Codex has not answered (`report`).
  let recount: NodeJS.Timeout | undefined;
  // Set when the process ends: nothing is asked of Codex after.
  let finished = false;
  // The chat's first message, while its title thread is still to be made.
  let titleFor = config.titleFor;
  // The user's notes sent into the running turn and not yet taken, by the id each was sent with, with the input it
  // carried. Codex takes one when it records it as a `userMessage` item of the turn, at its next tool call
  // (`tui/src/bottom_pane/pending_input_preview.rs:99`), which carries that id as its `clientId` (`v2/item.rs:302-306`).
  const waiting = new Map<string, Record<string, unknown>[]>();
  // Those of them Codex accepted (`turn/steer` answered), the only ones Send now sends again.
  const accepted = new Set<string>();
  // Whether the turn's own message is still to be put into the thread, as its `userMessage` item says it is.
  let opening = false;
  const noteText = (input: Record<string, unknown>[]) => String(input.find(part => part.type === 'text')?.text ?? '');
  // Send now, as Codex's own screen sends its waiting notes at once (Esc: "Messages to be submitted after next tool call
  // (press Esc to interrupt and send immediately)", `tui/src/bottom_pane/pending_input_preview.rs:101-107`): asked
  // (`sendingNow`) from its `turn/interrupt` until Codex ends the turn (`tui/src/chatwidget/interaction.rs:386-399`,
  // `submit_pending_steers_after_interrupt`). Codex drops the notes an interrupted turn had not taken
  // (`core/src/tasks/mod.rs:1305`, "teardown discards pending input"; `tui/src/chatwidget/input_restore.rs:481-483`),
  // so its screen sends all of them again, joined into one message, as a new turn (`input_restore.rs:502-545`,
  // `user_messages.rs:457-489`); here that turn runs within this turn of Poly's (`joinNotes`), and `joined` names them,
  // by the first's id, which that turn's `userMessage` item carries back, until Codex takes them.
  let sendingNow = false;
  let joined: { ids: string[]; text: string } | null = null;
  // The note a `userMessage` item is, as Codex's TUI finds it: by its client id, or where Codex echoes none, the first that
  // waits if its text is the item's (`tui/src/chatwidget.rs:1372-1386`). Send now's joined notes are one message of
  // Codex's, and are taken together.
  const tookNote = (item: CodexItem) => {
    const id = typeof item.clientId === 'string' ? item.clientId : null;
    const all = joined && (id !== null ? id === joined.ids[0] : userText(item) === joined.text) ? joined.ids : null;
    const first = waiting.entries().next().value as [string, Record<string, unknown>[]] | undefined;
    const notes = all ?? [id !== null ? (waiting.has(id) ? id : null) : first && noteText(first[1]) === userText(item) ? first[0] : null].filter((note): note is string => note !== null);
    if (!notes.length) return;
    if (all) joined = null;
    for (const note of notes) {
      waiting.delete(note);
      accepted.delete(note);
    }
    taken(notes);
  };
  // A message's input as Codex's TUI sends one (`tui/src/chatwidget/input_submission.rs:294-365`): its images, its text,
  // then a skill it names. A message that begins "/{skill} " (or is "/{skill}") with a skill Codex lists as enabled for
  // the chat's folder gives Codex the rest of its text and, beside it, that skill as Codex's own `skill` input, by the name
  // and path Codex listed (`v2/turn.rs:501-504`), asked of this app-server as its TUI asks its own (`skills/list`). Any
  // other message goes as written, as does one whose skills Codex could not list, as the TUI sends text without a skill.
  const inputOf = async (text: string, images: string[]): Promise<Record<string, unknown>[]> => {
    const named = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text);
    const listed = named && named[1] !== 'compact' ? await enabledSkills(client, config.workspace).catch(() => []) : [];
    const skill = named ? listed.find(each => each.name === named[1]) : undefined;
    const said = skill ? named?.[2] ?? '' : text;
    return [
      ...images.map(path => ({ type: 'localImage', path })),
      ...(said ? [{ type: 'text', text: said }] : []),
      ...(skill ? [{ type: 'skill', name: skill.name, path: skill.path }] : []),
    ];
  };
  // A turn of the thread (`turn/start`), into which notes may then be sent; set once the thread is open (below).
  let startTurn: (input: Record<string, unknown>[], mode: { mode: string; settings: Record<string, unknown> } | null, clientUserMessageId?: string) => Promise<void>
    = () => Promise.reject(new Error('Codex has no thread open.'));
  // Send now, once Codex has ended the turn for it: the notes it dropped, joined into one message as Codex's screen joins
  // them (`tui/src/chatwidget/user_messages.rs:457-489`: each message's text after a line break, its images with the
  // others; then the input as any message's, `inputOf`), go as a new turn of the thread, with the first's id, and this turn
  // of Poly's goes on with it. What Codex left open in the turn it ended was cut (`relay.cut`). Refused, this turn ends
  // in Codex's words, and the notes go back to the box as any not taken.
  const joinNotes = (ids: string[]) => {
    const inputs = ids.map(id => waiting.get(id) ?? []);
    const text = inputs.map(noteText).filter(Boolean).join('\n');
    joined = { ids, text };
    turnId = undefined;
    event({ type: 'relay.cut' });
    const input = [
      ...inputs.flatMap(each => each.filter(part => part.type === 'localImage')),
      ...(text ? [{ type: 'text', text }] : []),
      ...inputs.flatMap(each => each.filter(part => part.type === 'skill')),
    ];
    startTurn(input, null, ids[0]).catch((error: Error) => {
      const end = endTurn;
      endTurn = null;
      waiting.clear();
      accepted.clear();
      joined = null;
      end?.(error);
    });
  };
  // The title threads this process made: their notices go to the title, never to the chat.
  const titleThreads = new Map<string, (method: string, p: CodexParams) => void>();
  // Active ephemeral permission probes (`readLivePerms`): suppress threadless `deprecationNotice` duplicates while probing.
  let probingPerms = 0;
  // The sub-agents of the chat's agent, by thread id, and the commands Codex last listed for each thread.
  const subs = new Map<string, SubAgent>();
  const listed = new Map<string, TaskInfo[]>();
  // The last lines Codex sent for each running command, kept as its CLI keeps them: three, without blank ones
  // (`tui/src/chatwidget/command_lifecycle.rs:217-241`).
  const lines = new Map<string, string[]>();
  // What the thread holds of what Poly gave: a resumed one what its session last ran with (`held`), one this process
  // starts nothing, until its first turn is accepted; then what each turn Codex accepted gave it.
  let holds: WorkerConfig['held'] = config.sessionId ? config.held : NOTHING;
  // The resolved permission settings and plan flag applied to the active turn, updated only when a turn applies them or `setMode` adopts a change in place.
  let activeTurnPerms: Record<string, unknown> | null = null;
  let activeTurnPlan = false;
  // A choice's permissions for this thread (`permissions`), Approve for me as Codex takes it now: asked of this process
  // once, the first time a choice is it (`codexApproveForMe`; on where Codex cannot say, as its feature is by default).
  let approves: Promise<boolean> | undefined;
  const permissionsNow = async (turn: Pick<TurnInput, 'mode' | 'approvalPolicy'>): Promise<Record<string, string>> =>
    permissions(turn, turn.approvalPolicy !== 'auto' || await (approves ??= codexApproveForMe(client).then(on => on !== false)));
  // A model as Codex lists it (`model/list`), with its own default effort and speed; undefined for one it does not list.
  const modelRow = async (name: string) =>
    (await client.list<{ id: string; model: string; defaultReasoningEffort: string; defaultServiceTier?: string | null }>('model/list', { includeHidden: true }))
      .find(entry => entry.id === name || entry.model === name);
  // What a new thread on a model runs at where config.toml names no effort: its default.
  const defaultEffort = async (name: string): Promise<string> => {
    const effort = (await modelRow(name))?.defaultReasoningEffort;
    if (!effort) throw new Error(`Codex does not list the model "${name}", so the effort a new thread on it runs at is not known. Choose an effort.`);
    return effort;
  };

  // ---- Sub-agents ----

  // Reports a sub-agent as a step, once its name is read, in the order its changes came. It carries `sub`, so that it
  // reaches the engine between turns too: a sub-agent can end after the turn that started it. The completed one is the
  // one writer of its end, so the list keeps the sub-agent until that event is passed on, and is sent again only after
  // it (`tasks`).
  const announce = (sub: SubAgent, type: 'item.started' | 'item.completed') => {
    const state = sub.state;
    void sub.named.then(() => {
      event({
        type, sub: sub.id, item: { id: sub.id, type: 'sub_agent', agent: { id: sub.id, name: sub.name, path: sub.path, model: sub.model, effort: sub.effort, state, tokens: sub.tokens, tools: sub.tools, task: taskOf(sub) } },
      });
      sub.held = type === 'item.started';
      publish();
    });
  };
  // Everything the agent has left running, whole: the commands Codex last listed for each thread, and each sub-agent from
  // its start until its end has been passed on.
  const commandEnds = new CommandEnds();
  // A command's latest line of output, and a sub-agent's time, task, tool uses, latest tool and tokens, as Codex's own
  // agents view shows each.
  const publish = () => tasks([
    ...[...listed.values()].flat().filter(task => commandEnds.live(task)).map(task => ({ ...task, latest: lines.get(task.id)?.at(-1) ?? null })),
    ...[...subs.values()].filter(sub => sub.held || (!sub.closed && sub.canMessage === true)).map((sub): TaskInfo => ({
      id: sub.id, kind: 'agent', title: sub.name, cwd: null, sub: null, state: sub.state, stoppable: working(sub), output: false, canMessage: sub.canMessage === true && !sub.closed,
      startedAt: sub.startedAt, endedAt: null, type: sub.path, task: taskOf(sub), tools: sub.tools, tokens: sub.tokens, latest: sub.latest,
    })),
  ]);
  // A sub-agent, from the first sign of it. Codex names it on its thread: its nickname and where it was spawned, as its CLI
  // reads them (`tui/src/app/agent_picker.rs:140-163`); without them, by its path, else its id.
  const know = (id: string, seen: Pick<CodexItem, 'agentPath' | 'model' | 'reasoningEffort' | 'prompt'> = {}): SubAgent => {
    const known = subs.get(id);
    if (known) return known;
    const sub: SubAgent = {
      id, name: '', path: seen.agentPath ?? null, model: seen.model ?? null, effort: seen.reasoningEffort ?? null,
      state: 'running', turn: null, closed: false, named: Promise.resolve(), held: false,
      startedAt: new Date().toISOString(), task: typeof seen.prompt === 'string' ? seen.prompt : null,
      tools: 0, latest: null, tokens: null,
    };
    subs.set(id, sub);
    sub.named = client.request<{ thread: ThreadInfo }>('thread/read', { threadId: id }).then(({ thread }) => {
      const spawn = typeof thread.source === 'object' ? thread.source?.subAgent?.thread_spawn : null;
      Object.assign(sub, { name: thread.agentNickname || '', path: spawn?.agent_path ?? sub.path, model: thread.model ?? sub.model, effort: thread.reasoningEffort ?? sub.effort, canMessage: thread.canAcceptDirectInput === true });
    }, () => {}).then(() => { sub.name ||= sub.path || id; });
    announce(sub, 'item.started');
    return sub;
  };
  // Codex announces a sub-agent on the thread that spawned it (`subAgentActivity`, or `collabAgentToolCall` for a spawn).
  const spawned = (item: CodexItem) => {
    if (item.type === 'subAgentActivity' && item.kind === 'started' && item.agentThreadId) know(item.agentThreadId, item);
    if (item.type === 'collabAgentToolCall' && item.tool === 'spawnAgent') {
      for (const id of item.receiverThreadIds ?? []) {
        const sub = know(id, item);
        if (!sub.task && typeof item.prompt === 'string' && item.prompt) { sub.task = item.prompt; publish(); }
      }
    }
  };
  // A thread Codex unloaded: its commands leave the list now; a sub-agent still working ends as stopped, and leaves the
  // list after that end is passed on (`announce`).
  const close = (sub: SubAgent) => {
    sub.closed = true;
    listed.delete(sub.id);
    if (!working(sub)) {
      publish();
      return;
    }
    sub.state = 'stopped';
    announce(sub, 'item.completed');
  };
  const keep = (id: unknown, delta: unknown) => {
    if (typeof id !== 'string' || typeof delta !== 'string') return;
    const kept = [...(lines.get(id) ?? []), ...delta.split('\n').map(line => line.trimEnd()).filter(Boolean)];
    lines.set(id, kept.slice(-3));
  };

  // The commands left running: Codex is asked for those of the chat's thread and of each sub-agent's
  // (`thread/backgroundTerminals/list`) when a turn has ended, a sub-agent's included, and again each minute while any
  // is left. A thread that does not answer keeps its last list and is asked again a minute later; its error is returned
  // for the turn's notice. An app-server that has gone has nothing to count.
  const report = async (): Promise<Error | null> => {
    if (!threadId) return null;
    const chat = threadId;
    const threads = [chat, ...[...subs.values()].filter(sub => !sub.closed).map(sub => sub.id)];
    const answers = await Promise.allSettled(threads.map(id => client.request<{ data: BackgroundTerminal[] }>('thread/backgroundTerminals/list', { threadId: id }, 1000)));
    let failure: Error | null = null;
    answers.forEach((answered, index) => {
      const id = threads[index];
      if (answered.status === 'rejected') failure ??= answered.reason as Error;
      else listed.set(id, answered.value.data.map((terminal): TaskInfo => ({
        id: terminal.itemId, kind: 'command', title: terminal.command, cwd: terminal.cwd ?? null, sub: id === chat ? null : id,
        state: 'running', stoppable: false, output: true,
      })));
    });
    if (client.closed || finished) return null;
    publish();
    clearTimeout(recount);
    if (failure || [...listed.values()].some(list => list.length)) recount = setTimeout(report, 60_000);
    return failure;
  };

  // A sub-agent's notice. Its turns are its state; its commands, file changes, tool calls, searches and viewed images are
  // steps under its id, as they come; its messages are read when it is opened (`subagent`).
  const subNotice = (sub: SubAgent, method: string, p: CodexParams) => {
    switch (method) {
      case 'turn/started':
        sub.turn = p.turn?.id ?? sub.turn;
        if (!working(sub)) {
          sub.state = 'running';
          announce(sub, 'item.started');
        }
        publish();
        return;
      case 'turn/completed':
        sub.turn = null;
        sub.state = p.turn?.status === 'completed' ? 'done' : p.turn?.status === 'interrupted' ? 'stopped' : 'failed';
        announce(sub, 'item.completed');
        // What it started may run on after it.
        void report();
        return;
      case 'thread/status/changed':
        if (p.status?.type === 'notLoaded') close(sub);
        else if (p.status?.type === 'active' && working(sub)) {
          sub.state = p.status.activeFlags?.length ? 'waiting' : 'running';
          publish();
        }
        return;
      case 'thread/closed':
        close(sub);
        return;
      case 'item/commandExecution/outputDelta':
        keep(p.itemId, p.delta);
        event({ type: 'item.delta', id: p.itemId, delta: p.delta, sub: sub.id });
        return;
      // The sub-agent's thread's own tokens, as its usage reports them (`v2/thread.rs`, `ThreadTokenUsage.total`).
      case 'thread/tokenUsage/updated': {
        const total = (p.tokenUsage as { total?: { totalTokens?: unknown } } | undefined)?.total?.totalTokens;
        if (typeof total === 'number') { sub.tokens = total; publish(); }
        return;
      }
      case 'item/started':
      case 'item/completed':
        if (!p.item) return;
        spawned(p.item);
        if (method === 'item/completed' && p.item.type === 'commandExecution' && p.item.id) lines.delete(p.item.id);
        // Its latest tool, as Codex's agents view names a sub-agent's activity, and its tool uses.
        if (method === 'item/started' && ['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch', 'imageView'].includes(String(p.item.type))) {
          sub.latest = activity(p.item);
          sub.tools += 1;
          publish();
        }
        if (p.item.type !== 'agentMessage' && p.item.type !== 'reasoning') itemEvent(method, p.item, sub.id);
    }
  };
  const activity = (item: CodexItem): string => {
    switch (item.type) {
      case 'commandExecution': return `Ran ${String(item.command ?? '')}`.slice(0, 200);
      case 'fileChange': return `Edited ${(Array.isArray(item.changes) ? item.changes : []).map(change => String(change?.path ?? '')).join(', ')}`.slice(0, 200);
      case 'mcpToolCall': return String(item.tool || 'mcp_tool_call');
      case 'webSearch': return `Searched ${String(item.query ?? '')}`.slice(0, 200);
      default: return `Viewed ${String(item.path ?? '')}`.slice(0, 200);
    }
  };

  // ---- The title thread ----

  // Made as Codex's TUI makes one once the chat's first message is taken and the thread has no title
  // (`tui/src/app/thread_routing.rs:2340-2370` at `rust-v0.174.0`): an ephemeral, read-only thread in the chat's own app-server, with what the
  // TUI turns off and each MCP server Codex names turned off by name, so that it starts none; on Codex's title model
  // where the provider is `openai` and Codex lists it, else the chat's own. The provider is the chat's (`config.modelProvider`,
  // a maker's model's, `engine.ts` `begin`), matching the TUI's title thread; only where Poly names none does it fall
  // back to Codex's configured provider. The TUI takes its title model only where Codex is signed in with a ChatGPT account
  // (`tui/src/app/thread_title.rs:104-117`), which Poly does not read. It is the one model request Poly makes beside the
  // turns, and the one Codex's TUI makes for every thread without a name. It never fails the
  // turn: without it the chat keeps its first message's start.
  const makeTitle = async (message: string): Promise<void> => {
    let temporary: string | null = null;
    let timer: NodeJS.Timeout | undefined;
    try {
      const { config: effective = {} } = await client.request<{ config?: Record<string, unknown> }>('config/read', { includeLayers: false, cwd: config.workspace }, TITLE_TIMEOUT_MS);
      const provider = config.modelProvider || (typeof effective.model_provider === 'string' ? effective.model_provider : 'openai');
      const profile = typeof effective.default_permissions === 'string' && !effective.default_permissions.startsWith(':') ? effective.default_permissions : null;
      const servers = Object.keys((effective.mcp_servers as Record<string, unknown> | null | undefined) ?? {});
      // The TUI's catalogue: one listing with hidden models, no page size and no cursor (`tui/src/app_server_session.rs:796-806`).
      const listing = provider === 'openai'
        ? await client.request<{ data: { id?: string; model?: string }[] }>('model/list', { includeHidden: true }, TITLE_TIMEOUT_MS)
        : { data: [] };
      const model = listing.data.some(entry => entry.model === TITLE_MODEL || entry.id === TITLE_MODEL) ? TITLE_MODEL : running.effectiveModel;
      if (model === 'unknown') return;
      const settings = {
        ...Object.fromEntries(TITLE_OFF.map(key => [key, false])), web_search: 'disabled',
        ...(profile ? {} : { default_permissions: ':read-only' }),
        mcp_servers: Object.fromEntries(servers.map(name => [name, { enabled: false }])),
      };
      const started = await client.request<{ thread: { id: string }; sandbox?: { type?: string } | null; activePermissionProfile?: { id?: string } | null }>('thread/start', {
        // No folder named, as for the chat's own thread (`runCodex`): under a permission profile of the user's that can write
        // the folder, a named one Codex has not trusted would be trusted by the app-server itself.
        model, modelProvider: provider, ...(profile ? { permissions: profile } : { sandbox: 'read-only' }),
        runtimeWorkspaceRoots: [], ephemeral: true, threadSource: 'thread_title', environments: [], dynamicTools: [], selectedCapabilityRoots: [], config: settings,
      }, TITLE_TIMEOUT_MS);
      temporary = started.thread.id;
      // The TUI runs no title on a thread that did not start read-only, or in the user's own permission profile.
      if (profile ? started.activePermissionProfile?.id !== profile : started.sandbox?.type !== 'readOnly') return;
      const answered = new Promise<string>((resolve, reject) => {
        let text: string | null = null;
        titleThreads.set(started.thread.id, (method, p) => {
          if (method === 'item/completed' && p.item?.type === 'agentMessage') text = String(p.item.text ?? '');
          if (method === 'turn/completed') {
            if (p.turn?.status === 'completed' && text !== null) resolve(text);
            else reject(new Error(`The title turn ended ${p.turn?.status ?? 'without an answer'}.`));
          }
        });
        // It keeps no process alive that is ending.
        timer = setTimeout(() => reject(new Error('The title turn timed out.')), TITLE_TIMEOUT_MS).unref();
      });
      answered.catch(() => {});
      await client.request('turn/start', {
        threadId: started.thread.id, input: [{ type: 'text', text: titlePrompt(message) }], outputSchema: TITLE_SCHEMA,
        ...(model === TITLE_MODEL ? { effort: 'low' } : {}),
      }, TITLE_TIMEOUT_MS);
      const title = parseTitle(await answered);
      if (!title) return;
      callbacks.title(title);
      // Saved to the thread this process started, as Codex's TUI saves its automatic title (`tui/src/app_server_session.rs`,
      // `AutomaticThreadName::save`): only while the thread has no name, so that a rename made meanwhile stands; `codex
      // resume` then lists the chat by it.
      if (!config.sessionId && threadId) {
        const { thread: saved } = await client.request<{ thread: { name?: string | null } }>('thread/read', { threadId, includeTurns: false }, TITLE_TIMEOUT_MS);
        if (!saved?.name) await client.request('thread/name/set', { threadId, name: title }, TITLE_TIMEOUT_MS);
      }
    } catch {
      // As in the TUI, a title that cannot be made, or saved, is left out.
    } finally {
      clearTimeout(timer);
      if (temporary) {
        titleThreads.delete(temporary);
        client.request('thread/unsubscribe', { threadId: temporary }, TITLE_TIMEOUT_MS).catch(() => {});
      }
    }
  };

  // ---- Codex's requests ----

  const answer = async (message: RpcMessage): Promise<void> => {
    const id = message.id as number | string;
    const p = message.params || {};
    const reply = (result: unknown) => client.send({ id, result });
    // A title thread asks the user nothing: the TUI refuses every request of one, "temporary structured threads cannot
    // request tools or user interaction" (`tui/src/app/app_server_events.rs:610-630`).
    if (p.threadId && titleThreads.has(p.threadId)) {
      client.send({ id, error: UNSUPPORTED });
      return;
    }
    // A sub-agent's request names it, and its answer goes to that request, on the sub-agent's own thread, whether or not
    // a turn runs on the chat's. Every thread of this app-server but the chat's and a title thread is a sub-agent's.
    let sub: { id: string; name: string } | null = null;
    if (p.threadId && threadId && p.threadId !== threadId) {
      const asker = know(p.threadId);
      await asker.named;
      sub = { id: asker.id, name: asker.name };
    }
    // Puts what Codex offers to the user and answers with the choice taken, or with a plain approval the one that approves
    // once; a refusal, or a choice that refuses, is always the refusal Codex lists. Codex asks in every permission
    // profile it asks in (its Read Only too: "approval required for edits or internet access"), and each ask reaches the user.
    const decide = async (request: ApprovalAsk, offers: Offer[]) => {
      const answered: { allow: boolean; choice?: string } = await approval({ ...request, choices: offers.map(entry => entry.choice), sub });
      const taken = offers.find(entry => entry.choice.id === answered.choice);
      const approved = answered.allow && taken?.choice.kind !== 'deny' ? taken ?? offers.find(entry => entry.choice.kind === 'once') : undefined;
      reply((approved ?? offers.find(entry => entry.choice.kind === 'deny'))?.reply);
    };
    // The request's own fields go to the user unchanged, with Codex's method as its kind.
    const asked = (offers: Offer[]) => decide({ ...(p as Record<string, unknown>), id: String(id), kind: String(message.method) }, offers);
    switch (message.method) {
      case 'item/commandExecution/requestApproval':
        await asked(commandOffers(p as CommandParams));
        return;
      case 'item/fileChange/requestApproval':
        await asked(fileChangeOffers());
        return;
      case 'mcpServer/elicitation/request': {
        const params = p as ElicitationParams;
        if (isToolApproval(params)) {
          // Connector and MCP tool calls are gated like commands: the turn's approval policy decides them.
          await decide(toolApprovalRequest(id, params), toolApprovalOffers(params));
          return;
        }
        const form = elicitationQuestions(params);
        const result = form ? form.respond(await question({ id: String(id), questions: form.questions, sub })) : null;
        if (!result) event({ type: 'relay.notice', text: cannotShow(params) });
        reply(result || elicitationCancelled());
        return;
      }
      case 'item/permissions/requestApproval':
        await decide(permissionsRequest(id, p as PermissionsParams), permissionsOffers(p as PermissionsParams));
        return;
      case 'item/tool/requestUserInput': {
        const params = p as Parameters<typeof codexQuestions>[0] & Parameters<typeof toolQuestionOffers>[0];
        if (isToolApprovalQuestion(params)) {
          await decide(toolQuestionRequest(id, params), toolQuestionOffers(params));
          return;
        }
        // The question waits like an approval, and names the sub-agent that asks; skipping it sends no answers.
        const questions = codexQuestions(params);
        const answers = questions.length ? await question({ id: String(id), questions, sub }) : null;
        reply(codexAnswers(params, answers || null));
        return;
      }
      // Codex asks this when its config takes the time from its client (`v2/CurrentTimeReadResponse.ts`): whole Unix seconds.
      case 'currentTime/read':
        reply({ currentTimeAt: Math.floor(Date.now() / 1000) });
        return;
      default:
        client.send({ id, error: UNSUPPORTED });
    }
  };

  // An item as the engine reads it. A sub-agent's carries its id, and moves no progress of the chat's turn. Codex's web
  // searches and viewed images are steps too (`v2/item.rs:470-476`). `at`: the notice's own time, Codex's `startedAtMs`
  // or `completedAtMs` (`v2/item.rs`, `ItemStartedNotification`, `ItemCompletedNotification`).
  const itemEvent = (method: string, item: CodexItem, sub?: string, at?: number) => {
    if (commandEnds.accept(method, item)) publish();
    const type = method === 'item/completed' ? 'item.completed' : 'item.started';
    const progress = (phase: string) => { if (!sub) event({ type: 'relay.progress', phase }); };
    const under = sub ? { sub } : {};
    switch (item.type) {
      case 'imageGeneration':
        if (!sub) emitConversationImage(method, item, event);
        break;
      case 'reasoning':
        progress('reasoning');
        // The chat's reasoning summary (`v2/item.rs`, `Reasoning.summary`), joined as paragraphs and timed by Codex's
        // stamps; sub-agent reasoning and raw `content` are omitted.
        if (!sub) {
          const summary = (Array.isArray(item.summary) ? item.summary : []).filter(part => typeof part === 'string').join('\n\n');
          event({ type, item: { id: item.id, type: 'reasoning', text: summary, ...(typeof at === 'number' ? { at } : {}) } });
        }
        break;
      case 'plan':
        // Codex's proposed plan in plan mode (`v2/item.rs`, `Plan`).
        if (!sub) event({ type, item: { id: item.id, type: 'plan', text: String(item.text ?? '') } });
        break;
      case 'agentMessage':
        event({ type, item: { ...item, type: 'agent_message' } });
        break;
      case 'commandExecution':
        progress(method === 'item/started' ? 'tool' : 'working');
        event({ type, ...under, item: { ...item, type: 'command_execution', aggregated_output: item.aggregatedOutput || '', exit_code: item.exitCode ?? item.exit_code, ...(typeof at === 'number' ? { at } : {}) } });
        break;
      case 'fileChange':
        progress(method === 'item/started' ? 'tool' : 'working');
        event({ type, ...under, item: { ...item, type: 'file_change' } });
        break;
      case 'mcpToolCall':
        // The server the call went to, as Codex names it (`v2/item.rs:400-403`), kept with the step.
        event({
          type, ...under,
          item: { id: item.id, type: 'mcp_tool_call', tool: item.tool, ...(typeof item.server === 'string' && item.server ? { server: item.server } : {}), status: item.status, error: item.error || null, result: toolCallOutcome(item) },
        });
        break;
      case 'webSearch':
        event({ type, ...under, item: { id: item.id, type: 'web_search', text: String(item.query ?? '') } });
        break;
      case 'imageView':
        event({ type, ...under, item: { id: item.id, type: 'image_view', text: String(item.path ?? '') } });
        break;
      case 'exitedReviewMode':
        // A review's end, with its text as Codex renders it (`v2/item.rs`, `ExitedReviewMode.review`;
        // `protocol/src/review_format.rs`, `render_review_output_text`).
        if (!sub) event({ type, item: { id: item.id, type: 'exited_review_mode', text: String(item.review ?? '') } });
        break;
    }
  };

  client.on('message', async (message: RpcMessage) => {
    try {
      const method = message.method || '';
      const goalWait = goalTurns.wait();
      if (goalWait) await goalWait;
      if (message.id !== undefined && message.method) {
        await answer(message);
        return;
      }
      const p = message.params || {};
      const taskNotice = (!p.threadId || p.threadId === threadId || subs.has(p.threadId)) ? taskEvent(method, p) : null;
      if (taskNotice) event({ ...taskNotice, ...(p.threadId && p.threadId !== threadId ? { sub: p.threadId } : {}) });
      if (method === 'account/rateLimits/updated') {
        const reading = planUsage(p.rateLimits);
        if (reading) usage(reading);
        return;
      }
      // A server of the chat's thread starting, ready, failed or cancelled; another thread's (a title thread's, whose
      // servers are off, or a sub-agent's) is not the chat's list.
      if (method === 'mcpServer/startupStatus/updated') {
        if ((!p.threadId || !threadId || p.threadId === threadId) && typeof p.name === 'string' && typeof p.status === 'string') {
          servers.set(p.name, p.status);
          mcp([...servers].map(([name, status]) => ({ name, status })));
        }
        return;
      }
      // Another thread's notice: a title thread's goes to its title; a sub-agent's is its own. A thread first seen
      // starting a turn is a sub-agent; anything else of a thread not yet known is left, since a title thread can speak
      // before its start has answered.
      if (p.threadId && threadId && p.threadId !== threadId) {
        const title = titleThreads.get(p.threadId);
        if (title) title(method, p);
        const sub = title ? undefined : subs.get(p.threadId) ?? (method === 'turn/started' ? know(p.threadId) : undefined);
        if (sub) subNotice(sub, method, p);
        return;
      }
      // An item of an earlier turn, such as a command that ran on after its turn ended, belongs to no turn running now.
      if (method === 'hook/completed') {
        const run = p.run as { source?: string; status?: string; entries?: { kind: string; text: string }[] } | undefined;
        if (run?.source === 'plugin' && run.status === 'failed' && run.entries?.some(entry =>
          entry.kind === 'error' && entry.text === 'plugin contents changed; hook approval required')) staleHooks = true;
      }
      goalTurns.before(method, p, endTurn !== null);
      const now = !p.turnId || p.turnId === turnId;
      if (method === 'deprecationNotice' && probingPerms > 0) return;
      if (now) emitConversationEvent(method, p, opening, event);
      if (/reasoning.*(?:Delta|delta)|reasoning\//i.test(method)) event({ type: 'relay.progress', phase: 'reasoning' });
      if (method === 'item/commandExecution/outputDelta') {
        keep(p.itemId, p.delta);
        if (now) {
          event({ type: 'relay.progress', phase: 'tool' });
          event({ type: 'item.delta', id: p.itemId, delta: p.delta });
        }
      }
      if (method === 'thread/tokenUsage/updated') metadata({ usage: p.tokenUsage as Record<string, unknown>, ...codexContext(p.tokenUsage) });
      if (method === 'thread/settings/updated' && p.threadSettings) {
        const settings = p.threadSettings as { model?: string; effort?: string | null; serviceTier?: string | null; collaborationMode?: { mode?: string } | null };
        Object.assign(running, { effectiveModel: settings.model || running.effectiveModel, effectiveEffort: settings.effort ?? null });
        if (settings.serviceTier !== undefined) threadTier = settings.serviceTier;
        if (settings.collaborationMode) inPlan = settings.collaborationMode.mode === 'plan';
        metadata({ ...running });
      }
      // A turn that starts before turn/start answers can still be interrupted. Its id is the turn's anchor, which
      // Codex's own `thread/revert` drops from (`beforeTurnId`), a compaction's (`thread/compact/start`) included.
      if (method === 'turn/started' && p.turn?.id) {
        turnId ||= p.turn.id;
        event({ type: 'turn.started', id: turnId });
        interrupt();
        if (goalOpens) takesNotes(p.turn.id);
        goalOpens = false;
      }
      if (p.item?.type === 'contextCompaction' && (method === 'item/started' || method === 'item/completed')) {
        compactionId = p.item.id || compactionId || `compaction-${++compactionNumber}`;
        event({ type: 'relay.compaction', id: compactionId, stage: method === 'item/started' ? 'started' : 'complete', source: 'codex-context-compaction' });
      }
      if (method === 'thread/compacted') {
        event({ type: 'relay.compaction', id: compactionId || `compaction-${++compactionNumber}`, stage: 'complete', source: 'codex-thread-compacted' });
        compactionId = null;
      }
      if (method === 'turn/plan/updated' && Array.isArray(p.plan)) {
        const steps = p.plan.map(step => ({ text: String(step.step ?? ''), status: step.status === 'completed' ? 'done' : step.status === 'inProgress' ? 'active' : 'pending' }));
        event({ type: 'relay.plan', explanation: p.explanation || null, steps });
      }
      // A proposed plan is the reply in progress while Codex writes it.
      if (method === 'item/agentMessage/delta' || method === 'item/plan/delta') event({ type: 'relay.delta', id: p.itemId, text: p.delta });
      // The reasoning's summary as it comes, each part after the first as a new paragraph (`v2/item.rs`,
      // `ReasoningSummaryTextDeltaNotification`, `ReasoningSummaryPartAddedNotification`).
      if (now && method === 'item/reasoning/summaryTextDelta') event({ type: 'item.delta', id: p.itemId, delta: p.delta });
      if (now && method === 'item/reasoning/summaryPartAdded' && Number(p.summaryIndex) > 0) event({ type: 'item.delta', id: p.itemId, delta: '\n\n' });
      if ((method === 'item/started' || method === 'item/completed') && p.item) {
        spawned(p.item);
        // A note Codex has put into the turn.
        if (p.item.type === 'userMessage' && waiting.size) tookNote(p.item);
        if (p.item.type === 'userMessage') opening = false;
        if (method === 'item/completed' && p.item.type === 'commandExecution' && p.item.id) lines.delete(p.item.id);
        // The chat's first message is taken: its title thread starts now, as the TUI's does, and from that message's own
        // words, so that one the person's hook refused before it is told to no model.
        const first = method === 'item/completed' && p.item.type === 'userMessage' && titleFor ? noteText(p.item.content ?? []) : '';
        if (first.trim()) {
          void makeTitle(first);
          titleFor = null;
        }
        const at = method === 'item/completed' ? p.completedAtMs : p.startedAtMs;
        if (now) itemEvent(method, p.item, undefined, typeof at === 'number' ? at : undefined);
        else if (commandEnds.accept(method, p.item)) publish();
      }
      // An error Codex tries again by itself is the turn's retry, its `TurnError` whole (`v2/notification.rs`,
      // `ErrorNotification.will_retry`); any other fails the turn.
      if (method === 'error') event({ type: p.willRetry ? 'turn.retry' : 'turn.failed', error: p.error });
      if (method === 'turn/completed') {
        steerable(null);
        // Send now: the turn Codex ended for it, no Stop having come; the notes it accepted and did not take go on
        // (`joinNotes`), and this turn of Poly's with them.
        const join = endTurn && sendingNow && !stopping && p.turn?.status === 'interrupted' ? [...waiting.keys()].filter(id => accepted.has(id)) : [];
        sendingNow = false;
        if (join.length) {
          joinNotes(join);
          return;
        }
        // A note Codex did not put into the turn is given to no agent.
        opening = false;
        waiting.clear();
        accepted.clear();
        joined = null;
        const end = endTurn;
        endTurn = null;
        if (goalTurns.complete(p, end !== null)) return;
        if (p.turn?.status === 'completed') {
          event({ type: 'turn.completed' });
          end?.(null);
        } else {
          const turnError = p.turn?.error as { message?: string; codexErrorInfo?: unknown } | null | undefined;
          const overloadFallback = turnError?.codexErrorInfo === 'serverOverloaded'
            ? 'The model is temporarily overloaded or at capacity. Please try again shortly.'
            : null;
          end?.(new Error(turnError?.message || overloadFallback || `Codex turn ${p.turn?.status || 'failed'}`));
        }
      }
    } catch (error) {
      die(error as Error);
    }
  });

  try {
    await client.initialize();
    if (cancelled()) throw new Error('Run interrupted.');
    // Open with the server's settings, as the TUI's ThreadSettingsOwner::Server does, so the CLI's own defaults remain
    // available to give back. Opening is not selection: every operation below first applies the user's choices through
    // the TUI/app's thread/settings/update, including operations that take no turn settings.
    // A new thread names no folder: it runs in the app-server's own, which is the chat's (`CodexClient`; Codex takes its
    // working directory where none is named, `core/src/config/mod.rs:1596-1599` at `rust-v0.167.0`). Named, a folder
    // Codex has not trusted would be trusted by the app-server itself, written into the user's config.toml with no
    // question (`app-server/src/request_processors/thread_processor.rs:1456-1499`), where Codex's TUI and its app ask the
    // user first (`tui/src/onboarding/directory_trust.rs:36-152`; "Trust this folder?"). So Codex writes nothing of its
    // own accord, and a folder the user has not trusted runs without its own `.codex` config, hooks and exec policies
    // (`config/src/loader/mod.rs:1131-1145`) until the user trusts it in Codex. A resumed thread keeps its folder named,
    // as before; resuming writes no trust.
    // A side chat's first turn forks the main chat's thread as Codex's own fork does (`sideFork`); the fork is kept.
    // The project's additional folders are passed via `runtimeWorkspaceRoots` with the workspace first (matching
    // `--add-dir`; `v2/thread.rs`, `core/src/config/mod.rs`, `workspace_roots`).
    const roots = config.folders?.length ? { runtimeWorkspaceRoots: [config.workspace, ...config.folders] } : {};
    // The provider of the chat's model, a maker's (`engine.ts` `begin`, `provider-catalogue.ts` `codexModel`), on every
    // opening of the thread in this process (`v2/thread.rs`: `modelProvider` of
    // `ThreadStartParams`, `ThreadResumeParams`, `ThreadForkParams`), as Claude Code gets its own on every launch; Codex
    // keeps a thread's stored provider only where none is asked (`thread_processor.rs`, `persisted_metadata`). Codex
    // resolves it in its own catalogue, its built-in providers and its config's, and refuses any other in its own words
    // ("Model provider `x` not found", `core/src/config/mod.rs`).
    const provider = config.modelProvider ? { modelProvider: config.modelProvider } : {};
    // Omit turns when reopening a thread (`excludeTurns` on `thread/resume` and `thread/fork`, as Codex's own client
    // uses for paginated threads in `tui/src/app_server_session.rs`), since nothing here reads them and full-history
    // hydration triggers a deprecation warning on paginated threads (`thread_processor.rs`). Older Codex ignores the
    // field (`v2/thread.rs`, no `deny_unknown_fields`).
    const history = config.sessionId ? { excludeTurns: true } : {};
    const started = await client.request<{ thread: { id: string; model?: string }; modelProvider?: string; collaborationMode?: { mode?: string } | null; activePermissionProfile?: { id?: string } | null } & Partial<OwnSettings>>(
      config.side && config.sessionId ? 'thread/fork' : config.sessionId ? 'thread/resume' : 'thread/start',
      config.side ? { ...roots, ...provider, ...sideFork(config), ...history }
        : { ...roots, ...provider, ...(config.sessionId ? { threadId: config.sessionId, cwd: config.workspace } : {}), ...history },
    ).catch(async (error: unknown) => {
      throw isTimeoutError(error) ? await withTccTimeoutHint(error, config.workspace) : error;
    });
    if (config.folders?.length) callbacks.folders(true);
    let sessionReadyAt: string | null = new Date().toISOString();
    const thread = started.thread.id;
    threadId = thread;
    Object.assign(running, { effectiveModel: started.model || started.thread.model || 'unknown', effectiveEffort: started.reasoningEffort ?? null });
    // The thread's own settings: what Codex answered this process's start of it where it names them all (the effort and
    // service tier may be none), reported for the log to keep (`read`); for a resumed thread, what the log kept; else null.
    const read: OwnSettings | null = !config.sessionId && started.model && started.approvalPolicy && started.approvalsReviewer && started.sandbox
      ? {
        model: started.model, reasoningEffort: started.reasoningEffort ?? null, approvalPolicy: started.approvalPolicy, approvalsReviewer: started.approvalsReviewer,
        sandbox: started.sandbox, serviceTier: started.serviceTier ?? null,
        // The profile it started in, as Codex names it (`v2/thread.rs`, `ThreadStartResponse.activePermissionProfile`).
        ...(typeof started.activePermissionProfile?.id === 'string' && started.activePermissionProfile.id ? { profile: started.activePermissionProfile.id } : {}),
      }
      : null;
    const own = config.sessionId ? config.own : read;
    // The thread as it opens: `thread/resume` gives back the thread's saved tier and collaboration mode
    // (`app-server/src/request_processors/thread_processor.rs`, `restore_service_tier`, and `ThreadResumeResponse
    // .collaborationMode`; `core/src/session/mod.rs`, `persisted_collaboration_mode`); a thread started here has its
    // config's tier and is in Default mode.
    threadTier = started.serviceTier ?? null;
    inPlan = started.collaborationMode?.mode === 'plan';
    // The tier the CLI's own speed (Standard) gives back: the thread's own, as Codex answered when Poly first started
    // it with nothing chosen (`own`, kept in the log's `session` record and handed to every later process, as its model and
    // effort are). A thread whose own has no tier (one started before Poly read it, or one Poly did not start) takes the
    // tier this process opened it with, as before.
    const ownTier = own && own.serviceTier !== undefined ? own.serviceTier : threadTier;
    // What Codex's terminal gives a thread where the person chose nothing, read from Codex as the terminal reads it and
    // given by Poly, since the app-server gives none of it by itself:
    // - the reasoning summary: config.toml's, else `auto` on OpenAI's own provider (`tui/src/app_server_session.rs`,
    //   `reasoning_summary_from_config`), given once to the thread;
    // - the speed: config.toml's `service_tier`, else `default` for a person who opted out of fast defaults, else the
    //   model's own in `model/list` (`tui/src/service_tier_resolution.rs`, `effective_service_tier`), read once a model.
    //   Codex leaves out one its features turn off (`core/src/session/mod.rs`, `get_service_tier`);
    // - plan mode's effort (`codexPlanEffort`).
    // What Codex cannot answer is not given, as before.
    type Effective = {
      model_provider?: string | null; model_providers?: Record<string, { name?: string | null } | null> | null; model_reasoning_effort?: string | null;
      model_reasoning_summary?: string | null; plan_mode_reasoning_effort?: string | null; service_tier?: string | null; notice?: { fast_default_opt_out?: boolean | null } | null;
    };
    const effective = (await client.request<{ config?: Effective }>('config/read', { includeLayers: false, cwd: config.workspace }).catch(() => null))?.config ?? null;
    const openedOn = started.modelProvider ?? effective?.model_provider ?? 'openai';
    const byOpenAI = (effective?.model_providers?.[openedOn]?.name ?? (openedOn === 'openai' ? 'OpenAI' : null)) === 'OpenAI';
    let summary = effective ? effective.model_reasoning_summary ?? (byOpenAI ? 'auto' : null) : null;
    const configuredTier = ownTier ?? effective?.service_tier ?? (effective?.notice?.fast_default_opt_out ? 'default' : null);
    const modelTiers = new Map<string, Promise<string | null>>();
    const standingTier = async (model: string): Promise<string | null> => {
      if (configuredTier || !effective) return configuredTier;
      if (!modelTiers.has(model)) modelTiers.set(model, modelRow(model).then(row => row?.defaultServiceTier ?? null, () => null));
      return modelTiers.get(model)!;
    };
    const ownEffort = own ? own.reasoningEffort : inPlan ? effective?.model_reasoning_effort ?? null : started.reasoningEffort ?? null;
    // The turn the user withdrew by editing its message leaves the thread before this process's first turn, by
    // Codex's own `thread/revert` of it and every turn after it (`v2/thread.rs`, `ThreadRevertParams`), on the thread this
    // process has just resumed, as Codex's screen reverts one for a prompt edited (`tui/src/app/event_dispatch.rs`,
    // `revert_thread`) and as T3 Code does once the thread is loaded (`CodexAdapterV2.ts`, `rollbackThread`). It changes
    // the thread's history and no file. Codex shuts the thread down and loads it again for it, waiting up to 10 s for the
    // shutdown alone (`app-server/src/request_processors/thread_processor.rs`, `thread_revert_response`), and is waited for
    // as long as it takes. A turn the thread no longer has needs none: a revert asked before, cut as it ended. Refused
    // otherwise (a thread of Codex's legacy history, say), the process ends and the turn goes on in a new thread
    // (`session-gone`). A side chat's fork was made at the kept turn already (`sideFork`).
    if (config.sessionId && config.rewind && !config.side) {
      await client.request('thread/revert', { threadId: thread, beforeTurnId: config.rewind.drop }).catch((error: Error) => {
        if (!/turn not found/.test(error.message)) throw new Error(`Codex could not take the thread back to before the edited message: ${error.message}`);
      });
    }
    // Prepare an approved plan on a fresh thread ("Yes, clear context and implement"), as Codex's own TUI does
    // (`thread/prepareApprovedPlan`): injects the plan into the fresh thread's context and returns the initial prompt.
    // Done before emitting `thread.started` so a failure or unsupported method leaves the chat's prior session intact.
    let preparedPrompt: string | null = null;
    if (config.approvedPlan) {
      const prepared = await client.request<{ prompt?: string }>('thread/prepareApprovedPlan', {
        threadId: thread,
        markdown: config.approvedPlan,
      });
      if (typeof prepared?.prompt === 'string' && prepared.prompt.trim()) preparedPrompt = prepared.prompt;
    }
    const readLive = () => client.request<{ config?: Record<string, unknown> }>('config/read', { includeLayers: false, cwd: config.workspace }).then(r => codexStartingSettings(r?.config), () => null);
    // Ask Codex itself (ephemeral thread with the same workspace roots and all configured MCP servers disabled, as
    // `makeTitle` does, immediately unsubscribed) for the exact live effective permissions for this workspace.
    // Fails closed on error so revoked or stale grants are never reused.
    const readLivePerms = async (): Promise<{ perms: Record<string, unknown>; configMode: string | null }> => {
      let temporary: string | undefined;
      probingPerms += 1;
      try {
        const { config: cfg = {} } = await client.request<{ config?: Record<string, unknown> }>('config/read', { includeLayers: false, cwd: config.workspace }, TITLE_TIMEOUT_MS);
        const servers = Object.keys((cfg.mcp_servers as Record<string, unknown> | null | undefined) ?? {});
        const probeConfig = {
          ...Object.fromEntries(TITLE_OFF.map(key => [key, false])), web_search: 'disabled',
          ...(servers.length ? { mcp_servers: Object.fromEntries(servers.map(name => [name, { enabled: false }])) } : {}),
        };
        const probed = await client.request<{
          thread?: { id?: string }; approvalPolicy?: unknown; approvalsReviewer?: string; sandbox?: Record<string, unknown>; activePermissionProfile?: { id?: string };
        }>('thread/start', {
          ephemeral: true, ...roots, dynamicTools: [], selectedCapabilityRoots: [], config: probeConfig,
        }, TITLE_TIMEOUT_MS);
        temporary = probed?.thread?.id;
        const profile = typeof probed?.activePermissionProfile?.id === 'string' && probed.activePermissionProfile.id ? probed.activePermissionProfile.id : null;
        if (!profile && !probed?.sandbox) throw new Error('Codex returned no effective permission policy.');
        return {
          perms: {
            ...(profile ? { permissions: profile } : { sandboxPolicy: probed.sandbox }),
            ...(probed.approvalPolicy !== undefined ? { approvalPolicy: probed.approvalPolicy } : {}),
            ...(probed.approvalsReviewer ? { approvalsReviewer: probed.approvalsReviewer } : {}),
          },
          configMode: codexConfigMode(cfg),
        };
      } catch (error) {
        throw new Error(`Codex could not read its current permission settings: ${(error as Error).message}`);
      } finally {
        probingPerms -= 1;
        if (temporary) client.request('thread/unsubscribe', { threadId: temporary }, TITLE_TIMEOUT_MS).catch(() => {});
      }
    };
    const applySelection = async (next: TurnInput, goal = false) => {
      const back = toGiveBack(next, holds);
      const cliMode = next.mode === 'edit' && next.approvalPolicy === 'cli';
      const live = back.model || back.effort ? await readLive() : null;
      let ownPerms: { perms: Record<string, unknown>; configMode: string | null } | null = null;
      if (cliMode) {
        try { ownPerms = await readLivePerms(); } catch (error) { return error as Error; }
      }
      const ownModel = live?.model ?? own?.model ?? null;
      const backEffort = live ? live.effort : (own?.reasoningEffort ?? null);
      const byName: string | Error | null = (own || live) && back.effort ? await Promise.resolve(backEffort ?? defaultEffort(next.model ?? ownModel ?? running.effectiveModel)).catch((error: Error) => error) : null;
      if (byName instanceof Error) return byName;
      const standard = (value: string | null) => value ?? 'default';
      const model = (own || live) && back.model && ownModel ? ownModel : next.model || running.effectiveModel;
      const standing = next.speed ? null : await standingTier(model);
      const tier = next.speed ? next.speed : standard(threadTier) !== standard(standing) ? standing : undefined;
      const runsAt = next.effort || (next.plan ? await codexPlanEffort(client, effective, ownEffort) : null) || byName || ownEffort;
      const mode = next.plan || inPlan ? { mode: next.plan ? 'plan' : 'default', settings: { model, ...(runsAt ? { reasoning_effort: runsAt } : {}) } } : null;
      const chosen = await permissionsNow(next);
      const turnPerms = cliMode ? (ownPerms?.perms ?? {}) : chosen;
      const settings = {
        ...chosen,
        ...(next.model ? { model: next.model } : {}), ...(next.effort ? { effort: next.effort } : {}),
        ...(ownPerms?.perms ?? {}),
        ...(back.model && ownModel ? { model: ownModel } : {}),
        ...(byName ? { effort: byName } : {}),
        ...(tier === undefined ? {} : { serviceTier: tier }), ...(summary ? { summary } : {}),
        ...(goal && mode ? { collaborationMode: mode } : {}),
      };
      if (Object.keys(settings).length) await client.request('thread/settings/update', { threadId: thread, ...settings });
      holds = next;
      activeTurnPerms = turnPerms;
      activeTurnPlan = Boolean(next.plan);
      callbacks.holds(
        { mode: next.mode, approvalPolicy: next.approvalPolicy, plan: next.plan },
        codexModeOf(activeTurnPerms),
        true,
        cliMode ? ownPerms?.configMode ?? null : undefined,
      );
      summary = null;
      if (tier !== undefined) threadTier = standard(tier);
      return mode;
    };
    // Controls the engine can ask of this process, between turns too. Codex stops its commands together: `/stop` ends
    // those of the thread on screen (`tui/src/app/thread_routing.rs:846-850`), and neither its CLI nor its app stops one
    // command by itself. A sub-agent is stopped by interrupting its running turn, as its CLI's agents view does
    // (`tui/src/app/agents_overview.rs:1109-1162`), and all of them via Stop all sub-agents.
    controls({
      reviewHooks: async selected => {
        const result = await reviewCodexHooks(client, { threadId: thread }, selected);
        if (result.write) staleHooks = false;
        return result;
      },
      // A write in another app-server does not refresh this thread. An empty batch reloads the existing
      // user layer without re-writing any approvals (0.177.4 config_processor.rs, config_manager_service.rs).
      reloadHooks: async keys => {
        const entry = await listHooks(client, { threadId: thread });
        if (!entry.hooks.some(hook => keys.includes(hook.key))) return;
        await reloadHooks();
        staleHooks = false;
      },
      messageSubagent: (id, text, images) => messageCodexSubagent(client, subs.get(id), text, images),
      approveDenied: (event, target) => approveThreadReview(client, thread, subs, event, target),
      // Codex's `/goal` while this process holds the thread (`src/engine.ts`, `codexGoal`).
      composeGoal: input => composeGoal(input),
      // Codex's `/memories`, its thread's memory mode while this process holds the thread (`src/engine.ts`, `setCodexMemories`).
      memoryMode: mode => client.request('thread/memoryMode/set', { threadId: thread, mode }),
      // The person's rename of the chat, as Codex's own `/rename` saves it (`tui/src/app_server_session.rs`,
      // `thread_set_name`), on the app-server that holds the thread (`src/engine.ts`, `nameSessions`).
      setName: (id, name) => client.request('thread/name/set', { threadId: id, name }),
      // A permission choice made while a turn runs, given by Codex's own requests, as its screen's `/permissions` sends
      // them during a task (`tui/src/slash_command.rs`, `available_during_task`; `tui/src/app/thread_settings.rs`,
      // `sync_override_turn_context_settings`): `thread/settings/update` for the thread's later turns, and
      // `turn/settings/update` (`v2/turn.rs`, `TurnSettingsUpdateParams`) to update the active turn's reviewer at once.
      // Returns true when the running turn adopts the change immediately, or false when profile and approval changes wait
      // for the next turn. Plan mode waits for the next turn, matching Codex's CLI. Own settings are restored only when
      // known (`own`, as in `applySelection`).
      setMode: async part => {
        const next = { ...NOTHING, ...holds, mode: part.mode, approvalPolicy: part.approvalPolicy };
        const isCli = (turn: typeof next) => turn.mode === 'edit' && turn.approvalPolicy === 'cli';
        const live = isCli(next) ? await readLivePerms() : null;
        const settings = (isCli(next) ? live?.perms ?? {} : await permissionsNow(next)) as { approvalsReviewer?: string } & Record<string, unknown>;
        if (Object.keys(settings).length) await client.request('thread/settings/update', { threadId: thread, ...settings });
        if (!activeTurnPerms) return false;
        if (part.plan !== undefined && Boolean(part.plan) !== activeTurnPlan) return false;
        const was = activeTurnPerms as { approvalsReviewer?: string } & Record<string, unknown>;
        const rest = ({ approvalsReviewer: _reviewer, ...other }: Record<string, unknown>) => JSON.stringify(other);
        if (rest(settings) !== rest(was)) return false;
        if (settings.approvalsReviewer !== was.approvalsReviewer && turnId) {
          await client.request('turn/settings/update', { threadId: thread, turnId, approvalsReviewer: settings.approvalsReviewer });
        }
        holds = next;
        activeTurnPerms = settings;
        callbacks.holds(
          { mode: next.mode, approvalPolicy: next.approvalPolicy, plan: activeTurnPlan },
          codexModeOf(activeTurnPerms),
          true,
          isCli(next) ? live?.configMode ?? null : undefined,
        );
        return true;
      },
      stopTask: async id => {
        const sub = subs.get(id);
        if (!sub) throw new Error('Codex stops its commands together, with Stop all.');
        if (!sub.turn) throw new Error(`${sub.name} is not working.`);
        await client.request('turn/interrupt', { threadId: sub.id, turnId: sub.turn });
      },
      stopAll: async ({ sub, agents }) => {
        if (agents) await Promise.all([...subs.values()].filter(each => each.turn).map(each => client.request('turn/interrupt', { threadId: each.id, turnId: each.turn })));
        else await client.request('thread/backgroundTerminals/clean', { threadId: sub ?? thread });
        void report();
      },
      taskOutput: async id => {
        const kept = lines.get(id);
        if (kept) return kept.join('\n');
        if ([...listed.values()].some(list => list.some(task => task.id === id))) return '';
        throw new Error('Codex is not running that command.');
      },
      subagent: id => readSteps(client, id, config.workspace),
      setOption: async () => {
        throw new Error('Codex has no selectors of an ACP agent.');
      },
      // The thread's MCP servers now, asked as Codex's own `/mcp` asks (`tui/src/app/background_requests.rs:785-818`;
      // `chatwidget/slash_dispatch.rs:602`): the thread's own connections, tools and sign-in only, a hundred a page.
      mcpStatus: async () => {
        const servers = await client.list<{ name?: unknown; runtimeStatus?: unknown; authStatus?: unknown }>('mcpServerStatus/list', { detail: 'toolsAndAuthOnly', threadId: thread });
        return servers.flatMap(server => (typeof server.name === 'string' ? [{ name: server.name, status: mcpWord(server.runtimeStatus, server.authStatus) }] : []));
      },
      // Codex reconnects no single server: its `/mcp` lists them, and its servers start with the thread.
      reconnectMcp: async () => {
        throw new Error('Codex has no reconnect for one MCP server.');
      },
      // Codex does not withdraw messages once steered into a turn; it queues them on Tab instead.
      takeBack: async () => {
        throw new Error('Codex takes back no message sent into the turn.');
      },
      // Send now: Codex's own interrupt of the running turn, as its screen's Esc sends it while notes wait (`sendingNow`);
      // the notes go on once Codex has ended the turn (`joinNotes`). `stopped`: the turn is being cut for them.
      sendNow: async id => {
        // A turn Codex started by itself for its goal has no turn of Poly's for the notes to go on in (`joinNotes`).
        if (!endTurn) throw new Error('Codex is working on its goal by itself: Stop it, then send your message.');
        if (!waiting.has(id) || joined?.ids.includes(id)) return 'nothing_waiting';
        if (stopping) throw new Error('Codex is stopping.');
        if (!turnId) throw new Error('Codex has not started this turn yet.');
        if (sendingNow) return 'stopped';
        sendingNow = true;
        try {
          await client.request('turn/interrupt', { threadId: thread, turnId });
        } catch (error) {
          sendingNow = false;
          // Taken meanwhile, at Codex's next step, with the turn it was sent into.
          if (!waiting.has(id)) return 'nothing_waiting';
          throw error;
        }
        return 'stopped';
      },
    });
    const giveNote = async (note: string | undefined): Promise<void> => {
      if (note) await client.request('thread/inject_items', { threadId: thread, items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: note }] }] });
    };
    // A `!` shell command sent into a running turn; returns false when the message is not one.
    const ranCommand = async (text: string, id: string): Promise<boolean> => {
      if (!text.startsWith('!') || /^!\d+(?:\s|$)/.test(text)) return false;
      await client.request('thread/shellCommand', { threadId: thread, command: text.slice(1).trim() });
      taken([id]);
      return true;
    };
    // A turn of the thread: the turn's message, or Send now's joined notes, which carry the first's id as Codex's
    // `clientUserMessageId` (`v2/turn.rs`, `TurnStartParams`), as its TUI's own turns do (`tui/src/app_server_session.rs:
    // 2103-2131`), so that their `userMessage` item names them (`tookNote`).
    startTurn = async (input, mode, clientUserMessageId) => {
      const turn = await client.request<{ turn: { id: string } }>('turn/start', {
        threadId: thread, cwd: config.workspace,
        ...(clientUserMessageId ? { clientUserMessageId } : {}),
        ...(mode ? { collaborationMode: mode } : {}),
        input,
      });
      // The accepted collaboration mode stays until another turn changes it.
      if (mode) inPlan = mode.mode === 'plan';
      turnId = turn.turn.id;
      interrupt();
      takesNotes(turnId);
    };
    // A note the user adds while Codex works joins this turn; it fails once the turn has finished. It carries the
    // engine's id as Codex's `clientUserMessageId` (`v2/turn.rs:321-325`), as Codex's TUI sends its own
    // (`tui/src/app_server_session.rs:1671-1680`), so that its `userMessage` item names it, and is tracked before
    // the request resolves since Codex may record it before answering.
    takesNotes = steeredTurn => {
      steerable(async (text, id, joined, images = [], note) => {
        if (joined) opening = true;
        // "/compact" alone is not sent into a running turn, as Codex's own screen does not run it during a task
        // (`tui/src/slash_command.rs:249-256`), and is refused in its words (`tui/src/bottom_pane/chat_composer.rs:3486-3489`).
        if (isCompact({ prompt: text, images })) throw new Error("'/compact' is disabled while a task is in progress.");
        await giveNote(note);
        // A `!` command typed while Codex works runs at once (`tui/src/chatwidget/input_submission.rs`,
        // `RunUserShellCommand`): `thread/shellCommand` joins the running turn as its item, and is taken as soon as
        // the request answers (no `userMessage` item names it).
        if (!joined && await ranCommand(text, id)) return;
        // Images go as local images before text, as `turn/steer` takes a message's input (`v2/turn.rs`).
        const given = await inputOf(text, images);
        waiting.set(id, given);
        try {
          await client.request('turn/steer', { threadId: thread, expectedTurnId: steeredTurn, clientUserMessageId: id, input: given });
          if (waiting.has(id)) accepted.add(id);
        } catch (error) {
          waiting.delete(id);
          throw error;
        }
      });
    };
    for (let next: TurnInput | null = config; next !== null;) {
      // Each turn reports the thread it runs on and how, and its own settings where this process started it.
      event({ type: 'thread.started', thread_id: thread, ...(read ? { own: read } : {}) });
      metadata({ ...running, ...(sessionReadyAt ? { sessionReadyAt } : {}) });
      sessionReadyAt = null;
      turnId = undefined;
      // Apply choices before any operation, as the TUI's sync_override_turn_context_settings does
      // (`tui/src/app/thread_settings.rs`) and the app's runThreadSettingsUpdate. What is omitted stays unchanged. Where the turn
      // asks for the CLI's own and the thread holds something else (`toGiveBack`), it is given the thread's own, only that,
      // and nothing where they are not known. An effort cannot be set back to none, so it is given back by name: the
      // thread's own, else the default of the model the turn runs on.
      const reviewing: TurnInput['review'] = next.review ?? null;
      // A `!` command, run as Codex's own screen runs one (`thread/shellCommand`), in place of a normal turn.
      const shell = !reviewing && typeof next.shell === 'string' ? next.shell.trim() : null;
      const compacting: boolean = !reviewing && shell === null && isCompact(next);
      const firstPrompt = preparedPrompt;
      preparedPrompt = null;
      if (staleHooks) {
        staleHooks = false;
        try { await reloadHooks(); }
        catch (error) { event({ type: 'relay.notice', text: `Codex could not reload hook approvals. ${(error as Error).message}`, displayOnly: true }); }
      }
      const mode = await applySelection(next, Boolean(next.nativeGoal));
      if (mode instanceof Error) {
        next = await Promise.race([turnEnded(mode), dead]);
        continue;
      }
      const prompt = firstPrompt ?? next.prompt;
      // The turn's images go first, as local images, then its text, then a skill it names, as Codex's TUI sends them
      // (`v2/turn.rs:488`; `inputOf`).
      const input = compacting || reviewing || shell !== null ? [] : await inputOf(prompt, next.images);
      // The switch's note apart from a message that opens with a command, as a user item of the thread before it
      // (Codex's own `thread/inject_items`, as T3 Code's `injectHistory` gives a thread its history), so that the command
      // (a skill, `/compact`) is read as one.
      await giveNote(next.note);
      const ended = new Promise<Error | null>(resolve => { endTurn = resolve; });
      goalOpens = Boolean(next.nativeGoal);
      // From this check to the handler nothing waits, so a Stop either came before it or reaches the handler.
      stopping = cancelled();
      stopSent = false;
      stopped(() => {
        stopping = true;
        interrupt();
      });
      if (next.nativeGoal) {
        await startNativeGoal(client, composeGoal, thread, next);
      } else if (shell !== null) {
        // Codex's `!` (`tui/src/app/thread_routing.rs`, `RunUserShellCommand`, `thread_shell_command`): the command,
        // run unsandboxed in the thread's shell and folder, as a turn of the thread with no model request: its id comes
        // with `turn/started`, where a Stop that came first is sent (`interrupt`), its command is the turn's item
        // (`commandExecution`, `source` `userShell`), and it ends with `turn/completed`. It takes no image, as Codex's
        // screen sends none with it; a switch's note, where one is needed, went before it (`thread/inject_items`,
        // above). The output goes into the thread for its next turn.
        // While only user shell commands run, Codex runs another immediately and queues chat messages (`tui/src/chatwidget/
        // input_flow.rs`, `only_user_shell_commands_running`; the page queues it, `public/composer.js`). Offered before
        // the request, whose turn can end before its answer is read.
        steerable(async (text, id) => {
          if (!await ranCommand(text, id)) throw new Error('Codex takes a message when the command ends.');
        });
        await client.request('thread/shellCommand', { threadId: thread, command: shell });
      } else if (compacting) {
        // Codex's own compaction of the thread in place of a turn with text, as its screen's `/compact` asks it
        // (`tui/src/app/thread_routing.rs:825-828`; `thread/compact/start`, `app-server-protocol/src/protocol/common.rs:756-760`).
        // It runs as a turn of the thread: its id comes with `turn/started`, where a Stop that came first is sent
        // (`interrupt`), and it ends with `turn/completed`; its compaction is reported as any (`relay.compaction`). It gives
        // the thread no further settings, and it takes no note.
        await client.request('thread/compact/start', { threadId: thread });
      } else if (reviewing) {
        // Codex's own review of the target, as its screen's `/review` asks it, on this thread (`review/start`,
        // `app-server-protocol/src/protocol/common.rs`; `v2/review.rs`, `ReviewStartParams`, `delivery` `inline`).
        // It runs as a turn of the thread, its reviewer a sub-agent of Codex's own whose steps come as the turn's items,
        // and ends with `turn/completed`; a Stop is its interrupt. It gives the thread no settings and takes no note:
        // Codex steers no review turn (`core/src/session/turn_input.rs`, `NonSteerableTurnKind::Review`). Its text comes
        // as an `exitedReviewMode` item, then as the turn's reply (`core/src/tasks/review.rs`, `exit_review_mode`).
        const started = await client.request<{ turn: { id: string } }>('review/start', { threadId: thread, target: reviewing, delivery: 'inline' });
        turnId = started.turn.id;
        interrupt();
      } else {
        opening = true;
        await startTurn(input, mode);
      }
      let failure: Error | null;
      try {
        failure = await Promise.race([ended, dead]);
      } finally {
        stopped(null);
        endTurn = null;
      }
      // Stop is the interrupt alone: a command the turn started runs on, as after Esc in Codex's CLI, and is listed at
      // once, where Stop all ends it (`codex-rs/protocol/src/protocol.rs:697-699`). Counted before the turn is reported
      // ended, so that what it says belongs to the turn.
      const uncounted = await report();
      if (uncounted) event({ type: 'relay.notice', text: `Codex did not say which of its commands are still running, so one may end with its process: ${uncounted.message}` });
      const waitingForInput = turnEnded(failure);
      goalTurns.idle();
      next = await Promise.race([waitingForInput, dead]);
    }
  } finally {
    finished = true;
    clearTimeout(recount);
    controls(null);
    stopped(null);
    steerable(null);
    client.close();
  }
}
