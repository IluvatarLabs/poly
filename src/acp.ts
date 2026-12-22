// Any other agent, through the Agent Client Protocol, run as editors that host third-party agents
// run them: its own command with its ACP arguments (`config.bin`, `config.args`), in the chat's folder, speaking JSON-RPC
// one message a line on its stdio (the protocol's `docs/protocol/v1/transports.mdx`), as Poly's Codex client does
// (`src/codex.ts`), so with no new dependency. Poly names itself, offers the agent no file system or terminal of its own,
// gives its session only the MCP servers the user switched on for it (Message other chats, computer use: `mcpServers`),
// and never calls `authenticate`: the agent signs in as its own docs say (its terminal sign-in, `AgentInfo.signIn`), and
// one that is not signed in refuses with its own words (H4). One session per process: a new one, or the chat's own loaded where the agent offers
// `session/load`; then one `session/prompt` for each turn. Stop is `session/cancel`. The agent's updates go to the core
// whole, as events of type `acp`; its selectors and its requests for permission go to the user as it sends them.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterInitialize, startOf, type Start } from './agent-server.ts';
import {
  AGY_SAFE_ID,
  AGY_TURN_FAILURE_NOTICE,
  antigravitySubagentInfo,
  antigravitySubagentsFor,
  antigravityTranscriptPath,
  createAgySubagentTracker,
  readAntigravitySubagent,
  readAntigravityTranscript,
  relativeTo,
  type AgySubagentMeta,
} from './acp-antigravity.ts';
import {
  createOcSubagentTracker,
  isOpenCodeSubagentAgent,
  sanitizeChildSessionId,
} from './acp-opencode.ts';
import { killProcessTree } from './platform/index.ts';
import type { AgentCommand, AgentSelector, ApprovalChoice, FileChange, ServerAuth, StepKind, SubagentRecord } from './contract.ts';

export {
  antigravitySubagentInfo,
  antigravitySubagentsFor,
  antigravityTranscriptPath,
  readAntigravitySubagent,
  readAntigravityTranscript,
  type AgySubagentMeta,
};
import { PolyError } from './contract.ts';
import type { SessionRecord } from './session-records.ts';
import { antigravityFull, antigravityMode, levelOf, profileOf } from './permission-modes.ts';
import { harnessAcp, harnessModes, harnessNeeds, offered, ownPlanPicked, type HarnessAcp } from './providers.ts';
import { cursorAnswers, cursorQuestions, type CursorAskQuestionParams } from './questions.ts';
import { isTimeoutError, withTccTimeoutHint } from './tcc-check.ts';
import { POLY_VERSION } from './version.ts';
import type { ApprovalAnswer, ApprovalAsk, EventItem, TaskInfo, TurnInput, WorkerCallbacks, WorkerConfig } from './worker-types.ts';

const CLIENT_INFO = { name: 'poly', title: 'Poly', version: POLY_VERSION };
const NOCA_ACP_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'final-machines', 'noca-acp.ts');
/**
 * How long the agent may take to answer each request of its start (`initialize`, `session/new`, `session/load`): T3 Code's
 * bound for the same requests, "A live child that never answers the handshake would otherwise hold the start open
 * forever" (`packages/provider-acp/src/server/AcpSessionRuntime.ts:87-89`, `:1404-1420`). Zed sets none and waits for the
 * answer or the agent's exit (`crates/agent_servers/src/acp/runtime.rs:132-161`), so an agent that waits on a question it
 * printed would wait as long as the user does; an agent's exit ends the wait here too (`AcpClient`).
 */
const STARTUP_MS = 90_000;
/** Maximum pre-newline stdout frame size (64 MiB) before failing cleanly to avoid OOMing the worker. */
const MAX_FRAME_BYTES = 64 * 1024 * 1024;
/** Grace period after child `exit` to drain pipes before forcing teardown when a descendant holds FDs open. */
const EXIT_DRAIN_MS = 1_500;
/** The selectors kept from the protocol's older fields, named by the field each comes from (H8). */
const MODES = 'modes';
const MODELS = 'models';
const CATEGORIES: string[] = ['mode', 'model', 'thought_level', 'model_config'];
/** The protocol's four kinds of permission option, as the contract names what each grants (`tool-calls.mdx:227-241`). */
const CHOICE_KINDS: Record<string, ApprovalChoice['kind']> = { allow_once: 'once', allow_always: 'always', reject_once: 'deny', reject_always: 'deny' };

interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}
interface Pending { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout | undefined }

interface SelectValue { value: string; name?: string; description?: string | null }
interface ConfigOption {
  id: string; name?: string; category?: string | null; type?: string; currentValue?: unknown;
  options?: (SelectValue | { group?: string; name?: string; options?: SelectValue[] })[];
}
interface ModeState { currentModeId: string; availableModes: { id: string; name?: string; description?: string | null }[] }
interface ModelState { currentModelId: string; availableModels: { modelId: string; name?: string; description?: string | null }[] }
interface SessionCapabilities {
  list?: unknown;
  resume?: unknown;
  fork?: unknown;
  close?: unknown;
  load?: unknown;
  /** `session/delete` (stable): pi-acp, goose, Kimi. */
  delete?: unknown;
  additionalDirectories?: unknown;
  /** The protocol's Preview `session/options` (`docs/rfds/session-options.mdx`), with `configOptions` on a session's start. */
  options?: unknown;
}
interface AuthMethod {
  id?: string; name?: string; description?: string | null;
  /** `terminal`: the client runs the agent's own program with `args` in a terminal (`authentication.mdx`, "Terminal authentication"). */
  type?: string; args?: unknown; env?: unknown;
  /** Zed's `terminal-auth`: the whole command, `{ command, args, label }` (OpenCode, Kilo, pi-acp, Kimi). */
  _meta?: Record<string, unknown> | null;
}
interface Initialized {
  protocolVersion?: unknown;
  agentCapabilities?: {
    loadSession?: boolean;
    promptCapabilities?: { image?: boolean; embeddedContext?: boolean };
    sessionCapabilities?: SessionCapabilities | null;
    session_capabilities?: SessionCapabilities | null;
    /** `logout`: the agent offers the protocol's `logout` (`docs/rfds/logout-method.mdx`). */
    auth?: { logout?: unknown } | null;
  };
  authMethods?: AuthMethod[];
  /** The agent's own name and version (`initialization.mdx`, `agentInfo`), which `src/agent-server.ts` reads. */
  agentInfo?: { name?: unknown; version?: unknown } | null;
  /**
   * The agent's own additions: `steering` (`{ supported }`, pi-acp and OpenCode 2.x), Grok's `agentVersion` and `availableCommands`
   * (its commands before any session, its `initialize` answer of 2026-12-09).
   */
  _meta?: Record<string, unknown> | null;
}
interface Opened { sessionId?: string; configOptions?: ConfigOption[]; modes?: ModeState | null; models?: ModelState | null }

/** Merges camelCase and snake_case `sessionCapabilities` reported by ACP agents during `initialize`. */
function sessionCaps(init: Initialized | null | undefined): SessionCapabilities {
  const caps = init?.agentCapabilities;
  return { ...(caps?.session_capabilities ?? {}), ...(caps?.sessionCapabilities ?? {}) };
}

/** `/compact`, which OpenCode and Kilo run from `session/prompt` though their `available_commands_update` omits it (`HarnessAcp.compact`). */
const COMPACT: AgentCommand = { name: 'compact', description: 'Compact conversation history', hint: '', aliases: [] };

