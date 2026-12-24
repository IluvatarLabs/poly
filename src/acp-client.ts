// An agent's process spoken to through the Agent Client Protocol: what Poly says of itself at `initialize`, what the agent says of
// itself there (`AcpFacts`), and its selectors. A chat's turns: `acp.ts`; sessions listed, read, forked and deleted: `acp-sessions.ts`.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterInitialize, startOf, type Start } from './agent-server.ts';
import type { AgentCommand, AgentSelector, ServerAuth } from './contract.ts';
import { JsonRpcStdioClient, type RpcError, type RpcMessage as Message } from './json-rpc-stdio.ts';
import { killProcessTree } from './platform/index.ts';
import { diagnose, harnessNeeds } from './providers.ts';
import { POLY_VERSION } from './version.ts';

const CLIENT_INFO = { name: 'poly', title: 'Poly', version: POLY_VERSION };
const NOCA_ACP_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'final-machines', 'noca-acp.ts');
/**
 * How long the agent may take to answer each request of its start (`initialize`, `session/new`, `session/load`): T3 Code's
 * bound for the same requests, "A live child that never answers the handshake would otherwise hold the start open
 * forever" (`packages/provider-acp/src/server/AcpSessionRuntime.ts:87-89`, `:1404-1420`). Zed sets none and waits for the
 * answer or the agent's exit (`crates/agent_servers/src/acp/runtime.rs:132-161`), so an agent that waits on a question it
 * printed would wait as long as the user does; an agent's exit ends the wait here too (`AcpClient`).
 */
export const STARTUP_MS = 90_000;
/** The selectors kept from the protocol's older fields, named by the field each comes from (H8). */
export const MODES = 'modes';
export const MODELS = 'models';
const CATEGORIES: string[] = ['mode', 'model', 'thought_level', 'model_config'];
export interface RpcMessage extends Message { params?: Record<string, unknown> }

