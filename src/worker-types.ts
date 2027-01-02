// The worker protocol's shapes: the `start` config, what an adapter can call back, and the event vocabulary the engine
// reads. Claude's SDK messages pass through unchanged, so their fields are listed here loosely.
import type { Access, Agent, AgentCommand as Command, AgentSelector, Approval, ApprovalChoice, OwnSettings, PlanUsage, SubagentRecord } from './contract.ts';
import type { ReviewTarget, ServerAuth, SubagentProgress } from './contract.ts';

import type { ComposeGoalInput } from './contract.ts';
export interface WorkerConfig { nativeGoal?: Omit<ComposeGoalInput, 'action'> }
export interface AdapterControls { composeGoal?(input: ComposeGoalInput): Promise<unknown> }
/** Codex's `/memories`: the thread's memory mode, by `thread/memoryMode/set` on the app-server that holds it (`src/engine.ts`, `setCodexMemories`). */
export interface AdapterControls { memoryMode?(mode: 'enabled' | 'disabled'): Promise<unknown> }
/** The person's rename of the chat, given to a thread as Codex's own rename gives it: `thread/name/set` on the app-server that holds it (`src/engine.ts`, `nameSessions`). */
export interface AdapterControls { setName?(threadId: string, name: string): Promise<unknown> }
export interface WorkerCallbacks {
  autonomousEnded?(failure: Error | null): void;
}
export interface WorkerConfig {
  bin: string;
  /** For an ACP agent: the arguments after its command. Empty for Claude and Codex. */
  args: string[];
  workspace: string;
  /** The first turn's prompt. Each further turn's comes with the worker's `turn` message. */
  prompt: string;
  provider: Agent;
  mode: Access;
  approvalPolicy: Approval;
  model: string | null;
  effort: string | null;
  sessionId: string | null;
  /** The chat's log, which Claude may read without asking. */
  logPath: string;
  /** A side chat's parent's log, which its note names the parent's records by, read without asking as `logPath` is. */
  parentLog?: string;
  /**
   * For a resumed session, what it holds: its last turn that completed, with what a later turn that failed or was stopped
   * may have given it merged in (`derive`); else null. Where a turn asks for the CLI's own and this says the session
   * holds something Poly gave that the session keeps (a Codex thread all of it, a Claude session its model), the adapter
   * gives the CLI's own back.
   */
  held: Pick<WorkerConfig, 'mode' | 'approvalPolicy' | 'model' | 'effort'> | null;
  /** For a resumed Codex session, the thread's own settings as the log kept them (`derive`); else, or where not known, null. */
  own: OwnSettings | null;
  /** The first turn's images, as absolute paths. */
  images: string[];
  /** For an ACP agent: what the user picked among its selectors (`Selection.options`). */
  options: Record<string, string>;
  /**
   * For an ACP session opened again: the values the agent's new sessions open with (`agent-options.json`) and what this chat's earlier
   * turns on it chose, since the session reports what it was left on: a choice gone back to "Default" goes back to those (`acp.ts`).
   */
  left?: { opens: Record<string, string>; chose: Pick<TurnInput, 'model' | 'effort' | 'options' | 'mode' | 'approvalPolicy' | 'plan'>[] };
  /** The agent's name as Poly shows it, for what an ACP agent's adapter says in the chat ("OpenCode doesn't offer …"). */
  name?: string;
  /** A Codex chat's first message, when the thread has no title yet: the adapter makes the title thread. */
  titleFor: string | null;
  /**
   * The project's other folders that exist, besides `workspace`, given by the CLI's own option: Claude Code's
   * `additionalDirectories`; an ACP agent's `additionalDirectories` where it reports the capability; Codex's own
   * `--add-dir`, its `runtimeWorkspaceRoots` `[workspace, ...folders]` on the thread and its sandbox's writable roots
   * (`codex-rs/core/src/config/mod.rs`, `workspace_roots`). Empty for one folder.
   */
  folders: string[];
  /**
   * The switch's note, delivered apart from a turn's message that opens with a slash command, so that the CLI reads
   * the command as one (T3 Code `ContextHandoffDelivery.ts`, `isSlashCommandMessage`): Claude Code's user message with
   * `shouldQuery: false`, Codex's `thread/inject_items`. Absent: the note, if any, opens `prompt`.
   */
  note?: string;
  /** `Selection.speed`: Codex's `serviceTier` on `turn/start`; Claude's `applyFlagSettings({ fastMode })`, null clearing it. Absent: as null. */
  speed?: string | null;
  /** `Selection.plan`: Codex's `collaborationMode`, `plan` in a turn with plan on and `default` once to leave it, none to a thread never in plan (`runCodex`); Claude's permission mode `plan`. */
  plan?: boolean;
  /** The turn is Codex's `review/start` of this target (`delivery` inline) in place of `turn/start`; `prompt` is then empty. */
  review?: ReviewTarget | null;
  /**
   * The session resumed as it stood before a withdrawn turn: Claude resumes at `keep` (`resumeSessionAt`; null, a new
   * session); Codex resumes the thread, then `thread/revert` with `beforeTurnId` `drop`; Antigravity
   * forks the session at its message `keep` (`session/fork`). Each is that turn's `anchor`.
   */
  rewind?: { keep: string | null; drop: string } | null;
  /**
   * A `!` command the user typed (the message after its `!`), in place of a turn with a prompt; `prompt` is then empty.
   * Codex: run by its own `thread/shellCommand`. Claude: run by the worker in the chat's folder, and kept in its session
   * as Claude Code's shell mode keeps one that asks for no reply, as messages that start no request (`claude.ts`,
   * `shellTurn`).
   */
  shell?: string;
  /**
   * Claude's: the uuid the turn's prompt is given under (`SDKUserMessage.uuid`), which names Claude Code's file
   * checkpoint at that message (the `turn` record's `checkpoint`).
   */
  checkpoint?: string;
  /**
   * Codex's approved plan markdown for a fresh thread started via "Yes, clear context and implement"
   * (`thread/prepareApprovedPlan`, `src/codex.ts`).
   */
  approvedPlan?: string;
}