/** An agent's commands as the protocol names them (`AvailableCommand`, `{ name, description, input?: { hint } }`). */
function commandsOf(list: unknown): AgentCommand[] {
  return (Array.isArray(list) ? list as { name?: unknown; description?: unknown; input?: { hint?: unknown } | null }[] : [])
    .filter(command => typeof command?.name === 'string' && command.name)
    .map(command => ({
      name: String(command.name), description: typeof command.description === 'string' ? command.description : '',
      hint: typeof command.input?.hint === 'string' ? command.input.hint : '', aliases: [],
    }));
}

/**
 * What an agent's `initialize` says of it, kept for its row in Settings, the `/` menu and History before any of its
 * sessions runs (`AgentInfo`, `agent-options.json`): its version, the session methods and prompt content it takes, its own
 * way to sign in, whether it offers `logout`, whether it takes a message into a running turn (`_session/steering`), and
 * Grok's commands before any session.
 */
export interface AcpFacts {
  version: string | null;
  session: { fork: boolean; delete: boolean; list: boolean; resume: boolean; load: boolean; close: boolean };
  prompt: { image: boolean; embeddedContext: boolean };
  /** `command` absent: the agent's own program with its arguments, then `args` (a `terminal` method). */
  signIn: { command?: string; args: string[]; env: Record<string, string>; label: string } | null;
  logout: boolean;
  steering: boolean;
  commands: AgentCommand[] | null;
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);
const words = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
const envOf = (value: unknown): Record<string, string> => Object.fromEntries(Object.entries(value && typeof value === 'object' && !Array.isArray(value) ? value : {})
  .filter((entry): entry is [string, string] => typeof entry[1] === 'string'));

/** The facts of an `initialize` answer (`AcpFacts`). */
export function factsOf(init: Initialized): AcpFacts {
  const caps = sessionCaps(init);
  const methods = Array.isArray(init.authMethods) ? init.authMethods : [];
  // The command Zed's `terminal-auth` names first, whole; else a `terminal` method's arguments after the agent's own program.
  const own = methods.map(method => ({ method, auth: method?._meta?.['terminal-auth'] as { command?: unknown; args?: unknown; env?: unknown; label?: unknown } | undefined }))
    .find(item => text(item.auth?.command));
  const terminal = methods.find(method => method?.type === 'terminal' && Array.isArray(method?.args));
  const signIn = own ? { command: text(own.auth!.command)!, args: words(own.auth!.args), env: envOf(own.auth!.env), label: text(own.auth!.label) ?? text(own.method.name) ?? 'Sign in' }
    : terminal ? { args: words(terminal.args), env: envOf(terminal.env), label: text(terminal.name) ?? 'Sign in' } : null;
  const meta = init._meta ?? {};
  return {
    version: text(init.agentInfo?.version) ?? text(meta.agentVersion),
    session: { fork: Boolean(caps.fork), delete: Boolean(caps.delete), list: Boolean(caps.list), resume: Boolean(caps.resume), load: init.agentCapabilities?.loadSession === true, close: Boolean(caps.close) },
    prompt: { image: init.agentCapabilities?.promptCapabilities?.image === true, embeddedContext: init.agentCapabilities?.promptCapabilities?.embeddedContext === true },
    signIn,
    logout: Boolean(init.agentCapabilities?.auth?.logout),
    steering: (meta.steering as { supported?: unknown } | undefined)?.supported === true,
    commands: Array.isArray(meta.availableCommands) ? commandsOf(meta.availableCommands) : null,
  };
}

/** Who hears each agent's `initialize` facts in this process: the engine keeps them, a worker or a reader passes them on. */
const factListeners = new Set<(agent: string, facts: AcpFacts) => void>();
export function onAcpFacts(listener: (agent: string, facts: AcpFacts) => void): () => void {
  factListeners.add(listener);
  return () => { factListeners.delete(listener); };
}
function heard(agent: string, init: Initialized): void {
  if (init?.protocolVersion !== 1) return;
  const facts = factsOf(init);
  for (const listener of factListeners) {
    try { listener(agent, facts); } catch (error) { console.error(`Poly could not keep what ${agent} said of itself:`, (error as Error).message); }
  }
}
/** Human-readable detail carried in a JSON-RPC error's `data` field, including Google Cloud Code Assist error JSON. */
function rpcErrorDetail(data: unknown): string {
  const raw = typeof data === 'string' ? data
    : data && typeof data === 'object' ? String((data as { details?: unknown; message?: unknown }).details ?? (data as { message?: unknown }).message ?? '') : '';
  const text = raw.trim();
  if (!text) return '';
  const cloud = /^Cloud Code Assist API error \(\d{3}\):\s*/.exec(text);
  if (cloud) {
    try {
      const parsed = JSON.parse(text.slice(cloud[0].length)) as { error?: { message?: unknown } };
      if (typeof parsed?.error?.message === 'string' && parsed.error.message.trim()) return parsed.error.message.trim();
    } catch { /* Fall through to raw detail. */ }
  }
  return text;
}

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
  timeoutMs?: number;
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

const SUBAGENT_PROMPT_TIMEOUT_MS = 10 * 60_000;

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
    const timeoutMs = options.timeoutMs ?? SUBAGENT_PROMPT_TIMEOUT_MS;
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
      const req = client.request('session/prompt', { sessionId: subId, prompt: blocks }, timeoutMs);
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
 * What Poly sends in `initialize`, and as whom (`initialization.mdx`). It can run an agent's own sign-in in a terminal tab
 * (`AgentInfo.signIn`): the protocol's `auth.terminal` (`authentication.mdx`, "Terminal authentication"), and Zed's
 * `_meta["terminal-auth"]`, for which OpenCode, Kilo and pi-acp name their login command (OpenCode 1.19.6
 * `acp/service.ts:102-110`; pi-acp `src/acp/agent.ts:300-302`). `_meta["opencode/child-session-updates"]` is the opt-in
 * OpenCode 2.5.1's ACP server checks before it emits child-session lifecycle and streaming updates on
 * `opencode/session/child_update` notifications instead of `session/update` (verified in OpenCode 2.5.1).
 */
const ACP_INIT_PARAMS = {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, auth: { terminal: true }, _meta: { 'terminal-auth': true, 'opencode/child-session-updates': true } },
  clientInfo: CLIENT_INFO,
};

/**
 * An environment with the agent's own variables added (`HarnessAcp.fullEnv`). An inline JSON configuration the user's
 * environment holds already (`OPENCODE_CONFIG_CONTENT`) keeps its own keys, the added ones over them; one that is not a JSON
 * object is refused, as the CLI would refuse it.
 */
