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
import { childProcesses } from './platform/index.ts';
import type { AgentCommand, AgentSelector, ApprovalChoice, EndedSubagent, FileChange, ServerAuth, StepKind, SubagentRecord } from './contract.ts';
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

/** Antigravity ACP notices that signal a failed turn even when `session/prompt` answers `end_turn` (Orca `antigravity-dialect.ts`). */
const AGY_TURN_FAILURE_NOTICE = /^\s*(?:\u26a0 (?:UNAUTHENTICATED \(code 401\)|agent executor error): [^\n]*|API key not valid\. Please pass a valid API key\.|Agent execution error: failed to create Gemini client: [^\n]*|Agent connection was lost and could not be re-established: Failed to rebuild agent: [\s\S]*)\s*$/;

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

// ---- Antigravity CLI native sub-agent registry & transcripts ----------------------------------------------------------
// `agy acp` spawns sub-agents via `invoke_subagent` and writes their descriptors into
// `~/.gemini/antigravity-cli/brain/<parent>/.system_generated/subagents/<child>.json` and their full step logs into
// `~/.gemini/antigravity-cli/brain/<child>/.system_generated/logs/transcript.jsonl`. Reading these native files brings
// Antigravity sub-agents into Poly's sidebar, right panel Agents, live chat steps, and agent-session tabs 1:1 with `agy`.
const AGY_SAFE_ID = /^[A-Za-z0-9_-]+$/;
const AGY_FILE_TOOLS = new Set(['write_file', 'edit_file', 'replace_file_content', 'multi_replace_file_content']);

interface AgyTranscriptStep {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  model?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  content?: string;
  error?: string;
  tool_calls?: { name?: string; args?: Record<string, unknown> }[];
}

export interface AgySubagentMeta {
  id: string;
  role: string | null;
  typeName: string | null;
  state: string;
  spawnStepIndex: number | null;
  workspace: string | null;
}

const AGY_TRANSCRIPT_REL = path.join('.system_generated', 'logs', 'transcript.jsonl');

function antigravityBrainDir(id: string): string | null {
  if (!id || !AGY_SAFE_ID.test(id)) return null;
  return path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', id);
}

/**
 * Path to an Antigravity conversation's native `transcript.jsonl`, falling back between `antigravity-cli` and desktop
 * `antigravity` brain directories; null if `id` is not a safe conversation id.
 */
export function antigravityTranscriptPath(id: string, appDataDir?: string | null): string | null {
  if (!id || !AGY_SAFE_ID.test(id)) return null;
  const cli = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', id, AGY_TRANSCRIPT_REL);
  const desktop = path.join(os.homedir(), '.gemini', 'antigravity', 'brain', id, AGY_TRANSCRIPT_REL);
  const candidates = appDataDir === 'antigravity' ? [desktop, cli] : [cli, desktop];
  for (const candidate of candidates) {
    try { if (fsSync.existsSync(candidate)) return candidate; } catch { /* Try fallback root. */ }
  }
  return candidates[0];
}

function parseAgyJsonLines(raw: string): AgyTranscriptStep[] {
  const steps: AgyTranscriptStep[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') steps.push(parsed as AgyTranscriptStep);
    } catch { /* Ignore a partial trailing line while agy is still flushing it. */ }
  }
  return steps;
}

function parseAgyArgs(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string') {
      try { out[key] = JSON.parse(value); } catch { out[key] = value; }
    } else {
      out[key] = value;
    }
  }
  return out;
}

function cleanAgyOutput(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/^(?:(?:Created At|Completed At):[^\n]*\n)+/gm, '').trimEnd();
  return cleaned || null;
}