/** A turn's prompt and what it runs with: the first turn's are the `start` config's, each further one's come with `turn`. */
export type TurnInput = Pick<WorkerConfig, 'prompt' | 'mode' | 'approvalPolicy' | 'model' | 'effort' | 'images' | 'options' | 'folders' | 'speed' | 'plan' | 'review' | 'nativeGoal' | 'note' | 'shell' | 'peer' | 'checkpoint' | 'approvedPlan'>;
/**
 * A turn whose message another Poly chat sent (`send_to_chat`, the Poly chats MCP server), for Claude Code alone: the
 * message is stamped as Claude Code's own kind for a message another session sent (`sdk.d.ts`, `SDKMessageOrigin`,
 * `{ kind: 'peer', from, name, fromMode }`), not as the person's typing (`HUMAN`). `from`, the sender's address
 * (`poly:<chat id>`); `name`, its display name; `fromMode`, the sender's permission class, absent where not known.
 */
export interface WorkerConfig { peer?: { from: string; name: string; fromMode?: 'bypass' | 'prompting' } }
/** One MCP server as the CLI reports it, its status in the CLI's own word. */
export interface McpStatus { name: string; status: string }
/**
 * One command of the `/` menu as the agent lists it: the contract's row (`AgentCommand`, `src/contract.ts`) without
 * `disabled`, which is the engine's to add. Claude's `SlashCommand` (`sdk.d.ts:9876-9900`), an ACP agent's
 * `AvailableCommand` (its `input.hint`), and for Codex its `/compact` and each skill `skills/list` names enabled
 * (`codexCommands`, `src/providers.ts`).
 */
export type AgentCommand = Omit<Command, 'disabled'>;
export interface ProviderEvent { tool_use_result?: unknown }
/** Claude Code's `tool_progress` sent every 30 s while a tool runs, whether it says anything or not. */
export interface ProviderEvent { heartbeat?: boolean }
/** Who sent a `relay.remote-message` that is not the user's (`LogRecord`'s `from`). */
export interface ProviderEvent { from?: { name: string; text: string } }
export interface ProviderEvent { displayOnly?: true; hook?: import('./contract.ts').ConversationHook; generated?: { id: string; path?: string; data?: string } }
/** A `relay.notice` of a background sub-agent's end, as Claude Code's terminal shows it (`claude.ts`, `ends`). */
export interface ProviderEvent { agentEnd?: true }
/**
 * `relay.request-closed`: Claude Code withdrew a request it had put to the person (its `control_cancel_request`, which
 * says nothing of why); `server`, the MCP server whose form or link it was. `reason`, added by the engine
 * (`engine.ts` `requestClosed`): `elsewhere` while Remote Control is on, where another device may have answered it,
 * else `withdrawn`.
 */