function withOwn(env: NodeJS.ProcessEnv, own: Record<string, string>): NodeJS.ProcessEnv {
  const next = { ...env };
  for (const [name, value] of Object.entries(own)) {
    const theirs = env[name];
    if (!theirs || !name.endsWith('_CONFIG_CONTENT')) { next[name] = value; continue; }
    let parsed: unknown;
    try { parsed = JSON.parse(theirs); } catch { parsed = null; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${name} in your environment is not a JSON object, so Full access cannot be added to it.`);
    next[name] = JSON.stringify({ ...parsed, ...JSON.parse(value) });
  }
  return next;
}

/** The agent's process over stdio: JSON-RPC 2.0, one message a line, nothing else on stdout (`transports.mdx:14-24`). */
class AcpClient extends EventEmitter {
  child!: ChildProcessWithoutNullStreams;
  pending = new Map<number, Pending>();
  counter = 0;
  closed = false;
  /** What the agent wrote that is not a protocol message, as it came: its error stream and its output's other lines. */
  heard = '';
  /** Output not yet ended by a line feed: a question the agent waits on has none (`words`). */
  buffered = '';
  /** The agent's command and the folder it starts in. */
  private readonly command: { bin: string; args: string[]; cwd: string };
  /** How this process started: its environment, and the local server password Poly gave it (`src/agent-server.ts`). */
  private start: Start;
  /** The process's own report of itself at `initialize`, as OpenCode or Kilo (`afterInitialize`); null for any other. */
  server: ServerAuth | null = null;
  /** The process being replaced at `initialize`, whose output and end are no longer heard while it is ended (`endTree`). */
  private retiring: ChildProcessWithoutNullStreams | null = null;
  /** Clears any active post-`exit` drain timer for the current child. */
  private clearDrain: (() => void) | null = null;

  /** The agent's id, whose `initialize` facts are told (`heard`). */
  private readonly agent: string;
  /** Variables of the agent's own its process starts with besides (`HarnessAcp.fullEnv`, `withOwn`), on each start. */
  private readonly own: Record<string, string>;

  constructor(agent: string, bin: string, args: string[], cwd: string, own: Record<string, string> = {}) {
    super();
    this.agent = agent;
    this.command = { bin, args, cwd };
    this.own = own;
    this.start = startOf(agent, bin, args);
    this.spawn();
  }

  /** Starts the process as `start` says, ending one it replaces; only the current one's output and end are heard. */
  private spawn(): void {
    this.clearDrain?.();
    this.clearDrain = null;
    const before = this.child as ChildProcessWithoutNullStreams | undefined;
    if (before) this.stop(before);
    this.heard = '';
    this.buffered = '';
    const { bin, args, cwd } = this.command;
    const launchBin = this.agent === 'noca-agent' ? process.execPath : bin;
    const launchArgs = this.agent === 'noca-agent' ? [NOCA_ACP_SCRIPT, '--bin', bin, ...args] : args;
    const child = spawn(launchBin, launchArgs, { cwd, stdio: ['pipe', 'pipe', 'pipe'], shell: false, env: withOwn(this.start.env, this.own) });
    this.child = child;
    const current = () => this.child === child && this.retiring !== child;
    // The last 16 KB, as Zed keeps an agent's stderr to show when its start fails (`crates/agent_servers/src/acp/transport.rs:120-136`).
    const hear = (text: string) => { this.heard = (this.heard + text).slice(-16_000); };
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => { if (current()) hear(chunk); });
    let exitDrain: NodeJS.Timeout | null = null;
    const clearExitDrain = () => {
      if (exitDrain) { clearTimeout(exitDrain); exitDrain = null; }
    };
    this.clearDrain = clearExitDrain;
    const end = (error: Error) => {
      clearExitDrain();
      if (this.closed || !current()) return;
      this.closed = true;
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      this.pending.clear();
      this.emit('closed', error);
    };
    const receive = (line: string) => {
      if (this.closed || !current() || !line.trim()) return;
      let message: RpcMessage;
      try {
        message = JSON.parse(line);
      } catch {
        // Not a protocol message, which ends the connection, as Coincide's does (`provider_transport.rs:302-303`): it is
        // the agent's own words, shown as they are, with what the agent wrote before them.
        hear(`${line}\n`);
        this.close();
        end(new Error(`${this.words()}\nThe agent wrote this where an ACP message was due.`));
        return;
      }
      if (message.method === undefined) {
        const waiting = this.pending.get(Number(message.id));
        if (!waiting) return;
        clearTimeout(waiting.timer);
        this.pending.delete(Number(message.id));
        if (message.error) {
          const base = message.error.message || 'The agent refused the request.';
          const detail = rpcErrorDetail(message.error.data);
          const full = detail && !base.includes(detail) ? `${base}: ${detail}` : base;
          waiting.reject(Object.assign(new Error(full), { code: message.error.code, data: message.error.data }));
        } else waiting.resolve(message.result);
      } else {
        this.emit(message.id === undefined ? 'notification' : 'request', message);
      }
    };
    // Only LF ends a frame, as in Poly's Codex client: U+2028 and U+2029 are valid inside JSON strings.
    let bufferedBytes = 0;
    const failOversized = () => {
      this.buffered = '';
      bufferedBytes = 0;
      const error = new Error(`The agent sent an oversized stdout frame exceeding ${MAX_FRAME_BYTES / (1024 * 1024)} MiB without a newline.`);
      this.stop(child);
      end(error);
      child.stdout.destroy();
      child.stderr.destroy();
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (!current() || this.closed) return;
      const nlInChunk = chunk.indexOf('\n');
      if (nlInChunk === -1) {
        bufferedBytes += Buffer.byteLength(chunk, 'utf8');
        if (bufferedBytes > MAX_FRAME_BYTES) {
          failOversized();
          return;
        }
        this.buffered += chunk;
        return;
      }
      if (bufferedBytes + Buffer.byteLength(chunk.slice(0, nlInChunk), 'utf8') > MAX_FRAME_BYTES) {
        failOversized();
        return;
      }
      const buf = this.buffered + chunk;
      this.buffered = '';
      let start = 0;
      let newline: number;
      while (!this.closed && current() && (newline = buf.indexOf('\n', start)) !== -1) {
        const line = buf.slice(start, newline);
        start = newline + 1;
        if (line.length * 3 > MAX_FRAME_BYTES && Buffer.byteLength(line, 'utf8') > MAX_FRAME_BYTES) {
          failOversized();
          return;
        }
        receive(line);
      }
      if (!this.closed && current()) {
        this.buffered = start < buf.length ? buf.slice(start) : '';
        bufferedBytes = this.buffered ? Buffer.byteLength(this.buffered, 'utf8') : 0;
        if (bufferedBytes > MAX_FRAME_BYTES) failOversized();
      }
    });
    child.stdout.on('end', () => {
      if (!current()) return;
      const rest = this.buffered;
      this.buffered = '';
      bufferedBytes = 0;
      if (rest && !this.closed) receive(rest);
    });
    const exitError = (code: number | null, signal: NodeJS.Signals | null) =>
      Object.assign(new Error(this.words() || `The agent's process ended (${code ?? signal}).`), this.words() ? {} : { silent: true });
    child.on('error', end);
    child.on('exit', (code, signal) => {
      if (this.closed || !current() || exitDrain) return;
      exitDrain = setTimeout(() => {
        exitDrain = null;
        if (this.closed || !current()) return;
        end(exitError(code, signal));
        child.stdout.destroy();
        child.stderr.destroy();
      }, EXIT_DRAIN_MS);
      exitDrain.unref?.();
    });
    // An end with no words of the agent's is marked `silent`, which `runAcp` names for what it is where nothing was answered.
    child.on('close', (code, signal) => {
      clearExitDrain();
      end(exitError(code, signal));
    });
    child.stdin.on('error', () => {});
  }

  /**
   * The agent's `initialize`. Where what the process says of itself there wants its local server's password otherwise
   * than it started with (`src/agent-server.ts`), it ends and the agent starts once more with what it wants, before any
   * session request, and is asked again: its answer is the one returned. An `initialize` that fails is not tried again.
   */
  async initialize(timeout: number): Promise<Initialized> {
    const init = await this.request<Initialized>('initialize', ACP_INIT_PARAMS, timeout).catch((error: unknown) => { throw this.unmet(error); });
    const { report, again } = afterInitialize(init?.agentInfo, this.start);
    this.server = report;
    if (!again) {
      heard(this.agent, init);
      return init;
    }
    this.start = again;
    await this.endTree(this.child);
    this.spawn();
    const second = await this.request<Initialized>('initialize', ACP_INIT_PARAMS, timeout);
    this.server = afterInitialize(second?.agentInfo, again).report;
    heard(this.agent, second);
    return second;
  }

  /**
   * An `initialize` whose process ended silently with no words of the agent's (`silent: true`): what its own package says
   * it needs (`harnessNeeds`), added in plain words, for an agent that ends so where that is unmet (DeepSeek Harness on a
   * Node.js older than 24.9 ends at once, saying nothing). Spawn failures (`ENOENT`/`EACCES`) and any other error stay as is.
   */
  private unmet(error: unknown): unknown {
    const needs = harnessNeeds(this.agent);
    if (!needs || this.words() || !(error instanceof Error) || !(error as { silent?: unknown }).silent) return error;
    return Object.assign(new Error(`${error.message} ${needs}`), { code: (error as { code?: unknown }).code, silent: true });
  }

  /** The agent's own words: what it wrote that is not a protocol message, and output it left without a line feed. */
  words(): string {
    const open = this.buffered.trimStart().startsWith('{') ? '' : this.buffered;
    return `${this.heard}${open}`.trim();
  }

  send(message: Record<string, unknown>): void {
    if (!this.closed) this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  /** A request; `timeout` null waits as long as the agent works, as a turn does. */
  request<T = unknown>(method: string, params: unknown, timeout: number | null = 20_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error('The agent\'s process has ended.'));
    const id = ++this.counter;
    return new Promise<T>((resolve, reject) => {
      const timer = timeout === null ? undefined : setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error(`The agent did not answer ${method} in ${Math.round(timeout / 1000)} s.`), { timedOut: true }));
      }, timeout);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      this.send({ id, method, params });
    });
  }

  close(): void {
    if (this.closed) return;
    this.stop(this.child);
  }

  /** Ends the process at once with every process under it, as at a restart (`endTree`), for a short read Poly started. */
  async end(): Promise<void> {
    this.clearDrain?.();
    this.clearDrain = null;
    if (!this.closed) {
      this.closed = true;
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error('The agent\'s process has ended.'));
      }
      this.pending.clear();
    }
    await this.endTree(this.child);
  }

  /**
   * Ends the process being replaced at `initialize` at once, with every process under it. Behind a wrapper that does not
   * `exec` (a script, npm's launcher) the CLI is a grandchild, which a signal to the direct child alone leaves running, its
   * local server answering with no password until it sees its input close (`src/agent-server.ts`); the processes under it
   * are listed before any is signalled, since one whose parent has ended is no longer found under it.
   */
  private async endTree(child: ChildProcessWithoutNullStreams): Promise<void> {
    this.retiring = child;
    await killProcessTree(child.pid);
  }

  /** Ends a process: its input closed, then SIGTERM, then SIGKILL after 1.5 s where it is still running. */
  private stop(child: ChildProcessWithoutNullStreams): void {
    child.stdin.end();
    child.kill('SIGTERM');
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* Already exited. */ }
      }
    }, 1500).unref();
  }
}