interface SelectValue { value: string; name?: string; description?: string | null }
export interface ConfigOption {
  id: string; name?: string; category?: string | null; type?: string; currentValue?: unknown;
  options?: (SelectValue | { group?: string; name?: string; options?: SelectValue[] })[];
}
export interface ModeState { currentModeId: string; availableModes: { id: string; name?: string; description?: string | null }[] }
export interface ModelState { currentModelId: string; availableModels: { modelId: string; name?: string; description?: string | null }[] }
interface SessionCapabilities {
  list?: unknown;
  resume?: unknown;
  fork?: unknown;
  close?: unknown;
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
export interface Initialized {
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
export interface Opened { sessionId?: string; configOptions?: ConfigOption[]; modes?: ModeState | null; models?: ModelState | null }

/** Merges camelCase and snake_case `sessionCapabilities` reported by ACP agents during `initialize`. */
export function sessionCaps(init: Initialized | null | undefined): SessionCapabilities {
  const caps = init?.agentCapabilities;
  return { ...(caps?.session_capabilities ?? {}), ...(caps?.sessionCapabilities ?? {}) };
}

/** An agent's commands as the protocol names them (`AvailableCommand`, `{ name, description, input?: { hint } }`). */
export function commandsOf(list: unknown): AgentCommand[] {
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
 * What Poly sends in `initialize`, and as whom (`initialization.mdx`). It can run an agent's own sign-in in a terminal tab
 * (`AgentInfo.signIn`): the protocol's `auth.terminal` (`authentication.mdx`, "Terminal authentication"), and Zed's
 * `_meta["terminal-auth"]`, for which OpenCode, Kilo and pi-acp name their login command (OpenCode 1.19.6
 * `acp/service.ts:102-110`; pi-acp `src/acp/agent.ts:300-302`). `_meta["opencode/child-session-updates"]` is the opt-in
 * OpenCode 2.5.1's ACP server checks before it emits child-session lifecycle and streaming updates on
 * `opencode/session/child_update` notifications instead of `session/update` (verified in OpenCode 2.5.1). A client that puts
 * an agent's forms to the person adds the protocol's `elicitation` (`CHAT_CAPABILITIES`).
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
export class AcpClient extends JsonRpcStdioClient {
  /** The agent's command and the folder it starts in. */
  private readonly command: { bin: string; args: string[]; cwd: string };
  /** How this process started: its environment, and the local server password Poly gave it (`src/agent-server.ts`). */
  private start: Start;
  /** The process's own report of itself at `initialize`, as OpenCode or Kilo (`afterInitialize`); null for any other. */
  server: ServerAuth | null = null;
  /** The agent's id, whose `initialize` facts are told (`heard`). */
  private readonly agent: string;
  /** Variables of the agent's own its process starts with besides (`HarnessAcp.fullEnv`, `withOwn`), on each start. */
  private readonly own: Record<string, string>;
  /** Client capabilities said in `initialize` besides (`CHAT_CAPABILITIES`): a chat's process alone. */
  private readonly takes: Record<string, unknown>;
  protected readonly says = {
    who: 'The agent',
    closed: 'The agent\'s process has ended.',
    timedOut: (method: string, ms: number) => `The agent did not answer ${method} in ${Math.round(ms / 1000)} s.`,
  };

  constructor(agent: string, bin: string, args: string[], cwd: string, own: Record<string, string> = {}, takes: Record<string, unknown> = {}) {
    super();
    this.takes = takes;
    this.agent = agent;
    this.command = { bin, args, cwd };
    this.own = own;
    this.start = startOf(agent, bin, args);
    this.spawn();
  }

  /** Starts the process as `start` says, ending one it replaces; only the current one's output and end are heard. */
  private spawn(): void {
    const before = this.child as ChildProcessWithoutNullStreams | undefined;
    if (before) this.stop(before);
    const { bin, args, cwd } = this.command;
    const launchBin = this.agent === 'noca-agent' ? process.execPath : bin;
    const launchArgs = this.agent === 'noca-agent' ? [NOCA_ACP_SCRIPT, '--bin', bin, ...args] : args;
    this.attach(spawn(launchBin, launchArgs, { cwd, stdio: ['pipe', 'pipe', 'pipe'], shell: false, env: withOwn(this.start.env, this.own) }));
  }

  /** A message with no `method` answers a request; any other is the agent's notification or request. */
  protected isReply(message: RpcMessage): boolean {
    return message.method === undefined;
  }

  protected heardMessage(message: RpcMessage): void {
    this.emit(message.id === undefined ? 'notification' : 'request', message);
  }

  protected refused(error: RpcError): Error {
    const base = error.message || 'The agent refused the request.';
    const detail = rpcErrorDetail(error.data);
    const full = detail && !base.includes(detail) ? `${base}: ${detail}` : base;
    return Object.assign(new Error(full), { code: error.code, data: error.data });
  }

  protected notMessage(line: string): Error | null {
    if (!line.trim()) return null;
    // Not a protocol message, which ends the connection, as Coincide's does (`provider_transport.rs:302-303`): it is
    // the agent's own words, shown as they are, with what the agent wrote before them.
    this.hear(`${line}\n`);
    return new Error(`${this.words()}\nThe agent wrote this where an ACP message was due.`);
  }

  /** An end with no words of the agent's is marked `silent`, which `runAcp` names for what it is where nothing was answered. */
  protected exitError(code: number | null, signal: NodeJS.Signals | null): Error {
    return Object.assign(new Error(this.words() || `The agent's process ended (${code ?? signal}).`), this.words() ? {} : { silent: true });
  }

  /**
   * The agent's `initialize`. Where what the process says of itself there wants its local server's password otherwise
   * than it started with (`src/agent-server.ts`), it ends and the agent starts once more with what it wants, before any
   * session request, and is asked again: its answer is the one returned. An `initialize` that fails is not tried again.
   */
  async initialize(timeout: number): Promise<Initialized> {
    const params = { ...ACP_INIT_PARAMS, clientCapabilities: { ...ACP_INIT_PARAMS.clientCapabilities, ...this.takes } };
    const init = await this.request<Initialized>('initialize', params, timeout).catch((error: unknown) => { throw this.unmet(error); });
    const { report, again } = afterInitialize(init?.agentInfo, this.start);
    this.server = report;
    if (!again) {
      heard(this.agent, init);
      return init;
    }
    this.start = again;
    await this.endTree(this.child);
    this.spawn();
    const second = await this.request<Initialized>('initialize', params, timeout);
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
    const left = this.unfinished();
    const open = left.trimStart().startsWith('{') ? '' : left;
    const said = `${this.heard}${open}`.trim();
    // A Node.js program that crashed writes the line of its source, which in a bundle is thousands of characters of it, then the
    // error, its stack and the version: the error alone is what it says (Cortex Code 1.2.70 with no connection set up).
    const crash = /\nNode\.js v[\d.]+$/.test(said) ? [...said.matchAll(/^\w*Error(?: \[\w+\])?: [\s\S]*?(?=\n\s+at |\n\nNode\.js v)/gm)].at(-1) : undefined;
    return crash?.[0] ?? said;
  }

  /** Every message with its `jsonrpc` version first, as JSON-RPC 2.0 has it. */
  send(message: Record<string, unknown>): void {
    super.send({ jsonrpc: '2.0', ...message });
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
        entry.reject(new Error(this.says.closed));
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

/**
 * The selectors as the protocol says to read them: the session's config options where it sends any, its older `modes`
 * and `models` then left alone ("If the agent sends configOptions, clients SHOULD use them and ignore modes",
 * `session-config-options.mdx:8-13`, `:460-471`): Pi sends its thinking levels both ways, which read twice drew one
 * control twice. An agent that sends no config options, as Hermes, is read by `modes` and `models` (H8); one whose options hold no
 * mode (Grok, Autohand, MiniMax Code) by its `modes` besides, unless an option has their values already (Pi's). Only `select`
 * options: Poly advertises no other kind, and one of a kind not known is left out (`:251`). A group of values is read as
 * its values. The mode is the option called `mode`, else the first of that category: Junie's `mode` (Default, Plan) names no category,
 * while its Brave Mode does, and stays an option of its own.
 */
export function selectorsOf(config: ConfigOption[], modes: ModeState | null, models: ModelState | null): AgentSelector[] {
  const selects = config.filter(option => option?.type === 'select' && typeof option.id === 'string');
  const mode = selects.find(option => option.id === 'mode' && (!option.category || option.category === 'mode')) ?? selects.find(option => option.category === 'mode');
  const list = selects.map((option): AgentSelector => ({
    id: option.id,
    name: String(option.name ?? option.id),
    category: option === mode ? 'mode' : option.category !== 'mode' && CATEGORIES.includes(String(option.category)) ? option.category as AgentSelector['category'] : 'other',
    current: String(option.currentValue ?? ''),
    options: (option.options ?? [])
      .flatMap(entry => ('options' in entry && Array.isArray(entry.options) ? entry.options : [entry as SelectValue]))
      .map(value => ({ value: String(value.value), name: String(value.name ?? value.value), description: value.description ?? null })),
  }));
  if (modes && !mode && !list.some(selector => modes.availableModes.every(item => selector.options.some(option => option.value === String(item.id))))) {
    list.push({
      id: MODES, name: 'Mode', category: 'mode', current: String(modes.currentModeId),
      options: modes.availableModes.map(mode => ({ value: String(mode.id), name: String(mode.name ?? mode.id), description: mode.description ?? null })),
    });
  }
  if (models && !config.length) {
    list.push({
      id: MODELS, name: 'Model', category: 'model', current: String(models.currentModelId),
      options: models.availableModels.map(model => ({ value: String(model.modelId), name: String(model.name ?? model.modelId), description: model.description ?? null })),
    });
  }
  return list;
}

/** Whether an agent refused for want of a sign-in: ACP's own code (`error.mdx`, -32000), or its words. */
export const wantsSignIn = (error: unknown): boolean => (error as { code?: unknown }).code === -32000 || diagnose((error as Error).message) === 'auth';
/** Whether the agent answered a request with an error (its `code`): a wait that ran out, or a process that ended, says nothing of a session. */
export const isRefusal = (error: unknown): boolean => typeof (error as { code?: unknown }).code === 'number';
export function rejectClientRequests(client: AcpClient): void {
  client.on('request', (message: RpcMessage) => {
    client.send({ id: message.id as number | string, error: { code: -32601, message: 'Method not found' } });
  });
}