export interface ProviderEvent { server?: string; reason?: 'elsewhere' | 'withdrawn' }
/**
 * `relay.command`: a `!` command the Claude worker runs for the user (`claude.ts`, `shellTurn`), as the turn's command
 * step: `stage` `started` with `command`, `output` with `delta`, `completed` with `output`, `exitCode` and `outcome`;
 * `kept` with `anchor`, the uuid of the last message the session was given of it, the turn's place in the session.
 */
export interface ProviderEvent { command?: string; output?: string; exitCode?: number | null; outcome?: 'ok' | 'failed' | 'interrupted'; anchor?: string }
/** An ACP agent's word that it waits to ask its provider again, or that the wait is over (`acp.ts` `retryOf`). */
export interface ProviderEvent { retry?: import('./contract.ts').LiveTurn['retry'] }
/** An ACP agent whose `initialize` offers neither `session/load` nor `session/resume` (`acp.ts` `runAcp`), on its session's report. */
export interface ProviderEvent { unresumable?: true }
/**
 * With an ACP `usage_update`: the agent's reply so far is whole. Antigravity ends every model reply with one (T3 Code's
 * `replyEndsWithUsageUpdate`), so the reply is written there and what comes after it, its answer to a message sent into
 * the turn too, is a reply of its own (`src/acp.ts`, `src/turn.ts` `acp`).
 */
export interface ProviderEvent { replyEnded?: true }
/**
 * A side chat's first turn: the process forks `sessionId` by its CLI's own fork, kept, with nothing added
 * (Claude Code's `forkSession`; Codex's `thread/fork`). Where there was no session to fork (`src/engine.ts`, `sideAnew`),
 * a new session, given the switch's note as any is.
 */
export interface WorkerConfig { side?: boolean }
/**
 * An ACP agent's MCP servers for its session, as the protocol's `McpServerStdio` (`session-setup.mdx`): only those the
 * user switched on for that agent (Message other chats, `poly-chats`; computer use, `poly-cua`), given on `session/new`,
 * `session/load`, `session/resume` and `session/fork`. Absent: none.
 */
export interface WorkerConfig { mcpServers?: AcpMcpServer[] }
export interface AcpMcpServer { name: string; command: string; args: string[]; env: { name: string; value: string }[] }
/**
 * An ACP agent's picks made while it works (model, effort, other selectors and the permission choice), applied to its
 * session at once by `session/set_config_option`, which the protocol lets a client send while the agent works.
 */
export interface AdapterControls { setSelection?(input: Partial<TurnInput>): Promise<unknown> }
/**
 * A Claude Code sub-agent continued as a session of its own runs as its own agent type, by the CLI's own
 * `--agent` (`sdk.d.ts`, `Options.agent`), at every start of its process.
 */
export interface WorkerConfig { agentType?: string }
/**
 * The provider a Codex chat's model is on, given by Codex's own means: `modelProvider`, the thread's `modelProvider` at
 * every opening, a maker's table its config defines (the chat's model `<model>@<provider id>`, split by the engine,
 * `provider-catalogue.ts` `codexModel`); `modelCatalog`, that maker's model list, a file named only on this process's
 * `codex app-server` (`-c model_catalog_json`), which gives its thread the models' metadata and leaves every other
 * process's list Codex's own.
 */
export interface WorkerConfig { modelProvider?: string | null; modelCatalog?: string | null }
/**
 * Claude Code's Remote Control (following Zed's `remote-control.ts`), which belongs to the live process and ends with it:
 * on or off, its address (from the turn-on answer), its state as `bridge_state` says it; `error`, the CLI's words where it
 * could not be turned on or off or failed (`detail`); `notice`, a line for the chat between turns too (`conversation_reset`).
 * A partial report changes only what it names.
 */
export interface RemoteState { on?: boolean; url?: string | null; state?: string | null; error?: string | null; notice?: string }
/**
 * `bare`: a process started on the chat's session with no prompt (it reaches no model), for Remote Control. Where
 * that session lacks what the chat's next turn would give it, `note` is that turn's note, given as the process starts, as
 * a user message that runs no turn, before Remote Control goes on; and `fork`, where the session is a resumed one, starts
 * it on a fork of that session (Claude Code's `forkSession`) with this id (its `sessionId`), so that the note is never in
 * the session itself, which the chat's next turn resumes where this process takes no turn, and the chat's log names the
 * fork from its start (`src/engine.ts`, `startBare`, the `remote-fork` record).
 */