export interface AcpListedSession {
  id: string;
  title: string;
  folder: string;
  updatedAt: string;
}

function acpStepKind(kind: unknown): StepKind {
  switch (kind) {
    case 'execute': return 'command';
    case 'edit':
    case 'delete':
    case 'move': return 'file-change';
    case 'search': return 'search';
    default: return 'tool';
  }
}

function acpTextFromContent(content: unknown): string | null {
  if (typeof content === 'string') return content || null;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const item of content as Record<string, unknown>[]) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'content' && item.content && typeof item.content === 'object') {
      const inner = item.content as { type?: unknown; text?: unknown };
      if (inner.type === 'text' && typeof inner.text === 'string' && inner.text) parts.push(inner.text);
    } else if (item.type === 'text' && typeof item.text === 'string' && item.text) {
      parts.push(item.text);
    }
  }
  return parts.length ? parts.join('\n') : null;
}

function acpFilesFromUpdate(update: Record<string, unknown>, cwd: string): FileChange[] {
  const files: FileChange[] = [];
  const seen = new Set<string>();
  const add = (raw: unknown, kind: FileChange['kind']) => {
    if (typeof raw !== 'string' || !raw) return;
    const rel = relativeTo(cwd, raw);
    if (seen.has(rel)) return;
    seen.add(rel);
    files.push({ path: rel, kind });
  };
  if (Array.isArray(update.content)) {
    for (const item of update.content as Record<string, unknown>[]) {
      if (item?.type === 'diff') add(item.path, item.oldText === null || item.oldText === undefined ? 'add' : 'update');
    }
  }
  if (Array.isArray(update.locations)) {
    const kind: FileChange['kind'] = update.kind === 'delete' ? 'delete' : 'update';
    for (const loc of update.locations as { path?: unknown }[]) add(loc?.path, kind);
  }
  return files;
}

function rejectClientRequests(client: AcpClient): void {
  client.on('request', (message: RpcMessage) => {
    client.send({ id: message.id as number | string, error: { code: -32601, message: 'Method not found' } });
  });
}

/**
 * Lists sessions from an ACP agent that advertises `sessionCapabilities.list` alongside `loadSession` or
 * `sessionCapabilities.resume`. Returns `{ supported: false, sessions: [] }` silently for ACP agents without session
 * listing so History never blocks or shows errors for non-listing harnesses.
 */
