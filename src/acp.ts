// Any other agent, through the Agent Client Protocol, run as editors that host third-party agents
// run them: its own command with its ACP arguments (`config.bin`, `config.args`), in the chat's folder, speaking JSON-RPC
// one message a line on its stdio (the protocol's `docs/protocol/v1/transports.mdx`), as Poly's Codex client does
// (`src/codex.ts`), so with no new dependency. Poly names itself, offers the agent no file system or terminal of its own,
// gives its session only the MCP servers the user switched on for it (Message other chats, computer use: `mcpServers`),
// and never calls `authenticate`: the agent signs in as its own docs say (its terminal sign-in, `AgentInfo.signIn`), and
// one that is not signed in refuses with its own words (H4). One session per process: a new one, or the chat's own loaded where the agent offers
// `session/load`; then one `session/prompt` for each turn. Stop is `session/cancel`. The agent's updates go to the core
// whole, as events of type `acp`; its selectors and its requests for permission go to the user as it sends them.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import {
  AGY_SAFE_ID,
  AGY_NOTICE,
  AGY_TURN_FAILURE_NOTICE,
  createAgySubagentTracker,
  readAntigravitySubagent,
  failedNotice,
  refusedByHook,
} from './acp-antigravity.ts';
import {
  AcpClient, MODELS, MODES, STARTUP_MS, commandsOf, factsOf, isRefusal, selectorsOf, sessionCaps, wantsSignIn,
  type ConfigOption, type Initialized, type ModelState, type ModeState, type Opened, type RpcMessage,
} from './acp-client.ts';
import {
  createOcSubagentTracker,
  isOpenCodeSubagentAgent,
  sanitizeChildSessionId,
} from './acp-opencode.ts';
import { acpFilesFromUpdate, acpStepKind, acpTextFromContent, forkPoint, readAcpSession } from './acp-sessions.ts';
import type { AgentCommand, AgentSelector, ApprovalChoice, LiveTurn } from './contract.ts';

export { antigravitySubagentInfo, antigravitySubagentsFor, readAntigravitySubagent } from './acp-antigravity.ts';
import { antigravityCliDefault } from './final-machines/permissions.ts';
import { antigravityFull, antigravityMode, levelOf, profileOf } from './permission-modes.ts';
import { harnessAcp, harnessModes, offered, ownPlanPicked, type HarnessAcp } from './providers.ts';
import {
  cannotShow, cursorAnswers, cursorQuestions, elicitationCancelled, elicitationQuestions, formQuestions, type CursorAskQuestionParams, type ElicitationParams,
} from './questions.ts';
import { isTimeoutError, withTccTimeoutHint } from './tcc-check.ts';
import type { ApprovalAnswer, ApprovalAsk, EventItem, TurnInput, WorkerCallbacks, WorkerConfig } from './worker-types.ts';

/** `/compact`, which OpenCode and Kilo run from `session/prompt` though their `available_commands_update` omits it (`HarnessAcp.compact`). */
const COMPACT: AgentCommand = { name: 'compact', description: 'Compact conversation history', hint: '', aliases: [] };

/** The protocol's four kinds of permission option, as the contract names what each grants (`tool-calls.mdx:227-241`). */
const CHOICE_KINDS: Record<string, ApprovalChoice['kind']> = { allow_once: 'once', allow_always: 'always', reject_once: 'deny', reject_always: 'deny' };

/**
 * Poly's permission choice as the agent's own mode id, by its table (`HarnessAcp.modes`): Read only wins, then plan, then
 * the approval asked for (legacy `ask` and Codex profiles read as `manual`); null where the agent has no mode for it (or
 * none was chosen, the CLI's own settings), and its mode is then its own (`picked`), as the chat says once (`src/engine.ts` `modeMissing`).
 */
export function modeFor(modes: HarnessAcp['modes'] | undefined, input: Pick<TurnInput, 'mode' | 'approvalPolicy' | 'plan'>): string | null {
  if (!modes) return null;
  if (input.mode === 'read') return modes.read ?? null;
  if (input.plan === true) return modes.plan ?? null;
  const raw = levelOf('antigravity', input.approvalPolicy);
  const level = profileOf(raw) ? 'manual' : raw;
  if (level === 'manual' || level === 'edits' || level === 'auto' || level === 'full') return modes[level] ?? null;
  return null;
}

/**
 * True where the user chose Full access in Poly, neither Read only nor plan: Antigravity then launches with
 * `--dangerously-skip-permissions`, and OpenCode and Kilo with their own allow-everything configuration (`HarnessAcp.fullEnv`),
 * which would also lift their plan agent's ban on edits, so never with Read only or plan, nor with their own plan or
 * read-only mode picked from their mode menu (`ownPlanPicked`, given `agent`). Under the CLI's own settings
 * Poly adds nothing: `agy acp` reads `~/.gemini/antigravity-cli/settings.json` itself and applies its `toolPermission` (`always-proceed` included), as its 1.5.24 binary shows: its ACP server binds and reads
 * the CLI settings (`acp/server.(*Server).bindCLISettings`, `(*serverTurns).ReadCliSettings`), resolves each tool's
 * permission from them (`(*settingsProvider).EffectivePermissionMode`, `(*Server).resolveToolPermission`) before it asks
 * the client (`requestPermissionFromClient`), logs "CLI settings initialized: permissions=%+v, toolPermission=%s", and its
 * changelog (1.5.9) says "`agy acp` now loads your settings and authentication options instead of falling back to defaults".
 */
function wantsFull(input: Pick<TurnInput, 'mode' | 'approvalPolicy' | 'plan'> & { options?: TurnInput['options'] }, agent?: string): boolean {
  return antigravityFull(input) && !(agent && ownPlanPicked(agent, input.options));
}

export interface OfflineSubagentOptions {
  approvalPolicy?: WorkerConfig['approvalPolicy'];
  mode?: WorkerConfig['mode'];
  plan?: boolean;
  /**
   * Each of the sub-agent's requests for permission, put to the person as any turn's request is (the chat's card), and
   * their answer; Poly approves nothing by itself.
   */
  ask: (request: ApprovalAsk) => Promise<ApprovalAnswer>;
}

export interface OfflineSubagentHandle {
  sessionId: string;
  readonly stopping: boolean;
  done: Promise<void>;
  prompt(text: string, images?: string[]): Promise<void>;
  stop(): void;
  close(): void;
}

/**
 * Sends a direct follow-up message to an Antigravity sub-agent conversation via `agy acp` `session/load` +
 * `session/prompt` (every sub-agent is a first-class Antigravity conversation ID). Used when the parent process
 * is no longer running. Handles client RPC / permission requests cleanly and returns a tracked handle.
 */
export async function messageAntigravitySubagent(
  bin: string,
  args: string[],
  cwd: string,
  subId: string,
  text: string,
  images: string[],
  options: OfflineSubagentOptions,
): Promise<OfflineSubagentHandle> {
  if (!AGY_SAFE_ID.test(subId)) throw new Error('Invalid Antigravity sub-agent id.');
  if (!text.trim() && !images.length) throw new Error('Write a message.');
  const launchArgs = wantsFull({
    mode: options.mode ?? 'edit',
    approvalPolicy: options.approvalPolicy ?? 'cli',
    plan: options.plan ?? false,
  }) && !args.includes('--dangerously-skip-permissions')
    ? [...args, '--dangerously-skip-permissions']
    : args;
  const client = new AcpClient('antigravity', bin, launchArgs, cwd);
  // A request for permission goes to the user as a live turn's does (`permit`), under the sub-agent's name;
  // the process ending answers nothing more. Every other client method is refused, as `runAcp` refuses it.
  // The card names the sub-agent as the chat lists it (`public/cards.js`, `asked`); this is its name where it does not.
  const name = subId.slice(0, 8);
  let open = true;
  client.on('request', (message: RpcMessage) => {
    const id = message.id as number | string;
    if (message.method === 'session/request_permission' && message.params?.sessionId === subId) {
      const params = message.params;
      const opts = (Array.isArray(params.options) ? params.options : []).filter(isOption);
      options.ask(permissionAsk(id, params, (params.toolCall ?? {}) as Record<string, unknown>, opts, { id: subId, name }))
        .then(answer => { if (open) client.send({ id, result: { outcome: outcomeOf(answer, opts, false) } }); },
          () => { if (open) client.send({ id, result: { outcome: { outcome: 'cancelled' } } }); });
      return;
    }
    client.send({ id, error: { code: -32601, message: 'Method not found' } });
  });
  try {
    const init = await client.initialize(STARTUP_MS);
    if (init?.protocolVersion !== 1) {
      throw new Error(`The agent speaks version ${String(init?.protocolVersion)} of ACP, and Poly speaks version 1.`);
    }
    if (init.agentCapabilities?.loadSession !== true) {
      throw new Error('This agent cannot load its sub-agent session: it does not offer session/load.');
    }
    const takesImages = init.agentCapabilities?.promptCapabilities?.image === true;
    const buildBlocks = async (nextText: string, nextImages: string[]): Promise<Record<string, unknown>[]> => {
      if (!nextText.trim() && !nextImages.length) throw new Error('Write a message.');
      if (nextImages.length && !takesImages) {
        throw new Error('This agent does not take images, so nothing was sent.');
      }
      return [
        ...(nextText || !nextImages.length ? [{ type: 'text', text: nextText }] : []),
        ...await Promise.all(nextImages.map(imageBlock)),
      ];
    };
    const initialBlocks = await buildBlocks(text, images);
    await client.request<Opened | null>('session/load', { sessionId: subId, cwd, mcpServers: [] }, STARTUP_MS);
    let inFlight = 0;
    let stopping = false;
    let stopTimer: NodeJS.Timeout | undefined;
    let finishDone!: () => void;
    const done = new Promise<void>(resolve => { finishDone = resolve; });
    const cleanup = () => {
      if (stopTimer) { clearTimeout(stopTimer); stopTimer = undefined; }
      open = false;
      client.close();
      finishDone();
    };
    const sendPrompt = async (blocks: Record<string, unknown>[]): Promise<void> => {
      inFlight += 1;
      // As long as the agent works, as a turn's `session/prompt` waits (`runAcp`); Stop and the process ending end it.
      const req = client.request('session/prompt', { sessionId: subId, prompt: blocks }, null);
      void req.then(() => {}, () => {}).finally(() => {
        inFlight -= 1;
        if (inFlight <= 0) cleanup();
      });
      const earlyError = await Promise.race([
        req.then(() => null, (error: Error) => error),
        new Promise<null>(resolve => {
          const timer = setTimeout(() => resolve(null), 150);
          timer.unref?.();
        }),
      ]);
      if (earlyError) throw earlyError;
    };
    await sendPrompt(initialBlocks);
    return {
      sessionId: subId,
      get stopping() { return stopping; },
      done,
      prompt: async (nextText: string, nextImages: string[] = []) => {
        if (!open || stopping) throw new Error('The sub-agent process is closing; send again.');
        const blocks = await buildBlocks(nextText, nextImages);
        if (!open || stopping) throw new Error('The sub-agent process is closing; send again.');
        await sendPrompt(blocks);
      },
      stop: () => {
        if (!open || stopping) return;
        stopping = true;
        client.send({ method: 'session/cancel', params: { sessionId: subId } });
        open = false;
        if (!stopTimer) {
          stopTimer = setTimeout(() => {
            stopTimer = undefined;
            client.close();
          }, 2000);
          stopTimer.unref?.();
        }
      },
      close: () => {
        stopping = true;
        open = false;
        if (stopTimer) { clearTimeout(stopTimer); stopTimer = undefined; }
        client.close();
      },
    };
  } catch (error) {
    client.close();
    throw error;
  }
}

interface PermissionOption { optionId: string; name: string; kind: string; _meta?: Record<string, unknown> }

/**
 * What an agent's chat process is told Poly takes besides. Forms (`elicitation/create`): without them Antigravity's
 * `ask_question` comes as plain text that ends the turn, the next message taken whole as every answer (agy 1.6.3), and
 * OpenCode's `question` is cancelled unseen, its model told to assume an answer (2.5.1). OpenCode's compactions, as the
 * protocol's `compaction_update`.
 */
const CHAT_CAPABILITIES: Record<string, Record<string, unknown>> = {
  antigravity: { elicitation: { form: {} } },
  opencode: { elicitation: { form: {} }, session: { compaction: {} } },
};

/**
 * The agent's refusal in its own words, with the ways to sign in that it lists (`authMethods`): an agent that is not
 * signed in refuses the session or the turn, and the user signs in as its own docs say.
 */