export interface WorkerConfig { bare?: 'remote-control'; fork?: string }
export interface AdapterControls { remoteControl?(on: boolean): Promise<RemoteState> }
/**
 * Claude's: its own `rewindFiles` on this process (`sdk.d.ts`, `Query.rewindFiles`), at `checkpoint` in `session`;
 * `{ other: true }` where this process holds another session. With `dryRun`, what it would change.
 */
export interface AdapterControls { rewindFiles?(session: string, checkpoint: string, dryRun: boolean): Promise<ClaudeRewindFiles | { other: true }> }
/**
 * Claude's: its session's conversation taken back, in this process, to before the first of `turns` it holds (Poly's turns
 * since the point kept, in order, each by its prompt's uuid, `checkpoint`, and whether Claude answered it), as Claude Code's
 * terminal takes it back at Esc right after sending and at `/rewind`. Whether nothing of them is left in it.
 */
export interface AdapterControls { rewind?(session: string, turns: { prompt: string | null; answered: boolean }[]): Promise<boolean> }
/** Claude Code's answer to `rewindFiles` (`sdk.d.ts`, `RewindFilesResult`). */
export interface ClaudeRewindFiles { canRewind: boolean; error?: string; filesChanged?: string[]; insertions?: number; deletions?: number; skippedLinks?: number }
/**
 * Claude's: the session's name, by Claude Code's own `rename_session` (`source: 'host'`, the user's rename in the app that
 * hosts it), refused where this process holds another session; `{ other: true }` then.
 */
export interface AdapterControls { renameSession?(session: string, title: string): Promise<{ other: true } | undefined> }
export interface WorkerCallbacks {
  remote(state: RemoteState): void;
  /** Waits for the engine's first turn without a turn's end, for a `bare` process. */
  waitTurn(): Promise<TurnInput | null>;
}

export interface QuestionOption { label: string; description: string; recommended: boolean }
export interface Question {
  id: string;
  header: string;
  question: string;
  options: QuestionOption[];
  multiple: boolean;
  other: boolean;
  secret: boolean;
  link?: string;
}

/** A provider's context reading as an adapter reports it: a snapshot, never cumulative usage. Unreported values are null. */
export interface ContextObservation {
  used: number | null;
  capacity: number | null;
  /** The CLI's own figure, by the CLI's own formula: Codex's percentage left, Claude's percentage used. */
  percent?: number | null;
  sense?: 'left' | 'used';
  lastRequestInput?: number | null;
  cacheTtlMs?: number;
  estimated?: boolean;
  source: string;
  windowKind?: string;
  observedAt: string;
  model?: string | null;
  note?: string;
}

export interface Question { field?: { schema: import('./questions.ts').FieldSchema; required: boolean } }
/** An MCP form's server and its own words (`questions.ts` `elicitationQuestions`), on its first field: the card's lead. */
export interface Question { intro?: { server: string; message: string } }
export interface ProviderEvent { autoReview?: import('./contract.ts').AutoReview }
export interface AdapterControls { approveDenied?(event: Record<string, unknown>, threadId?: string): Promise<unknown> }
/** A user's message to a sub-agent, by its CLI's own means: Codex's `turn/steer` or `turn/start` on its thread, its images
 *  as Codex's input takes them. `images`: absolute paths. */
export interface AdapterControls { messageSubagent?(id: string, text: string, images?: string[]): Promise<unknown> }
/**
 * A permission choice given to the live session at once, a running turn's included, by the CLI's own
 * means (Claude: the Agent SDK's `setPermissionMode`; Codex: `thread/settings/update`). Each throws with the CLI's words.
 */
export interface AdapterControls { setMode?(turn: Pick<TurnInput, 'mode' | 'approvalPolicy' | 'plan'>): Promise<unknown> }
export interface AdapterControls {
  reviewHooks?(selected?: import('./contract.ts').HookTrust[]): Promise<import('./contract.ts').HookInventory>;
  reloadHooks?(keys: string[]): Promise<void>;
}
export interface TaskInfo { canMessage?: boolean }
/** What an adapter reports about the running turn besides events. */
export interface RunMetadata {
  effectiveModel?: string;
  effectiveEffort?: string | null;
  transport?: string;
  usage?: Record<string, unknown>;
  contextUsage?: Partial<ContextObservation>;
  costUSD?: number;
  cliStartedAt?: string;
  sessionReadyAt?: string;
  firstEventAt?: string;
}