export async function listAcpSessions(agent: string, bin: string, args: string[]): Promise<{ supported: boolean; sessions: AcpListedSession[]; initFailed?: boolean }> {
  const client = new AcpClient(agent, bin, args, os.homedir());
  rejectClientRequests(client);
  try {
    let init: Initialized;
    try {
      init = await client.initialize(10_000);
    } catch {
      return { supported: false, sessions: [], initFailed: true };
    }
    if (init?.protocolVersion !== 1) return { supported: false, sessions: [] };
    const caps = sessionCaps(init);
    const canList = Boolean(caps.list);
    const canOpen = init.agentCapabilities?.loadSession === true || Boolean(caps.resume);
    if (!canList || !canOpen) return { supported: false, sessions: [] };

    const sessions: AcpListedSession[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      let result: { sessions?: unknown[]; nextCursor?: unknown } | null;
      try {
        result = await client.request<{ sessions?: unknown[]; nextCursor?: unknown } | null>(
          'session/list', cursor ? { cursor } : {}, 15_000,
        );
      } catch (error) {
        if ((error as { code?: unknown }).code === -32601) return { supported: false, sessions: [] };
        throw error;
      }
      for (const raw of Array.isArray(result?.sessions) ? result.sessions : []) {
        const entry = raw as { sessionId?: unknown; cwd?: unknown; title?: unknown; updatedAt?: unknown } | null;
        if (typeof entry?.sessionId !== 'string' || !entry.sessionId) continue;
        if (typeof entry.cwd !== 'string' || !path.isAbsolute(entry.cwd)) continue;
        const parsedTime = typeof entry.updatedAt === 'string' && entry.updatedAt.trim() ? Date.parse(entry.updatedAt) : NaN;
        sessions.push({
          id: entry.sessionId,
          title: typeof entry.title === 'string' ? entry.title.trim() : '',
          folder: entry.cwd,
          updatedAt: Number.isFinite(parsedTime) ? new Date(parsedTime).toISOString() : '',
        });
      }
      const next = typeof result?.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined;
      if (!next || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }
    return { supported: true, sessions };
  } finally {
    client.close();
  }
}

/**
 * An agent's settings read without a chat's session (`src/acp-settings.ts`), in its own process started in `cwd` and
 * ended with everything under it once read: its `initialize`; where it advertises the protocol's Preview `session/options`
 * (`sessionCapabilities.options`), that, which "MUST NOT create or resume a session" nor add an entry to `session/list`
 * (`docs/rfds/session-options.mdx`); else, only with `probe`, for an agent shown to list no session it opened and left
 * unused, a `session/new`. Only the user can request deletion.
 * `none` where its `initialize` offers none of these; null where it speaks no protocol 1; an agent's refusal is
 * thrown in its own words.
 */
export async function readAcpSettings(agent: string, bin: string, args: string[], cwd: string, { probe = false }: { probe?: boolean } = {}):
  Promise<{ from: 'options' | 'probe'; selectors: AgentSelector[] } | { from: 'none' } | null> {
  const client = new AcpClient(agent, bin, args, cwd);
  rejectClientRequests(client);
  const read = (answer: Opened | null): AgentSelector[] => selectorsOf(
    Array.isArray(answer?.configOptions) ? answer.configOptions : [],
    answer?.modes && Array.isArray(answer.modes.availableModes) ? answer.modes : null,
    answer?.models && Array.isArray(answer.models.availableModels) ? answer.models : null,
  );
  try {
    const init = await client.initialize(15_000);
    if (init?.protocolVersion !== 1) return null;
    if (sessionCaps(init).options) return { from: 'options', selectors: read(await client.request<Opened | null>('session/options', { cwd }, 30_000)) };
    if (!probe) return { from: 'none' };
    return { from: 'probe', selectors: read(await client.request<Opened | null>('session/new', { cwd, mcpServers: [] }, 30_000)) };
  } finally {
    await client.end();
  }
}

/**
 * Reads an ACP session's conversation history by replaying `session/load` (its messages, tool calls and thoughts), or
 * verifies the session via `session/resume` when the agent offers resume without replay (such as DeepSeek Harness `dsh`).
 */
export async function readAcpSession(
  agent: string, bin: string, args: string[], sessionId: string, cwd: string,
): Promise<{ title: string | null; messages: { role: 'user' | 'assistant'; text: string; at: string | null }[]; records: SessionRecord[] }> {
  const launchCwd = fsSync.existsSync(cwd) ? cwd : os.homedir();
  const client = new AcpClient(agent, bin, args, launchCwd);
  rejectClientRequests(client);
  let title: string | null = null;
  const records: SessionRecord[] = [];
  const stepsById = new Map<string, Extract<SessionRecord, { type: 'step' }>>();
  let pendingRole: 'user' | 'assistant' | 'thought' | null = null;
  let pendingText = '';
  // A thought is kept as a live turn writes it (`src/turn.ts`, `acp`): a reasoning step with its whole text, in no brief.
  const flush = () => {
    if (pendingRole === 'thought' && pendingText.trim()) {
      records.push({ type: 'step', kind: 'reasoning', title: 'thinking', input: null, output: pendingText, status: 'ok', exitCode: null, files: [] });
    } else if (pendingRole && pendingRole !== 'thought' && pendingText.trim()) records.push({ type: 'message', role: pendingRole, text: pendingText, at: null });
    pendingRole = null;
    pendingText = '';
  };
  client.on('notification', (message: RpcMessage) => {
    if (message.method !== 'session/update' || !message.params || message.params.sessionId !== sessionId) return;
    const update = message.params.update as Record<string, unknown> | undefined;
    if (!update || typeof update !== 'object') return;
    if (update.sessionUpdate === 'session_info_update' && typeof update.title === 'string' && update.title.trim()) {
      title = update.title.trim();
      return;
    }
    if (update.sessionUpdate === 'user_message_chunk' || update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk') {
      const role = update.sessionUpdate === 'user_message_chunk' ? 'user' : update.sessionUpdate === 'agent_thought_chunk' ? 'thought' : 'assistant';
      const content = update.content as { type?: unknown; text?: unknown } | undefined;
      if (content?.type !== 'text' || typeof content.text !== 'string') return;
      if (pendingRole !== role) { flush(); pendingRole = role; }
      pendingText += content.text;
      return;
    }
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      flush();
      const id = typeof update.toolCallId === 'string' && update.toolCallId ? update.toolCallId : '';
      const existing = id ? stepsById.get(id) : undefined;
      const status: 'ok' | 'failed' = update.status === 'failed' ? 'failed' : 'ok';
      const output = acpTextFromContent(update.content) ?? (typeof update.rawOutput === 'string' ? update.rawOutput : null);
      const files = acpFilesFromUpdate(update, cwd);
      if (existing) {
        if (typeof update.title === 'string' && update.title) existing.title = update.title;
        if (update.kind !== undefined) existing.kind = acpStepKind(update.kind);
        if (update.rawInput !== undefined) existing.input = update.rawInput;
        if (output !== null) existing.output = output;
        if (update.status === 'failed' || update.status === 'completed') existing.status = status;
        if (files.length) existing.files = files;
        return;
      }
      const step: Extract<SessionRecord, { type: 'step' }> = {
        type: 'step',
        ...(id ? { id } : {}),
        kind: acpStepKind(update.kind),
        title: typeof update.title === 'string' && update.title ? update.title : String(update.name ?? 'tool'),
        input: update.rawInput ?? null,
        output,
        status,
        exitCode: null,
        files,
      };
      if (id) stepsById.set(id, step);
      records.push(step);
    }
  });
  try {
    const init = await client.initialize(15_000);
    if (init?.protocolVersion !== 1) throw new PolyError('unavailable', `The agent speaks ACP version ${String(init?.protocolVersion)}, and Poly speaks version 1.`);
    const caps = sessionCaps(init);
    const canLoad = init.agentCapabilities?.loadSession === true;
    const canResume = Boolean(caps.resume);
    if (!canLoad && !canResume) throw new PolyError('invalid', 'This agent cannot load or resume its earlier sessions.');
    await client.request<Opened | null>(canLoad ? 'session/load' : 'session/resume', { sessionId, cwd, mcpServers: [] }, 30_000);
    flush();
    const messages = records.flatMap(record => (record.type === 'message' ? [{ role: record.role, text: record.text, at: record.at }] : []));
    return { title, messages, records };
  } finally {
    client.close();
  }
}

/**
 * Deletes an ACP session by the agent's own `session/delete` (stable; pi-acp, goose, Kimi), at the user's act alone
 * (History's Delete, a chat deleted with its sessions); refused in words where the agent does not offer it.
 */
export async function deleteAcpSession(agent: string, bin: string, args: string[], sessionId: string): Promise<void> {
  const client = new AcpClient(agent, bin, args, os.homedir());
  rejectClientRequests(client);
  try {
    const init = await client.initialize(15_000);
    if (init?.protocolVersion !== 1) throw new PolyError('unavailable', `The agent speaks ACP version ${String(init?.protocolVersion)}, and Poly speaks version 1.`);
    if (!sessionCaps(init).delete) throw new PolyError('invalid', 'This agent cannot delete its sessions: it does not offer session/delete.');
    await client.request('session/delete', { sessionId }, 30_000);
  } finally {
    await client.end();
  }
}

/**
 * Forks an ACP session natively via `session/fork` when the agent advertises `sessionCapabilities.fork`. Returns
 * `{ supported: false }` when the agent does not advertise fork so the caller can fall back cleanly to a switch note.
 */
export async function forkAcpSession(
  agent: string, bin: string, args: string[], sessionId: string, cwd: string,
): Promise<{ supported: true; sessionId: string } | { supported: false }> {
  let launchCwd = os.homedir();
  try {
    if (fsSync.statSync(cwd).isDirectory()) launchCwd = cwd;
  } catch { /* Fall back to home directory when cwd is missing or not a directory. */ }
  const client = new AcpClient(agent, bin, args, launchCwd);
  rejectClientRequests(client);
  try {
    const init = await client.initialize(15_000);
    if (init?.protocolVersion !== 1) return { supported: false };
    const caps = sessionCaps(init);
    if (!caps.fork) return { supported: false };
    let forked: Opened | null;
    try {
      forked = await client.request<Opened | null>('session/fork', { sessionId, cwd, mcpServers: [] }, 30_000);
    } catch (error) {
      if ((error as { code?: unknown }).code === -32601) return { supported: false };
      throw error;
    }
    if (typeof forked?.sessionId !== 'string' || !forked.sessionId) throw new Error('The agent forked no session: it sent no session id.');
    return { supported: true, sessionId: forked.sessionId };
  } finally {
    client.close();
  }
}