function withSignIn(error: unknown, methods: Initialized['authMethods']): Error {
  const failure = error instanceof Error ? error : new Error(String(error));
  const ways = (Array.isArray(methods) ? methods : [])
    .map(method => [method?.name ?? method?.id, method?.description].filter(Boolean).join(': '))
    .filter(Boolean);
  if (!ways.length) return failure;
  return Object.assign(new Error(`${failure.message}\nThe agent lists these ways to sign in: ${ways.join('; ')}.`), { code: (failure as { code?: unknown }).code });
}

/** The words Qwen Code writes, as a reply, where the person's `UserPromptSubmit` hook refused their message. */
const QWEN_REFUSED = /^\u2717 \*\*UserPromptSubmit blocked\*\*: /;
const metaOf = (value: unknown): Record<string, any> => ((value as { _meta?: unknown } | null | undefined)?._meta ?? {}) as Record<string, any>;
const codeBuddyRefused = (update: unknown) => { const hook = metaOf(update)['codebuddy.ai/hook']; return hook?.event === 'UserPromptSubmit' && hook.status === 'blocked' ? hook : null; };
/** Whether a message chunk is the agent's own word of such a refusal, held till the prompt's answer says so (`hookRefusal`). */
const saysRefused = (update: Record<string, unknown>): boolean => QWEN_REFUSED.test(String((update.content as { text?: unknown } | undefined)?.text ?? '')) || Boolean(codeBuddyRefused(update));
/**
 * What the person's own hook said as it refused their message, by the mark each agent puts on that and nothing else (recorded runs,
 * 2026-12-23): Grok's `cancellationCategory` `HookDenied` and Qwen's `qwen.promptBlocked` on the prompt's answer, CodeBuddy's
 * `codebuddy.ai/hook` on the message with the words. Null for any other end. Copilot, Kimi, MiniMax and Autohand mark none.
 */
function hookRefusal(answer: unknown, held: EventItem[]): { said: string; message?: string } | null {
  const meta = metaOf(answer);
  const denied = meta.cancellationContext as { reason?: unknown; hook_name?: unknown } | undefined;
  if (meta.cancellationCategory === 'HookDenied' && /user_prompt_submit/.test(String(denied?.hook_name))) return { said: String(denied?.reason ?? '') };
  if (meta['qwen.promptBlocked'] === true) return { said: held.map(item => String((item as { content?: { text?: unknown } }).content?.text ?? '').replace(QWEN_REFUSED, '')).join('\n') };
  const hook = held.map(codeBuddyRefused).find(Boolean);
  return hook ? { said: (Array.isArray(hook.blocking) ? hook.blocking : []).map((run: { reason?: unknown }) => String(run?.reason ?? '')).filter(Boolean).join('\n') } : null;
}

/**
 * Copilot (1.0.129) says a failure as a message and ends the turn as done. Its own lines carry no `messageId`, the model's always do
 * (all 343 pieces recorded 2026-12-23), so one of its own that says "Error: " is no reply: held, and the turn's failure where it is the last.
 */
const COPILOT_ERROR = /^Error: /;
const copilotError = (agent: string, update: Record<string, unknown>): boolean => agent === 'github-copilot-cli' && !update.messageId
  && COPILOT_ERROR.test(String((update.content as { text?: unknown } | undefined)?.text ?? ''));