/**
 * An approval as the adapter puts it to the user. `kind` is the CLI's own name for what asks (Claude's tool name, Codex's
 * request method); `ExitPlanMode` with `plan` is Claude asking to leave plan mode. `choices` is what the CLI
 * offers, built by the adapter from the CLI's own suggestions or listed decisions, with a `once` and a `deny` always;
 * the adapter keeps what each id stands for and answers the CLI with it. Other fields are the CLI's
 * request, unchanged.
 */
export interface ApprovalAsk {
  id: string; kind: string;
  title?: string | null; description?: string | null;
  choices?: ApprovalChoice[]; defaultDeny?: boolean; note?: boolean;
  sub?: { id: string; name: string } | null;
  plan?: string;
  /** Claude Code's own safety check in Bypass permissions, nothing the person set asking for it (`claude.ts`, `decide`). */
  ownCheck?: boolean;
  [field: string]: unknown;
}
/** The user's answer: `choice` is the `ApprovalChoice.id` taken (absent: plain approve or deny); `note` goes with a refusal. */
export interface ApprovalAnswer { allow: boolean; choice?: string; note?: string }
/**
 * One piece of background work as an adapter reports it: a command, a sub-agent (`agent`) or another task. A command
 * under a sub-agent's thread names that sub-agent in `sub`. `title`: the command line, the sub-agent's name as the CLI
 * reports it, or the task's description.
 */
export interface TaskInfo extends SubagentProgress {
  id: string;
  pendingId?: string;
  kind: 'command' | 'agent' | 'task'; title: string; cwd: string | null; sub: string | null;
  agent?: Agent;
  state: 'running' | 'waiting' | 'done' | 'failed' | 'stopped';
  stoppable: boolean; output: boolean;
}
/** What the engine can ask a live adapter for, between turns too. Each throws with the CLI's words. */
export interface AdapterControls {
  stopTask(id: string): Promise<void>;
  /**
   * Codex: `clean` on the chat's thread, or on the sub-agent's with `sub`; with `agents`, every sub-agent's turn is
   * interrupted. Claude, with `agents`: `stopTask` for each running sub-agent, as its `Ctrl+X Ctrl+K` stops them.
   */
  stopAll(options: { sub?: string; agents?: boolean }): Promise<void>;
  taskOutput(id: string): Promise<string>;
  subagent(id: string): Promise<SubagentRecord[]>;
  /** An ACP agent's selector, set by the agent's own request. */
  setOption(id: string, value: string): Promise<void>;
  /** The session's MCP servers now: Claude's `mcpServerStatus()`, Codex's `mcpServerStatus/list`; an ACP agent has none. */
  mcpStatus(): Promise<McpStatus[]>;
  /** Claude Code's `reconnectMcpServer(name)`; any other agent refuses in words. */
  reconnectMcp(name: string): Promise<void>;
  /**
   * The user's messages given to the running turn (`steer`, by the id each was given) that the agent is asked to
   * drop while they still wait; resolves with those it dropped, in the order asked. Claude: `cancel_async_message` for each
   * (`sdk.d.ts:4022-4028`); any other agent refuses in words.
   */
  takeBack(ids: string[]): Promise<string[]>;
  /**
   * Send now: the user's message given to the running turn (`steer`, by its id) that the agent is asked to take at once.
   * Claude: its interrupt with `send_now` and the message's uuid (`interrupt_send_now_v1`), answering Claude
   * Code's own `send_now`. Codex: `turn/interrupt`, then the messages still waiting as one, in a new turn of the thread
   * (`codex.ts` `joinNotes`), as its screen's Esc sends them. Any other agent refuses in words.
   */
  sendNow(id: string): Promise<SendNowOutcome>;
}
/** The CLI's answer to its Send now: the turn stopped for it, it goes in as the turn runs, or no such message waits. */
export type SendNowOutcome = 'stopped' | 'delivering' | 'nothing_waiting';
/** `sub`: the sub-agent that asks, if one does. */
export interface QuestionAsk { id: string; questions: unknown[]; sub?: { id: string; name: string } | null }