/**
 * The selectors as the protocol says to read them: the session's config options where it sends any, its older `modes`
 * and `models` then left alone ("If the agent sends configOptions, clients SHOULD use them and ignore modes",
 * `session-config-options.mdx:8-13`, `:460-471`): Pi sends its thinking levels both ways, which read twice drew one
 * control twice. An agent that sends no config options, as Hermes, is read by `modes` and `models` (H8). Only `select`
 * options: Poly advertises no other kind, and one of a kind not known is left out (`:251`). A group of values is read as
 * its values.
 */
function selectorsOf(config: ConfigOption[], modes: ModeState | null, models: ModelState | null): AgentSelector[] {
  const list = config.filter(option => option?.type === 'select' && typeof option.id === 'string').map((option): AgentSelector => ({
    id: option.id,
    name: String(option.name ?? option.id),
    category: CATEGORIES.includes(String(option.category)) ? option.category as AgentSelector['category'] : 'other',
    current: String(option.currentValue ?? ''),
    options: (option.options ?? [])
      .flatMap(entry => ('options' in entry && Array.isArray(entry.options) ? entry.options : [entry as SelectValue]))
      .map(value => ({ value: String(value.value), name: String(value.name ?? value.value), description: value.description ?? null })),
  }));
  if (config.length) return list;
  if (modes) {
    list.push({
      id: MODES, name: 'Mode', category: 'mode', current: String(modes.currentModeId),
      options: modes.availableModes.map(mode => ({ value: String(mode.id), name: String(mode.name ?? mode.id), description: mode.description ?? null })),
    });
  }
  if (models) {
    list.push({
      id: MODELS, name: 'Model', category: 'model', current: String(models.currentModelId),
      options: models.availableModels.map(model => ({ value: String(model.modelId), name: String(model.name ?? model.modelId), description: model.description ?? null })),
    });
  }
  return list;
}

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
  const client = new AcpClient(config.provider, config.bin, launchArgs, config.workspace, fullLaunch ? own.fullEnv : {});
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
  type PromptResult = { stopReason?: string; usage?: Record<string, unknown> } | null;
  interface ActivePrompt { request: Promise<PromptResult>; settled: Promise<void> }
  let inTurn = false;
  let betweenTurns = false;
  let autonomous = false;
  let autonomousSettleTimer: NodeJS.Timeout | null = null;
  let autonomousCancelledUntil = 0;
  let activePrompt: ActivePrompt | null = null;
  let handover: Promise<void> | null = null;
  let pendingPermissions = 0;
  let steerSerial: Promise<void> = Promise.resolve();
  /** Parent-session tool calls currently pending or in progress, keyed by toolCallId -> last update timestamp (pauses autonomous turn settle). */
  const openTools = new Map<string, number>();
  /** Active pending permission request count per child session ID (drives live `'waiting'` state). */
  const waitingSubIds = new Map<string, number>();
  const subWaiting = (id: string): boolean => (waitingSubIds.get(id) ?? 0) > 0;
  /** Set once `initialize` answers, used by `readOcSubagent` to know whether `session/load` or `session/resume` is offered. */
  let sessionCanLoadOrResume = false;
  // Text chunks streamed in the current segment of the turn, so Antigravity fatal notice lines are detected on `end_turn`.
  let streamedText = '';
  let resetSegment = false;
  // Whether the agent has shown anything for this turn (text, thinking, a tool call or a plan). A turn it ends, or a process
  // that ends, with nothing of it shown and no words is said plainly (`unanswered`) rather than leaving the chat blank.
  let answered = false;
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
    send: msg => client.send(msg),
    request: (method, params, timeoutMs) => client.request(method, params, timeoutMs),
    event,
    tasks: callbacks.tasks,
  });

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
    subWaiting,
    scheduleAutonomousSettle: () => scheduleAutonomousSettle(),
    send: msg => client.send(msg),
    event,
    tasks: callbacks.tasks,
    acpStepKind,
    acpTextFromContent,
    acpFilesFromUpdate,
    readAcpSession,
  });

  const isSuppressedMetaTool = (id: string): boolean => todoCalls.has(id) || agySteps.has(id) || oc.hasTaskCall(id);
  const hasActiveOpenTools = (now = Date.now()): boolean => {
    if (openTools.size === 0) return false;
    let allMeta = true;
    let newest = 0;
    for (const [id, at] of openTools) {
      if (!isSuppressedMetaTool(id)) allMeta = false;
      if (at > newest) newest = at;
    }
    return now - newest < (allMeta ? AUTONOMOUS_META_STALE_MS : AUTONOMOUS_STALE_MS);
  };
  let steerInFlight = 0;
  const clearAutonomousSettle = () => {
    if (autonomousSettleTimer) { clearTimeout(autonomousSettleTimer); autonomousSettleTimer = null; }
  };
  const canSettleAutonomous = (now = Date.now()): boolean =>
    autonomous && steerInFlight === 0 && pendingPermissions === 0 && waitingSubIds.size === 0
    && !hasActiveOpenTools(now) && !oc.hasRunningSubagents(now);
  const nextAutonomousSettleDelay = (now = Date.now()): number | null => {
    if (!autonomous || steerInFlight > 0 || pendingPermissions > 0 || waitingSubIds.size > 0) return null;
    let staleAt = 0;
    if (openTools.size > 0) {
      let allMeta = true;
      let newest = 0;
      for (const [id, at] of openTools) {
        if (!isSuppressedMetaTool(id)) allMeta = false;
        if (at > newest) newest = at;
      }
      const deadline = newest + (allMeta ? AUTONOMOUS_META_STALE_MS : AUTONOMOUS_STALE_MS);
      if (deadline > now && deadline > staleAt) staleAt = deadline;
    }
    const ocDeadline = oc.nextStaleDeadline(now);
    if (ocDeadline > now && ocDeadline > staleAt) staleAt = ocDeadline;
    return staleAt > now ? Math.max(AUTONOMOUS_SETTLE_MS, staleAt - now) : AUTONOMOUS_SETTLE_MS;
  };

  const launchPrompt = (prompt: Record<string, unknown>[]): ActivePrompt => {
    const request = client.request<PromptResult>('session/prompt', { sessionId: sessionId!, prompt }, null);
    const settled = request.then(() => {}, () => {});
    return { request, settled };
  };
  let steerHandler: ((text: string, id: string, joined?: boolean, images?: string[]) => Promise<void>) | null = null;
  const updateSteerable = () => {
    if (!steerHandler) return;
    const activeForSteer = isAntigravity ? (inTurn && Boolean(activePrompt)) : (inTurn || autonomous);
    callbacks.steerable(activeForSteer && !cancelled() && pendingPermissions === 0 ? steerHandler : null);
  };

  let endAutonomous!: (failure: Error | null, reason?: string) => void;
  scheduleAutonomousSettle = () => {
    clearAutonomousSettle();
    const delay = nextAutonomousSettleDelay();
    if (delay === null) return;
    autonomousSettleTimer = setTimeout(() => {
      autonomousSettleTimer = null;
      if (canSettleAutonomous()) endAutonomous(null, 'end_turn');
      else if (autonomous) scheduleAutonomousSettle();
    }, delay);
    autonomousSettleTimer.unref?.();
  };
  endAutonomous = (failure: Error | null, reason = 'end_turn') => {
    if (!autonomous || !sessionId) return;
    autonomous = false;
    clearAutonomousSettle();
    if (reason === 'cancelled') autonomousCancelledUntil = Date.now() + AUTONOMOUS_CANCEL_QUIET_MS;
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
    callbacks.stopped(() => {
      updateSteerable();
      client.send({ method: 'session/cancel', params: { sessionId: session } });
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
    if ((update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') && typeof update.toolCallId === 'string') {
      calls.set(update.toolCallId, { ...calls.get(update.toolCallId), ...update });
    }
    // Coincide also leaves out what an agent marks as replayed (`provider_acp.rs:558-566`). A context reading is the
    // session's state, not its history: the one an agent sends as it loads (pi-acp, `session.ts:84-95`) fills the meter.
    const replayed = (params._meta as { isReplay?: unknown } | undefined)?.isReplay === true
      || (update._meta as { isReplay?: unknown } | undefined)?.isReplay === true;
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
      if (Date.now() < autonomousCancelledUntil) return;
      if (AUTONOMOUS_UPDATES.has(updateKind)) startAutonomous();
    }
    if ((updateKind === 'tool_call' || updateKind === 'tool_call_update') && typeof update.toolCallId === 'string') {
      const mergedStatus = calls.get(update.toolCallId)?.status;
      if (mergedStatus === 'completed' || mergedStatus === 'failed' || mergedStatus === 'cancelled' || mergedStatus === 'canceled') {
        openTools.delete(update.toolCallId);
      } else if (mergedStatus === 'pending' || mergedStatus === 'in_progress' || updateKind === 'tool_call' || openTools.has(update.toolCallId)) {
        openTools.set(update.toolCallId, Date.now());
      }
    }
    if (AUTONOMOUS_UPDATES.has(updateKind)) answered = true;
    if (update.sessionUpdate === 'agent_message_chunk') {
      const content = update.content as { type?: string; text?: unknown } | undefined;
      if (content?.type === 'text' && typeof content.text === 'string') {
        if (resetSegment) { streamedText = ''; resetSegment = false; }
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
      && !AGY_TURN_FAILURE_NOTICE.test(streamedText) && !cancelled();
    // Suppress raw sub-agent launch calls (`invoke_subagent` for Antigravity, `task`/`delegate_task`/`background_task` for
    // OpenCode/Kilo) unless they failed without a tracked child; they appear as `kind: 'agent'` sub-agent steps instead.
    if ((!isAgySubagentCall || update.status === 'failed') && !suppressOcCall && !isAgySteps && (!isTodos || update.status === 'failed')) {
      event({ type: 'acp', session_id: session, item: update as unknown as EventItem, ...(replyEnded ? { replyEnded: true as const } : {}) });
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
    if (!sessionId) {
      if (earlyNotifications.length < 256) earlyNotifications.push(message);
      return;
    }
    handleNotification(message);
  });

  // A request for permission goes to the user with the choices the agent sends, under the agent's own names; Poly
  // approves nothing by itself. Stop answers it `cancelled`, as the protocol requires (`prompt-turn.mdx:648`).
  const permit = async (id: number | string, params: Record<string, unknown>, subTarget: { id: string; name: string } | null = null) => {
    const options = (Array.isArray(params.options) ? params.options : []).filter(isOption);
    const asked = (params.toolCall ?? {}) as Record<string, unknown>;
    const call = { ...(typeof asked.toolCallId === 'string' ? calls.get(asked.toolCallId) : undefined), ...asked };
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
      if (prev === 0) {
        if (isAntigravity) agy.sync(false);
        else if (isOpenCodeLike) oc.publishTasks();
      }
    }
    try {
      const answer = await approval(permissionAsk(id, params, call, options, subTarget));
      client.send({ id, result: { outcome: outcomeOf(answer, options, cancelled()) } });
    } finally {
      if (!subTarget) {
        pendingPermissions = Math.max(0, pendingPermissions - 1);
        updateSteerable();
        if (autonomous) scheduleAutonomousSettle();
      } else {
        const next = Math.max(0, (waitingSubIds.get(subTarget.id) ?? 1) - 1);
        if (next === 0) {
          waitingSubIds.delete(subTarget.id);
          if (isAntigravity) agy.sync(false);
          else if (isOpenCodeLike) oc.publishTasks();
          if (autonomous) scheduleAutonomousSettle();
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
    if (message.method === 'session/request_permission') {
      if (reqSession === sessionId) {
        if (betweenTurns && !inTurn && !autonomous) startAutonomous();
        if (!inTurn && !autonomous) {
          client.send({ id, result: { outcome: { outcome: 'cancelled' } } });
          return;
        }
        permit(id, message.params!).catch(error => die(error as Error));
        return;
      }
      if (reqSession && isAntigravity && (agy.loadedSubs.has(reqSession) || agy.subs.has(reqSession))) {
        const sub = agy.subs.get(reqSession);
        const name = sub?.role || sub?.typeName || reqSession.slice(0, 8);
        permit(id, message.params!, { id: reqSession, name }).catch(error => die(error as Error));
        return;
      }
      if (reqSession && isOpenCodeLike && oc.subs.has(reqSession)) {
        const sub = oc.subs.get(reqSession)!;
        permit(id, message.params!, { id: reqSession, name: sub.title }).catch(error => die(error as Error));
        return;
      }
      // A permission asked by a session Poly does not track as this chat's child is never answered for the user: it is
      // cancelled in the protocol's own shape, never answered as an unknown method.
      client.send({ id, result: { outcome: { outcome: 'cancelled' } } });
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
    // The project's other folders, as the protocol's `additionalDirectories` on the session's start or its load, sent
    // only where the agent advertises `sessionCapabilities.additionalDirectories`, as a client must
    // (`docs/rfds/additional-directories.mdx:13-25`, `:112`, `:418`; stabilized, `docs/updates.mdx:190-194`); else the agent has the
    // chat's folder alone, and the engine says so.
    const caps = sessionCaps(init);
    const roots = config.folders?.length && caps.additionalDirectories
      ? { additionalDirectories: [...config.folders] } : {};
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
    const forking = config.side === true && Boolean(config.sessionId);
    if (forking) {
      if (!caps.fork) throw new Error(`${config.name ?? 'This agent'} cannot fork its session for this side chat: it does not offer session/fork.`);
      try {
        opened = await client.request<Opened | null>('session/fork', { sessionId: config.sessionId, cwd: config.workspace, mcpServers, ...roots }, STARTUP_MS);
      } catch (error) {
        throw withSignIn(await starting(error), init.authMethods);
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
        throw withSignIn(await starting(error), init.authMethods);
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
    const thoughtAtOpen = current().find(selector => selector.category === 'thought_level');
    let modelDefaultThought = thoughtAtOpen ? initialValues.get(thoughtAtOpen.id) ?? null : null;
    const explicitApplied = new Set<string>();
    const takesImages = init.agentCapabilities?.promptCapabilities?.image === true;
    const buildPrompt = async (text: string, images: string[]): Promise<Record<string, unknown>[]> => [
      ...(text || !images.length ? [{ type: 'text', text }] : []),
      ...await Promise.all(images.map(imageBlock)),
    ];
    // The protocol has no way for an agent to report its MCP servers to a client, Poly's own among them (`mcpServers`).
    callbacks.controls({
      stopTask: isAntigravity
        ? id => agy.stopTask(session, id)
        : isOpenCodeLike ? oc.stopTask : noBackgroundWork,
      stopAll: isAntigravity
        ? agy.stopAll
        : isOpenCodeLike ? oc.stopAll : noBackgroundWork,
      taskOutput: noBackgroundWork,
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
      } : {}),
      // A permission choice made while the agent works reaches its session at once, as its own mode (`modeFor`), by
      // `session/set_config_option`, which the protocol lets a client send while the agent works
      // (`session-config-options.mdx:268`). Antigravity's Full access is its launch flag, OpenCode's and Kilo's their
      // permission configuration at launch: a change to or from it waits for a new process (false, `src/engine.ts` `select`).
      setMode: async next => {
        if (isAntigravity && (skipPermissions || wantsFull(next))) return false;
        if (own.fullEnv && fullLaunch !== wantsFull({ ...(last ?? config), ...next }, config.provider)) return false;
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
      const runSteer = async (text: string, id: string, joined = false, images: string[] = []): Promise<void> => {
        if ((!inTurn && !autonomous) || cancelled()) throw new Error('This turn has finished.');
        if (images.length && !takesImages) throw new Error('This agent does not take images, so nothing was sent.');
        steerInFlight += 1;
        clearAutonomousSettle();
        let answer: { outcome?: unknown } | null;
        let steerErr: unknown = null;
        try {
          const blocks = await buildPrompt(text, images);
          answer = await client.request<{ outcome?: unknown } | null>('_session/steering', {
            sessionId: session, prompt: blocks, _meta: { steering: { idleBehavior: 'promptRequired' } },
          }, 30_000);
        } catch (error) {
          steerErr = error;
          answer = null;
        } finally {
          steerInFlight -= 1;
        }
        if (steerErr) {
          if (!joined && canSettleAutonomous()) endAutonomous(null, 'end_turn');
          else if (autonomous && canSettleAutonomous()) scheduleAutonomousSettle();
          throw steerErr;
        }
        if (answer?.outcome !== 'injected') {
          if (!joined && canSettleAutonomous()) endAutonomous(null, 'end_turn');
          else if (autonomous && canSettleAutonomous()) scheduleAutonomousSettle();
          throw new Error(`${config.name ?? 'The agent'} did not take the message into its turn (${String(answer?.outcome ?? 'no answer')}).`);
        }
        if (!joined) callbacks.taken([id]);
        if (autonomous && canSettleAutonomous()) scheduleAutonomousSettle();
      };
      steerHandler = (text, id, joined = false, images = []) => {
        const attempt = steerSerial.then(() => runSteer(text, id, joined, images));
        steerSerial = attempt.then(() => {}, () => {});
        return attempt;
      };
    }
    if (isAntigravity) {
      const runSteer = async (text: string, id: string, joined = false, images: string[] = []): Promise<void> => {
        if (!inTurn || !activePrompt || cancelled()) throw new Error('This turn has finished.');
        if (images.length && !takesImages) throw new Error('This agent does not take images, so nothing was sent.');
        const blocks = await buildPrompt(text, images);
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
          if (!joined) callbacks.taken([id]);
        } finally {
          handover = null;
          finishHandover();
        }
      };
      steerHandler = (text, id, joined = false, images = []) => {
        const attempt = steerSerial.then(() => runSteer(text, id, joined, images));
        steerSerial = attempt.then(() => {}, () => {});
        return attempt;
      };
    }

    // What the user picked among the agent's selectors, given where it differs from what the session runs with: model
    // first (re-reading selectors afterward, since changing models can add, remove or reset `thought_level`), then the
    // remaining selectors (`picked`). A selector picked before and no longer picked goes back to what the session opened
    // with (`initialValues`; a thought level to the model's own after a model change), so that "Default" is the agent's own
    // again without a restart. A pick the session does not offer is said in the chat, once for each value, and left.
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
      const desired = (selector: AgentSelector): { value: string | undefined; explicit: boolean } => {
        const value = picked(selector, input);
        if (value !== undefined) return { value, explicit: true };
        const back = selector.category === 'thought_level' ? (modelDefaultThought ?? initialValues.get(selector.id)) : initialValues.get(selector.id);
        return { value: explicitApplied.has(selector.id) ? back : undefined, explicit: false };
      };
      const applyOne = async (selector: AgentSelector): Promise<boolean> => {
        const { value, explicit } = desired(selector);
        if (value === undefined) return false;
        if (!selector.options.some(option => option.value === value)) {
          if (explicit) unoffered(selector, value);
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
          // Changing models resets `thought_level` to the new model's own default; capture it before applying the effort.
          const thought = current().find(selector => selector.category === 'thought_level');
          modelDefaultThought = thought?.current ?? null;
          if (thought) explicitApplied.delete(thought.id);
        }
      }
      for (const id of current().filter(selector => selector.category !== 'model').map(selector => selector.id)) {
        const now = current().find(selector => selector.id === id);
        if (now) await applyOne(now);
      }
      if (isAntigravity) return;
      const after = current();
      for (const selector of after) seen.set(selector.id, selector.name);
      if (input.model && !after.some(selector => selector.category === 'model')) missing('model', input.model);
      for (const [id, value] of Object.entries(input.options ?? {})) {
        if (value && !after.some(selector => selector.id === id)) missing(id, value);
      }
    };
    // One turn: the user's picks, then the prompt. It ends as the agent's answer to the prompt says
    // (`prompt-turn.mdx:612-630`); an agent's refusal ends this turn alone, with its words and, for a missing sign-in
    // (`error.mdx:34`), the ways to sign in it lists.
    const turn = async (input: TurnInput): Promise<Error | null> => {
      streamedText = '';
      resetSegment = false;
      answered = false;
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
        const prompt = await buildPrompt(input.prompt, input.images);
        // From this check to the prompt nothing waits, so a Stop either came before it or reaches the handler.
        if (cancelled()) return new Error('Run interrupted.');
        // Stop is the protocol's cancel, sent when Stop arrives (`prompt-turn.mdx:632-665`); the agent answers
        // the prompt `cancelled`.
        callbacks.stopped(() => {
          updateSteerable();
          client.send({ method: 'session/cancel', params: { sessionId: session } });
        });
        inTurn = true;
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
              throw error;
            }
            addUsage(result?.usage);
            if (handover) await handover;
            if (activePrompt !== currentPrompt) continue;
            finalResult = result;
            break;
          }
          const reason = String(finalResult?.stopReason);
          if (isAntigravity && reason === 'end_turn' && AGY_TURN_FAILURE_NOTICE.test(streamedText)) {
            return new Error(streamedText.trim());
          }
          if (isAntigravity) agy.sync(true);
          const usage = accumulatedUsage ?? finalResult?.usage;
          event({ type: 'acp', session_id: session, result: reason, ...(usage ? { usage } : {}) });
          // A command may end in silence (OpenCode's `/compact` sends a context reading alone: `packages/opencode/src/acp/service.ts`).
          if (reason === 'end_turn' && !answered && !input.prompt.trimStart().startsWith('/') && !cancelled()) return unanswered();
          if (reason === 'end_turn') return null;
          return new Error(reason === 'cancelled' ? 'Run interrupted.' : `The agent ended this turn: ${reason}.`);
        } finally {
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
      // Each turn reports the session it runs on, which is open from here on, and whether a later process could open it.
      event({ type: 'acp', session_id: session, ...(canLoad || canResume ? {} : { unresumable: true as const }) });
      metadata({ transport: 'acp', ...(sessionReadyAt ? { sessionReadyAt } : {}) });
      sessionReadyAt = null;
      const failure: Error | null = await Promise.race([turn(next), dead]).catch(error => { throw quiet(error); });
      oc.settleForeground(Boolean(failure) || cancelled());
      agy.settleForeground(Boolean(failure) || cancelled());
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
        if (needsCancel) client.send({ method: 'session/cancel', params: { sessionId: session } });
        oc.settleForeground(true);
        agy.settleForeground(true);
        calls.clear();
        openTools.clear();
      }
    }
  } finally {
    clearAutonomousSettle();
    agy.stopPoll();
    callbacks.steerable(null);
    callbacks.controls(null);
    if (sessionOpened && sessionId && canClose && !client.closed) {
      await client.request('session/close', { sessionId }, 2_000).catch(() => {});
    }
    client.close();
  }
}