/** Words for a session that is not there; -32002 is the protocol's own code for it. Kilo names what it could not read, the session (`acp/service.ts` `loadSession`). */
const GONE = /\b(?:session|conversation|thread)\b[^\n]{0,160}\b(?:not found|not loaded|does(?: not|n't) exist)\b|\b(?:no such|unknown) (?:session|conversation|thread)(?:Id)?\b/i;
/**
 * An agent's refusal to open or fork an earlier session. For want of a sign-in, the ways to it; one open in another window of the
 * agent's (`session-busy`), or a load that failed for any other cause (a server down for a moment), its own words, the session kept for
 * the next message. A load of a session the agent says it does not have, and any refused fork, is a session gone for this chat, in
 * the words `providers.ts` knows, so that the chat goes on once in a new session with the note (`engine.ts`, `sessionGone`): siGit's
 * "session … not found" (-32002) for a fork it never kept, Kimi's and Vibe's refusal to fork a session their own process holds, Junie's
 * "Session is not loaded", Autohand's "Source session not found" (recorded runs, 2026-12-23).
 */
function notOpened(error: Error, name: string, methods: Initialized['authMethods'], fork: boolean): Error {
  if (!isRefusal(error)) return error;
  if (wantsSignIn(error)) return withSignIn(error, methods);
  const { code, data } = error as { code?: unknown; data?: { service?: unknown } };
  if (!fork && code !== -32002 && data?.service !== 'session' && !GONE.test(error.message)) return error;
  return new Error(`${name} cannot resume its earlier session: ${error.message}`);
}

/**
 * The user's answer as the agent's own option: the one chosen, where it allows or refuses as the answer does; else, for a
 * plain approve or deny, the agent's one-time option of that kind, as Coincide answers (`provider_acp.rs:195-215`). A turn
 * that was stopped, or an answer the agent offers no option for, is `cancelled` (`tool-calls.mdx:195-213`).
 */
/**
 * A request for permission as the person's card shows it: the agent's choices under its own names, and the warning
 * Antigravity puts on them (`agy.security.warning`), for a live turn's (`runAcp`, `permit`) and an offline sub-agent's
 * (`messageAntigravitySubagent`) alike.
 */
function permissionAsk(id: number | string, params: Record<string, unknown>, call: Record<string, unknown>, options: PermissionOption[], sub: { id: string; name: string } | null): ApprovalAsk {
  const warning = options
    .map(option => option._meta?.['agy.security.warning'] as { title?: unknown; message?: unknown } | undefined)
    .map(item => (typeof item?.message === 'string' && item.message.trim()) || (typeof item?.title === 'string' && item.title.trim()) || '')
    .find(Boolean);
  // A switch of the session's mode (the protocol's tool kind `switch_mode`, `tool-calls.mdx`), as an agent asks to leave
  // plan mode with its plan: the plan's card, with the plan the request carries, its text content else its input's
  // `plan` (as the ACP adapter for Claude Code sends both), and the agent's own choices in its order.
  const switching = call.kind === 'switch_mode';
  return {
    ...params, toolCall: call,
    id: String(id), kind: switching ? 'switch_mode' : String(call.name ?? call.kind ?? 'tool'),
    ...(switching ? { plan: switchPlan(call) } : {}),
    title: typeof call.title === 'string' ? call.title : null,
    description: warning ? warning.slice(0, 512) : null,
    choices: options.map(option => ({ id: option.optionId, kind: CHOICE_KINDS[option.kind], label: String(option.name ?? option.optionId) })),
    defaultDeny: false, note: false, sub,
  };
}

// The plan a mode switch carries: its text content blocks (`content.mdx`), else its input's `plan`, else none.
function switchPlan(call: Record<string, unknown>): string {
  const texts = (Array.isArray(call.content) ? call.content : [])
    .map(item => (item as { type?: unknown; content?: { type?: unknown; text?: unknown } } | null))
    .filter(item => item?.type === 'content' && item.content?.type === 'text' && typeof item.content.text === 'string')
    .map(item => String(item!.content!.text));
  if (texts.length) return texts.join('\n\n');
  const input = call.rawInput as { plan?: unknown } | null | undefined;
  return typeof input?.plan === 'string' ? input.plan : '';
}

function outcomeOf(answer: ApprovalAnswer, options: PermissionOption[], stopped: boolean): Record<string, unknown> {
  if (stopped) return { outcome: 'cancelled' };
  const chosen = answer.choice === undefined ? undefined : options.find(option => option.optionId === answer.choice);
  const option = chosen && chosen.kind.startsWith('allow') === answer.allow
    ? chosen
    : options.find(entry => entry.kind === (answer.allow ? 'allow_once' : 'reject_once'));
  return option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' };
}

const isOption = (value: unknown): value is PermissionOption => {
  const option = value as PermissionOption | null;
  return typeof option?.optionId === 'string' && typeof option.kind === 'string' && Object.hasOwn(CHOICE_KINDS, option.kind);
};

// An image of the turn as the protocol's image block (`content.mdx:42-63`), by the file's extension.
async function imageBlock(file: string): Promise<Record<string, unknown>> {
  const extension = path.extname(file).slice(1).toLowerCase();
  return { type: 'image', mimeType: `image/${extension === 'jpg' ? 'jpeg' : extension}`, data: (await fs.readFile(file)).toString('base64') };
}

// ACP agents that do not advertise sub-agents report no background work.
const noBackgroundWork = async (): Promise<never> => {
  throw new Error('This agent reports no background work.');
};

/** Idle settle window for autonomous ACP turns (e.g. plugin continuations or background wakes with no client `session/prompt`). */
const AUTONOMOUS_SETTLE_MS = 2_500;
/** Stale silence threshold for suppressed meta-tools (`todowrite`, `task`, `background_task`) blocking autonomous settle with no active child or permission. */
const AUTONOMOUS_META_STALE_MS = 15_000;
/** Conservative stale silence threshold (5 min) so an autonomous turn whose tool or foreground sub-agent lost its terminal event cannot wedge forever. */
const AUTONOMOUS_STALE_MS = 300_000;
/** Brief suppression window after user-cancelling an autonomous turn so late in-flight frames do not spawn a second turn. */
const AUTONOMOUS_CANCEL_QUIET_MS = 1_500;
/**
 * The protocol has an agent send all of a turn before it answers the prompt; some send the end of it just after (2026-12-23: MiMo
 * the rest of a word 2 to 10 ms later, Kimi what `/compact` did 27 to 48 ms later). Waited for until this long passes with none.
 */
const LATE_MS = 150;
/** How long a prompt may go unanswered before its message counts as the agent's (a refusal for sign-in came within 413 ms), and how long an agent that says it is still reading its account is given. */
const TAKEN_MS = 1_000, ACCOUNT_MS = 3_000;
/**
 * An agent's word that it waits to ask its provider again, or that the wait is over (null), as the running turn shows it
 * (`LiveTurn.retry`), each as recorded 2026-12-23: Qwen Code 0.31.0, OMP, Grok 2.0.25 (no time given), Mistral Vibe 3.2.8 and
 * CodeBuddy (neither time nor count). Undefined for any other notification.
 */
function retryOf(method: string | undefined, params: Record<string, unknown>): LiveTurn['retry'] | undefined {
  const update = params.update as { sessionUpdate?: unknown; type?: unknown; attempt?: unknown; max_retries?: unknown; error_type?: unknown; _meta?: Record<string, { phase?: unknown } | undefined> } | undefined;
  const phase = update?._meta?.['codebuddy.ai/agentPhase']?.phase;
  const waiting = method === 'qwen/notify/session/retry-status' ? params.active === true
    : method === '_omp/retry/start' || method === '_session/retrying' ? true : method === '_omp/retry/end' ? false
      : method === '_x.ai/session_notification' && update?.sessionUpdate === 'retry_state' ? update.type === 'retrying'
        : phase !== undefined ? phase === 'retrying' : undefined;
  if (!waiting) return waiting === undefined ? undefined : null;
  const count = (...values: unknown[]) => values.find((value): value is number => typeof value === 'number' && Number.isFinite(value)) ?? null;
  const at = count(params.retryAt) ?? (count(params.delayMs) === null ? null : Date.now() + count(params.delayMs)!);
  const code = params.statusCode ?? params.category ?? update?.error_type;
  return { attempt: count(params.attempt, update?.attempt), max: count(params.maxRetries, params.maxAttempts, update?.max_retries), at: at === null ? null : new Date(at).toISOString(), code: code === undefined ? null : String(code) };
}
/** Substantive ACP session updates that signal an autonomous turn is active when no client `session/prompt` is running. */
const AUTONOMOUS_UPDATES = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan']);

/**
 * One ACP agent's process: open or load its session, then run each turn the worker gives on it, until the process is to
 * end. A turn the agent refuses, or a selector it refuses to take, ends that turn alone, and the session stays; the agent's
 * process going away, or its refusing the session, ends the process.
 */
export async function runAcp(config: WorkerConfig, callbacks: WorkerCallbacks): Promise<void> {
  const { event, approval, metadata, cancelled, turnEnded, selectors } = callbacks;
  const isAntigravity = config.provider === 'antigravity';
  const isOpenCodeLike = isOpenCodeSubagentAgent(config.provider);
  // What this agent does beyond the protocol, by its table (`HarnessAcp`): its modes, its hidden `/compact`, its task-list
  // tool.
  const own = harnessAcp(config.provider);
  // The MCP servers the user switched on for this agent (`src/engine.ts`, `spawn`), on every session it opens or loads.
  const mcpServers = config.mcpServers ?? [];
  let sawCommands = false;
  // `/logout` signs the agent's account out for every chat on this machine, so it is withheld where the agent offers the
  // protocol's `logout` (`agentCapabilities.auth.logout`: Antigravity, Kimi), as Orca withholds Antigravity's.
  let logout = isAntigravity;
  const emitCommands = (raw: AgentCommand[]) => {
    sawCommands = true;
    const withNative = own.compact && !raw.some(command => command.name.toLowerCase().replace(/^\//, '') === 'compact')
      ? [...raw, COMPACT]
      : raw;
    callbacks.commands(offered(withNative, logout ? ['logout'] : []));
  };
  // Antigravity has no full-access session mode; `--dangerously-skip-permissions` is its own CLI launch flag for the Full
  // access the person chose in Poly (`wantsFull`); under the CLI's own settings `agy acp` applies them itself.
  const launchArgs = isAntigravity && wantsFull(config)
    && !config.args.includes('--dangerously-skip-permissions')
    ? [...config.args, '--dangerously-skip-permissions']
    : config.args;
  const skipPermissions = launchArgs.includes('--dangerously-skip-permissions');
  // OpenCode's and Kilo's Full access: their own permission configuration in the process's environment (`fullEnv`).
  const fullLaunch = Boolean(own.fullEnv) && wantsFull(config, config.provider);
  const client = new AcpClient(config.provider, config.bin, launchArgs, config.workspace, fullLaunch ? own.fullEnv : {}, CHAT_CAPABILITIES[config.provider]);
  metadata({ cliStartedAt: new Date().toISOString() });
  // The agent's process closing, or a message this adapter could not handle, ends the process.
  let die!: (error: Error) => void;
  const dead = new Promise<never>((_, reject) => { die = reject; });
  dead.catch(() => {});
  client.on('closed', die);

  let sessionId: string | null = null;
  let sessionOpened = false;
  let canClose = false;
  // `session/load` replays the conversation before it answers (`session-setup.mdx:136`): the chat's log holds it already.
  let replaying = false;
  let roots: { additionalDirectories?: string[] } = {};
  // OpenCode 2.x runs what it tells this client nothing of (`followRun`): the messages and calls of its session told of, by id;
  // what a load holds besides them (`load`); and whether that is still to be shown, so that the next turn begins with one.
  let openCode2 = false;
  const told = new Set<string>();
  let fresh: Record<string, unknown>[] | null = null;
  let behind = false;
  let configOptions: ConfigOption[] = [];
  let modes: ModeState | null = null;
  let models: ModelState | null = null;
  const current = () => selectorsOf(configOptions, modes, models);
  // `opened`: the report of a new session as it opened, before any pick, which the engine keeps as what the agent runs
  // with when nothing is picked (`src/acp-settings.ts`, `remember`).
  const report = (opened = false) => selectors(current(), opened);
  // What the user picked for a selector, if anything: the model menu's model (an older chat's pick in `options` after it);
  // an ACP agent's effort in `options` under its thought level's id, which `effort` cannot carry (`log-derive.ts`
  // `checkSelection` takes Poly's own effort names alone), else `effort`; its mode, Poly's permission choice as the agent's
  // own mode where its table has one (`modeFor`: Read only and plan win over a mode picked in `options`), else the pick;
  // any other in `options`. For Antigravity, model, thought level and mode come from the unified controls alone
  // (`input.model`, `input.effort`, `modeFor`), so that stale `options` keys cannot hijack them.
  const picked = (selector: AgentSelector, input: TurnInput): string | undefined => {
    const pick = input.options?.[selector.id] || undefined;
    if (selector.category === 'model') return input.model || (isAntigravity ? undefined : pick);
    if (isAntigravity && selector.category === 'thought_level') return input.effort || undefined;
    // Its table for the ids this session offers, an earlier version's where its ids differ (Hermes 0.19's legacy modes).
    if (selector.category === 'mode') {
      return (isAntigravity ? antigravityMode(input) : modeFor(harnessModes(config.provider, selector.options.map(option => option.value)), input)) ?? (isAntigravity ? undefined : pick);
    }
    if (selector.category === 'thought_level') return pick ?? (input.effort || undefined);
    return pick;
  };
  // Each tool call as the agent last reported it, for the turn: a request for permission may name only its id
  // (`tool-calls.mdx:169-171`).
  const calls = new Map<string, Record<string, unknown>>();
  // The task list as each of Antigravity's `update_steps` calls, or each call of the agent's task-list tool (`todowrite`),
  // last gave it, so that a call reported again passes it on once.
  const agySteps = new Map<string, string>();
  // The calls of the agent's task-list tool (`HarnessAcp.todos`), known by their first report's title (the tool's name:
  // OpenCode names a call by its tool until it ends, then "N todos", `acp/tool.ts` `toolTitle`).
  const todoCalls = new Set<string>();
  // Mid-turn steers for Antigravity (`agy acp`), which steers an active turn when another `session/prompt` arrives on
  // the same session: it immediately resolves the prior `session/prompt` with `end_turn` and transfers turn completion
  // to the new request. It puts the message into its conversation as it arrives ("Sending user message to
  // conversation", its `acp-server-*.log`, 2026-12-05), so a steer it accepted is taken then: held instead until no
  // tool call was open, it stayed "Waiting" while agy ran a command in the background and answered it (94 minutes in
  // one chat), was put back in the box at a Stop though agy kept it, and so was sent twice.
  type PromptResult = { stopReason?: string; usage?: Record<string, unknown>; _meta?: unknown } | null;
  interface ActivePrompt { request: Promise<PromptResult>; settled: Promise<void> }
  let inTurn = false;
  // Counts the turns, the agent's own too: a message sent into one is given to no later one (`steerHandler`). `settling`: the
  // agent has answered this one, which is about to end.
  let round = 0;
  let settling = false;
  let betweenTurns = false;
  let autonomous = false;
  let following = false;
  let halted = false;
  let attending = false;
  // What the next turn waits for: a run followed between turns, or a session closed and opened again (`halt`).
  let reopened: Promise<unknown> = Promise.resolve();
  let autonomousSettleTimer: NodeJS.Timeout | null = null;
  let autonomousCancelledUntil = 0;
  // Counts the substantive updates; `taken` reports the running turn's session at the first; what the agent last said of its account
  // (Junie's `_auth/status_update`: `none` while it reads it, 10 to 361 ms after a session opens). OpenCode, Kilo and Antigravity have
  // runs of their own followed apart (`oc`, `agy`), so none of the three waits here is theirs.
  let updates = 0;
  let taken: (() => void) | null = null;
  let account: string | null = null;
  const waits = !isAntigravity && !isOpenCodeLike;
  let activePrompt: ActivePrompt | null = null;
  let handover: Promise<void> | null = null;
  let pendingPermissions = 0;
  let steerSerial: Promise<void> = Promise.resolve();
  /** Parent-session tool calls currently pending or in progress, keyed by toolCallId -> last update timestamp (pauses autonomous turn settle). */
  const openTools = new Map<string, number>();
  /** Active pending permission request count per child session ID (drives live `'waiting'` state). */
  const waitingSubIds = new Map<string, number>();
  const subWaiting = (id: string): boolean => (waitingSubIds.get(id) ?? 0) > 0;
  /** Whether the agent takes a message into a running turn (`_session/steering`), once `initialize` answers. */
  let steers = false;
  /** Set once `initialize` answers, used by `readOcSubagent` to know whether `session/load` or `session/resume` is offered. */
  let sessionCanLoadOrResume = false;
  // Text chunks streamed in the current segment of the turn, so Antigravity fatal notice lines are detected on `end_turn`.
  let streamedText = '';
  let resetSegment = false;
  // The message those chunks are of (`messageId`): Antigravity's notices are each a message of their own.
  let streamedMessage: unknown;
  // The failure a turn agy ends as a success (`end_turn`) closed with, in its notice's own words.
  const closingNotice = (): Error | null => (isAntigravity && sessionId
    && (AGY_TURN_FAILURE_NOTICE.test(streamedText) || (AGY_NOTICE.test(streamedText) && failedNotice(sessionId, streamedMessage))) ? new Error(streamedText.trim()) : null);
  // An agent's own notices not yet followed by anything else: a hook's that refused the person's message is no reply (`turn`).
  const notices: EventItem[] = [];
  const release = () => { for (const item of notices.splice(0)) event({ type: 'acp', session_id: sessionId ?? undefined, item }); };
  // Whether the agent has shown anything for this turn (text, thinking, a tool call or a plan). A turn it ends, or a process
  // that ends, with nothing of it shown and no words is said plainly (`unanswered`) rather than leaving the chat blank.
  let answered = false;
  let compacted = false;
  let compactionFailed: string | null = null;
  const unanswered = () => new Error(`${config.name ?? 'The agent'} ended without answering.`);
  const quiet = (error: unknown): unknown => (error as { silent?: unknown } | null)?.silent === true && !answered ? unanswered() : error;

  let scheduleAutonomousSettle!: () => void;

  const agy = createAgySubagentTracker({
    enabled: isAntigravity,
    workspace: config.workspace,
    mcpServers,
    startupMs: STARTUP_MS,
    getSessionId: () => sessionId,
    subWaiting,
    inTurn: () => inTurn || autonomous,
    send: msg => client.send(msg),
    request: (method, params, timeoutMs) => client.request(method, params, timeoutMs),
    event,
    tasks: callbacks.tasks,
  });

  // A note given apart from a command (`WorkerConfig.note`): OpenCode 2.x puts a block for the model alone into the
  // session before the message, and reads the command from the rest. Any other takes both as one text.
  const buildPrompt = async (text: string, images: string[], note?: string): Promise<Record<string, unknown>[]> => [
    ...(note && steers ? [{ type: 'text', text: note, annotations: { audience: ['assistant'] } }] : []),
    ...(text || !images.length ? [{ type: 'text', text: note && !steers ? `${note}\n\n${text}` : text }] : []),
    ...await Promise.all(images.map(imageBlock)),
  ];

  const oc = createOcSubagentTracker({
    enabled: isOpenCodeLike,
    provider: config.provider,
    bin: config.bin,
    launchArgs,
    workspace: config.workspace,
    autonomousStaleMs: AUTONOMOUS_STALE_MS,
    getSessionId: () => sessionId,
    getInTurn: () => inTurn,
    getAutonomous: () => autonomous,
    getCanLoadOrResume: () => sessionCanLoadOrResume,
    getSteers: () => steers,
    subWaiting,
    scheduleAutonomousSettle: () => scheduleAutonomousSettle(),
    request: (method, params) => client.request(method, params, STARTUP_MS),
    buildPrompt,
    event,
    tasks: callbacks.tasks,
    acpStepKind,
    acpTextFromContent,
    acpFilesFromUpdate,
    readAcpSession,
  });

  const isSuppressedMetaTool = (id: string): boolean => todoCalls.has(id) || agySteps.has(id) || oc.hasTaskCall(id);
  // When what is still open is taken as gone unreported, by the newest of the tools and of the sub-agents; 0 with none.
  const staleAt = (): number => {
    const tools = openTools.size === 0 ? 0
      : Math.max(...openTools.values()) + ([...openTools.keys()].every(isSuppressedMetaTool) ? AUTONOMOUS_META_STALE_MS : AUTONOMOUS_STALE_MS);
    return Math.max(tools, oc.staleAt());
  };
  let steerInFlight = 0;
  const clearAutonomousSettle = () => {
    if (autonomousSettleTimer) { clearTimeout(autonomousSettleTimer); autonomousSettleTimer = null; }
  };
  const autonomousHeld = (): boolean => !autonomous || following || cancelled() || steerInFlight > 0 || pendingPermissions > 0 || waitingSubIds.size > 0;
  const canSettleAutonomous = (): boolean => !autonomousHeld() && staleAt() <= Date.now();

  const launchPrompt = (prompt: Record<string, unknown>[]): ActivePrompt => {
    const request = client.request<PromptResult>('session/prompt', { sessionId: sessionId!, prompt }, null);
    const settled = request.then(() => {}, () => {});
    return { request, settled };
  };
  let steerHandler: ((text: string, id: string, joined?: boolean, images?: string[], note?: string) => Promise<void>) | null = null;
  const updateSteerable = () => {
    if (!steerHandler) return;
    const activeForSteer = isAntigravity ? (inTurn && Boolean(activePrompt)) : (inTurn || autonomous);
    // OpenCode's main agent waits while its sub-agent asks the person, and takes no message.
    callbacks.steerable(activeForSteer && !cancelled() && pendingPermissions === 0 && !(openCode2 && waitingSubIds.size) ? steerHandler : null);
  };

  // Whether OpenCode still runs a session. It tells a client of no run's end but a prompt's (2.5.1), and a model may think for
  // longer than any wait here. Its `_session/steering` answers `promptRequired` where nothing runs, before it reads the
  // message; an image with nothing in it, which it refuses by that field while it runs, asks that and sends nothing.
  const stillRuns = async (id = sessionId): Promise<boolean> => {
    if (!openCode2) return false;
    const prompt = [{ type: 'image', data: '', mimeType: 'image/png' }];
    return client.request('_session/steering', { sessionId: id, prompt }, 5_000).then(() => false,
      error => !client.closed && (isTimeoutError(error) || (error as { data?: { field?: unknown } }).data?.field === 'prompt'));
  };
  /**
   * Reads OpenCode's session whole and shows what this client was not told of. It ends OpenCode's reporting of the work open.
   * False where another run had begun meanwhile, which the reading may have cut: nothing is shown yet.
   */
  const load = async (): Promise<boolean> => {
    const found: Record<string, unknown>[] = fresh = [];
    replaying = behind = true;
    const failure = await client.request('session/load', { sessionId, cwd: config.workspace, mcpServers, ...roots }, STARTUP_MS)
      .then(() => null, error => notOpened(error as Error, 'OpenCode', undefined, false));
    replaying = false;
    fresh = null;
    behind = Boolean(failure) || await stillRuns();
    if (!behind) {
      autonomousCancelledUntil = 0;
      for (const update of found) handleNotification({ method: 'session/update', params: { sessionId, update } });
    }
    lose();
    if (failure) throw failure;
    return !behind;
  };
  /**
   * OpenCode tells this client of a run only while a prompt of its own is answered, or while a sub-agent or background command
   * it told of is open, and no longer once the session is loaded or closed (2.5.1 `acp/turn.ts`). A command's prompt it answers
   * before the run. So such a run is waited for, and only where nothing was told of it is the session read, once, at its end.
   */
  const followRun = async (): Promise<void> => {
    following = true;
    halted = false;
    try {
      do {
        for (let idle = 0; idle < 2;) {
          await pause(250);
          idle = await stillRuns() ? 0 : idle + 1;
          if (halted) return;
          if (!idle) startAutonomous();
        }
      } while (!answered && !await load());
    } finally {
      following = false;
    }
  };
  /**
   * Stops a run no prompt of this client's waits for. `session/cancel` ends a prompt of its own alone (OpenCode 2.5.1), so the
   * session is closed, then opened again by a load, which gives what the run had written; waited for a second at most.
   */
  const halt = (): Promise<unknown> => {
    halted = true;
    if (!openCode2) {
      client.send({ method: 'session/cancel', params: { sessionId } });
      return Promise.resolve();
    }
    const before = reopened;
    reopened = client.request('session/close', { sessionId }, STARTUP_MS).catch(die).then(() => before).then(load).catch(() => {});
    return Promise.race([reopened, pause(1_000)]);
  };
  /** OpenCode tells no more of the work now open: its end is looked for each second, and the run that end begins followed, as a turn of the agent's own. */
  const lose = async () => {
    oc.lose();
    if (attending) return;
    attending = true;
    for (let ended = false; (ended || oc.unheard.size) && !client.closed;) {
      await pause(1_000, undefined, { ref: false });
      await reopened;
      ended = await oc.look(stillRuns) || ended;
      if (!ended || !betweenTurns || autonomous) continue;
      ended = false;
      if (oc.live()) continue;
      answered = false;
      reopened = followRun().then(() => null, error => error as Error).then(failure => { if (!halted) endAutonomous(failure); });
      await reopened;
    }
    attending = false;
  };
  let endAutonomous!: (failure: Error | null, reason?: string) => void;
  scheduleAutonomousSettle = () => {
    clearAutonomousSettle();
    if (autonomousHeld()) return;
    autonomousSettleTimer = setTimeout(async () => {
      autonomousSettleTimer = null;
      const runs = canSettleAutonomous() && await stillRuns();
      if (autonomousSettleTimer) return;
      if (!runs && canSettleAutonomous()) endAutonomous(null, 'end_turn');
      else scheduleAutonomousSettle();
    }, Math.max(AUTONOMOUS_SETTLE_MS, staleAt() - Date.now()));
    autonomousSettleTimer.unref?.();
  };
  endAutonomous = (failure: Error | null, reason = 'end_turn') => {
    if (!autonomous || !sessionId) return;
    if (reason === 'end_turn') failure ??= closingNotice();
    release();
    autonomous = false;
    clearAutonomousSettle();
    if (reason === 'cancelled') {
      autonomousCancelledUntil = Date.now() + AUTONOMOUS_CANCEL_QUIET_MS;
      agy.endDaemons();
    }
    updateSteerable();
    callbacks.stopped(null);
    event({ type: 'acp', session_id: sessionId, result: reason });
    oc.settleForeground(reason === 'cancelled' || Boolean(failure));
    agy.settleForeground(reason === 'cancelled' || Boolean(failure));
    calls.clear();
    openTools.clear();
    callbacks.autonomousEnded?.(failure);
  };
  const startAutonomous = () => {
    if (!betweenTurns || inTurn || autonomous || !sessionId || Date.now() < autonomousCancelledUntil) return;
    autonomous = true;
    round += 1;
    streamedText = '';
    resetSegment = false;
    answered = false;
    openTools.clear();
    const session = sessionId;
    callbacks.turnStarted();
    event({ type: 'acp', session_id: session, ...(sessionCanLoadOrResume ? {} : { unresumable: true as const }) });
    const nowSelectors = current();
    const model = nowSelectors.find(selector => selector.category === 'model')?.current;
    const effort = nowSelectors.find(selector => selector.category === 'thought_level')?.current;
    if (model || effort) metadata({ ...(model ? { effectiveModel: model } : {}), ...(effort ? { effectiveEffort: effort } : {}) });
    callbacks.stopped(async () => {
      updateSteerable();
      await halt();
      endAutonomous(new Error('Run interrupted.'), 'cancelled');
    });
    updateSteerable();
  };

  const earlyNotifications: RpcMessage[] = [];
  const handleNotification = (message: RpcMessage) => {
    const params = message.params;
    const session = sessionId;
    if (!params || !session) return;
    if (isOpenCodeLike && (message.method === 'opencode/session/child_update' || message.method === '_opencode/session/child_update')) {
      const rootId = typeof params.rootSessionId === 'string' && params.rootSessionId ? params.rootSessionId : null;
      if (rootId && rootId !== session) return;
      const childUpdate = params.update && typeof params.update === 'object' ? params.update as Record<string, unknown> : null;
      const replayed = (params._meta as { isReplay?: unknown } | undefined)?.isReplay === true
        || (childUpdate?._meta as { isReplay?: unknown } | undefined)?.isReplay === true;
      if (!replaying && !replayed) oc.handleChildNotification(params, childUpdate);
      return;
    }
    const retry = inTurn && params.sessionId === session ? retryOf(message.method, params) : undefined;
    if (retry) taken?.();
    if (retry !== undefined) event({ type: 'acp', retry });
    if (message.method !== 'session/update') return;
    const update = params.update as Record<string, unknown> | undefined;
    if (!update || typeof update !== 'object') return;
    if (params.sessionId !== session) {
      if (isOpenCodeLike && typeof params.sessionId === 'string' && params.sessionId) {
        const replayed = (params._meta as { isReplay?: unknown } | undefined)?.isReplay === true
          || (update._meta as { isReplay?: unknown } | undefined)?.isReplay === true;
        if (!replaying && !replayed) oc.handleChildUpdate(params.sessionId, params, update);
      }
      return;
    }
    if (isOpenCodeLike) {
      const uMeta = update._meta && typeof update._meta === 'object' ? update._meta as Record<string, unknown> : null;
      const uChildMeta = uMeta?.['opencode/child-session'] && typeof uMeta['opencode/child-session'] === 'object'
        ? uMeta['opencode/child-session'] as Record<string, unknown> : null;
      const metaChildId = sanitizeChildSessionId(uChildMeta?.childSessionId ?? uChildMeta?.sessionId, session);
      if (metaChildId) {
        const replayed = (params._meta as { isReplay?: unknown } | undefined)?.isReplay === true
          || (uMeta as { isReplay?: unknown } | null)?.isReplay === true;
        if (!replaying && !replayed) oc.handleChildUpdate(metaChildId, params, update);
        return;
      }
    }
    // What the session runs with is the agent's state, also while it replays (`session-config-options.mdx:379-458`;
    // `session-modes.mdx:106-122`).
    if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
      configOptions = update.configOptions as ConfigOption[];
      report();
    }
    if (update.sessionUpdate === 'current_mode_update' && modes && typeof update.currentModeId === 'string') {
      modes = { ...modes, currentModeId: update.currentModeId };
      report();
    }
    if (update.sessionUpdate === 'session_info_update' && typeof update.title === 'string' && update.title.trim()) {
      callbacks.title(update.title.trim());
    }
    // The commands the agent offers, whole, each time it names them, as Zed replaces its list with them
    // (`crates/agent_servers/src/acp/session_updates.rs:269-270`, `:360-362`): each one's name, description and input hint
    // (`AvailableCommand`, `{ name, description, input?: { hint } }`, the protocol's schema).
    // Antigravity's `/logout` clears the shared account across all chats on this host, so it is withheld (Orca `antigravity-dialect.ts`).
    if (update.sessionUpdate === 'available_commands_update' && Array.isArray(update.availableCommands)) {
      emitCommands(commandsOf(update.availableCommands));
    }
    if (!fresh && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') && typeof update.toolCallId === 'string') {
      calls.set(update.toolCallId, { ...calls.get(update.toolCallId), ...update });
      // Kilo (7.11.2) waits for the answer to a question it sends its client no request for.
      if (config.provider === 'kilo' && !replaying && update.title === 'question' && update.status === 'in_progress') {
        const asks = ((update.rawInput as { questions?: { question?: unknown }[] } | undefined)?.questions ?? []).map(item => String(item.question ?? '')).filter(Boolean);
        event({ type: 'relay.notice', text: `Kilo asks: ${asks.join(' ')} Poly cannot answer it here yet: press Stop, then answer in your next message.` });
      }
    }
    // Coincide also leaves out what an agent marks as replayed (`provider_acp.rs:558-566`). A context reading is the
    // session's state, not its history: the one an agent sends as it loads (pi-acp, `session.ts:84-95`) fills the meter.
    const replayed = (params._meta as { isReplay?: unknown } | undefined)?.isReplay === true
      || (update._meta as { isReplay?: unknown } | undefined)?.isReplay === true;
    const named = update.messageId ?? update.toolCallId ?? update.compactionId;
    if (config.provider === 'opencode' && typeof named === 'string') {
      const text = String((update.content as { text?: unknown } | undefined)?.text ?? '');
      if (!fresh) told.add(named);
      else if (!told.has(named)) { if (update.sessionUpdate !== 'user_message_chunk') fresh.push(update); }
      // Of the reply a Stop cut, the last words, which OpenCode had not sent when it closed.
      else if ((inTurn || autonomous) && named === streamedMessage && streamedText && text.startsWith(streamedText)) {
        fresh.push({ ...update, content: { type: 'text', text: text.slice(streamedText.length) } });
      }
    }
    if (replaying || replayed) {
      if (update.sessionUpdate === 'usage_update') event({ type: 'acp', session_id: session, item: update as unknown as EventItem });
      return;
    }
    const updateKind = String(update.sessionUpdate ?? '');
    if (isOpenCodeLike && updateKind === 'user_message_chunk') {
      const content = update.content as { type?: unknown; text?: unknown } | undefined;
      if (content?.type === 'text' && typeof content.text === 'string') oc.scanBackgroundCompletion(content.text);
    }
    // An ACP agent (such as OpenCode with plugins or background task wakes) can initiate a turn on the session while
    // no client `session/prompt` is active. Promote substantive updates into an autonomous turn instead of dropping them.
    if (betweenTurns && !inTurn && !autonomous) {
      if ((isAntigravity && agy.daemonStopped(update)) || Date.now() < autonomousCancelledUntil) return;
      if (AUTONOMOUS_UPDATES.has(updateKind) || (update._meta as { 'opencode/retry'?: unknown } | undefined)?.['opencode/retry']) startAutonomous();
    }
    if ((updateKind === 'tool_call' || updateKind === 'tool_call_update') && typeof update.toolCallId === 'string') {
      const mergedStatus = calls.get(update.toolCallId)?.status;
      if (mergedStatus === 'completed' || mergedStatus === 'failed' || mergedStatus === 'cancelled' || mergedStatus === 'canceled') {
        openTools.delete(update.toolCallId);
      } else if (mergedStatus === 'pending' || mergedStatus === 'in_progress' || updateKind === 'tool_call' || openTools.has(update.toolCallId)) {
        openTools.set(update.toolCallId, Date.now());
      }
    }
    if (AUTONOMOUS_UPDATES.has(updateKind)) { answered = true; updates += 1; taken?.(); }
    if (updateKind === 'compaction_update') {
      compacted = true;
      compactionFailed = update.status === 'failed' ? String(update.error || 'Compaction failed') : null;
    }
    if (update.sessionUpdate === 'agent_message_chunk') {
      const content = update.content as { type?: string; text?: unknown } | undefined;
      if (content?.type === 'text' && typeof content.text === 'string') {
        if (resetSegment || update.messageId !== streamedMessage) { streamedText = ''; resetSegment = false; }
        streamedMessage = update.messageId;
        streamedText += content.text;
        if (isAntigravity && content.text.includes('conversation://')) agy.sync(false);
      }
    } else if (update.sessionUpdate === 'tool_call') {
      resetSegment = true;
    }
    const knownCall = typeof update.toolCallId === 'string' ? calls.get(update.toolCallId) : undefined;
    const callName = typeof update.name === 'string' && update.name ? update.name
      : typeof knownCall?.name === 'string' && knownCall.name ? String(knownCall.name)
        : typeof update.title === 'string' && update.title ? update.title
          : typeof knownCall?.title === 'string' ? String(knownCall.title) : '';
    const isAgySubagentCall = isAntigravity
      && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')
      && callName === 'invoke_subagent';
    if (isAgySubagentCall && typeof update.toolCallId === 'string') {
      agy.recordInvokeCall(update.toolCallId, update, calls.get(update.toolCallId) ?? update);
    }
    // Antigravity keeps its task list with a tool of its own, `update_steps` (`{ steps: [{ title, status }] }`, each
    // `pending`, `in_progress` or `done`, the whole list each time; seen on agy 1.5.24), and sends no ACP `plan` update.
    // Each list it gives is passed on as the `plan` update it stands for, read as any ACP agent's plan (`src/turn.ts`,
    // `plan`), and the call is not a step, so the list is shown once.
    const isAgySteps = isAntigravity
      && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')
      && callName === 'update_steps';
    if (isAgySteps && typeof update.toolCallId === 'string') {
      const merged = calls.get(update.toolCallId) ?? update;
      const input = (merged.rawInput ?? merged.args) as { steps?: { title?: unknown; status?: unknown }[] } | undefined;
      const entries = (Array.isArray(input?.steps) ? input.steps : [])
        .filter(step => typeof step?.title === 'string' && step.title.trim())
        .map(step => ({ content: String(step.title), status: step.status === 'done' ? 'completed' : step.status === 'in_progress' ? 'in_progress' : 'pending' }));
      const key = JSON.stringify(entries);
      if (entries.length && agySteps.get(update.toolCallId) !== key) {
        agySteps.set(update.toolCallId, key);
        event({ type: 'acp', session_id: session, item: { sessionUpdate: 'plan', entries } as unknown as EventItem });
      }
    }
    // OpenCode's and Kilo's task list is a tool of theirs, `todowrite` (`{ todos: [{ content, status, priority }] }`, the
    // whole list each time, each `pending`, `in_progress`, `completed` or `cancelled`; OpenCode 1.19.6 `tool/todo.ts`,
    // `@opencode-ai/schema` `session-todo.ts`), sent as an ordinary tool call and no ACP `plan`. Each list is passed on as
    // the `plan` it stands for, as Claude's TodoWrite is (`claude.ts` `withoutTodos`), and the call is no step unless it
    // failed. The list is read from the call's input, else from its result's `metadata.todos`; a cancelled item, which a
    // plan has no state for, is left out.
    if (own.todos && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') && typeof update.toolCallId === 'string'
      && !todoCalls.has(update.toolCallId) && typeof update.title === 'string' && update.title.trim().toLowerCase() === own.todos) {
      todoCalls.add(update.toolCallId);
    }
    const isTodos = typeof update.toolCallId === 'string' && todoCalls.has(update.toolCallId);
    if (isTodos) {
      const merged = calls.get(update.toolCallId as string) ?? update;
      const input = merged.rawInput as { todos?: unknown } | undefined;
      const output = (merged.rawOutput as { metadata?: { todos?: unknown } } | undefined)?.metadata;
      const todos = Array.isArray(input?.todos) ? input.todos : Array.isArray(output?.todos) ? output.todos : null;
      if (todos) {
        const entries = (todos as { content?: unknown; status?: unknown }[])
          .filter(todo => typeof todo?.content === 'string' && todo.content.trim() && todo.status !== 'cancelled')
          .map(todo => ({ content: String(todo.content), status: todo.status === 'completed' ? 'completed' : todo.status === 'in_progress' ? 'in_progress' : 'pending' }));
        const key = JSON.stringify(entries);
        if (agySteps.get(update.toolCallId as string) !== key) {
          agySteps.set(update.toolCallId as string, key);
          event({ type: 'acp', session_id: session, item: { sessionUpdate: 'plan', entries } as unknown as EventItem });
        }
      }
    }
    const mergedCall = typeof update.toolCallId === 'string' ? (calls.get(update.toolCallId) ?? update) : update;
    const isAgyCommandCall = isAntigravity
      && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')
      && typeof update.toolCallId === 'string'
      && (callName === 'run_command' || update.kind === 'execute' || mergedCall.kind === 'execute');
    if (isAgyCommandCall && typeof update.toolCallId === 'string') {
      agy.recordCommandCall(update.toolCallId, update, mergedCall);
    }
    if (isAntigravity && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') && callName === 'manage_task') {
      agy.recordManageTask(update, mergedCall);
    }
    const suppressOcCall = oc.handleToolUpdate(update, mergedCall, callName, session);
    // Antigravity ends every model reply with a `usage_update` of the tokens used (T3 Code's `replyEndsWithUsageUpdate`,
    // `AntigravityAdapterV2.ts`; agy 1.5.25 sends it after a reply, and its answer to a message sent mid-reply follows it
    // with no tool call between, 2026-12-06): the reply is whole there (`replyEnded`). Not where it is one of its fatal
    // notices, which the turn's end gives as its error and not as a reply too (`turn`, `src/turn.ts` `end`). Nor once Stop
    // has reached the worker (`cancelled`): agy sends one 5 ms after `session/cancel`, mid-reply, and the reply stopped
    // there is cut short, which the turn's end marks (`partial`) only where it is still unwritten (review, 2026-12-06).
    const replyEnded = isAntigravity && update.sessionUpdate === 'usage_update' && typeof update.used === 'number' && update.used > 0
      && !closingNotice() && !cancelled();
    // Suppress raw sub-agent launch calls (`invoke_subagent` for Antigravity, `task`/`delegate_task`/`background_task` for
    // OpenCode/Kilo) unless they failed without a tracked child; they appear as `kind: 'agent'` sub-agent steps instead.
    if ((!isAgySubagentCall || update.status === 'failed') && !suppressOcCall && !isAgySteps && (!isTodos || update.status === 'failed')) {
      const item = update as unknown as EventItem;
      if (updateKind === 'agent_message_chunk' && (isAntigravity ? AGY_NOTICE.test(streamedText) : saysRefused(update) || copilotError(config.provider, update))) notices.push(item);
      else {
        if (AUTONOMOUS_UPDATES.has(updateKind)) release();
        event({ type: 'acp', session_id: session, item, ...(replyEnded ? { replyEnded: true as const } : {}) });
      }
    }
    if (isAgySubagentCall || (isAntigravity && (callName === 'manage_subagents' || callName === 'send_message'))) {
      agy.sync(false);
    }
    if (isAntigravity && update.sessionUpdate === 'usage_update' && typeof update.used === 'number' && update.used > 0) {
      resetSegment = true;
      agy.sync(false);
    }
    if (autonomous) {
      if (updateKind === 'usage_update' && canSettleAutonomous()) {
        endAutonomous(null, 'end_turn');
      } else if (AUTONOMOUS_UPDATES.has(updateKind)) {
        scheduleAutonomousSettle();
      }
    }
  };
  client.on('notification', (message: RpcMessage) => {
    if (message.method === '_auth/status_update') account = String((message.params?.authStatus as { kind?: unknown } | undefined)?.kind ?? '') || null;
    if (message.method === '$/cancel_request') return asked.get(String(message.params?.requestId))?.close();
    if (!sessionId) {
      if (earlyNotifications.length < 256) earlyNotifications.push(message);
      return;
    }
    handleNotification(message);
  });

  // A request for permission goes to the user with the choices the agent sends, under the agent's own names; Poly
  // approves nothing by itself. Stop answers it `cancelled`, as the protocol requires (`prompt-turn.mdx:648`).
  const permit = (id: number | string, params: Record<string, unknown>, subTarget: { id: string; name: string } | null = null) => {
    const options = (Array.isArray(params.options) ? params.options : []).filter(isOption);
    const asked = (params.toolCall ?? {}) as Record<string, unknown>;
    const call = { ...(typeof asked.toolCallId === 'string' ? calls.get(asked.toolCallId) : undefined), ...asked };
    return whileAsked(id, subTarget, async () => approval(permissionAsk(id, params, call, options, subTarget)), answer => {
      client.send({ id, result: { outcome: outcomeOf(answer, options, cancelled()) } });
    });
  };
  // A form an agent puts to the person: its own questions as questions, an MCP server's as a form. Skip and Stop cancel
  // it: Antigravity tells its model they were skipped, and OpenCode ends the turn.
  const askForm = (id: number | string, params: Record<string, unknown>, subTarget: { id: string; name: string } | null = null) => {
    const form = formQuestions(params as ElicitationParams) ?? elicitationQuestions(params as ElicitationParams);
    if (!form) {
      event({ type: 'relay.notice', text: cannotShow(params as ElicitationParams, config.name) });
      client.send({ id, result: elicitationCancelled() });
      return Promise.resolve();
    }
    return whileAsked(id, subTarget, () => callbacks.question({ id: String(id), questions: form.questions, sub: subTarget }), answers => {
      client.send({ id, result: form.respond(cancelled() ? null : answers) });
    });
  };
  // What the agent waits for the person on, by its request's id: it may take that back (the protocol's `$/cancel_request`,
  // as OpenCode does where a Stop ended the sub-agent that asked), and the card goes; so does that of one stopped alone, unsaid.
  const asked = new Map<string, { sub: string | null; close: () => void }>();
  const stoppedSub = (id: string) => oc.subs.get(id)?.state === 'stopped';
  const closeStopped = () => { for (const ask of asked.values()) if (ask.sub && stoppedSub(ask.sub)) ask.close(); };
  const whileAsked = async <T>(id: number | string, subTarget: { id: string; name: string } | null, ask: () => Promise<T>, answered: (answer: T) => void) => {
    // `agy acp` rejects mid-turn steering while a permission or question request is pending (-32603); suspend `steerable`
    // while waiting on the parent session so Enter queues cleanly, and restore it as soon as the request is answered.
    if (!subTarget) {
      pendingPermissions += 1;
      clearAutonomousSettle();
      updateSteerable();
    } else {
      const prev = waitingSubIds.get(subTarget.id) ?? 0;
      waitingSubIds.set(subTarget.id, prev + 1);
      clearAutonomousSettle();
      updateSteerable();
      if (prev === 0) {
        if (isAntigravity) agy.sync(false);
        else if (isOpenCodeLike) oc.publishTasks();
      }
    }
    try {
      const withdrawn = new Promise<null>(resolve => { asked.set(String(id), { sub: subTarget?.id ?? null, close: () => resolve(null) }); });
      const answer = await Promise.race([ask().then(value => ({ value })), withdrawn]);
      if (answer) return answered(answer.value);
      event({ type: 'relay.request-closed', id: String(id), ...(subTarget ? { sub: subTarget.id } : {}) });
      client.send({ id, error: { code: -32800, message: 'Request cancelled' } });
    } finally {
      asked.delete(String(id));
      if (!subTarget) {
        pendingPermissions = Math.max(0, pendingPermissions - 1);
        updateSteerable();
        scheduleAutonomousSettle();
      } else {
        const next = Math.max(0, (waitingSubIds.get(subTarget.id) ?? 1) - 1);
        if (next === 0) {
          waitingSubIds.delete(subTarget.id);
          updateSteerable();
          if (isAntigravity) agy.sync(false);
          else if (isOpenCodeLike) oc.publishTasks();
          scheduleAutonomousSettle();
        } else {
          waitingSubIds.set(subTarget.id, next);
        }
      }
    }
  };
  const askCursorQuestion = async (id: number | string, params: CursorAskQuestionParams) => {
    const questions = cursorQuestions(params);
    if (!questions) {
      client.send({ id, error: { code: -32602, message: 'Cursor AskUserQuestion requires a tool call id and valid questions with options.' } });
      return;
    }
    if (!inTurn) {
      client.send({ id, error: { code: -32600, message: 'Cursor asked a question outside an active ACP turn.' } });
      return;
    }
    pendingPermissions += 1;
    updateSteerable();
    try {
      const answers = await callbacks.question({ id: String(id), questions, sub: null });
      client.send({ id, result: cursorAnswers(params, cancelled() ? null : answers) });
    } finally {
      pendingPermissions = Math.max(0, pendingPermissions - 1);
      updateSteerable();
    }
  };
  client.on('request', (message: RpcMessage) => {
    const id = message.id as number | string;
    const reqSession = typeof message.params?.sessionId === 'string' ? message.params.sessionId : null;
    const isForm = Boolean(CHAT_CAPABILITIES[config.provider]) && message.method === 'elicitation/create';
    if (message.method === 'session/request_permission' || isForm) {
      const ask = isForm ? askForm : permit;
      const none = isForm ? elicitationCancelled() : { outcome: { outcome: 'cancelled' } };
      const asker = isOpenCodeLike ? oc.askedBy(message.params!) : null;
      if (asker) {
        // One stopped before its request came waits for no one.
        if (stoppedSub(asker.id)) { client.send({ id, result: none }); return; }
        ask(id, message.params!, asker).catch(error => die(error as Error));
        return;
      }
      if (reqSession === sessionId) {
        if (betweenTurns && !inTurn && !autonomous) startAutonomous();
        if (!inTurn && !autonomous) {
          client.send({ id, result: none });
          return;
        }
        ask(id, message.params!).catch(error => die(error as Error));
        return;
      }
      if (reqSession && isAntigravity && (agy.loadedSubs.has(reqSession) || agy.subs.has(reqSession))) {
        const sub = agy.subs.get(reqSession);
        const name = sub?.role || sub?.typeName || reqSession.slice(0, 8);
        ask(id, message.params!, { id: reqSession, name }).catch(error => die(error as Error));
        return;
      }
      // A permission asked by a session Poly does not track as this chat's child is never answered for the user: it is
      // cancelled in the protocol's own shape, never answered as an unknown method.
      client.send({ id, result: none });
      return;
    }
    if (message.method === 'cursor/ask_question' && (!reqSession || reqSession === sessionId)) {
      askCursorQuestion(id, (message.params ?? {}) as CursorAskQuestionParams).catch(error => die(error as Error));
      return;
    }
    // Poly offers the agent no file system, terminal or other method of a client's (`initialize`), and answers as a
    // receiver answers a method it does not implement (`error.mdx:41-43`).
    client.send({ id, error: { code: -32601, message: 'Method not found' } });
  });

  // A selector set by the agent's own request: a config option with `session/set_config_option`, whose answer is the
  // whole state again; the older `modes` and `models` with `session/set_mode` and `session/set_model` (H8).
  const setOption = async (id: string, value: string): Promise<void> => {
    if (!current().some(selector => selector.id === id)) throw new Error(`This agent reports no selector "${id}".`);
    if (configOptions.some(option => option.id === id)) {
      const result = await client.request<{ configOptions?: ConfigOption[] } | null>('session/set_config_option', { sessionId, configId: id, value });
      if (Array.isArray(result?.configOptions)) configOptions = result.configOptions;
    } else if (id === MODES && modes) {
      await client.request('session/set_mode', { sessionId, modeId: value });
      modes = { ...modes, currentModeId: value };
    } else if (id === MODELS && models) {
      await client.request('session/set_model', { sessionId, modelId: value });
      models = { ...models, currentModelId: value };
    }
    report();
  };

  // Where the agent did not answer a request of its start (the wait ran out), what it wrote meanwhile is its own words,
  // shown first (H4): why it cannot run, or a question it waits on, which Poly answers for no one. Zed shows an agent's
  // stderr only when it has gone without answering (`crates/agent_servers/src/acp.rs:85-102`; `acp/debug_log.rs:260-279`).
  // An answer of the agent's own, a JSON-RPC error (it carries its `code`), is shown as it is; an end of the connection
  // holds the agent's words already (`AcpClient`).
  const starting = async (error: unknown): Promise<Error> => {
    const said = quiet(error);
    const failure = said instanceof Error ? said : new Error(String(said));
    const words = client.words();
    const withWords = Object.hasOwn(failure, 'code') || !words || failure.message.includes(words)
      ? failure
      : new Error(`${words}\n${failure.message}`);
    return isTimeoutError(error) ? withTccTimeoutHint(withWords, config.workspace) : withWords;
  };

  try {
    let init: Initialized;
    try {
      init = await client.initialize(STARTUP_MS);
    } catch (error) {
      throw await starting(error);
    }
    // What the process said it is: Settings › Agents says where it is an OpenCode or Kilo too old to protect its stored keys.
    callbacks.server(client.server);
    // A version Poly does not speak is said, and the connection closed (`initialization.mdx:95-101`).
    if (init?.protocolVersion !== 1) throw new Error(`The agent speaks version ${String(init?.protocolVersion)} of the Agent Client Protocol, and Poly speaks version 1.`);
    const facts = factsOf(init);
    logout ||= facts.logout;
    canClose = facts.session.close;
    steers = facts.steering;
    openCode2 = config.provider === 'opencode' && steers;
    // The project's other folders, as the protocol's `additionalDirectories` on the session's start or its load, sent
    // only where the agent advertises `sessionCapabilities.additionalDirectories`, as a client must
    // (`docs/rfds/additional-directories.mdx:13-25`, `:112`, `:418`; stabilized, `docs/updates.mdx:190-194`); else the agent has the
    // chat's folder alone, and the engine says so.
    const caps = sessionCaps(init);
    if (config.folders?.length && caps.additionalDirectories) roots = { additionalDirectories: [...config.folders] };
    // Whether a later process can open this session again: said with each report of the session (below), so that the
    // engine never asks one that cannot to resume it, and starts a new session instead (`log-derive.ts` `sessionFor`).
    const canLoad = init.agentCapabilities?.loadSession === true;
    const canResume = Boolean(caps.resume);
    sessionCanLoadOrResume = canLoad || canResume;
    let opened: Opened | null;
    // The picks a new session was given as it started, and what `session/options` said it would open with before them.
    const initial: { configId: string; type: 'id'; value: string }[] = [];
    const ownValues = new Map<string, string>();
    // A side chat's first turn on the same agent forks its main chat's session by the agent's own `session/fork`
    // (`sessionCapabilities.fork`; OpenCode, Kilo, Hermes, Kimi, Antigravity), the whole session as it stands, as Claude
    // Code's `forkSession` and Codex's `thread/fork` fork theirs for one (`src/services/chat-branch-service.ts`). What it
    // reports before its answer names the fork, which is not known yet: read as a load's replay is (`replaying`).
    // Antigravity goes back to before a withdrawn turn the same way: a fork at the kept turn's last message (`back`), the
    // session it leaves untouched. A fork it refuses goes on in a new session with the note (`notOpened`).
    const back = isAntigravity ? config.rewind?.keep : null;
    const forking = Boolean(config.sessionId) && (config.side === true || Boolean(back));
    if (forking) {
      if (!caps.fork) {
        throw new Error(`${config.name ?? 'This agent'} cannot resume its earlier session ${back ? 'at a message' : 'in this side chat'}: it does not offer session/fork.`);
      }
      try {
        opened = await client.request<Opened | null>('session/fork', {
          sessionId: config.sessionId, cwd: config.workspace, mcpServers, ...roots,
          ...forkPoint(back),
        }, STARTUP_MS);
      } catch (error) {
        throw notOpened(await starting(error), config.name ?? 'This agent', init.authMethods, true);
      }
      if (typeof opened?.sessionId !== 'string' || !opened.sessionId) throw new Error('The agent forked no session: it sent no session id.');
      sessionId = opened.sessionId;
    } else if (config.sessionId) {
      // Load via `session/load` when advertised, or resume via `session/resume` for agents (such as `dsh`) that expose
      // `sessionCapabilities.resume` without replay. A session recorded before its agent's capability was (or an agent
      // that has stopped offering both) is refused here, in words `providers.ts` takes as a session gone.
      if (!canLoad && !canResume) throw new Error('This agent cannot resume its earlier session: it offers neither session/load nor session/resume.');
      sessionId = config.sessionId;
      replaying = canLoad;
      try {
        opened = await client.request<Opened | null>(canLoad ? 'session/load' : 'session/resume', { sessionId, cwd: config.workspace, mcpServers, ...roots }, STARTUP_MS);
      } catch (error) {
        throw notOpened(await starting(error), config.name ?? 'This agent', init.authMethods, false);
      } finally {
        replaying = false;
      }
    } else {
      // Where the agent takes picks as a session starts (`sessionCapabilities.options`, the protocol's Preview
      // `docs/rfds/session-options.mdx`), the first turn's go with `session/new` as `configOptions`, in the order its
      // `session/options` lists them; what it opens with before them is its own (`initialValues`). A value it does not
      // take it ignores, and `apply` says so as for any agent.
      if (caps.options && !isAntigravity) {
        try {
          const before = await client.request<Opened | null>('session/options', { cwd: config.workspace, ...roots }, STARTUP_MS);
          const listed = selectorsOf(Array.isArray(before?.configOptions) ? before.configOptions : [], null, null);
          for (const selector of listed) ownValues.set(selector.id, selector.current);
          for (const selector of [...listed.filter(item => item.category === 'model'), ...listed.filter(item => item.category !== 'model')]) {
            const value = picked(selector, config);
            if (value !== undefined) initial.push({ configId: selector.id, type: 'id', value });
          }
        } catch { /* None sent: `apply` gives the picks after the session opens, as for any agent. */ }
      }
      try {
        opened = await client.request<Opened | null>('session/new', { cwd: config.workspace, mcpServers, ...roots, ...(initial.length ? { configOptions: initial } : {}) }, STARTUP_MS);
      } catch (error) {
        throw withSignIn(await starting(error), init.authMethods);
      }
      if (typeof opened?.sessionId !== 'string' || !opened.sessionId) throw new Error('The agent opened no session: it sent no session id.');
      sessionId = opened.sessionId;
    }
    const session: string = sessionId;
    sessionOpened = true;
    // Every sub-agent the session already lists is past: one runs in the `agy acp` process that spawned it (its stop and
    // its message go to that process, `stopTask`, `messageSubagent`), and a session is resumed in a new process only
    // once its last one has ended (engine.ts `exited`), its sub-agents with it, as `give`'s notice says. agy leaves a
    // killed one's descriptor at `SUBAGENT_STATE_ALIVE` and its transcript unfinished, so it was taken as running in
    // every new process and reported as ended again on each reconnect. A past one the user messages is tracked again by `messageSubagent`.
    if (isAntigravity && config.sessionId) agy.markExisting(session);
    if (config.folders?.length) callbacks.folders('additionalDirectories' in roots);
    if (Array.isArray(opened?.configOptions)) configOptions = opened.configOptions;
    if (opened?.modes && Array.isArray(opened.modes.availableModes)) modes = opened.modes;
    if (opened?.models && Array.isArray(opened.models.availableModels)) models = opened.models;
    // Drain notifications received before `sessionId` was assigned (both new and resumed sessions) after `opened` state is
    // populated; a fork's are its replay (`forking`).
    replaying = forking;
    try {
      for (const pending of earlyNotifications.splice(0)) handleNotification(pending);
      // OpenCode's fork replays nothing (2.5.1): what it holds is learnt before anything is told of as new.
      if (forking && openCode2) await client.request('session/load', { sessionId, cwd: config.workspace, mcpServers, ...roots }, STARTUP_MS);
    } finally {
      replaying = false;
    }
    // Commands before the session names any: Grok's in its `initialize` (`_meta.availableCommands`); a hidden `/compact`
    // alone where the agent has one (`HarnessAcp.compact`).
    if (!sawCommands && (facts.commands || own.compact)) emitCommands(facts.commands ?? []);
    report(!config.sessionId && !initial.length);
    // Initial CLI defaults reported by the fresh session, so returning to "Default model", "Default" effort, or
    // "CLI settings" restores them in place without restarting or sticking on an earlier pick.
    const initialValues = new Map(current().map(selector => [selector.id, ownValues.get(selector.id) ?? selector.current]));
    const explicitApplied = new Set<string>();
    // Antigravity opens every session in its `default`, whatever its settings file names (1.6.6). Its mode, picked for the chat
    // or named there, is given with a turn where it is another than last asked for (`wished`): what the session took by
    // itself since, by an approved plan or a `/plan`, stands.
    const agyMode = () => (isAntigravity ? current().find(selector => selector.category === 'mode') : undefined);
    const wishOf = (mode: AgentSelector, input: TurnInput) => picked(mode, input) ?? antigravityCliDefault(mode);
    let wished = agyMode()?.current;
    let applied: { input: TurnInput; own: string | undefined } | null = null;
    // Resumed sessions run with what the chat last chose: revert each previously chosen setting to its CLI default (`WorkerConfig.left`, live `settings.json` for Antigravity).
    for (const selector of config.left ? current() : []) {
      const { id, category } = selector;
      const opens = (isAntigravity ? antigravityCliDefault(selector) : undefined) ?? config.left!.opens[id];
      if (opens === undefined || (category === 'thought_level' && config.model)) continue;
      if (!config.left!.chose.some(input => picked(selector, input as TurnInput) !== undefined)) continue;
      initialValues.set(id, opens);
      explicitApplied.add(id);
    }
    const thoughtAtOpen = current().find(selector => selector.category === 'thought_level');
    let modelDefaultThought = thoughtAtOpen ? initialValues.get(thoughtAtOpen.id) ?? null : null;
    const takesImages = init.agentCapabilities?.promptCapabilities?.image === true;
    // The protocol has no way for an agent to report its MCP servers to a client, Poly's own among them (`mcpServers`).
    callbacks.controls({
      stopTask: isAntigravity
        ? id => agy.stopTask(session, id)
        : isOpenCodeLike ? id => oc.stopTask(id).then(closeStopped) : noBackgroundWork,
      stopAll: isAntigravity
        ? agy.stopAll
        : isOpenCodeLike ? options => oc.stopAll(options).then(closeStopped) : noBackgroundWork,
      taskOutput: isAntigravity ? id => agy.taskOutput(session, id) : isOpenCodeLike ? oc.taskOutput : noBackgroundWork,
      subagent: isAntigravity ? (id => (id.startsWith('cli:') ? agy.readCliSubagent(id) : readAntigravitySubagent(id, config.workspace)))
        : isOpenCodeLike ? oc.readSubagent
          : noBackgroundWork,
      setOption,
      ...(isAntigravity ? {
        messageSubagent: (id: string, text: string, images: string[] = []) => agy.messageSubagent(session, id, text, images, {
          takesImages,
          canLoadSession: init.agentCapabilities?.loadSession === true,
          buildPrompt,
        }),
      } : openCode2 ? {
        messageSubagent: async (id: string, text: string, images: string[] = []) => {
          if (images.length && !takesImages) throw new Error('This agent does not take images, so nothing was sent.');
          await oc.messageSubagent(id, text, images);
        },
      } : {}),
      // A permission choice made while the agent works reaches its session at once, as its own mode (`modeFor`), by
      // `session/set_config_option`, which the protocol lets a client send while the agent works
      // (`session-config-options.mdx:268`). Antigravity's Full access is its launch flag, OpenCode's and Kilo's their
      // permission configuration at launch: a change to or from it waits for a new process (false, `src/engine.ts` `select`).
      setMode: async next => {
        if (isAntigravity && (skipPermissions || wantsFull(next))) return false;
        if (own.fullEnv && fullLaunch !== wantsFull({ ...(last ?? config), ...next }, config.provider)) return false;
        wished = undefined;
        await settle({ ...(last ?? config), mode: next.mode, approvalPolicy: next.approvalPolicy, plan: next.plan });
        return true;
      },
      // The model, effort and other picks made while the agent works, the same way (`set-selection`); its own plan or
      // read-only mode never in a process started with Full access, nor away from it in one started without, which the
      // next turn's new process takes instead (`log-derive.ts` `inPlace`).
      setSelection: async next => {
        if (own.fullEnv && fullLaunch !== wantsFull({ ...(last ?? config), ...next }, config.provider)) {
          throw new Error('This mode and Full access take a new process, which the next turn starts.');
        }
        await settle({ ...(last ?? config), ...next });
      },
      mcpStatus: async () => [],
      reconnectMcp: async () => { throw new Error('This agent reports no MCP servers.'); },
      // Generic ACP agents take no message while working; Antigravity steers natively but takes back no sent steer.
      takeBack: async () => { throw new Error(isAntigravity ? 'Antigravity takes back no message sent into the turn.' : 'This agent takes no message while it works.'); },
      sendNow: async () => { throw new Error(isAntigravity ? 'Antigravity has no Send now for a message sent into the turn.' : 'This agent takes no message while it works.'); },
    });
    // A message sent into a running turn, as the agent takes one: Antigravity's second `session/prompt`; else the
    // `_session/steering` extension where the agent's `initialize` advertises it (`_meta.steering.supported`: pi-acp 0.0.36
    // `src/acp/agent.ts:491-535`; OpenCode 2.x `packages/cli/src/acp/agent.ts`, `turn.ts` `steer`), asked to refuse when no
    // turn runs (`idleBehavior: promptRequired`; OpenCode refuses then by itself) so that the message waits for the next
    // turn instead of starting one detached from Poly's.
    if (!isAntigravity && facts.steering) {
      const runSteer = async (sentIn: number, text: string, id: string, joined: boolean, images: string[], note?: string): Promise<void> => {
        if (sentIn !== round || (!inTurn && !autonomous) || cancelled()) throw new Error('This turn has finished.');
        if (images.length && !takesImages) throw new Error('This agent does not take images, so nothing was sent.');
        steerInFlight += 1;
        clearAutonomousSettle();
        try {
          const answer = await client.request<{ outcome?: unknown } | null>('_session/steering', {
            sessionId: session, prompt: await buildPrompt(text, images, note), _meta: { steering: { idleBehavior: 'promptRequired' } },
          }, 30_000);
          if (answer?.outcome !== 'injected') {
            throw Object.assign(new Error(`${config.name ?? 'The agent'} cannot take a message until its turn ends.`), { idle: answer?.outcome === 'promptRequired' });
          }
        } catch (error) {
          steerInFlight -= 1;
          if (!joined && canSettleAutonomous()) endAutonomous(null, 'end_turn');
          else scheduleAutonomousSettle();
          throw error;
        }
        steerInFlight -= 1;
        if (!joined) callbacks.taken([id]);
        scheduleAutonomousSettle();
      };
      steerHandler = async (text, id, joined = false, images = [], note) => {
        for (const sentIn = round, late = Date.now() + 500; ;) {
          const attempt = steerSerial.then(() => runSteer(sentIn, text, id, joined, images, note));
          steerSerial = attempt.then(() => {}, () => {});
          try {
            return await attempt;
          } catch (error) {
            // Nothing runs: the run has yet to begin, and then takes it; or it is over, and its turn ends first, with all it
            // said, the message starting the next (`src/engine.ts`, `deliverOnce`): the answer that says so may be on its way. Else the
            // main agent waits for its own work.
            if (!(error as { idle?: boolean }).idle || !(following || (inTurn && (settling || !answered || Date.now() < late)))) throw error;
          }
          await pause(100);
        }
      };
    }
    // The messages Antigravity took into the running turn, so that one a hook refused is told by its words (`refusedByHook`).
    const steered: { id: string; text: string }[] = [];
    if (isAntigravity) {
      const runSteer = async (text: string, id: string, joined = false, images: string[] = [], note?: string): Promise<void> => {
        if (!inTurn || !activePrompt || cancelled()) throw new Error('This turn has finished.');
        if (images.length && !takesImages) throw new Error('This agent does not take images, so nothing was sent.');
        const blocks = await buildPrompt(text, images, note);
        const prev = activePrompt;
        if (!inTurn || !prev || cancelled()) throw new Error('This turn has finished.');
        let finishHandover!: () => void;
        handover = new Promise<void>(resolve => { finishHandover = resolve; });
        try {
          const next = launchPrompt(blocks);
          const outcome = await Promise.race([
            prev.settled.then(() => ({ kind: 'accepted' as const })),
            next.request.then(
              () => ({ kind: 'accepted' as const }),
              (error: Error) => ({ kind: 'rejected' as const, error }),
            ),
            dead.then(
              () => ({ kind: 'accepted' as const }),
              (error: Error) => ({ kind: 'rejected' as const, error }),
            ),
          ]);
          if (outcome.kind === 'rejected') throw outcome.error;
          activePrompt = next;
          if (!joined) {
            steered.push({ id, text });
            callbacks.taken([id]);
          }
        } finally {
          handover = null;
          finishHandover();
        }
      };
      steerHandler = (text, id, joined = false, images = [], note) => {
        const attempt = steerSerial.then(() => runSteer(text, id, joined, images, note));
        steerSerial = attempt.then(() => {}, () => {});
        return attempt;
      };
    }

    // Apply picks where they differ from current values: model first (re-reading selectors afterward), then remaining selectors.
    const told = new Map<string, string>();
    const unoffered = (selector: AgentSelector, value: string) => {
      if (told.get(selector.id) === value) return;
      told.set(selector.id, value);
      // Its words for the value it runs, without its selector's name before them (pi-acp's "Thinking: medium").
      const named = selector.options.find(option => option.value === selector.current)?.name ?? selector.current;
      const now = named.toLowerCase().startsWith(`${selector.name.toLowerCase()}: `) ? named.slice(selector.name.length + 2) : named;
      const what = selector.name.toLowerCase();
      event({ type: 'relay.notice', text: `${config.name ?? 'The agent'} doesn't offer ${what} “${value}” here; it runs “${now || 'its own'}”.`, displayOnly: true });
    };
    // A pick for a setting the session has none of (an effort kept from a model that had one): said once, by the name the
    // session last gave that setting, else its id.
    const seen = new Map<string, string>();
    const missing = (id: string, value: string) => {
      if (told.get(id) === value) return;
      told.set(id, value);
      const what = (seen.get(id) ?? id).toLowerCase();
      event({ type: 'relay.notice', text: `${config.name ?? 'The agent'} has no ${what} setting here, so “${value}” isn't used.`, displayOnly: true });
    };
    // The turn's picks as last given (`turn`, `setMode`, `setSelection`), and one apply at a time: a pick made while the
    // agent works may come while the turn's own is under way.
    let last: TurnInput | null = null;
    let applying: Promise<void> = Promise.resolve();
    const settle = (input: TurnInput): Promise<void> => {
      last = input;
      const next = applying.then(() => apply(input));
      applying = next.then(() => {}, () => {});
      return next;
    };
    const apply = async (input: TurnInput) => {
      for (const selector of current()) seen.set(selector.id, selector.name);
      const agy = agyMode();
      // A Plan picked for the chat, left by the session, is picked no more (`engine.ts` `leftPlan`).
      if (agy && applied && antigravityMode(applied.input) === 'plan' && wished === 'plan' && agy.current !== 'plan') wished = antigravityMode({ ...applied.input, mode: 'edit', plan: false }) ?? applied.own;
      const desired = (selector: AgentSelector): { value: string | undefined; explicit: boolean } => {
        if (selector.id === agy?.id) return { value: wishOf(selector, input) === wished ? undefined : wishOf(selector, input), explicit: false };
        const value = picked(selector, input);
        if (value !== undefined) return { value, explicit: true };
        const live = isAntigravity ? antigravityCliDefault(selector) : undefined;
        const back = selector.category === 'thought_level' ? (modelDefaultThought ?? live ?? initialValues.get(selector.id)) : (live ?? initialValues.get(selector.id));
        return { value: explicitApplied.has(selector.id) ? back : undefined, explicit: false };
      };
      const applyOne = async (selector: AgentSelector): Promise<boolean> => {
        const { value, explicit } = desired(selector);
        if (value === undefined) return false;
        if (!selector.options.some(option => option.value === value)) {
          unoffered(selector, value);
          return false;
        }
        told.delete(selector.id);
        const changed = selector.current !== value;
        if (changed) await setOption(selector.id, value);
        if (explicit) explicitApplied.add(selector.id);
        else explicitApplied.delete(selector.id);
        return changed;
      };
      for (const id of current().filter(selector => selector.category === 'model').map(selector => selector.id)) {
        const now = current().find(selector => selector.id === id);
        if (!now) continue;
        const modelChanged = await applyOne(now);
        if (modelChanged) {
          // Changing models resets `thought_level` to the new model's own default; capture it before applying the effort. Back on the
          // model the session opened with, that is the effort it opened with (Qwen keeps the last one picked).
          const thought = current().find(selector => selector.category === 'thought_level');
          const first = current().find(selector => selector.id === id)?.current === initialValues.get(id) && thought ? initialValues.get(thought.id) : undefined;
          modelDefaultThought = first ?? thought?.current ?? null;
          if (thought && first === undefined) explicitApplied.delete(thought.id);
        }
      }
      for (const id of current().filter(selector => selector.category !== 'model').map(selector => selector.id)) {
        const now = current().find(selector => selector.id === id);
        if (now) await applyOne(now);
      }
      if (isAntigravity) {
        const mode = agyMode();
        if (!mode) return;
        [wished, applied] = [wishOf(mode, input), { input, own: antigravityCliDefault(mode) }];
        callbacks.holds({ mode: input.mode, approvalPolicy: input.approvalPolicy, plan: input.plan }, mode.current, mode.current === wished);
        return;
      }
      const after = current();
      for (const selector of after) seen.set(selector.id, selector.name);
      if (input.model && !after.some(selector => selector.category === 'model')) missing('model', input.model);
      for (const [id, value] of Object.entries(input.options ?? {})) {
        if (value && !after.some(selector => selector.id === id)) missing(id, value);
      }
    };
    // OpenCode's server failed as it was given the message, which is then in no session (2.5.1). So it answers where a plugin of
    // the person's refused the message, and where it failed by itself, saying neither. The message is told to no other agent
    // (`log-derive.ts`, `untold`): one a plugin refused must reach none, and one kept back otherwise is said to be, and can be
    // sent again. Its reporting of the work open has ended with it.
    const untaken = (): Error => {
      lose();
      event({ type: 'conversation.hook', hook: { id: randomUUID(), event: 'UserPromptSubmit', name: '', status: 'blocked', output: '', message: 'prompt' } });
      return new Error('OpenCode did not take this message and gave no reason. If one of your plugins refused it, change it; if not, send it again. No other agent is told of it.');
    };
    // One turn: the user's picks, then the prompt. It ends as the agent's answer to the prompt says
    // (`prompt-turn.mdx:612-630`); an agent's refusal ends this turn alone, with its words and, for a missing sign-in
    // (`error.mdx:34`), the ways to sign in it lists.
    const turn = async (input: TurnInput): Promise<Error | null> => {
      if (following || behind) callbacks.stopped(halt);
      try {
        await reopened;
        if (cancelled()) return new Error('Run interrupted.');
        if (behind) {
          answered = false;
          await followRun();
        }
      } catch (error) {
        return error as Error;
      }
      steered.length = 0;
      streamedText = '';
      resetSegment = false;
      answered = false;
      compacted = false;
      compactionFailed = null;
      let accumulatedUsage: Record<string, unknown> | null = null;
      const addUsage = (usage: Record<string, unknown> | undefined) => {
        if (!usage || typeof usage !== 'object') return;
        if (!accumulatedUsage) { accumulatedUsage = { ...usage }; return; }
        for (const [key, value] of Object.entries(usage)) {
          if (typeof value === 'number' && Number.isFinite(value)) {
            const prior = accumulatedUsage[key];
            accumulatedUsage[key] = typeof prior === 'number' && Number.isFinite(prior) ? prior + value : value;
          } else if (accumulatedUsage[key] === undefined) {
            accumulatedUsage[key] = value;
          }
        }
      };
      try {
        await settle(input);
        const nowSelectors = current();
        const model = nowSelectors.find(selector => selector.category === 'model')?.current;
        const effort = nowSelectors.find(selector => selector.category === 'thought_level')?.current;
        if (model || effort) metadata({ ...(model ? { effectiveModel: model } : {}), ...(effort ? { effectiveEffort: effort } : {}) });
        // Coincide sends no prompt to an agent that does not take images (`provider_acp.rs:633-637`).
        if (input.images.length && !takesImages) return new Error('This agent does not take images, so nothing was sent.');
        const prompt = await buildPrompt(input.prompt, input.images, input.note);
        // From this check to the prompt nothing waits, so a Stop either came before it or reaches the handler.
        if (cancelled()) return new Error('Run interrupted.');
        // The session, reported as the turn's message goes to it: a turn that ended before then has none, and the next is
        // given what it was to be (`log-derive.ts`, `sessionFor`). And whether a later process could open it. A prompt refused for
        // sign-in before the agent read it (Junie, Devin) is in no session either, so an agent that may is given a moment first.
        const sent = () => {
          clearTimeout(unread);
          if (!taken) return;
          taken = null;
          event({ type: 'acp', session_id: session, ...(canLoad || canResume ? {} : { unresumable: true as const }) });
        };
        const unread = setTimeout(sent, TAKEN_MS);
        taken = sent;
        if (!waits) sent();
        // Kimi, Pi and Mistral Vibe give the same code where the model refused the key, the message in their session by then.
        const unreadRefusal = (error: unknown) => waits && !answered && (error as { code?: unknown }).code === -32000 && !/\b401\b|api.?key/i.test(String((error as Error).message));
        let again = false;
        // Stop is the protocol's cancel, sent when Stop arrives (`prompt-turn.mdx:632-665`); the agent answers
        // the prompt `cancelled`.
        callbacks.stopped(() => {
          sent();
          updateSteerable();
          client.send({ method: 'session/cancel', params: { sessionId: session } });
        });
        inTurn = true;
        round += 1;
        settling = false;
        activePrompt = launchPrompt(prompt);
        updateSteerable();
        try {
          let finalResult: PromptResult = null;
          while (activePrompt) {
            const currentPrompt: ActivePrompt = activePrompt;
            let result: PromptResult;
            try {
              result = await currentPrompt.request;
            } catch (error) {
              if (handover) await handover;
              if (activePrompt !== currentPrompt) continue;
              if (!unreadRefusal(error)) {
                sent();
                throw openCode2 && !answered && (error as { data?: { errorName?: unknown } }).data?.errorName === 'ClientError' ? untaken() : error;
              }
              clearTimeout(unread);
              // Refused while it still read its account: sent once more when it says it has.
              for (const end = Date.now() + ACCOUNT_MS; account === 'none' && !again && !cancelled() && Date.now() < end;) await new Promise(resolve => { setTimeout(resolve, 25); });
              if (cancelled()) return new Error('Run interrupted.');
              if (again || !account || account === 'none') throw error;
              again = true;
              activePrompt = launchPrompt(prompt);
              continue;
            }
            addUsage(result?.usage);
            if (handover) await handover;
            if (activePrompt !== currentPrompt) continue;
            finalResult = result;
            settling = true;
            sent();
            break;
          }
          if (waits && !cancelled()) {
            // The prompt is answered: a Stop from here has nothing to cancel at the agent, but where it went on by itself.
            const answeredAt = updates;
            callbacks.stopped(() => {
              updateSteerable();
              if (updates !== answeredAt) client.send({ method: 'session/cancel', params: { sessionId: session } });
            });
            for (let seen = -1; seen !== updates && !cancelled();) { seen = updates; await new Promise(resolve => { setTimeout(resolve, LATE_MS); }); }
          }
          // The protocol answers a cancelled prompt `cancelled`; MiMo answers it `end_turn` (0.1.18).
          const stopReason = waits && cancelled() && finalResult?.stopReason === 'end_turn' ? 'cancelled' : String(finalResult?.stopReason);
          const notice = stopReason === 'end_turn' ? closingNotice() : null;
          if (notice) return notice;
          // The refusal is recorded as every agent's is, and the message told to no model by a note (`log-derive.ts`, `untold`).
          const refusal = !isAntigravity ? hookRefusal(finalResult, notices)
            : stopReason === 'end_turn' && notices.length ? refusedByHook(session, streamedMessage) : null;
          if (refusal !== null) {
            for (const item of notices) (item as { content?: unknown }).content = { type: 'text', text: '' };
            // Antigravity's names the words it refused, which may be a message sent into the turn; any other's is the turn's own.
            const words = refusal.message;
            const message = words === undefined ? 'prompt' : [{ id: 'prompt', text: input.prompt }, ...steered].findLast(item => item.text.trim() && words.includes(item.text.trim()))?.id;
            event({ type: 'conversation.hook', hook: {
              ...(isAntigravity ? { id: `${session}:${streamedMessage}`, name: 'PreInvocation' } : { id: randomUUID(), name: 'UserPromptSubmit' }), event: 'UserPromptSubmit', status: 'blocked', output: refusal.said, message,
            } });
          }
          if (stopReason === 'end_turn' && refusal === null && config.provider === 'github-copilot-cli' && notices.length) {
            return new Error(notices.splice(0).map(item => String((item as { content?: { text?: unknown } }).content?.text ?? '').replace(COPILOT_ERROR, '')).join('\n'));
          }
          // A refused message ends its turn as done, whatever the agent calls it (Grok: `cancelled`).
          const reason = refusal !== null ? 'end_turn' : stopReason;
          release();
          if (isAntigravity) agy.sync(true);
          if (openCode2 && reason === 'end_turn' && !answered && !compacted && input.prompt.trimStart().startsWith('/') && !cancelled()) {
            const stopped = new Promise<unknown>(resolve => { callbacks.stopped(() => { updateSteerable(); resolve(halt()); }); });
            const followed = followRun();
            reopened = followed.catch(() => {});
            await Promise.race([followed, stopped]).catch(error => { if (!cancelled()) throw error; });
            if (cancelled()) {
              await stopped;
              return new Error('Run interrupted.');
            }
          }
          // A message sent as the turn ends is the turn's where the agent took it.
          if (steers && !cancelled()) await steerSerial;
          const usage = accumulatedUsage ?? finalResult?.usage;
          event({ type: 'acp', session_id: session, result: reason, ...(usage ? { usage } : {}) });
          // A `/compact` its provider refused ends as any other (OpenCode 2.5.1), its failure said in the compaction's own update.
          if (reason === 'end_turn' && !answered && compactionFailed) return new Error(compactionFailed);
          // A command may end in silence (OpenCode's `/compact` sends a context reading alone: `packages/opencode/src/acp/service.ts`).
          if (reason === 'end_turn' && !answered && refusal === null && (!input.prompt.trimStart().startsWith('/') || (openCode2 && !compacted)) && !cancelled()) return unanswered();
          if (reason === 'end_turn') return null;
          return new Error(reason === 'cancelled' ? 'Run interrupted.' : `The agent ended this turn: ${reason}.`);
        } finally {
          clearTimeout(unread);
          taken = null;
          release();
          inTurn = false;
          activePrompt = null;
          updateSteerable();
          callbacks.stopped(null);
        }
      } catch (error) {
        return (error as { code?: unknown }).code === -32000 ? withSignIn(error, init.authMethods) : quiet(error) as Error;
      }
    };

    let sessionReadyAt: string | null = new Date().toISOString();
    for (let next: TurnInput | null = config; next !== null;) {
      metadata({ transport: 'acp', ...(sessionReadyAt ? { sessionReadyAt } : {}) });
      sessionReadyAt = null;
      const failure: Error | null = await Promise.race([turn(next), dead]).catch(error => { throw quiet(error); });
      oc.settleForeground(Boolean(failure) || cancelled());
      agy.settleForeground(Boolean(failure) || cancelled());
      // What a stopped turn still sends is no turn of the agent's own (Junie's "Task was interrupted", 80 ms after).
      if (waits && cancelled()) autonomousCancelledUntil = Date.now() + AUTONOMOUS_CANCEL_QUIET_MS;
      calls.clear();
      openTools.clear();
      const waitingNext = turnEnded(failure);
      betweenTurns = true;
      next = await Promise.race([waitingNext, dead]);
      betweenTurns = false;
      autonomousCancelledUntil = 0;
      if (autonomous) {
        // A user turn arrived while an autonomous turn was active or settling and took over this run; abort the
        // autonomous settle state without emitting a duplicate `turn-end` and proceed cleanly into `turn(next)`.
        const needsCancel = !canSettleAutonomous();
        autonomous = false;
        clearAutonomousSettle();
        updateSteerable();
        callbacks.stopped(null);
        if (needsCancel) halt();
        oc.settleForeground(true);
        agy.settleForeground(true);
        calls.clear();
        openTools.clear();
      }
    }
  } finally {
    clearAutonomousSettle();
    agy.stopPoll();
    oc.stopPoll();
    callbacks.steerable(null);
    callbacks.controls(null);
    if (sessionOpened && sessionId && canClose && !client.closed) {
      await client.request('session/close', { sessionId }, 2_000).catch(() => {});
    }
    client.close();
  }
}