function extractAgyMessage(content: string, type?: string): string {
  if (type === 'SYSTEM_MESSAGE') {
    const systemMsg = /<SYSTEM_MESSAGE>[\s\S]*?\[Message\][^\n]*?content=([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/i.exec(content);
    // SessionStart hooks and SDK notices are `SYSTEM_MESSAGE` records without `[Message]`; never treat them as prompts.
    return systemMsg ? systemMsg[1].trim() : '';
  }
  const userReq = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(content);
  if (userReq) return userReq[1].trim();
  if (/^\s*<USER_REQUEST>\b/i.test(content)) return content.replace(/^\s*<USER_REQUEST>\s*/i, '').trim();
  return content.trim();
}

function relativeTo(cwd: string, filePath: string): string {
  if (!cwd || !filePath || !path.isAbsolute(filePath)) return filePath;
  const rel = path.relative(cwd, filePath);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : filePath;
}

function uriToPath(uri: unknown): string | null {
  if (typeof uri !== 'string' || !uri) return null;
  if (uri.startsWith('file://')) {
    try { return fileURLToPath(uri); } catch { return null; }
  }
  return uri;
}

function parseAgySubagentMeta(raw: string): AgySubagentMeta | null {
  try {
    const data = JSON.parse(raw) as {
      conversationId?: unknown;
      subagentDescriptor?: { typeName?: unknown; role?: unknown };
      state?: unknown;
      spawnStepIndex?: unknown;
      workspaceUris?: unknown;
    };
    const id = typeof data?.conversationId === 'string' && AGY_SAFE_ID.test(data.conversationId) ? data.conversationId : '';
    if (!id) return null;
    const role = typeof data.subagentDescriptor?.role === 'string' && data.subagentDescriptor.role.trim()
      ? data.subagentDescriptor.role.trim() : null;
    const typeName = typeof data.subagentDescriptor?.typeName === 'string' && data.subagentDescriptor.typeName.trim()
      ? data.subagentDescriptor.typeName.trim() : null;
    const workspaces = Array.isArray(data.workspaceUris) ? data.workspaceUris : [];
    return {
      id, role, typeName,
      state: typeof data.state === 'string' ? data.state : '',
      spawnStepIndex: typeof data.spawnStepIndex === 'number' ? data.spawnStepIndex : null,
      workspace: uriToPath(workspaces[0]),
    };
  } catch {
    return null;
  }
}

export function antigravitySubagentInfo(sessionId: string, subId: string): AgySubagentMeta | null {
  const dir = antigravityBrainDir(sessionId);
  if (!dir || !AGY_SAFE_ID.test(subId)) return null;
  try {
    return parseAgySubagentMeta(fsSync.readFileSync(path.join(dir, '.system_generated', 'subagents', `${subId}.json`), 'utf8'));
  } catch {
    return null;
  }
}

function listAgySubagents(sessionId: string): AgySubagentMeta[] {
  const dir = antigravityBrainDir(sessionId);
  if (!dir) return [];
  const subDir = path.join(dir, '.system_generated', 'subagents');
  let names: string[];
  try { names = fsSync.readdirSync(subDir); } catch { return []; }
  const out: AgySubagentMeta[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = parseAgySubagentMeta(fsSync.readFileSync(path.join(subDir, name), 'utf8'));
      if (parsed) out.push(parsed);
    } catch { /* Ignore unreadable entry. */ }
  }
  return out.sort((a, b) => (a.spawnStepIndex ?? Number.MAX_SAFE_INTEGER) - (b.spawnStepIndex ?? Number.MAX_SAFE_INTEGER));
}

function readAgyTranscriptSync(id: string): AgyTranscriptStep[] {
  const dir = antigravityBrainDir(id);
  if (!dir) return [];
  try {
    return parseAgyJsonLines(fsSync.readFileSync(path.join(dir, '.system_generated', 'logs', 'transcript.jsonl'), 'utf8'));
  } catch {
    return [];
  }
}

interface AgyChildInspection {
  task: string | null;
  model: string | null;
  startedAt: string | null;
  endedAt: string | null;
  tools: number;
  tokens: number;
  latest: string | null;
  finished: boolean;
  failed: boolean;
  canceled: boolean;
  output: string | null;
}

const agyChildCache = new Map<string, { mtimeMs: number; size: number; value: AgyChildInspection }>();

function inspectAgyChild(childId: string): AgyChildInspection {
  const dir = antigravityBrainDir(childId);
  const transcriptPath = dir ? path.join(dir, '.system_generated', 'logs', 'transcript.jsonl') : null;
  let stat: fsSync.Stats | null = null;
  if (transcriptPath) {
    try { stat = fsSync.statSync(transcriptPath); } catch { stat = null; }
  }
  const cached = stat ? agyChildCache.get(childId) : undefined;
  if (cached && stat && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.value;

  const steps = stat && transcriptPath ? parseAgyJsonLines(fsSync.readFileSync(transcriptPath, 'utf8')) : [];
  let task: string | null = null;
  let model: string | null = null;
  let startedAt: string | null = null;
  let tools = 0;
  let tokens = 0;
  let latest: string | null = null;
  let sentMessage: string | null = null;
  let finalText: string | null = null;
  for (const step of steps) {
    if (!startedAt && typeof step.created_at === 'string' && step.created_at) startedAt = step.created_at;
    if (step.source === 'SYSTEM_SDK') continue;
    if (!task && (step.type === 'SYSTEM_MESSAGE' || step.type === 'USER_INPUT') && typeof step.content === 'string') {
      const text = extractAgyMessage(step.content, step.type);
      if (text) task = text;
    }
    if (step.type === 'PLANNER_RESPONSE') {
      if (!model && typeof step.model === 'string' && step.model.trim()) model = step.model.trim();
      tokens += (typeof step.input_tokens === 'number' ? step.input_tokens : 0)
        + (typeof step.cache_read_tokens === 'number' ? step.cache_read_tokens : 0)
        + (typeof step.output_tokens === 'number' ? step.output_tokens : 0);
      if (Array.isArray(step.tool_calls)) {
        for (const call of step.tool_calls) {
          tools += 1;
          if (typeof call?.name === 'string' && call.name) latest = call.name;
          if (call?.name === 'send_message') {
            const args = parseAgyArgs(call.args);
            if (typeof args.Message === 'string' && args.Message.trim()) sentMessage = args.Message.trim();
          }
        }
      }
      if (typeof step.content === 'string' && step.content.trim()) finalText = step.content.trim();
    }
  }
  const last = steps.at(-1);
  const lastHasCalls = Array.isArray(last?.tool_calls) && last.tool_calls.length > 0;
  const finished = last?.type === 'PLANNER_RESPONSE' && last.status === 'DONE' && !lastHasCalls;
  const failed = last?.type === 'PLANNER_RESPONSE' && last.status === 'ERROR';
  const canceled = last?.status === 'CANCELED' || last?.status === 'CANCELLED';
  const endedAt = (finished || failed || canceled) && typeof last?.created_at === 'string' && last.created_at ? last.created_at : null;
  const value: AgyChildInspection = {
    task, model, startedAt, endedAt, tools, tokens, latest, finished, failed, canceled, output: sentMessage || (finished ? finalText : null),
  };
  if (stat) {
    if (agyChildCache.size > 256) agyChildCache.clear();
    agyChildCache.set(childId, { mtimeMs: stat.mtimeMs, size: stat.size, value });
  }
  return value;
}

/** Recovers Antigravity sub-agents recorded natively on disk for a parent session (including pre-restart / pre-tracking turns). */
export function antigravitySubagentsFor(sessionId: string): EndedSubagent[] {
  const metas = listAgySubagents(sessionId);
  if (!metas.length) return [];
  return metas.map(meta => {
    const child = inspectAgyChild(meta.id);
    const state: EndedSubagent['state'] = child.canceled ? 'stopped'
      : child.failed ? 'failed'
      : child.finished ? 'done'
      : /KILLED|STOPPED|CANCELLED/i.test(meta.state) ? 'stopped'
      : /FAILED|ERROR/i.test(meta.state) ? 'failed'
      : 'done';
    return {
      id: meta.id,
      agent: 'antigravity',
      name: meta.role || meta.typeName || meta.id.slice(0, 8),
      state,
      startedAt: child.startedAt,
      endedAt: child.endedAt,
      type: meta.typeName,
      task: child.task,
      tokens: child.tokens > 0 ? child.tokens : null,
      tools: child.tools > 0 ? child.tools : null,
      latest: null,
      canMessage: true,
    };
  });
}

function parentReportedSubagents(parentSessionId: string): Map<string, string> {
  const reports = new Map<string, string>();
  for (const step of readAgyTranscriptSync(parentSessionId)) {
    if (step.type !== 'SYSTEM_MESSAGE' || typeof step.content !== 'string') continue;
    const match = /\[Message\][^\n]*?sender=([A-Za-z0-9_-]+)[^\n]*?content=([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/i.exec(step.content);
    if (match) reports.set(match[1], match[2].trim());
  }
  return reports;
}

async function parseAntigravityTranscript(id: string, cwd: string, options: { includeSystemMessages?: boolean } = {}): Promise<SessionRecord[]> {
  const transcriptPath = antigravityTranscriptPath(id);
  if (!transcriptPath) return [];
  let raw: string;
  try {
    raw = await fs.readFile(transcriptPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const steps = parseAgyJsonLines(raw);
  const records: SessionRecord[] = [];
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    if (step.source === 'SYSTEM_SDK') continue;
    const at = typeof step.created_at === 'string' && step.created_at ? step.created_at : null;
    if ((step.type === 'USER_INPUT' || (options.includeSystemMessages === true && step.type === 'SYSTEM_MESSAGE')) && typeof step.content === 'string') {
      const text = extractAgyMessage(step.content, step.type);
      if (text) records.push({ type: 'message', role: 'user', text, at });
      continue;
    }
    if (step.type !== 'PLANNER_RESPONSE') continue;
    if (typeof step.content === 'string' && step.content.trim()) {
      records.push({ type: 'message', role: 'assistant', text: step.content.trim(), at });
    }
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    for (let callIndex = 0; callIndex < calls.length; callIndex += 1) {
      const call = calls[callIndex];
      const name = typeof call?.name === 'string' && call.name ? call.name : 'tool';
      const args = parseAgyArgs(call?.args);
      const next = steps[index + 1 + callIndex];
      const result = next?.type === 'GENERIC' ? next : null;
      const output = result ? (cleanAgyOutput(result.content) ?? (typeof result.error === 'string' ? result.error : null)) : null;
      const status = result?.status === 'ERROR' ? 'failed' : 'ok';
      let kind: StepKind = 'tool';
      let title = name;
      let input: unknown = args;
      let files: FileChange[] = [];
      let exitCode: number | null = null;
      if (name === 'run_command') {
        kind = 'command';
        const command = typeof args.CommandLine === 'string' ? args.CommandLine : typeof args.command === 'string' ? args.command : '';
        input = { command };
        const code = output ? /Command exited with code (-?\d+)/.exec(output) : null;
        if (code) exitCode = Number(code[1]);
      } else if (AGY_FILE_TOOLS.has(name)) {
        kind = 'file-change';
        const file = typeof args.Path === 'string' ? args.Path : typeof args.TargetFile === 'string' ? args.TargetFile : typeof args.path === 'string' ? args.path : '';
        if (file) files = [{ path: relativeTo(cwd, file), kind: name === 'write_file' ? 'add' : 'update' }];
      } else if (name === 'invoke_subagent') {
        kind = 'agent';
        title = String(args.Role || args.TypeName || 'Sub-agent');
        input = {
          type: typeof args.TypeName === 'string' ? args.TypeName : null,
          task: typeof args.Prompt === 'string' ? args.Prompt : null,
          model: typeof args.Model === 'string' ? args.Model : null,
        };
      } else if (name === 'search_web') {
        kind = 'search';
      }
      records.push({
        type: 'step', id: `${id}:s${step.step_index ?? index}:${callIndex}`,
        kind, title, input, output, status, exitCode, files,
      });
    }
  }
  return records;
}

/** Reads a top-level Antigravity conversation's native `transcript.jsonl` into Poly's `SessionRecord[]` shape. */
export async function readAntigravityTranscript(id: string, cwd: string): Promise<SessionRecord[]> {
  return parseAntigravityTranscript(id, cwd, { includeSystemMessages: false });
}

/** Reads an Antigravity sub-agent's native `transcript.jsonl` into Poly's `SubagentRecord[]` shape. */
export async function readAntigravitySubagent(subId: string, cwd: string): Promise<SubagentRecord[]> {
  return parseAntigravityTranscript(subId, cwd, { includeSystemMessages: true });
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
    const pid = child.pid;
    if (!pid) return;
    const below = await childProcesses(pid).catch(() => [] as number[]);
    for (const each of [...below, pid]) {
      try { process.kill(each, 'SIGKILL'); } catch { /* Already gone. */ }
    }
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
 * (`docs/rfds/session-options.mdx`); else `extension`, a session-free method of the agent's own (Cursor's
 * `cursor/list_available_models`), its answer as it is; else, only with `probe`, for an agent shown to list no session it
 * opened and left unused, a `session/new`. Only the user can request deletion.
 * `none` where its `initialize` offers none of these; null where it speaks no protocol 1; an agent's refusal is
 * thrown in its own words.
 */
export async function readAcpSettings(agent: string, bin: string, args: string[], cwd: string, { probe = false, extension }: { probe?: boolean; extension?: string } = {}):
  Promise<{ from: 'options' | 'probe'; selectors: AgentSelector[] } | { from: 'extension'; answer: unknown } | { from: 'none' } | null> {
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
    if (extension) return { from: 'extension', answer: await client.request<unknown>(extension, {}, 30_000) };
    if (!probe) return { from: 'none' };
    return { from: 'probe', selectors: read(await client.request<Opened | null>('session/new', { cwd, mcpServers: [] }, 30_000)) };
  } finally {
    await client.end();
  }
}

/** A config option list as the protocol says to read it (`selectorsOf`), for one an agent gives outside a session. */
export function selectorsIn(configOptions: unknown): AgentSelector[] {
  return selectorsOf(Array.isArray(configOptions) ? configOptions as ConfigOption[] : [], null, null);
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
/** OpenCode / Kilo tool names that launch sub-agent child sessions (built-in `task` and plugin delegation tools). */
const OC_SUBAGENT_TOOLS = new Set(['task', 'delegate_task', 'background_task']);
/** OpenCode / Kilo companion tools that report or cancel a running background sub-agent. */
const OC_SUBAGENT_FOLLOWUP_TOOLS = new Set(['background_output', 'task_output', 'background_cancel']);
/** Minimum interval between `session/load` polls for a running OpenCode / Kilo child session without live child updates. */
const OC_CHILD_READ_THROTTLE_MS = 4_000;
/** How long a `subagent` ask waits on a child-session read before it falls back; the read itself keeps going and fills the cache. */
const OC_CHILD_READ_WAIT_MS = 10_000;

function isOpenCodeSubagentAgent(agent: string): boolean {
  return agent === 'opencode' || agent === 'kilo';
}

function formatOcChildError(error: unknown): string | null {
  if (typeof error === 'string' && error.trim()) return error.trim();
  if (!error || typeof error !== 'object') return null;
  const obj = error as { message?: unknown; name?: unknown; data?: { message?: unknown } | null; error?: { message?: unknown } | null };
  for (const candidate of [obj.message, obj.data?.message, obj.error?.message, obj.name]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return null;
}

function sanitizeChildSessionId(raw: unknown, parentSessionId: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 200 || /\s/.test(trimmed) || trimmed === parentSessionId) return null;
  return trimmed;
}

function extractOcSessionId(
  update: Record<string, unknown>,
  merged: Record<string, unknown>,
  outputText: string | null,
  parentSessionId: string | null,
): string | null {
  const tryId = (value: unknown) => sanitizeChildSessionId(value, parentSessionId);
  for (const rawOut of [update.rawOutput, merged.rawOutput]) {
    if (!rawOut || typeof rawOut !== 'object' || Array.isArray(rawOut)) continue;
    const obj = rawOut as Record<string, unknown>;
    const meta = obj.metadata && typeof obj.metadata === 'object' && !Array.isArray(obj.metadata)
      ? obj.metadata as Record<string, unknown> : null;
    const found = tryId(meta?.sessionId) ?? tryId(meta?.session_id) ?? tryId(meta?.jobId)
      ?? tryId(obj.sessionId) ?? tryId(obj.session_id);
    if (found) return found;
  }
  for (const metaRaw of [update._meta, merged._meta]) {
    if (!metaRaw || typeof metaRaw !== 'object' || Array.isArray(metaRaw)) continue;
    const meta = metaRaw as Record<string, unknown>;
    const found = tryId(meta.childSessionId) ?? tryId(meta.sessionId) ?? tryId(meta.session_id);
    if (found) return found;
  }
  const texts: string[] = [];
  if (outputText) texts.push(outputText);
  const rawOutObj = (update.rawOutput && typeof update.rawOutput === 'object' ? update.rawOutput
    : merged.rawOutput && typeof merged.rawOutput === 'object' ? merged.rawOutput : null) as Record<string, unknown> | null;
  if (typeof rawOutObj?.output === 'string' && rawOutObj.output && rawOutObj.output !== outputText) texts.push(rawOutObj.output);
  if (typeof rawOutObj?.error === 'string' && rawOutObj.error) texts.push(rawOutObj.error);
  for (const text of texts) {
    const tagged = /<task_metadata>[\s\S]*?\bsession_id:\s*([^\s<]+)/i.exec(text)
      ?? /\bsession_id:\s*([^\s<"'`]+)/i.exec(text)
      ?? /<task\b[^>]*\bid="([^"]+)"/i.exec(text)
      ?? /\btask_id:\s*([^\s<"'`)]+)/i.exec(text);
    const found = tryId(tagged?.[1]);
    if (found) return found;
  }
  for (const rawIn of [merged.rawInput, update.rawInput]) {
    if (!rawIn || typeof rawIn !== 'object' || Array.isArray(rawIn)) continue;
    const input = rawIn as Record<string, unknown>;
    const found = tryId(input.session_id) ?? tryId(input.sessionId) ?? tryId(input.task_id);
    if (found) return found;
  }
  return null;
}

function extractOcModel(rawOutput: unknown, rawInput: unknown): string | null {
  const outObj = rawOutput && typeof rawOutput === 'object' && !Array.isArray(rawOutput) ? rawOutput as Record<string, unknown> : null;
  const meta = outObj?.metadata && typeof outObj.metadata === 'object' && !Array.isArray(outObj.metadata)
    ? outObj.metadata as Record<string, unknown> : null;
  const model = meta?.model;
  if (typeof model === 'string' && model.trim()) return model.trim();
  if (model && typeof model === 'object' && !Array.isArray(model)) {
    const pair = model as { providerID?: unknown; modelID?: unknown };
    const mid = typeof pair.modelID === 'string' ? pair.modelID.trim() : '';
    const pid = typeof pair.providerID === 'string' ? pair.providerID.trim() : '';
    if (mid) return pid && !mid.startsWith(`${pid}/`) ? `${pid}/${mid}` : mid;
  }
  const inObj = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput as Record<string, unknown> : null;
  if (typeof inObj?.model === 'string' && inObj.model.trim()) return inObj.model.trim();
  return null;
}

function isOcBackgroundTask(
  toolName: string,
  rawInput: Record<string, unknown> | null,
  rawOutput: Record<string, unknown> | null,
  outputText: string | null,
): boolean {
  if (toolName === 'background_task') return true;
  if (rawInput?.background === true || rawInput?.run_in_background === true) return true;
  const meta = rawOutput?.metadata && typeof rawOutput.metadata === 'object' && !Array.isArray(rawOutput.metadata)
    ? rawOutput.metadata as Record<string, unknown> : null;
  if (meta?.background === true) return true;
  const body = outputText || (typeof rawOutput?.output === 'string' ? rawOutput.output : '');
  if (body && (/<task\b[^>]*\bstate="running"/i.test(body) || /\bBackground task (?:started|updated|launched)\b/i.test(body))) return true;
  return false;
}

function isOcSubagentCallUpdate(
  update: Record<string, unknown>,
  merged: Record<string, unknown>,
  callName: string,
  knownIds: Map<string, string>,
): string | null {
  const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
  if (toolCallId && knownIds.has(toolCallId)) return knownIds.get(toolCallId)!;
  const normalizedName = callName.trim().toLowerCase();
  if (OC_SUBAGENT_TOOLS.has(normalizedName)) return normalizedName;
  const normalizedTitle = typeof update.title === 'string' ? update.title.trim().toLowerCase() : '';
  if (OC_SUBAGENT_TOOLS.has(normalizedTitle)) return normalizedTitle;
  const rawIn = (merged.rawInput ?? update.rawInput) as Record<string, unknown> | null | undefined;
  if (rawIn && typeof rawIn === 'object' && !Array.isArray(rawIn)
    && typeof rawIn.subagent_type === 'string' && rawIn.subagent_type.trim()
    && typeof rawIn.prompt === 'string') {
    return 'task';
  }
  return null;
}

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

  // Live Antigravity sub-agent tracking (`invoke_subagent` + `~/.gemini/antigravity-cli/brain/<session>/.system_generated/subagents/`).
  interface PendingAgySpawn {
    toolCallId: string;
    role: string | null;
    typeName: string | null;
    prompt: string | null;
    model: string | null;
    startedAt: string;
  }
  interface TrackedAgySub {
    id: string;
    role: string | null;
    typeName: string | null;
    task: string | null;
    model: string | null;
    workspace: string | null;
    startedAt: string;
    state: TaskInfo['state'];
    tools: number | null;
    tokens: number | null;
    latest: string | null;
    output: string | null;
    reportedStart: boolean;
    reportedEnd: boolean;
  }
  const initialSubIds = new Set<string>();
  const pendingSpawns: PendingAgySpawn[] = [];
  const agySubs = new Map<string, TrackedAgySub>();
  const stoppedSubs = new Set<string>();
  const loadedSubs = new Set<string>();
  const activeSubPrompts = new Map<string, Promise<PromptResult>>();
  let lastAgyTasksJson = '[]';
  let subPollTimer: NodeJS.Timeout | null = null;
  const stopSubPoll = () => {
    if (subPollTimer) { clearTimeout(subPollTimer); subPollTimer = null; }
  };
  const syncAgySubagents = (finalizingTurn = false) => {
    if (!isAntigravity || !sessionId) return;
    const session = sessionId;
    const metas = listAgySubagents(session);
    const metaById = new Map(metas.map(meta => [meta.id, meta]));
    for (const meta of metas) {
      if (initialSubIds.has(meta.id) || agySubs.has(meta.id)) continue;
      let matchAt = pendingSpawns.findIndex(spawn =>
        (meta.role && spawn.role && meta.role === spawn.role)
        && (!meta.typeName || !spawn.typeName || meta.typeName === spawn.typeName));
      if (matchAt < 0 && meta.role) matchAt = pendingSpawns.findIndex(spawn => spawn.role === meta.role);
      if (matchAt < 0 && pendingSpawns.length) matchAt = 0;
      const spawn = matchAt >= 0 ? pendingSpawns.splice(matchAt, 1)[0] : null;
      agySubs.set(meta.id, {
        id: meta.id,
        role: meta.role ?? spawn?.role ?? null,
        typeName: meta.typeName ?? spawn?.typeName ?? null,
        task: spawn?.prompt ?? null,
        model: spawn?.model && spawn.model !== 'inherit' ? spawn.model : null,
        workspace: meta.workspace,
        startedAt: spawn?.startedAt ?? new Date().toISOString(),
        state: 'running',
        tools: null, tokens: null, latest: null, output: null,
        reportedStart: false, reportedEnd: false,
      });
    }
    const parentReports = agySubs.size ? parentReportedSubagents(session) : new Map<string, string>();
    for (const sub of agySubs.values()) {
      const meta = metaById.get(sub.id);
      const child = inspectAgyChild(sub.id);
      const metaState = meta?.state ?? '';
      if (sub.reportedEnd) {
        if (activeSubPrompts.has(sub.id) || (!stoppedSubs.has(sub.id) && !child.finished && !child.failed && !child.canceled && !/KILLED|STOPPED|CANCELLED|FAILED|ERROR/i.test(metaState))) {
          sub.reportedEnd = false;
          sub.state = 'running';
        } else continue;
      }
      if (child.model) sub.model = child.model;
      if (!sub.task && child.task) sub.task = child.task;
      if (child.startedAt) sub.startedAt = child.startedAt;
      if (child.tools > 0) sub.tools = child.tools;
      if (child.tokens > 0) sub.tokens = child.tokens;
      if (child.latest) sub.latest = child.latest;
      if (parentReports.has(sub.id)) sub.output = parentReports.get(sub.id) ?? sub.output;
      else if (child.output) sub.output = child.output;
      if (activeSubPrompts.has(sub.id)) sub.state = 'running';
      else if (stoppedSubs.has(sub.id) || child.canceled) sub.state = 'stopped';
      else if (child.failed) sub.state = 'failed';
      else if (child.finished || (finalizingTurn && parentReports.has(sub.id))) sub.state = 'done';
      else if (/KILLED|STOPPED|CANCELLED/i.test(metaState)) sub.state = 'stopped';
      else if (/FAILED|ERROR/i.test(metaState)) sub.state = 'failed';
      else sub.state = 'running';

      const name = sub.role || sub.typeName || sub.id.slice(0, 8);
      if (!sub.reportedStart) {
        sub.reportedStart = true;
        event({
          type: 'acp', session_id: session, sub: sub.id,
          item: {
            sessionUpdate: 'subagent', id: sub.id, state: 'running',
            name, type: sub.typeName, task: sub.task, model: sub.model, startedAt: sub.startedAt,
          } as unknown as EventItem,
        });
      }
      if (sub.state !== 'running') {
        sub.reportedEnd = true;
        event({
          type: 'acp', session_id: session, sub: sub.id,
          item: {
            sessionUpdate: 'subagent', id: sub.id, state: sub.state,
            name, type: sub.typeName, task: sub.task, model: sub.model,
            tools: sub.tools, tokens: sub.tokens, output: sub.output,
          } as unknown as EventItem,
        });
      }
    }
    const activeList: TaskInfo[] = [...agySubs.values()]
      .filter(sub => !sub.reportedEnd)
      .map(sub => ({
        id: sub.id, kind: 'agent', title: sub.role || sub.typeName || sub.id.slice(0, 8),
        cwd: sub.workspace ?? config.workspace, sub: null, state: subWaiting(sub.id) ? 'waiting' : 'running',
        stoppable: true, output: false,
        type: sub.typeName, task: sub.task, startedAt: sub.startedAt,
        tools: sub.tools, tokens: sub.tokens, latest: sub.latest, canMessage: true,
      }));
    const nextJson = JSON.stringify(activeList);
    if (nextJson !== lastAgyTasksJson) {
      lastAgyTasksJson = nextJson;
      callbacks.tasks(activeList);
    }
    if (activeList.length > 0 || pendingSpawns.length > 0) {
      if (!subPollTimer) {
        subPollTimer = setTimeout(() => { subPollTimer = null; syncAgySubagents(false); }, 400);
        subPollTimer.unref?.();
      }
    } else {
      stopSubPoll();
    }
  };

  // Live OpenCode / Kilo sub-agent tracking (`task`, `delegate_task`, `background_task` + `opencode/session/child_update` / child-session updates).
  interface PendingOcSpawn {
    toolCallId: string;
    toolName: string;
    title: string;
    typeName: string | null;
    prompt: string | null;
    model: string | null;
    background: boolean;
    startedAt: string;
    updatedAt: number;
  }
  interface TrackedOcSub {
    id: string;
    toolCallId: string | null;
    pendingId: string | null;
    title: string;
    typeName: string | null;
    task: string | null;
    model: string | null;
    background: boolean;
    startedAt: string;
    endedAt: string | null;
    lastActivityAt: number;
    state: TaskInfo['state'];
    tools: number | null;
    tokens: number | null;
    latest: string | null;
    output: string | null;
    reportedStart: boolean;
    reportedEnd: boolean;
    liveRecords: SubagentRecord[];
    liveSteps: Map<string, Extract<SubagentRecord, { type: 'step' }>>;
    pendingRole: 'user' | 'assistant' | 'thought' | null;
    pendingText: string;
    cachedRead: { at: number; final: boolean; records: SubagentRecord[] } | null;
  }
  const ocTaskCalls = new Map<string, string>();
  const ocBackgroundCalls = new Set<string>();
  const ocFollowupCalls = new Map<string, string>();
  const ocPending = new Map<string, PendingOcSpawn>();
  const ocSubs = new Map<string, TrackedOcSub>();
  const ocCallToSub = new Map<string, string>();
  const ocAliases = new Map<string, string>();
  const resolveOcSubId = (id: string): string => ocAliases.get(id) ?? ocCallToSub.get(id) ?? id;
  let lastOcTasksJson = '[]';
  let ocUserChunkBuf = '';

  const isSuppressedMetaTool = (id: string): boolean => todoCalls.has(id) || agySteps.has(id) || ocTaskCalls.has(id);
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
  // Autonomous turn settlement only waits on foreground OpenCode/Kilo sub-agents (and non-background pending spawns);
  // background sub-agents remain tracked in `ocSubs` / `callbacks.tasks` so `holdsWork(proc)` still protects them from reaping.
  const hasRunningOcSubagents = (now = Date.now()): boolean => {
    if (!isOpenCodeLike) return false;
    for (const pending of ocPending.values()) {
      if (!pending.background && now - pending.updatedAt < AUTONOMOUS_STALE_MS) return true;
    }
    for (const sub of ocSubs.values()) {
      if (!sub.background && !sub.reportedEnd && (subWaiting(sub.id) || now - sub.lastActivityAt < AUTONOMOUS_STALE_MS)) return true;
    }
    return false;
  };
  let steerInFlight = 0;
  const clearAutonomousSettle = () => {
    if (autonomousSettleTimer) { clearTimeout(autonomousSettleTimer); autonomousSettleTimer = null; }
  };
  const canSettleAutonomous = (now = Date.now()): boolean =>
    autonomous && steerInFlight === 0 && pendingPermissions === 0 && waitingSubIds.size === 0
    && !hasActiveOpenTools(now) && !hasRunningOcSubagents(now);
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
    if (isOpenCodeLike) {
      for (const pending of ocPending.values()) {
        if (pending.background) continue;
        const deadline = pending.updatedAt + AUTONOMOUS_STALE_MS;
        if (deadline > now && deadline > staleAt) staleAt = deadline;
      }
      for (const sub of ocSubs.values()) {
        if (sub.background || sub.reportedEnd) continue;
        const deadline = sub.lastActivityAt + AUTONOMOUS_STALE_MS;
        if (deadline > now && deadline > staleAt) staleAt = deadline;
      }
    }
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
  const scheduleAutonomousSettle = () => {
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
    settleForegroundOcSubs(reason === 'cancelled' || Boolean(failure));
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

  const publishOcTasks = () => {
    if (!isOpenCodeLike) return;
    const activeList: TaskInfo[] = [
      ...[...ocSubs.values()]
        .filter(sub => !sub.reportedEnd)
        .map((sub): TaskInfo => ({
          id: sub.id, kind: 'agent', title: sub.title,
          cwd: config.workspace, sub: null, state: subWaiting(sub.id) ? 'waiting' : 'running',
          stoppable: true, output: false,
          type: sub.typeName, task: sub.task, startedAt: sub.startedAt,
          tools: sub.tools, tokens: sub.tokens, latest: sub.latest, canMessage: false,
          ...(sub.pendingId && sub.pendingId !== sub.id ? { pendingId: sub.pendingId } : {}),
        })),
      ...[...ocPending.values()].map((pending): TaskInfo => ({
        id: pending.toolCallId, kind: 'agent', title: pending.title,
        cwd: config.workspace, sub: null, state: 'running',
        stoppable: false, output: false,
        type: pending.typeName, task: pending.prompt, startedAt: pending.startedAt,
        tools: null, tokens: null, latest: null, canMessage: false,
      })),
    ];
    const nextJson = JSON.stringify(activeList);
    if (nextJson !== lastOcTasksJson) {
      lastOcTasksJson = nextJson;
      callbacks.tasks(activeList);
    }
    if (autonomous) scheduleAutonomousSettle();
  };
  const emitOcSubStart = (sub: TrackedOcSub) => {
    if (sub.reportedStart || !sessionId) return;
    sub.reportedStart = true;
    event({
      type: 'acp', session_id: sessionId, sub: sub.id,
      item: {
        sessionUpdate: 'subagent', id: sub.id, state: 'running',
        name: sub.title, type: sub.typeName, task: sub.task, model: sub.model, startedAt: sub.startedAt,
      } as unknown as EventItem,
    });
  };
  const flushOcChildText = (sub: TrackedOcSub) => {
    if (sub.pendingRole === 'thought' && sub.pendingText.trim()) {
      sub.liveRecords.push({ type: 'step', kind: 'reasoning', title: 'thinking', input: null, output: sub.pendingText, status: 'ok', exitCode: null, files: [] });
    } else if (sub.pendingRole && sub.pendingRole !== 'thought' && sub.pendingText.trim()) {
      sub.liveRecords.push({ type: 'message', role: sub.pendingRole, text: sub.pendingText, at: new Date().toISOString() });
    }
    sub.pendingRole = null;
    sub.pendingText = '';
  };
  const finishOcSub = (sub: TrackedOcSub, state: 'done' | 'failed' | 'stopped', output: string | null) => {
    if (sub.reportedEnd || !sessionId) return;
    emitOcSubStart(sub);
    flushOcChildText(sub);
    sub.state = state;
    sub.endedAt = new Date().toISOString();
    sub.lastActivityAt = Date.now();
    if (output !== null && output.trim()) {
      sub.output = output;
    } else if (!sub.output) {
      for (let i = sub.liveRecords.length - 1; i >= 0; i -= 1) {
        const rec = sub.liveRecords[i];
        if (rec.type === 'message' && rec.role === 'assistant' && rec.text.trim()) {
          sub.output = rec.text;
          break;
        }
      }
    }
    sub.reportedEnd = true;
    sub.cachedRead = null;
    ocChildReadMisses.delete(sub.id);
    // Emit the sub-agent's end event BEFORE publishing the updated task list without it (`src/worker-types.ts`, `tasks`).
    event({
      type: 'acp', session_id: sessionId, sub: sub.id,
      item: {
        sessionUpdate: 'subagent', id: sub.id, state,
        name: sub.title, type: sub.typeName, task: sub.task, model: sub.model,
        tools: sub.tools, tokens: sub.tokens, output: sub.output,
      } as unknown as EventItem,
    });
    publishOcTasks();
  };
  /** Finalizes any foreground OpenCode/Kilo sub-agent calls left open when their parent turn ends or is cancelled. */
  const settleForegroundOcSubs = (interrupted: boolean) => {
    if (!isOpenCodeLike) return;
    const hadPending = ocPending.size > 0;
    if (hadPending) ocPending.clear();
    for (const sub of ocSubs.values()) {
      if (!sub.background && !sub.reportedEnd) finishOcSub(sub, interrupted ? 'stopped' : 'done', null);
    }
    if (hadPending) publishOcTasks();
  };
  const promoteOcPending = (toolCallId: string, childId: string, allowReopen = true): TrackedOcSub => {
    const pending = ocPending.get(toolCallId);
    if (pending) ocPending.delete(toolCallId);
    ocCallToSub.set(toolCallId, childId);
    if (toolCallId !== childId) ocAliases.set(toolCallId, childId);
    const now = Date.now();
    let sub = ocSubs.get(childId);
    if (!sub) {
      sub = {
        id: childId,
        toolCallId,
        pendingId: toolCallId !== childId ? toolCallId : null,
        title: pending?.title || childId.slice(0, 8),
        typeName: pending?.typeName ?? null,
        task: pending?.prompt ?? null,
        model: pending?.model ?? null,
        background: pending?.background ?? false,
        startedAt: pending?.startedAt ?? new Date().toISOString(),
        endedAt: null,
        lastActivityAt: now,
        state: 'running',
        tools: null,
        tokens: null,
        latest: null,
        output: null,
        reportedStart: false,
        reportedEnd: false,
        liveRecords: [],
        liveSteps: new Map(),
        pendingRole: null,
        pendingText: '',
        cachedRead: null,
      };
      ocSubs.set(childId, sub);
    } else {
      const priorCall = sub.toolCallId;
      sub.toolCallId = toolCallId;
      if (toolCallId !== childId && !sub.pendingId) sub.pendingId = toolCallId;
      sub.lastActivityAt = now;
      if (pending?.title && (sub.title === childId.slice(0, 8) || sub.title === 'Sub-agent')) sub.title = pending.title;
      if (pending?.typeName && !sub.typeName) sub.typeName = pending.typeName;
      if (pending?.prompt && !sub.task) sub.task = pending.prompt;
      if (pending?.model && !sub.model) sub.model = pending.model;
      if (pending?.background) sub.background = true;
      // Only reopen an already-ended sub-agent when a *new* tool call resumes that child session; if the same
      // tool call (or a previously unlinked child) completes after `opencode/session/child_update` already ended it,
      // keep it finished.
      if (allowReopen && sub.reportedEnd && priorCall !== null && priorCall !== toolCallId) {
        sub.reportedStart = false;
        sub.reportedEnd = false;
        sub.state = 'running';
        sub.endedAt = null;
        sub.cachedRead = null;
      }
    }
    if (!sub.reportedEnd) {
      emitOcSubStart(sub);
      publishOcTasks();
    }
    return sub;
  };
  const matchOcPendingForChild = (linkedCall: string | null, title: string | null): string | null => {
    if (linkedCall && ocPending.has(linkedCall)) return linkedCall;
    if (title) {
      const lower = title.toLowerCase();
      const matches = [...ocPending.values()].filter(pending =>
        pending.title.toLowerCase() === lower
        || (pending.title !== 'Sub-agent' && pending.title !== pending.typeName && lower.startsWith(pending.title.toLowerCase())));
      if (matches.length === 1) return matches[0].toolCallId;
    }
    if (ocPending.size === 1) return [...ocPending.keys()][0];
    return null;
  };
  const ensureOcChild = (
    childId: string,
    opts: { title?: string | null; linkedCall?: string | null; background?: boolean; createIfMissing?: boolean },
  ): TrackedOcSub | null => {
    const title = opts.title?.trim() || null;
    let sub = ocSubs.get(childId);
    if (!sub) {
      const matchedCall = matchOcPendingForChild(opts.linkedCall ?? null, title);
      if (matchedCall) {
        sub = promoteOcPending(matchedCall, childId);
      } else if (opts.createIfMissing) {
        sub = {
          id: childId, toolCallId: null, pendingId: null, title: title || childId.slice(0, 8), typeName: null,
          task: null, model: null, background: opts.background ?? false,
          startedAt: new Date().toISOString(), endedAt: null, lastActivityAt: Date.now(), state: 'running',
          tools: null, tokens: null, latest: null, output: null, reportedStart: false, reportedEnd: false,
          liveRecords: [], liveSteps: new Map(), pendingRole: null, pendingText: '', cachedRead: null,
        };
        ocSubs.set(childId, sub);
        emitOcSubStart(sub);
        publishOcTasks();
      } else {
        return null;
      }
    }
    sub.lastActivityAt = Date.now();
    if (title && (sub.title === childId.slice(0, 8) || sub.title === 'Sub-agent')) {
      sub.title = title;
      publishOcTasks();
    }
    return sub;
  };
  const handleOcChildUpdate = (childId: string, params: Record<string, unknown>, update: Record<string, unknown>) => {
    const pMeta = params._meta && typeof params._meta === 'object' ? params._meta as Record<string, unknown> : null;
    const uMeta = update._meta && typeof update._meta === 'object' ? update._meta as Record<string, unknown> : null;
    const uChildMeta = uMeta?.['opencode/child-session'] && typeof uMeta['opencode/child-session'] === 'object'
      ? uMeta['opencode/child-session'] as Record<string, unknown> : null;
    const pChildMeta = pMeta?.['opencode/child-session'] && typeof pMeta['opencode/child-session'] === 'object'
      ? pMeta['opencode/child-session'] as Record<string, unknown> : null;
    const linkedCall = typeof uChildMeta?.toolCallId === 'string' ? uChildMeta.toolCallId
      : typeof pChildMeta?.toolCallId === 'string' ? pChildMeta.toolCallId
        : typeof uMeta?.toolCallId === 'string' ? uMeta.toolCallId
          : typeof pMeta?.toolCallId === 'string' ? pMeta.toolCallId : null;
    const parentMatch = uMeta?.parentSessionId === sessionId || pMeta?.parentSessionId === sessionId
      || uChildMeta?.parentSessionId === sessionId || uChildMeta?.rootSessionId === sessionId
      || pChildMeta?.parentSessionId === sessionId || pChildMeta?.rootSessionId === sessionId;
    const title = typeof params.title === 'string' && params.title.trim() ? params.title.trim()
      : typeof uChildMeta?.title === 'string' && uChildMeta.title.trim() ? uChildMeta.title.trim() : null;
    const sub = ensureOcChild(childId, { title, linkedCall, background: !inTurn && !autonomous, createIfMissing: parentMatch });
    if (!sub) return;
    sub.lastActivityAt = Date.now();
    if (update.sessionUpdate === 'session_info_update' && typeof update.title === 'string' && update.title.trim()) {
      sub.title = update.title.trim();
      publishOcTasks();
      return;
    }
    if (update.sessionUpdate === 'user_message_chunk' || update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk') {
      const role = update.sessionUpdate === 'user_message_chunk' ? 'user' : update.sessionUpdate === 'agent_thought_chunk' ? 'thought' : 'assistant';
      const content = update.content as { type?: unknown; text?: unknown } | undefined;
      if (content?.type !== 'text' || typeof content.text !== 'string') return;
      if (sub.pendingRole !== role) { flushOcChildText(sub); sub.pendingRole = role; }
      sub.pendingText += content.text;
      if (autonomous) scheduleAutonomousSettle();
      return;
    }
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      flushOcChildText(sub);
      const id = typeof update.toolCallId === 'string' && update.toolCallId ? update.toolCallId : '';
      const existing = id ? sub.liveSteps.get(id) : undefined;
      const stepTitle = typeof update.title === 'string' && update.title ? update.title : String(update.name ?? 'tool');
      const output = acpTextFromContent(update.content) ?? (typeof update.rawOutput === 'string' ? update.rawOutput : null);
      const files = acpFilesFromUpdate(update, config.workspace);
      if (existing) {
        if (typeof update.title === 'string' && update.title) existing.title = update.title;
        if (update.kind !== undefined) existing.kind = acpStepKind(update.kind);
        if (update.rawInput !== undefined) existing.input = update.rawInput;
        if (output !== null) existing.output = output;
        if (update.status === 'failed' || update.status === 'completed') existing.status = update.status === 'failed' ? 'failed' : 'ok';
        if (files.length) existing.files = files;
      } else {
        const step: Extract<SubagentRecord, { type: 'step' }> = {
          type: 'step', ...(id ? { id } : {}), kind: acpStepKind(update.kind), title: stepTitle,
          input: update.rawInput ?? null, output, status: update.status === 'failed' ? 'failed' : 'ok', exitCode: null, files,
        };
        if (id) sub.liveSteps.set(id, step);
        sub.liveRecords.push(step);
        sub.tools = (sub.tools ?? 0) + 1;
      }
      if (stepTitle && stepTitle !== 'tool') sub.latest = stepTitle;
      publishOcTasks();
      return;
    }
    if (update.sessionUpdate === 'usage_update' && typeof update.used === 'number' && update.used > 0) {
      sub.tokens = update.used;
      publishOcTasks();
    }
  };
  const handleOcChildNotification = (params: Record<string, unknown>, update: Record<string, unknown> | null) => {
    const childId = sanitizeChildSessionId(params.childSessionId, sessionId);
    if (!childId) return;
    const title = typeof params.title === 'string' && params.title.trim() ? params.title.trim() : null;
    const uMeta = update?._meta && typeof update._meta === 'object' ? update._meta as Record<string, unknown> : null;
    const uChildMeta = uMeta?.['opencode/child-session'] && typeof uMeta['opencode/child-session'] === 'object'
      ? uMeta['opencode/child-session'] as Record<string, unknown> : null;
    const linkedCall = typeof params.toolCallId === 'string' ? params.toolCallId
      : typeof uChildMeta?.toolCallId === 'string' ? uChildMeta.toolCallId
        : typeof uMeta?.toolCallId === 'string' ? uMeta.toolCallId : null;
    if (params.type === 'status') {
      const status = typeof params.status === 'string' ? params.status.toLowerCase() : '';
      if (status === 'created' || status === 'running') {
        const sub = ensureOcChild(childId, { title, linkedCall, background: !inTurn && !autonomous, createIfMissing: true });
        if (!sub) return;
        if (sub.reportedEnd) {
          sub.reportedStart = false;
          sub.reportedEnd = false;
          sub.state = 'running';
          sub.endedAt = null;
          sub.cachedRead = null;
        }
        emitOcSubStart(sub);
        publishOcTasks();
      } else if (status === 'completed' || status === 'interrupted' || status === 'failed') {
        const sub = ensureOcChild(childId, { title, linkedCall, background: !inTurn && !autonomous, createIfMissing: false });
        if (!sub || sub.reportedEnd) return;
        const finalState: 'done' | 'failed' | 'stopped' = status === 'completed' ? 'done' : status === 'interrupted' ? 'stopped' : 'failed';
        finishOcSub(sub, finalState, status === 'failed' ? formatOcChildError(params.error) : null);
      }
      return;
    }
    if (params.type === 'update' && update) {
      const sub = ensureOcChild(childId, { title, linkedCall, background: !inTurn && !autonomous, createIfMissing: true });
      if (sub) handleOcChildUpdate(childId, params, update);
    }
  };
  const ocSubLiveSnapshot = (sub: TrackedOcSub): SubagentRecord[] => {
    const snapshot: SubagentRecord[] = [...sub.liveRecords];
    if (sub.pendingRole === 'thought' && sub.pendingText.trim()) {
      snapshot.push({ type: 'step', kind: 'reasoning', title: 'thinking', input: null, output: sub.pendingText, status: 'ok', exitCode: null, files: [] });
    } else if (sub.pendingRole && sub.pendingRole !== 'thought' && sub.pendingText.trim()) {
      snapshot.push({ type: 'message', role: sub.pendingRole, text: sub.pendingText, at: new Date().toISOString() });
    }
    if (sub.task && !snapshot.some(item => item.type === 'message' && item.role === 'user')) {
      snapshot.unshift({ type: 'message', role: 'user', text: sub.task, at: sub.startedAt });
    }
    return snapshot;
  };
  const ocSubFallbackRecords = (sub: TrackedOcSub | undefined): SubagentRecord[] => {
    if (!sub) return [];
    if (sub.liveRecords.length > 0 || sub.pendingText.trim()) {
      const snapshot = ocSubLiveSnapshot(sub);
      if (sub.output && !snapshot.some(item => item.type === 'message' && item.role === 'assistant')) {
        snapshot.push({ type: 'message', role: 'assistant', text: sub.output, at: sub.endedAt });
      }
      return snapshot;
    }
    const records: SubagentRecord[] = [];
    if (sub.task) records.push({ type: 'message', role: 'user', text: sub.task, at: sub.startedAt });
    if (sub.output) records.push({ type: 'message', role: 'assistant', text: sub.output, at: sub.endedAt });
    return records;
  };
  // One child-session read per sub id: a second ask joins the read already running instead of starting another ACP
  // process, and a failed or empty read is remembered for the throttle window as a good one is.
  const ocChildReads = new Map<string, Promise<SubagentRecord[]>>();
  const ocChildReadMisses = new Map<string, number>();
  const readOcSubagent = async (id: string): Promise<SubagentRecord[]> => {
    const pending = ocPending.get(id);
    if (pending) return pending.prompt ? [{ type: 'message', role: 'user', text: pending.prompt, at: pending.startedAt }] : [];
    const resolvedId = resolveOcSubId(id);
    const sub = ocSubs.get(resolvedId);
    if (sub && !sub.reportedEnd && (sub.liveRecords.length > 0 || sub.pendingText.trim())) {
      return ocSubLiveSnapshot(sub);
    }
    if (sub?.cachedRead && (sub.cachedRead.final || Date.now() - sub.cachedRead.at < OC_CHILD_READ_THROTTLE_MS)) {
      return sub.cachedRead.records;
    }
    const missedAt = ocChildReadMisses.get(resolvedId);
    if (missedAt !== undefined && Date.now() - missedAt < OC_CHILD_READ_THROTTLE_MS) return ocSubFallbackRecords(sub);
    if (!sessionCanLoadOrResume || !sanitizeChildSessionId(resolvedId, sessionId)) return ocSubFallbackRecords(sub);
    let read = ocChildReads.get(resolvedId);
    if (!read) {
      const startedEnded = Boolean(sub?.reportedEnd);
      read = (async () => {
        try {
          const loaded = await readAcpSession(config.provider, config.bin, launchArgs, resolvedId, config.workspace);
          if (loaded.records.length > 0) {
            ocChildReadMisses.delete(resolvedId);
            if (sub) {
              // Only mark the read `final` if the sub-agent was already finished before `readAcpSession` started.
              // If `reportedEnd` flipped while this read was in flight, leave `cachedRead` unset so the next poll
              // fetches the complete final transcript immediately instead of freezing mid-run records.
              if (startedEnded || !sub.reportedEnd) {
                sub.cachedRead = { at: Date.now(), final: startedEnded && sub.reportedEnd, records: loaded.records };
              }
            }
            return loaded.records;
          }
        } catch { /* Fall back to tracked prompt/output when child session cannot be loaded yet. */ }
        ocChildReadMisses.set(resolvedId, Date.now());
        return ocSubFallbackRecords(sub);
      })().finally(() => { ocChildReads.delete(resolvedId); });
      ocChildReads.set(resolvedId, read);
    }
    // A read that outlives the ask keeps running and fills the cache; this caller shows the tracked prompt/output now.
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), OC_CHILD_READ_WAIT_MS);
      timer.unref?.();
    });
    try {
      const records = await Promise.race([read, timedOut]);
      return records ?? ocSubFallbackRecords(sub);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  const scanOcBackgroundCompletion = (chunkText: string) => {
    if (!isOpenCodeLike || !ocSubs.size) return;
    ocUserChunkBuf = (ocUserChunkBuf + chunkText).slice(-8_000);
    const taskTag = /<task\b([^>]*)>/gi;
    let match: RegExpExecArray | null;
    while ((match = taskTag.exec(ocUserChunkBuf)) !== null) {
      const attrs = match[1];
      const idAttr = /\bid="([^"]+)"/i.exec(attrs)?.[1];
      const stateAttr = /\bstate="(completed|error|failed|cancelled)"/i.exec(attrs)?.[1]?.toLowerCase();
      if (!idAttr || !stateAttr) continue;
      const sub = ocSubs.get(idAttr);
      if (!sub || sub.reportedEnd) continue;
      const finalState: 'done' | 'failed' | 'stopped' = stateAttr === 'cancelled' ? 'stopped' : stateAttr === 'completed' ? 'done' : 'failed';
      finishOcSub(sub, finalState, null);
    }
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
      if (!replaying && !replayed) handleOcChildNotification(params, childUpdate);
      return;
    }
    if (message.method !== 'session/update') return;
    const update = params.update as Record<string, unknown> | undefined;
    if (!update || typeof update !== 'object') return;
    if (params.sessionId !== session) {
      if (isOpenCodeLike && typeof params.sessionId === 'string' && params.sessionId) {
        const replayed = (params._meta as { isReplay?: unknown } | undefined)?.isReplay === true
          || (update._meta as { isReplay?: unknown } | undefined)?.isReplay === true;
        if (!replaying && !replayed) handleOcChildUpdate(params.sessionId, params, update);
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
        if (!replaying && !replayed) handleOcChildUpdate(metaChildId, params, update);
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
      if (content?.type === 'text' && typeof content.text === 'string') scanOcBackgroundCompletion(content.text);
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
        if (isAntigravity && content.text.includes('conversation://')) syncAgySubagents(false);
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
      const merged = calls.get(update.toolCallId) ?? update;
      const input = (merged.rawInput ?? merged.args) as Record<string, unknown> | undefined;
      if (update.status === 'failed') {
        const dropAt = pendingSpawns.findIndex(item => item.toolCallId === update.toolCallId);
        if (dropAt >= 0) pendingSpawns.splice(dropAt, 1);
      } else if (!pendingSpawns.some(item => item.toolCallId === update.toolCallId)) {
        pendingSpawns.push({
          toolCallId: update.toolCallId,
          role: typeof input?.Role === 'string' && input.Role.trim() ? input.Role.trim() : null,
          typeName: typeof input?.TypeName === 'string' && input.TypeName.trim() ? input.TypeName.trim() : null,
          prompt: typeof input?.Prompt === 'string' && input.Prompt.trim() ? input.Prompt.trim() : null,
          model: typeof input?.Model === 'string' && input.Model.trim() ? input.Model.trim() : null,
          startedAt: new Date().toISOString(),
        });
      }
      // If a future agy release includes `conversationId` in `rawOutput`, register it immediately even before disk sync.
      const outObj = update.rawOutput && typeof update.rawOutput === 'object' ? update.rawOutput as Record<string, unknown> : null;
      const directId = typeof outObj?.conversationId === 'string' && AGY_SAFE_ID.test(outObj.conversationId) ? outObj.conversationId : '';
      if (directId && !agySubs.has(directId)) {
        const dropAt = pendingSpawns.findIndex(item => item.toolCallId === update.toolCallId);
        const spawn = dropAt >= 0 ? pendingSpawns.splice(dropAt, 1)[0] : null;
        agySubs.set(directId, {
          id: directId, role: spawn?.role ?? null, typeName: spawn?.typeName ?? null,
          task: spawn?.prompt ?? null, model: spawn?.model && spawn.model !== 'inherit' ? spawn.model : null,
          workspace: uriToPath(Array.isArray(outObj?.workspaceUris) ? outObj.workspaceUris[0] : null),
          startedAt: spawn?.startedAt ?? new Date().toISOString(), state: 'running',
          tools: null, tokens: null, latest: null, output: null, reportedStart: false, reportedEnd: false,
        });
      }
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
    const isOcSubagentCall = isOpenCodeLike
      && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')
      && typeof update.toolCallId === 'string';
    const ocToolName = isOcSubagentCall
      ? isOcSubagentCallUpdate(update, calls.get(update.toolCallId as string) ?? update, callName, ocTaskCalls)
      : null;
    if (ocToolName && typeof update.toolCallId === 'string') {
      const toolCallId = update.toolCallId;
      ocTaskCalls.set(toolCallId, ocToolName);
      const merged = calls.get(toolCallId) ?? update;
      const rawIn = merged.rawInput && typeof merged.rawInput === 'object' && !Array.isArray(merged.rawInput)
        ? merged.rawInput as Record<string, unknown> : null;
      const rawOut = merged.rawOutput && typeof merged.rawOutput === 'object' && !Array.isArray(merged.rawOutput)
        ? merged.rawOutput as Record<string, unknown> : null;
      const outputText = acpTextFromContent(update.content) ?? acpTextFromContent(merged.content)
        ?? (typeof update.rawOutput === 'string' ? update.rawOutput : typeof rawOut?.output === 'string' ? rawOut.output : null);
      const typeName = typeof rawIn?.subagent_type === 'string' && rawIn.subagent_type.trim() ? rawIn.subagent_type.trim()
        : typeof rawIn?.agent === 'string' && rawIn.agent.trim() ? rawIn.agent.trim()
          : typeof rawIn?.category === 'string' && rawIn.category.trim() ? rawIn.category.trim() : null;
      const desc = typeof rawIn?.description === 'string' && rawIn.description.trim() ? rawIn.description.trim() : '';
      const rawTitle = typeof merged.title === 'string' && merged.title.trim() && !OC_SUBAGENT_TOOLS.has(merged.title.trim().toLowerCase())
        ? merged.title.trim() : '';
      const title = desc || rawTitle || typeName || 'Sub-agent';
      const prompt = typeof rawIn?.prompt === 'string' && rawIn.prompt.trim() ? rawIn.prompt.trim() : (desc || null);
      const model = extractOcModel(merged.rawOutput, merged.rawInput);
      const background = isOcBackgroundTask(ocToolName, rawIn, rawOut, outputText);
      if (background) ocBackgroundCalls.add(toolCallId);
      const isBg = background || ocBackgroundCalls.has(toolCallId);
      const explicitForeground = !isBg && (update.status === 'completed' || rawOut !== null || Boolean(rawIn && Object.keys(rawIn).length));
      const childId = extractOcSessionId(update, merged, outputText, session) ?? ocCallToSub.get(toolCallId) ?? null;

      if (update.status === 'failed') {
        ocPending.delete(toolCallId);
        if (childId) {
          const sub = ocSubs.get(childId) ?? promoteOcPending(toolCallId, childId);
          sub.title = title;
          if (typeName) sub.typeName = typeName;
          if (prompt && !sub.task) sub.task = prompt;
          if (model) sub.model = model;
          finishOcSub(sub, 'failed', outputText);
        } else {
          publishOcTasks();
        }
      } else if (update.status === 'completed') {
        const targetId = childId ?? toolCallId;
        const sub = promoteOcPending(toolCallId, targetId, false);
        sub.title = title;
        if (typeName) sub.typeName = typeName;
        if (prompt && !sub.task) sub.task = prompt;
        if (model) sub.model = model;
        if (isBg) sub.background = true;
        else if (explicitForeground) sub.background = false;
        if (!sub.reportedEnd) {
          if (sub.background) {
            // Background sub-agent launched: keep it running in `ocSubs` and `callbacks.tasks` so `holdsWork` stays true.
            publishOcTasks();
          } else {
            finishOcSub(sub, 'done', outputText);
          }
        }
      } else if (childId) {
        const sub = promoteOcPending(toolCallId, childId);
        sub.title = title;
        if (typeName) sub.typeName = typeName;
        if (prompt && !sub.task) sub.task = prompt;
        if (model) sub.model = model;
        if (isBg) sub.background = true;
        else if (explicitForeground) sub.background = false;
        if (!sub.reportedEnd) publishOcTasks();
      } else {
        const existingPending = ocPending.get(toolCallId);
        ocPending.set(toolCallId, {
          toolCallId, toolName: ocToolName, title,
          typeName: typeName ?? existingPending?.typeName ?? null,
          prompt: prompt ?? existingPending?.prompt ?? null,
          model: model ?? existingPending?.model ?? null,
          background: isBg || (existingPending?.background ?? false),
          startedAt: existingPending?.startedAt ?? new Date().toISOString(),
          updatedAt: Date.now(),
        });
        publishOcTasks();
      }
    }
    // Companion background tools (`background_output`, `task_output`, `background_cancel`) can reveal that a running
    // OpenCode / Kilo background sub-agent has completed or been cancelled.
    if (isOpenCodeLike && !ocToolName && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') && typeof update.toolCallId === 'string') {
      const normalized = callName.trim().toLowerCase();
      if (OC_SUBAGENT_FOLLOWUP_TOOLS.has(normalized)) ocFollowupCalls.set(update.toolCallId, normalized);
      const followup = ocFollowupCalls.get(update.toolCallId);
      if (followup && (update.status === 'completed' || update.status === 'failed')) {
        const merged = calls.get(update.toolCallId) ?? update;
        const rawIn = merged.rawInput && typeof merged.rawInput === 'object' && !Array.isArray(merged.rawInput)
          ? merged.rawInput as Record<string, unknown> : null;
        const outputText = acpTextFromContent(update.content) ?? acpTextFromContent(merged.content)
          ?? (typeof update.rawOutput === 'string' ? update.rawOutput : null);
        if (followup === 'background_cancel' && rawIn?.all === true) {
          for (const sub of ocSubs.values()) if (!sub.reportedEnd) finishOcSub(sub, 'stopped', null);
        } else {
          const targetId = extractOcSessionId(update, merged, outputText, session);
          const sub = targetId ? ocSubs.get(targetId) : undefined;
          if (sub && !sub.reportedEnd) {
            if (followup === 'background_cancel') {
              finishOcSub(sub, 'stopped', outputText);
            } else if (update.status === 'completed' && !(outputText && /\b(?:still running|status:\s*running|state="running")\b/i.test(outputText))) {
              const failed = Boolean(outputText && /\b(?:status:\s*(?:error|failed)|state="error")\b/i.test(outputText));
              finishOcSub(sub, failed ? 'failed' : 'done', outputText);
            }
          }
        }
      }
    }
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
    const suppressOcCall = Boolean(ocToolName) && (update.status !== 'failed' || Boolean(typeof update.toolCallId === 'string' && ocCallToSub.has(update.toolCallId)));
    if ((!isAgySubagentCall || update.status === 'failed') && !suppressOcCall && !isAgySteps && (!isTodos || update.status === 'failed')) {
      event({ type: 'acp', session_id: session, item: update as unknown as EventItem, ...(replyEnded ? { replyEnded: true as const } : {}) });
    }
    if (isAgySubagentCall || (isAntigravity && (callName === 'manage_subagents' || callName === 'send_message'))) {
      syncAgySubagents(false);
    }
    if (isAntigravity && update.sessionUpdate === 'usage_update' && typeof update.used === 'number' && update.used > 0) {
      resetSegment = true;
      syncAgySubagents(false);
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
        if (isAntigravity) syncAgySubagents(false);
        else if (isOpenCodeLike) publishOcTasks();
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
          if (isAntigravity) syncAgySubagents(false);
          else if (isOpenCodeLike) publishOcTasks();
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
      if (reqSession && isAntigravity && (loadedSubs.has(reqSession) || agySubs.has(reqSession))) {
        const sub = agySubs.get(reqSession);
        const name = sub?.role || sub?.typeName || reqSession.slice(0, 8);
        permit(id, message.params!, { id: reqSession, name }).catch(error => die(error as Error));
        return;
      }
      if (reqSession && isOpenCodeLike && ocSubs.has(reqSession)) {
        const sub = ocSubs.get(reqSession)!;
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
    if (isAntigravity && config.sessionId) {
      for (const existing of listAgySubagents(session)) initialSubIds.add(existing.id);
    }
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
        ? async (id: string) => {
          if (!AGY_SAFE_ID.test(id)) throw new Error('Invalid Antigravity sub-agent id.');
          if (!agySubs.has(id) && !antigravitySubagentInfo(session, id)) {
            throw new Error('There is no such sub-agent in this session.');
          }
          // Live-verified on agy 1.5.24: `session/cancel` targeting the child's conversationId cancels its active step
          // immediately without requiring `session/load` and without canceling the parent turn.
          stoppedSubs.add(id);
          client.send({ method: 'session/cancel', params: { sessionId: id } });
          syncAgySubagents(false);
        }
        : isOpenCodeLike
          ? async (id: string) => {
            const sub = ocSubs.get(resolveOcSubId(id));
            if (!sub || sub.reportedEnd) throw new Error('There is no such running sub-agent in this session.');
            client.send({ method: 'session/cancel', params: { sessionId: sub.id } });
            finishOcSub(sub, 'stopped', null);
          }
          : noBackgroundWork,
      stopAll: isAntigravity
        ? async (options: { sub?: string; agents?: boolean }) => {
          if (options.sub) {
            if (!AGY_SAFE_ID.test(options.sub)) throw new Error('Invalid Antigravity sub-agent id.');
            stoppedSubs.add(options.sub);
            client.send({ method: 'session/cancel', params: { sessionId: options.sub } });
            syncAgySubagents(false);
            return;
          }
          for (const sub of agySubs.values()) {
            if (sub.reportedEnd) continue;
            stoppedSubs.add(sub.id);
            client.send({ method: 'session/cancel', params: { sessionId: sub.id } });
          }
          syncAgySubagents(false);
        }
        : isOpenCodeLike
          ? async (options: { sub?: string; agents?: boolean }) => {
            if (options.sub) {
              const sub = ocSubs.get(resolveOcSubId(options.sub));
              if (sub && !sub.reportedEnd) {
                client.send({ method: 'session/cancel', params: { sessionId: sub.id } });
                finishOcSub(sub, 'stopped', null);
              }
              return;
            }
            for (const sub of ocSubs.values()) {
              if (sub.reportedEnd) continue;
              client.send({ method: 'session/cancel', params: { sessionId: sub.id } });
              finishOcSub(sub, 'stopped', null);
            }
          }
          : noBackgroundWork,
      taskOutput: noBackgroundWork,
      subagent: isAntigravity ? (id => readAntigravitySubagent(id, config.workspace))
        : isOpenCodeLike ? readOcSubagent
          : noBackgroundWork,
      setOption,
      ...(isAntigravity ? {
        messageSubagent: async (id: string, text: string, images: string[] = []) => {
          if (!AGY_SAFE_ID.test(id)) throw new Error('Invalid Antigravity sub-agent id.');
          const meta = antigravitySubagentInfo(session, id);
          const existing = agySubs.get(id);
          if (!existing && !meta) throw new Error('There is no such sub-agent in this session.');
          if (!text.trim() && !images.length) throw new Error('Write a message.');
          if (images.length && !takesImages) throw new Error('This agent does not take images, so nothing was sent.');
          const blocks = await buildPrompt(text, images);
          const subCwd = existing?.workspace ?? meta?.workspace ?? config.workspace;
          if (!loadedSubs.has(id)) {
            if (init.agentCapabilities?.loadSession !== true) {
              throw new Error('This agent cannot load its sub-agent session: it does not offer session/load.');
            }
            // Live-verified on agy 1.5.24: loading a child conversationId on the same `agy acp` process succeeds
            // natively; our notification listener filters `params.sessionId !== session` so replay stays isolated.
            await client.request<Opened | null>('session/load', { sessionId: id, cwd: subCwd, mcpServers }, STARTUP_MS);
            loadedSubs.add(id);
          }
          stoppedSubs.delete(id);
          let sub = agySubs.get(id);
          if (!sub) {
            const child = inspectAgyChild(id);
            sub = {
              id,
              role: meta?.role ?? null,
              typeName: meta?.typeName ?? null,
              task: child.task,
              model: child.model,
              workspace: subCwd,
              startedAt: child.startedAt ?? new Date().toISOString(),
              state: 'running',
              tools: child.tools > 0 ? child.tools : null,
              tokens: child.tokens > 0 ? child.tokens : null,
              latest: child.latest,
              output: child.output,
              reportedStart: true,
              reportedEnd: false,
            };
            agySubs.set(id, sub);
          } else {
            sub.state = 'running';
            sub.reportedEnd = false;
          }
          const promptReq = client.request<PromptResult>('session/prompt', { sessionId: id, prompt: blocks }, null);
          activeSubPrompts.set(id, promptReq);
          syncAgySubagents(false);
          const earlyError = await Promise.race([
            promptReq.then(() => null, (error: Error) => error),
            new Promise<null>(resolve => {
              const timer = setTimeout(() => resolve(null), 150);
              timer.unref?.();
            }),
          ]);
          if (earlyError) {
            if (activeSubPrompts.get(id) === promptReq) activeSubPrompts.delete(id);
            syncAgySubagents(false);
            throw earlyError;
          }
          void promptReq.then(
            result => {
              if (activeSubPrompts.get(id) === promptReq) activeSubPrompts.delete(id);
              if (result?.stopReason === 'cancelled') stoppedSubs.add(id);
              syncAgySubagents(false);
            },
            () => {
              if (activeSubPrompts.get(id) === promptReq) activeSubPrompts.delete(id);
              syncAgySubagents(false);
            },
          );
          return { sessionId: id };
        },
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
          if (isAntigravity) syncAgySubagents(true);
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
      settleForegroundOcSubs(Boolean(failure) || cancelled());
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
        settleForegroundOcSubs(true);
        calls.clear();
        openTools.clear();
      }
    }
  } finally {
    clearAutonomousSettle();
    stopSubPoll();
    callbacks.steerable(null);
    callbacks.controls(null);
    if (sessionOpened && sessionId && canClose && !client.closed) {
      await client.request('session/close', { sessionId }, 2_000).catch(() => {});
    }
    client.close();
  }
}