/** What an adapter can call back. It runs one agent process: its first turn, then each further turn it is given. */
export interface WorkerCallbacks {
  event(event: ProviderEvent): void;
  metadata(metadata: RunMetadata): void;
  /** Resolves with what the user chose. With no one to ask (the turn was stopped), `{ allow: false }`. */
  approval(request: ApprovalAsk): Promise<ApprovalAnswer>;
  question(request: QuestionAsk): Promise<string[][] | null>;
  /** Whether the user stopped the running turn. */
  cancelled(): boolean;
  /**
   * What the adapter does the moment Stop arrives for the running turn: the worker calls it once, when the engine's
   * `cancel` comes while a turn runs. So no adapter wakes on a timer to ask `cancelled()`. Null takes it away.
   */
  stopped(handler: (() => void) | null): void;
  /**
   * Set while the turn can take a note from the user, cleared when it cannot. `id` is the engine's for the message (a
   * UUID): the adapter gives it to the CLI as the message's own (Claude's `uuid`, Codex's `clientUserMessageId`), so that
   * `taken` and `takeBack` name it. `joined`: the note is a turn's own prompt, which the worker joined to a turn the
   * agent started by itself, its record the turn's and `id` the worker's own; it is never withdrawn.
   */
  steerable(handler: ((text: string, id: string, joined?: boolean, images?: string[], note?: string, peer?: WorkerConfig['peer']) => Promise<void>) | null): void;
  /**
   * The agent took these notes (by their `steer` id) into its work: Claude Code's `user_message_uuids` on a reply or a
   * result, or its first model request after them; Codex's `userMessage` item that carries the id. Reported once each,
   * before the end of the turn that took them.
   */
  taken(ids: string[]): void;
  /** Claude Code will not run this note (`command_lifecycle` `cancelled`, `refused`, `discarded`). */
  untaken(id: string): void;
  /** The commands the agent lists for the session, whole, each time it reports them (Claude, an ACP agent). */
  commands(list: AgentCommand[]): void;
  /**
   * The running turn is over, as the agent says: `failure` when it did not complete. Resolves with the next turn's
   * prompt and settings, or null when the process is to end.
   */
  turnEnded(failure: Error | null): Promise<TurnInput | null>;
  /** The CLI started a turn by itself, while no turn ran: it is a turn from this moment, until `turnEnded`. */
  turnStarted(): void;
  /**
   * Everything the agent has left running, whole, each time it changes, between turns too: Claude reports every
   * change; Codex is asked when a turn has ended and each minute while any is left, for the chat's thread and each
   * sub-agent's. The engine counts held work from it.
   *
   * A sub-agent's end has one writer: the CLI's own end event (Claude's `task_notification`, Codex's completed
   * `sub_agent` item), which the adapter passes on with `event` BEFORE any list that no longer holds that sub-agent, and a
   * list holds a sub-agent until then. The engine writes the sub-agent's step from that event, once, with its state and
   * what it reported. It writes an end from a list only for a sub-agent that is absent from it with no end event (an end
   * the CLI did not report).
   */
  tasks(list: TaskInfo[]): void;
  /** What the engine can ask this adapter for while its process lives; null when it can take none. */
  controls(handlers: AdapterControls | null): void;
  /** The permission mode the CLI reports for the session, each time it changes (Claude's `system/status`). */
  mode(mode: string): void;
  /**
   * After each permission choice given to a live Claude session, `taken` or refused: the last choice it took, and the mode
   * it is in now, which an approval for the session, or Claude itself, can have moved from that choice.
   */
  holds(choice: Pick<TurnInput, 'mode' | 'approvalPolicy' | 'plan'>, mode: string | null, taken: boolean, ownFrom?: string | null): void;
  /** A live session refused a turn's settings, and the turn never ran (Claude's). */
  refused(): void;
  /**
   * An ACP agent's selectors, whole, each time its session reports them; `opened`, the report of a new session as it
   * opened, before any pick (`src/acp-settings.ts`, `remember`).
   */
  selectors(list: AgentSelector[], opened?: boolean): void;
  /** A plan-usage reading the CLI sent (Claude's `rate_limit_event`, Codex's `account/rateLimits/updated`). */
  usage(reading: PlanUsage): void;
  /** The title the CLI wrote for the session (Claude's own; Codex's title thread). */
  title(text: string): void;
  /**
   * How many tasks Claude has scheduled (wake-ups, loops, crons), as it names them each time it stops by itself; null when
   * that count is in doubt: a turn that could have changed it ended without Claude's own stop.
   */
  scheduled(count: number | null): void;
  /** The MCP servers the CLI reports, whole, each time it does (Claude's `init` `mcp_servers` each turn; Codex's `mcpServer/startupStatus/updated`). */
  mcp(list: McpStatus[]): void;
  /** Whether the agent took `folders` (an ACP agent without `sessionCapabilities.additionalDirectories` did not), once at its session's start. */
  folders(taken: boolean): void;
  /**
   * An ACP agent's process, once at its start: OpenCode or Kilo as it said it is at `initialize` (`src/agent-server.ts`),
   * else null.
   */
  server(report: ServerAuth | null): void;
  /**
   * The folder the CLI's own session works in, each time it names it: Claude Code's `init` `cwd` each turn, and its
   * EnterWorktree's and ExitWorktree's results at once. Codex's and the ACP agents' adapters receive no report of a
   * session's folder changing, so they never call this.
   */
  folder?(folder: string): void;
}

export interface ClaudeBlock {
  type: string;
  text?: string;
  /** A `thinking` block's text (the Messages API's `ThinkingBlock.thinking`); empty where the thinking's display is omitted. */
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

export interface ClaudeMessage { id?: string; content?: ClaudeBlock[]; usage?: Record<string, unknown>; model?: string }

export interface EventItem {
  id?: string;
  type?: string;
  text?: string;
  questions?: unknown;
  command?: unknown;
  aggregated_output?: string;
  exit_code?: number;
  status?: string;
  changes?: unknown;
  tool?: string;
  /** With `mcp_tool_call`: the MCP server the call went to, as Codex names it. */
  server?: string;
  error?: unknown;
  result?: unknown;
  /** With `sub_agent`: the sub-agent as Codex reports it; `id` is its thread id. */
  agent?: { id: string; name: string; path?: string | null; model?: string | null; effort?: string | null; state?: string; tokens?: number | null; tools?: number | null;
    /** The task it was given (its spawn's prompt), so a finished one is named as a live one is. */
    task?: string | null };
  /** With `reasoning`, when Codex says the item started (`item.started`) or completed (`item.completed`), in Unix milliseconds (`startedAtMs`, `completedAtMs`). */
  at?: number;
}

export interface ProviderEvent {
  type: string;
  subtype?: string;
  phase?: string;
  id?: string;
  stage?: string;
  source?: string;
  trigger?: string | null;
  beforeTokens?: unknown;
  afterTokens?: unknown;
  steps?: unknown;
  explanation?: unknown;
  text?: unknown;
  thread_id?: string;
  /** With `thread.started`, for a thread the process started: what Codex said it starts with. */
  own?: OwnSettings;
  item?: EventItem;
  /** Codex's diagnostic text, or a Claude message. */
  message?: string | ClaudeMessage;
  error?: unknown;
  event?: { type?: string; message?: { id?: string }; delta?: { type?: string; text?: string; thinking?: string }; content_block?: { type?: string } };
  session_id?: string;
  uuid?: string;
  compact_metadata?: { trigger?: string; pre_tokens?: number; post_tokens?: number };
  rate_limit_info?: { status?: string; rateLimitType?: string; resetsAt?: number };
  result?: string;
  usage?: Record<string, unknown>;
  errors?: string[];
  is_error?: boolean;
  /** Claude's result: why the turn ended (`sdk.d.ts`, `TerminalReason`: `completed`, `aborted_tools`, …). */
  terminal_reason?: string;
  permission_denials?: { tool_name?: string; tool_use_id?: string }[];
  model?: string;
  parent_tool_use_id?: string | null;
  agent_id?: string;
  tool_use_id?: string;
  /** The sub-agent this event belongs to, where the adapter knows it: Claude's `agent_id`, a Codex sub-agent's thread id. */
  sub?: string;
  /** Codex: a command's output as it comes (`item/commandExecution/outputDelta`), for the step `id`. */
  delta?: string;
}

// ---- The worker's messages (engine ⇄ worker, over IPC) --------------------------------------------------------------

/** Engine to worker. `control` asks the live adapter for something (`AdapterControls`), between turns too. */
export type ParentMessage =
  | { type: 'start'; config: WorkerConfig }
  | { type: 'turn'; turn: TurnInput }
  | { type: 'approval-result'; id: string; answer: ApprovalAnswer }
  | { type: 'question-result'; id: string; answers: string[][] | null }
  /** A message for the running turn. `id` is a UUID: the CLI takes it as the message's own, and `taken` names it. */
  | { type: 'steer'; id: string; text: string;
      /** The message's images, as absolute paths, given to the running turn as its CLI takes them. */
      images?: string[];
      /** Set for another chat's message to Claude (`WorkerConfig.peer`). */
      peer?: WorkerConfig['peer'];
      /** The `turn-end`s the engine has had of this worker: a message for a turn that is over reaches no later one. */
      ended: number }
  /**
   * `mcp-status` answers `McpStatus[]`; `mcp-reconnect` takes the server's name as `arg`; `take-back` takes the
   * waiting messages' `steer` ids as `ids` and answers `string[]`, those the agent dropped; `send-now` takes one
   * such id as `ids` and answers `SendNowOutcome`. `rewind-files` takes the checkpoint as `arg` and `{ session, dryRun }`
   * as `value`; `rewind`, the session as `arg` and the turns as `value`; `rename`, the session as `arg` and the name as `value`. `reload-hooks` takes the hook keys approved
   * in a different Codex process as `ids`.
   */
  | { type: 'control'; id: string; op: 'stop-task' | 'stop-all' | 'task-output' | 'subagent' | 'set-option' | 'mcp-status' | 'mcp-reconnect' | 'take-back' | 'send-now' | 'approve-denied' | 'message-subagent' | 'review-hooks' | 'reload-hooks' | 'compose-goal' | 'remote-control' | 'set-mode' | 'set-selection' | 'memory-mode' | 'set-name' | 'rewind-files' | 'rewind' | 'rename'; arg?: string; value?: string; sub?: string; agents?: boolean; ids?: string[]; images?: string[] }
  | { type: 'cancel' }
  | { type: 'close' };

/**
 * Worker to engine. An `event`, an `approval` or a `question` that carries a sub-agent (`event.sub`, `request.sub`) is sent between
 * turns too, with `idle: true` when no turn runs (a Codex sub-agent's steps and requests can come after
 * the turn that started it has ended). `tasks`, `mode`, `selectors`, `usage` and `title` are sent whenever they come.
 */
export type ChildMessage =
  | { type: 'event'; event: ProviderEvent; idle?: true }
  | { type: 'metadata'; metadata: RunMetadata }
  | { type: 'approval'; request: ApprovalAsk; idle?: true }
  | { type: 'question'; request: QuestionAsk; idle?: true }
  | { type: 'steerable'; value: boolean }
  | { type: 'steer-result'; id: string; ok: boolean; error: string | null }
  | { type: 'control-result'; id: string; ok: boolean; value?: unknown; error?: string }
  | { type: 'turn-start' }
  | { type: 'turn-end'; self: boolean; failure: { message: string; category: string } | null }
  | { type: 'tasks'; list: TaskInfo[] }
  | { type: 'scheduled'; count: number | null }
  | { type: 'mode'; mode: string }
  | { type: 'holds'; choice: Pick<TurnInput, 'mode' | 'approvalPolicy' | 'plan'>; mode: string | null; taken: boolean; ownFrom?: string | null }
  | { type: 'refused' }
  | { type: 'selectors'; list: AgentSelector[]; opened?: true }
  | { type: 'usage'; reading: PlanUsage }
  | { type: 'title'; text: string }
  /** As `WorkerCallbacks.mcp`, whenever it comes. */
  | { type: 'mcp'; list: McpStatus[] }
  /** As `WorkerCallbacks.folders`; `taken` false: the engine writes the notice "{agent} sees only {folder}". */
  | { type: 'folders'; taken: boolean }
  /** As `WorkerCallbacks.server`, once at the process's start. */
  | { type: 'server'; report: ServerAuth | null }
  /** What an ACP agent's `initialize` said of it (`acp.ts` `AcpFacts`), kept by the engine for its `AgentInfo`. */
  | { type: 'facts'; agent: string; facts: import('./acp-client.ts').AcpFacts }
  /**
   * An ACP agent's context reading (`usage_update`) while no turn runs: the meter shows it until the next turn's
   * (`src/engine.ts`, `ChatEntry.idleContext`).
   */
  | { type: 'context'; context: import('./contract.ts').ContextReading; spend: import('./contract.ts').Spend | null }
  /** As `WorkerCallbacks.folder`, whenever it comes: the chat follows its session there (`engine.ts` `follow`). */
  | { type: 'folder'; folder: string }
  /** Claude Code's Remote Control as it now stands, or the CLI's words where it could not be turned on or off. */
  | { type: 'remote'; remote: RemoteState }
  /**
   * As `WorkerCallbacks.taken`. It can come before the `steer-result` of the same id; always before the `turn-end` of the
   * turn that took them. A note of the turn that no `taken` names by its `turn-end` was given to no agent.
   */
  | { type: 'taken'; ids: string[] }
  /** As `WorkerCallbacks.untaken`. */
  | { type: 'untaken'; id: string }
  /** As `WorkerCallbacks.commands`, whenever it comes, between turns too; the whole list, which replaces the last. */
  | { type: 'commands'; list: AgentCommand[] }
  | { type: 'failure'; message: string; category: string }
  | { type: 'adapter-complete' };
