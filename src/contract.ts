// Poly's core contract: the records of a chat's log, the state computed from them, and the engine's
// interface to the server.

/** The two agents Poly runs natively. Any other id is an ACP agent's (`AgentInfo.id`). */
export interface ComposeGoal { threadId: string; objective: string; status: string; tokenBudget: number | null; tokensUsed: number; timeUsedSeconds: number }
export interface ComposeGoalInput { action: 'get' | 'set' | 'clear'; objective?: string; status?: 'active' | 'paused'; tokenBudget?: number | null }
export type ComposeReviewTarget = { type: 'commit'; sha: string; title?: string | null } | { type: 'custom'; instructions: string };
export interface Engine {
  readonly dataDir: string;
  initInstructions(chatId: string, selection: Partial<Selection>): Promise<unknown>;
}
export const AGENTS = ['claude', 'codex'] as const;
export type NativeAgent = (typeof AGENTS)[number];
/** `claude`, `codex`, or the id of an ACP agent. */
export type Agent = string;
/**
 * An agent Poly can run. `installed`: its command was found on the login shell's `PATH`. `custom`: added in Settings.
 * An agent Poly offers and does not find is listed too, with `installed` false and `command` null.
 */
export interface AgentInfo {
  id: string; name: string; kind: 'native' | 'acp'; installed: boolean; command: string | null; args: string[]; custom: boolean;
  /** The agent's own installer, one shell line Settings runs in a terminal on click (`src/providers.ts`, `HARNESSES`); null for a custom agent. */
  install: string | null;
  /** The agent's own command that connects a provider, run in a terminal on click, as written where its bare command on `PATH` is the program Poly runs for the agent, else starting with that program (`src/providers.ts`, `connectLine`), and what its documentation says to type once it runs (`HARNESSES`); null where none is defined. */
  connect: { line: string; then: string | null } | null;
  /** Whether the agent offers a free allowance, as marked in the table of built-in agents (`src/providers.ts`); else false. */
  freeAllowance: boolean;
  /** Whether the agent includes free models of its own (`src/providers.ts`); else false. */
  freeModels: boolean;
  /** The binary path found by searching the login shell's `PATH` and standard locations, regardless of `Settings.programs`; null for a custom agent. */
  found: string | null;
  /** What the message box's ⇧Tab cycles, as the agent's own app's does: its effort (Pi) or its mode (`src/providers.ts`, `HARNESSES`). */
  cycle: 'mode' | 'thought_level';
  /**
   * Where the last process of this agent the engine started said it is an OpenCode or Kilo too old to give its local
   * server a password, or a MiMo Code (none yet takes one, `src/agent-server.ts`): that report; else absent.
   */
  oldServer?: ServerAuth;
  /**
   * For each Poly permission choice, the agent's own mode id that matches it, only the choices it has: its declared table
   * (`HARNESSES` `modes`, `src/providers.ts`), less an id its session or settings read last reported it does not offer
   * (`agent-options.json`). Antigravity's is the one `src/acp.ts` applies (`modeFor`). Absent for Claude, Codex and an
   * agent with none.
   */
  modes?: { read?: string; plan?: string; manual?: string; edits?: string; auto?: string; full?: string };
  /** The agent's mode ids that run without asking (Hermes `dont_ask`): the page treats picking one as Full access. */
  fullModes?: string[];
  /** The agent's own terminal resume command, `{session}` where the session id goes, from its own docs or source. */
  resume?: string;
  /** The `sessionCapabilities` (and `loadSession`) of the agent's last `initialize` on this machine (`agent-options.json`). */
  session?: { fork?: boolean; delete?: boolean; list?: boolean; resume?: boolean; load?: boolean };
  /** The `promptCapabilities` of the agent's last `initialize` on this machine. */
  prompt?: { image?: boolean; embeddedContext?: boolean };
  /**
   * The agent's own sign-in command, one shell line for a terminal sheet: from its last `initialize`'s `authMethods`
   * (`_meta["terminal-auth"]`, else a `terminal` method's `args`), else its `HARNESSES` / native sign-in or connect line
   * (with `fixed` entries overriding broken `authMethods`), with optional headless `remoteCommand` for SSH hosts, `logout`
   * command for signing out / swapping accounts, and what to type once that runs (`then`); null where none.
   */
  signIn?: { command: string; remoteCommand?: string; logout?: string; label: string; then?: string } | null;
  /** The `agentInfo.version` of its last `initialize` on this machine (Grok: its `_meta.agentVersion`). */
  version?: string;
  /**
   * Where that version is an archived program's that installs the agent's command (the Kimi CLI's 1.x `kimi` for Kimi
   * Code, `src/providers.ts` `archivedAs`): its name and version; else absent.
   */
  archived?: { name: string; version: string };
  /** What the agent's own package says it needs to run, where its process says nothing of it (DeepSeek Harness's Node.js). */
  needs?: string;
  /** False where the agent ignores the MCP servers a client gives its session (Pi): Message other chats cannot reach it. */
  clientMcp?: false;
  /**
   * True where Full access is a launch setting of the agent's own rather than a mode: Antigravity's
   * `--dangerously-skip-permissions`, OpenCode's and Kilo's allow-everything permission configuration in its process's
   * environment. The page offers Full access for it as for Claude and Codex; a change to or from it starts a new process on
   * the same session at the next turn (the running turn keeps what it runs with).
   */
  fullLaunch?: true;
}
/**
 * OpenCode, Kilo or MiMo Code, as a process Poly started said it is at `initialize` (`agentInfo`): its name and version, the
 * version from which its own ACP side sends its local server a password (empty where none does yet: MiMo Code), and whether
 * this one does, and so gets one.
 */
export interface ServerAuth { name: string; version: string; minimum: string; on: boolean }
/** An ACP agent added by its command ("Add an agent…"). */
export interface CustomAgent { id: string; name: string; command: string; args: string[] }
/** `read`: a chat's Read only as saved before each agent's own modes; read as `permission-modes.ts` `settled` gives it. */
export type Access = 'read' | 'edit';
/**
 * A permission choice, one meaning for every agent, each running it as its own CLI's mode (`permission-modes.ts`), so a
 * switch carries it as the closest mode and never a more permissive one. `cli`: nothing is given, so the CLI
 * runs as the user configured it. `manual` asks before edits: Claude Code's `default` (Manual), Codex's Read Only
 * (`:read-only`, on-request), Antigravity's `default`. `edits` edits the workspace without asking: Claude Code's
 * `acceptEdits`, Codex's Ask for approval (`:workspace`, on-request), Antigravity's `accept-edits`. `auto` a model
 * approves: Claude Code's `auto`, Codex's Approve for me (`:workspace` with its `auto_review` reviewer), Antigravity's
 * `auto`. `full` nothing asks: Claude Code's `bypassPermissions` (its process started with
 * `allowDangerouslySkipPermissions`), Codex's Full Access (`:danger-full-access`, approval `never`), Antigravity's
 * `--dangerously-skip-permissions`. `profile:<id>`: one of the person's own Codex permission profiles, which another
 * agent runs as `manual`. A chat saved before these may read `ask` (`permission-modes.ts` `levelOf`).
 */
export type Approval = 'cli' | 'manual' | 'edits' | 'auto' | 'full' | `profile:${string}`;

/** What a turn runs with. `model` and `effort` null mean the CLI's own default. */
export interface Engine {
  observeConversationUsage(agent: Agent, reading: PlanUsage | null, account?: UsageAccount | null): void;
  /** `trace`: with Trace View's per-turn facts (`ConversationNavigation.agent` on), asked only while it is on. */
  conversationNavigation(chatId: string, window?: boolean, all?: boolean, trace?: boolean): Promise<ConversationNavigation[]>;
  /** `skipped`: files outside the checkout that the turn changed, which Git cannot apply and are left as they are. */
  applyConversationPatch(chatId: string, turn: string, undo: boolean): Promise<{ skipped: string[] }>;
  forkConflictedConversation(chatId: string): Promise<ChatSummary>;
  /** `agent`: the side chat's agent; when absent, uses the chat's own agent (its CLI's own fork); when different, starts a new session with the switch handoff note. */
  createSideConversation(chatId: string, agent?: Agent): Promise<ChatSummary>;
  /** Promotes a side chat to a standalone main chat, or attaches a chat as another main chat's side chat. */
  promoteSideChat(chatId: string): Promise<ChatSummary>;
  attachSideChat(chatId: string, parentId: string): Promise<ChatSummary>;
  /** Waits for pending chat log writes to reach disk before acknowledging stop/decision HTTP responses. */
  flushChat?(chatId: string): Promise<void>;
}
export interface ConversationPatch { turn: string; patch: string; cwd: string; undone: boolean }
/** A hook run as its CLI reports it (`src/final-conversation/hooks.ts`): `output`, what the run said to the person;
 *  `statusMessage`, the text Codex shows while the run is at work; `at`, when the engine heard a run start; `message`, of
 *  a run that refused or stopped a message, which one: `prompt`, the turn's own; the id of one sent into the turn; null,
 *  none of the chat's messages was kept from the agent; absent, not known. */
export interface ConversationHook { id: string; event: string; name: string; status: string; output: string; source?: string; statusMessage?: string; at?: string; message?: string | null }
/** A turn's hook runs as stored in one record: identical runs are collapsed with a count (absent means one). */
export interface ConversationHookRun { event: string; name: string; status: string; source?: string; output?: string; count?: number }
/** The rail's row of one of the person's messages: `files`, the paths its turn's steps changed (as each step keeps
 * them: absolute, or relative to the chat's folder); `images`, the names of the images its agent made (the chat's
 * `images` route serves them); `reply`, the turn's last reply as written (Markdown), cut on a word near 300 characters,
 * a running turn's the last it has finished so far, absent where it has none. */
export interface ConversationNavigation {
  turn: string; message: string; text: string; files: string[]; images: string[]; reply?: string; seq?: number;
  /** Deterministic trace & causality metadata derived from the chat log (zero LLM calls). */
  agent?: Agent | null;
  switched?: boolean;
  switchedFrom?: Agent;
  failed?: boolean;
  retries?: number;
  reads?: string[];
  errors?: string[];
  subagents?: { id: string; name: string }[];
  reasoningCount?: number;
  tokens?: number | null;
  pinned?: boolean;
  briefTurns?: string[];
  /**
   * Trace View's row of a turn with no message the person typed (a switch at a usage limit, a plain Continue), asked only
   * with Trace View on: `message` and `text` empty, `seq` its `turn-end`'s (the last record of it so far while it runs).
   */
  turnOnly?: true;
}
/**
 * A user-pinned text excerpt carried into `<pinned-context>` in every note Poly sends that is not a same-agent resume (a
 * switch, a return, a new session of the same agent; `engine.ts` `noteText`). `sourceAgent`, `sourceAt`: the pinned
 * record's agent and time; `sourceFrom`: the chat that sent a peer message (its `from.name`); `parent`: a side chat's pin
 * of its parent's record, `recordSeq` that log's number; `fits`: whether a note carries it within its 16,000 bytes
 * (`brief.ts` `pinFits`), on `ChatState.briefPins`, `briefPins` and `BriefPreview.pins`.
 */
export interface BriefPin {
  id: string;
  recordSeq: number;
  quote: string;
  role: 'user' | 'assistant' | 'step';
  at: string;
  sourceAgent?: Agent | null;
  sourceAt?: string;
  sourceFrom?: string;
  parent?: true;
  fits?: boolean;
}
export interface RecordRange {
  after?: number; before?: number; limit?: number; window?: boolean; messageId?: string; turnId?: string;
  briefs?: string; prompts?: string; history?: boolean; changes?: 'last';
}
export interface RecordPage { records: LogRecord[]; more: boolean; firstSeq?: number; importedTurn?: string; worked?: boolean }
/** Active cross-harness sub-agent shown nested under its parent chat row in the sidebar. */
export interface LiveSubagentSummary { id: string; agent: Agent; title: string; state: 'running' | 'waiting' }
/** A side chat names its parent (and parent title for History); the UI keeps it separate from its project's chats, and the sidebar draws it only when pinned or nested under its parent chat. */
export interface ChatSummary { sideParent?: string; sideParentTitle?: string | null; liveSubagents?: LiveSubagentSummary[] }
/** What a sub-agent or a piece of background work is doing, as its CLI reports it; each field is absent or null where the CLI gives none. */
export interface SubagentProgress {
  /** When it started and ended, UTC ISO 8601: the row's elapsed time. */
  startedAt?: string | null; endedAt?: string | null;
  /** Its latest tool (a sub-agent's: Claude's `last_tool_name`, Codex's last item) or a command's latest output line. */
  latest?: string | null;
  /** Its tool uses and tokens so far (Claude's `task_progress` and `task_notification` `usage`; Codex's sub-agent thread's own). */
  tools?: number | null; tokens?: number | null;
  /** A sub-agent's kind as its CLI names it ("general-purpose", "Explore"; Codex's agent path), and the task it was given. */
  type?: string | null; task?: string | null;
}
export interface BackgroundTask extends SubagentProgress {}
export interface EndedSubagent extends SubagentProgress {
  /** Its CLI takes a message for it now (Codex's live sub-agent thread that accepts direct input). A Claude Code sub-agent
   *  is messaged in a session of its own instead (`Engine.subagentSession`). */
  canMessage?: boolean;
}
/** A persisted side chat belonging to a chat (on any agent): its own chat id, agent, title, running status, and last activity timestamp. */
export interface SideChat { id: string; agent: string | null; title: string; status: 'idle' | 'running' | 'waiting'; at: string }
/**
 * A file a rewind changed (`restore`'s `files`): its absolute path; what it was just before, a file (its `mode`, kept as
 * `backup`, its name in the rewind's folder), a symbolic link (its `target`) or nothing; and a SHA-256 of what the rewind
 * left (`link:` and the target for a link), null where it left nothing.
 */
export interface RewoundFile { path: string; before: 'file' | 'link' | 'none'; mode?: number; target?: string; backup?: number; after: string | null }
/** The last rewind of the chat, while it can still be undone (no turn has begun since). */
export interface Rewound { rewind: string; turn: string; code: boolean; conversation: boolean; at: string }
/**
 * One point the chat can go back to: the start of a turn that is not withdrawn, nor an import. `message` and `text` are
 * the person's message it began with (`Continue` for a Continue); neither for one the agent, a review or a limit began.
 */
export interface Checkpoint {
  turn: string; message: string | null; text: string; at: string; agent: string;
  /** How many files the turn changed: in the chat's folders, from Git (`turnFiles`); else the files Claude's edit tools changed. */
  files: number;
  /** The chat can go back to before this turn: no turn is running. */
  ready: boolean;
}
/** One file of a rewind, and what happens to it. `during`: Git saw it change while one of the chat's turns ran, whoever changed it. */
export interface RewindFile { path: string; action: 'restore' | 'remove' | 'recreate'; during?: true }
/**
 * What a rewind would do, returned when requested with `preview`: `files`, each file the chat's agents edited; `others`, every
 * other that differs from then, whoever or whatever changed it, which stays unless named in `also`; how many messages leave
 * the conversation (`messagesIn`). `refused`: Claude Code's words for each session whose files it will not restore. `lost`:
 * files no copy was kept of, which stay. `own`: those that go back by Claude Code's copy alone, to before Claude's first edit
 * of each since then. `unseen`: the chat's folder has no snapshot from then, so only such copies can go back there.
 * `working`: a sub-agent of the chat's is still at work, and may change files after the rewind.
 */
export interface RewindPreview { files: RewindFile[]; others?: RewindFile[]; messages: number; refused?: string[]; lost?: string[]; own?: string[]; unseen?: true; working?: true }
/** Result of a completed rewind, including the turn's original message for the UI to restore into the composer. */
export interface RewindAnswer { rewind: string; text: string | null; images: string[]; imageNames: string[] }
/** At a usage limit, what the chat can do: the exhausted agent and model, when its window resets, and alternative models offered by the same agent. */
export interface LimitState {
  agent: Agent; model: string | null; resetsAt: string | null; models: string[];
  /** What the limited turn ran on: `plan`, its plan's one name (`Spend.plan`'s: "Z.AI Coding Plan"), else null; `provider`,
   *  its provider's name ("OpenCode Zen", a maker's for Claude Code or Codex on one), else null (the CLI's own account). */
  plan: string | null; provider: string | null;
  /** Each other installed agent that may go on, with the model it would (null: its own default); none whose only way on is a
   *  maker or plan the chat's current run of limit-ended turns spent (`engine.ts` `limitOf`, `onSpent`). */
  ways: Partial<Record<Agent, string | null>>;
}
/** One working tree of a project's repository (`src/worktree.ts` `WorkingTree`): its top folder, branch, commit, whether it is the main checkout, and its display name. */
export interface ProjectTree { top: string; branch: string | null; head: string | null; primary: boolean; name: string; prunable: boolean; locked?: boolean; lockReason?: string | null }
/** One CLI session a chat holds or held, oldest first. */
export interface ChatSession {
  agent: Agent; id: string; folder: string; at: string;
  /** `chat`: the chat's own; `side`: one of its side chats' (`chat` names it); `current`: the session the agent's next turn resumes. */
  kind: 'chat' | 'side'; chat: string; current: boolean;
}
/** Deleting a chat optionally deletes its CLI sessions through each CLI (off by default); SITREP integration settings by URL. */
export interface Settings {
  /**
   * "Never ask in Bypass permissions": Claude Code's own safety checks in that mode (a removal it cannot tell is safe) are
   * approved unasked, on every machine; the person's own ask rules and hooks still ask. Absent until chosen: then as the
   * CLI's own switch says on that machine (`settings-service.ts` `bypassNeverAsks`).
   */
  bypassNeverAsks?: boolean;
  deleteAgentHistory?: boolean;
  /** Automatically continue chats that were actively running when Poly shut down cleanly (never after a crash). Default true. */
  resumeOnRestart?: boolean;
  /** Whether the built-in Continue prompt is enabled; when false, restart auto-resume and prompts stay off across all hosts. Default true. */
  continueEnabled?: boolean;
  /**
   * What the person is told of, on this Mac and a paired phone alike: a chat that finished (`background`: only while Poly is
   * not in front), one that needs an approval, asks a question, or failed or is stuck, and how many minutes of silence
   * mark a running turn stuck (`stuckMinutes`: 0 for never; absent: 45). Absent: `NOTIFICATIONS`.
   */
  notifications?: { finished: 'never' | 'background' | 'always'; approvals: boolean; questions: boolean; problems: boolean; stuckMinutes?: number };
  /**
   * What the page keeps that changes what an agent is sent, what Git or the Mac does, or what is asked first, by the page's
   * own names (`PAGE_SETTINGS_KEYS`): one choice for the Mac's page and every paired phone's. A patch's names replace, null
   * clears one.
   */
  page?: Partial<Record<(typeof PAGE_SETTINGS_KEYS)[number], unknown>>;
  /** How many messages chats may send each other with no message from a person between, before the next is refused; 0, or absent, never. */
  chatMessageLimit?: number;
  sitrep?: { on: boolean; url: string };
  /**
   * A provider the CLI already knows, chosen in Poly and passed at each launch of its CLI by the CLI's own means, never
   * written into its files: Claude Code's env keys; Codex's thread `modelProvider`, one its config defines. Absent or
   * `account`: nothing is passed.
   */
  provider?: { claude?: { kind: 'account' | 'bedrock' | 'vertex' | 'gateway'; baseUrl?: string }; codex?: { modelProvider: string } };
  /** Opt-in native Claude Code `--chrome` flag (`extraArgs: { chrome: null }`); default false. */
  claudeChrome?: boolean;
}
/** SITREP connection status: off, connected, or unreachable; its dashboard URL; and error details if unreachable or gated behind sign-in. */
export interface SitrepStatus { state: 'off' | 'connected' | 'unreachable'; url: string | null; dashboard: string | null; error: string | null }
/**
 * A session's trace as SITREP gives it (`GET /api/fleet/sessions/:id` and `…/rows`, SITREP's
 * `SessionView` and `RowView`): its state and totals, its agents (each with its page in SITREP), and its rows, the spans
 * of its turns, model requests and tool calls in order (`t0`, `t1` ms on the reporting machine's clock; `t1` null while
 * one runs). `more`: older rows SITREP keeps that are not here.
 */
export interface SitrepTrace {
  status: string; model: string | null; costUsd: number | null; tokensTotal: number | null; startedAt: number; lastActivityAt: number | null;
  toolFailures: number | null; stuck: boolean;
  agents: { id: string; url: string; parentId: string | null; type: string; name: string | null; description: string; status: string; model: string | null; startedAt: number; endedAt: number | null }[];
  rows: { id: string; kind: string; agentId: string | null; t0: number; t1: number | null; model?: string | null; tool?: string; outcome?: string | null; exit?: number | null; tokens?: unknown; end?: unknown; count?: number }[];
  more: boolean;
}
/**
 * A chat's sessions in SITREP: each one's page there (`url`) and its trace. `gated`: SITREP asks for a sign-in to view
 * (its `viewGate` answered 401), so no trace and no session's address can be read, and the page offers its dashboard.
 */
export interface ChatSitrep extends SitrepStatus {
  gated: boolean;
  sessions: { agent: Agent; session: string; url: string | null; trace: SitrepTrace | null }[];
}
export interface ChatSummary {
  /** How many shells the chat holds: a chat with terminals and no message stays listed. */
  terminals?: number;
  /** When the running turn began, or, between turns, the oldest work that will wake the chat; absent while it does not work ("Working 12s"). */
  since?: string | null;
  /** Whether the chat holds active work that archiving, deleting, or quitting would stop (`engine.ts` `chatWork`). */
  holdsWork?: boolean;
  /** Claude Code's Remote Control while it is on, or as it last stood; null where never on. */
  remote?: { on: boolean; url: string | null; state: string | null } | null;
  /** Size of a Poly chat's log in bytes for History (`historyChats` only). */
  size?: number;
  /** Whether the chat was interrupted by this engine's most recent restart (until resumed, archived, or dismissed). */
  restartCut?: true;
  /** The chat a fork was made from, by its current title, while that chat exists (`engine.ts` `forkedFromOf`). */
  forkedFrom?: { chat: string; title: string } | null;
}
export interface ChatCheckout {
  /** The Git working tree the chat works in: its top folder (omitted when it is the project's own), its display name, and whether it is the main checkout. */
  tree?: { root?: string; name: string; primary: boolean } | null;
  /** True whenever the chat's working directory does not exist on disk (Poly worktree, external worktree, or regular local folder). */
  missing?: boolean;
}
export interface ChatState {
  /** An agent session's queue (`ChatSummary.followUps`), whose summary no project's list holds; absent in a regular chat. */
  followUps?: FollowUp[];
  followUpsPaused?: boolean;
  followUpsPausedReason?: 'interrupted' | 'restart';
  /** True when the chat's current working directory does not exist on disk. */
  folderMissing?: boolean;
  /** The chat's persisted side chats, oldest first. */
  sides?: SideChat[];
  /**
   * The CLI sessions the chat and its side chats hold, as `GET /api/chats/:id/sessions` answers them, included with every
   * `chat` event: a side chat's record (its first session's among them) sends its parent's `chat` event too.
   */
  sessions?: ChatSession[];
  /** The last rewind while it can be undone. */
  rewound?: Rewound | null;
  /** Every turn excluded from the conversation (from edits or rewinds), computed from `rewind` and `rewind-undo` records. */
  withdrawn?: string[];
  /** Scheduled time to automatically send Continue on the chat's own agent when its usage window resets; null when none is scheduled. */
  resumeAt?: string | null;
  /** The usage limit the last turn stopped at, while no turn is running; else null. */
  limit?: LimitState | null;
  /** The pins the chat's next note carries, in its order (a side chat's parent's first), each with `fits`; absent with none. */
  briefPins?: BriefPin[];
  /**
   * With `briefPins` only: what the next send to the selected agent does with them: `quiet`, carries no note with them (a
   * same-agent resume, a turn of that agent running, Remote Control's process holding the note); `going`, carries them in
   * its note; `edited`, carries the person's edited note instead.
   */
  pinState?: 'quiet' | 'going' | 'edited';
  /** With `briefPins` only: the chat's last note, where it carried pins (`brief` record `pins`): its turn's agent, its time, how many. */
  pinsSent?: { agent: Agent; at: string; count: number };
}
export interface BriefPreview {
  /** Whether the text is a user-edited override of the next handoff note, sent in place of the generated one. */
  edited?: boolean;
  /** How many turns began after that edit, which stands until the switch that sends it or Reset; absent when none. */
  editTurns?: number;
  /** User-authored notes kept with the chat and carried in every switch handoff note. */
  notes?: string;
  /** The pins the next note carries (`ChatState.briefPins`), each with `fits`. */
  pins?: BriefPin[];
}
/** Additional fields History attaches to a CLI session. */
export interface HistorySession {
  /** The chat whose log names this session; null for none. */
  chat: string | null;
  /** Its folder is gone. */
  gone: boolean;
}
export interface CliSession {
  size?: number | null; messages?: number | null; kind?: 'terminal' | 'script' | 'exec' | 'app' | 'ide' | 'subagent' | 'other';
  archived?: boolean; parent?: string | null; log?: string | null; model?: string | null; worktree?: { main: string; name: string } | null;
}
/** Chat notes, sessions, rewind, usage, SITREP, Remote Control, and worktree methods. */
export interface Engine {
  /** The user's own notes on the chat. */
  chatNotes(chatId: string, text?: string): Promise<{ text: string }>;
  /** The pins the chat's next note carries (`ChatState.briefPins`). */
  briefPins(chatId: string): Promise<BriefPin[]>;
  /** Pins a selected excerpt (by `recordSeq` and `quote`) for the next agent switch; `parent`: of a side chat's parent's record. */
  pinBrief(chatId: string, input: { recordSeq: number; quote: string; role?: 'user' | 'assistant' | 'step'; parent?: boolean }): Promise<BriefPin>;
  /** Removes a previously pinned switch-brief excerpt by id. */
  unpinBrief(chatId: string, id: string): Promise<void>;
  /** Sets or clears the user's edited next handoff note to `agent`; null drops the edit. Returns the updated preview. */
  editBrief(chatId: string, agent: Agent, text: string | null): Promise<BriefPreview>;
  /** The CLI sessions the chat holds and held. */
  chatSessions(chatId: string): Promise<ChatSession[]>;
  /** Deletes a CLI session through its own CLI; refuses if a chat currently holds it. */
  deleteSession(session: { agent: HistoryAgent; id: string; folder: string }): Promise<void>;
  /** Archives or unarchives a Codex thread through Codex's own `thread/archive` and `thread/unarchive`. */
  archiveSession(session: { agent: HistoryAgent; id: string; folder: string }, archived: boolean): Promise<void>;
  /** Reveals the session's log file in Finder, using the path from History's last listing. */
  revealSessionLog(session: { agent: HistoryAgent; id: string; folder: string }): Promise<void>;
  /** Restores a recently deleted chat while its CLI session deletion is still pending. */
  restoreDeletedChat(chatId?: string): Promise<ChatSummary>;
  /** Returns the CLI's command to resume a sub-agent's session in a terminal. */
  subagentResumeCommand(chatId: string, subId: string): Promise<{ command: string; cwd: string }>;
  /** Lists available rewind checkpoints for the chat. */
  checkpoints(chatId: string): Promise<Checkpoint[]>;
  rewind(chatId: string, input: { turn: string; code: boolean; conversation: boolean; preview?: boolean; also?: string[]; expected?: string[] }): Promise<RewindPreview | RewindAnswer>;
  undoRewind(chatId: string, rewind: string): Promise<void>;
  /** Toggles automatic Continue when the usage limit window resets. */
  continueAtReset(chatId: string, on: boolean): Promise<ChatState>;
  /** SITREP's connection state, and a chat's sessions in it. */
  sitrep(): Promise<SitrepStatus>;
  chatSitrep(chatId: string): Promise<ChatSitrep>;
  /** History's resume command for a session: uses the chat's own (`resumeCommand`, ending its process first) when a chat holds it. */
  historyResume(session: { agent: HistoryAgent; id: string; folder: string }): Promise<{ command: string }>;
  /** Chat logs that could not be read at startup, each with its error reason; the rest loaded normally. */
  unreadableChats(): { file: string; error: string }[];
  /** Dismisses the restart-interrupted marker for the given chats (or all currently marked chats when omitted). */
  dismissRestartCut(chatIds?: string[]): number;
  /** Toggles Claude Code's Remote Control for the chat via the CLI's own request; refused for other agents. */
  remoteControl(chatId: string, on: boolean): Promise<ChatSummary>;
  /** Every non-prunable working tree of the repositories in the project's folders, deduplicated by top folder. */
  projectTrees(projectId: string): Promise<ProjectTree[]>;
  /** Creates an empty chat whose working folder is `folder`, one of the project's folders or a working tree of its repository. */
  createChatIn(projectId: string, folder: string): Promise<ChatSummary>;
}
export interface Selection {
  agent: Agent;
  model: string | null;
  effort: string | null;
  access: Access;
  approval: Approval;
  /**
   * For an ACP agent only: what the user picked among the selectors the agent reports, by selector id
   * (`AgentSelector.id`). `access` and `approval` are not given to an ACP agent.
   */
  options?: Record<string, string>;
  /** Codex's service tier id as its `model/list` names it (`serviceTiers[].id`), or Claude's `fast` (its `fastMode`); absent or null for the CLI default. */
  speed?: string | null;
  /**
   * The agent's own plan mode, over the choice in `approval`, which it keeps: Claude Code's permission mode `plan`,
   * Antigravity's mode `plan`, Codex's `collaborationMode` `plan` (its permissions still `approval`'s); absent means off.
   */
  plan?: boolean;
}

// ---- The log: `chats/<chat id>.jsonl`, one record per line, appended only by the engine ----------------------------

/**
 * `search`: Codex's web search. `image`: an image Codex viewed. `agent`: a sub-agent the chat's agent started.
 * `reasoning`: the agent's reasoning as its CLI reports it: Codex's `reasoning` item (`summary`), Claude's `thinking` block.
 */
export type StepKind = 'command' | 'file-change' | 'tool' | 'plan' | 'search' | 'image' | 'agent' | 'reasoning';
/**
 * `session-gone`: the CLI no longer has the session (the turn went on in a new one, given the note);
 * `session-archived`, Codex's thread is archived (offer "Unarchive and resume"); `session-busy`, the thread is open in
 * another client. The session is kept for the last two, and for every other failure.
 */
export type ErrorCategory = 'limit' | 'not-installed' | 'interrupted' | 'restart' | 'other' | 'session-gone' | 'session-archived' | 'session-busy';
export type TurnStatus = 'completed' | 'failed' | 'interrupted';
export type SessionMode = 'new' | 'resume';
export type BriefKind = 'none' | 'full' | 'delta';
export interface PlanStep { text: string; status: 'done' | 'active' | 'pending' }
/** Compact progress summary of an active/unfinished task list (`src/turn.ts` `planProgressOf`). */
export interface PlanProgress { done: number; total: number; current: string | null }
/** A terminal tab waiting on the user (OSC 7501 `blocked`/`error`). */
export interface TerminalWait { id: string; kind: string; app: string | null; detail: string | null }
/**
 * `import`: a session started in a terminal, brought in as one turn that holds its earlier messages.
 * `review`: Codex's own review (`review/start`) of the turn record's `review` target.
 */
export type TurnCause = 'send' | 'continue' | 'limit' | 'agent' | 'import' | 'review';
/**
 * A chat's own Git worktree, where it has one: made under the data folder, detached at the project's commit of that
 * moment. `branch` is the branch the project was on then, or empty where it was on none.
 */
export interface Worktree { path: string; branch: string }
/** One file a `file-change` step changed. `path` is relative to the project where it is inside it; `to` is where it moved. */
export interface FileChange { path: string; kind: 'add' | 'delete' | 'update'; to?: string; added?: number; removed?: number;
  /** Codex's own unified diff of the file (`FileUpdateChange.diff`); absent where the agent gave none (Claude's edit keeps its diff in the step's `input`). */
  diff?: string;
  /** On a Claude sub-agent's own step, which is written at its end: when it first changed the file. */
  at?: string }
/** A question Codex put on a reply without pausing (`agentMessage.questions`). */
export interface ReplyQuestion { title: string; options: string[] | null }

/** One turn's own usage. A number the agent did not report is null, never zero. `input` leaves out cache reads. */
export interface Usage {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  reasoning: number | null;
  costUSD: number | null;
}
/**
 * `percent` is the CLI's own figure, worked out by its adapter with the CLI's own formula and shown as it is: for Codex
 * the percentage of the context left (`sense: 'left'`), for Claude the percentage used (`sense: 'used'`); null where the
 * agent gave none.
 */
export interface AutoReview { id: string; threadId: string; status: string; rationale: string | null; event: Record<string, unknown>; approved?: boolean }
export interface Engine { approveDenied(chatId: string, reviewId: string): Promise<void> }
export interface Engine { messageSubagent(chatId: string, subId: string, text: string, images?: string[]): Promise<void> }
export interface HookTrust { key: string; currentHash: string }
export interface HookMetadata extends HookTrust { eventName: string; handlerType: string; command?: string; server?: string; tool?: string;
  sourcePath: string; source?: string; pluginId?: string | null; trustStatus: string; enabled: boolean; isManaged: boolean; [key: string]: unknown }
export interface HookInventory { data: { cwd: string; hooks: HookMetadata[]; warnings: string[]; errors: { path: string; message: string }[] }[];
  write?: { status: string; overriddenMetadata?: unknown } }
export interface Engine { reviewHooks(chatId: string, selected?: HookTrust[]): Promise<HookInventory> }
export interface ChatSummary { schedule?: { id: string; nextRunAt: string | null; paused: boolean } }
export interface ChatSummary { scheduledRun?: string }
export interface BackgroundTask { canMessage?: boolean }
export interface ChatState { automaticReviews?: { items: AutoReview[]; revision: number; ended: string | null } }
export interface Engine {
  schedules(): import('./schedules.ts').ScheduleSnapshot;
  saveSchedule(input: import('./schedules.ts').ScheduleInput, id?: string): import('./schedules.ts').ScheduledTask;
  pauseSchedule(id: string, paused: boolean): void;
  deleteSchedule(id: string): void;
  runSchedule(id: string): Promise<import('./schedules.ts').ScheduledRun>;
}
export interface ContextReading { used: number | null; window: number | null; percent: number | null; sense: 'left' | 'used' | null }
/** Claude's last prompt-cache reading: its lifetime, and when it was read. */
export interface CacheReading { ttlMs: number; readAt: string }
/**
 * A session's own running figure, as its CLI reports it, for where the composer's ring stands; never summed
 * by Poly. `cost`: Claude's latest `total_cost_usd` in USD, or an ACP agent's `usage_update.cost`. `unpriced`: the model
 * Claude names with `costBasis` `unknown` ("Cost unknown"). `tokens`: Codex's thread `total.totalTokens`. Null where not given.
 */
export interface Spend {
  cost: { amount: number; currency: string } | null; unpriced: string | null; tokens: number | null;
  /**
   * The subscription plan an ACP agent's session runs on, by its provider's name ("Z.AI Coding Plan"), where its model's
   * provider is one (`acp-settings.ts` `planOf`): `cost` is then null, the agent's figure being its estimate at list price,
   * not what the person pays; the page shows the plan's name instead.
   */
  plan?: string;
}
/**
 * A Codex thread's own settings: what Codex answered when Poly started the thread with nothing chosen, as the user's
 * config.toml gives it (`v2/ThreadStartResponse.ts`), as they came; `sandbox` is Codex's own object, kept whole. They
 * are given back to the thread where a turn asks for the CLI's own defaults.
 */
export interface OwnSettings {
  model: string; reasoningEffort: string | null; approvalPolicy: unknown; approvalsReviewer: unknown; sandbox: unknown;
  /** Its `serviceTier`; absent in a record written before it was read. */
  serviceTier?: string | null;
  /** The permission profile it started in (`activePermissionProfile.id`), given back by id; absent where Codex named none. */
  profile?: string;
}

export type RecordBody =
  /** Always record 1. `project` is the folder's absolute path. */
  | { type: 'chat'; id: string; project: string; worktree?: Worktree }
  /**
   * What the user or an agent set on the chat; for each field the last record that names it wins.
   * `title.by`: `owner` for a rename, which a title an agent writes later never replaces; `agent` for the CLI's own, with
   * `turn`, the turn it came in, which takes it away when that turn is withdrawn. `first`: the start of the chat's first
   * message, written once a withdrawal changed it (the first message is no longer the first in the log), else absent.
   */
  | {
      type: 'meta'; title?: { text: string; by: 'owner' | 'agent'; turn?: string }; pinned?: boolean; archived?: boolean;
      first?: string | null;
      projectId?: string | null;
      /** The ids of the chat's tags (`Settings.tags`), any number; absent in a record that leaves them as they were. */
      tags?: string[];
      /**
       * A chat's setup script, from its run's start in the chat's new worktree, named in each record from then on:
       * `code`, what its last run ended with, null while it runs or where it never ended because Poly stopped first;
       * `released`, a turn's agent has started since, so that no turn waits for it again. While `released` is false and
       * `code` is not 0, the chat's first turn waits for it, after a restart too (`src/engine.ts`, `open`, `gated`).
       * Absent in a chat with no setup script, and in every chat made before it, which waits for nothing.
       */
      setup?: { code: number | null; released: boolean };
      /** The follow-ups queued for after the running turn, whole, in order; absent leaves them as the last record set them, and none in a chat that never had one. */
      followUps?: FollowUp[];
      /** Whether the queue waits for Resume, as after a Stop ("Queue paused because you interrupted") or a restart ("Queue paused after restart"); absent leaves it as the last record set it, else false. */
      followUpsPaused?: boolean;
      /** Why the queue paused (`interrupted` or `restart`); absent reads as `interrupted` for legacy logs. */
      followUpsPausedReason?: 'interrupted' | 'restart';
      /** Parent chat id (`null` once promoted); side number (`null` once promoted); parent log seq; own-history flag; former parent (`null` once cleared). */
      sideParent?: string | null;
      sideNumber?: number | null;
      sideSeq?: number | null;
      sideOwnHistory?: boolean;
      /** The project a chat attached under one of another project is from (`id` null for General); null once back in it. */
      ownProject?: { id: string | null } | null;
      promotedFrom?: string | null;
      /** The Claude Code sub-agent this standalone session continues, with its agent type (`Engine.subagentSession`). */
      subagent?: { chat: string; id: string; type: string | null };
      /** Whether this chat was started as a factory worker (`start_chat` with `worker: true`); persists across archive/delete/restore and restarts. */
      factoryWorker?: boolean;
      /** Last turn id explicitly stopped by the user on a factory worker so a crash mid-stop never misclassifies it as restart-cut. */
      factoryStoppedTurn?: string;
      /** Durable action-specific local integration approvals bound to exact repo/target/baseSha/sourceSha; survive process exit and restarts. */
      durableApprovals?: DurableApproval[];
      turnPatch?: ConversationPatch;
      /** The files a turn changed in the chat's folders, however it changed them, from Git at its start and end (`src/git.ts`, `turnFiles`); paths absolute. */
      turnFiles?: { turn: string; files: FileChange[]; trees?: TurnTree[] };
      /** A folder of the chat's project has a new name: what `from` held is in `to`. */
      renamed?: { from: string; to: string };
      /**
       * The chat's folder from its last hand-off on, as its `checkout` record gave it (its worktree, or null for its
       * project's folder), named in each meta record from then on, so that a start finds it however far back that record lies
       * (`src/engine.ts`, `open`, `META_SPAN`); absent in a chat never handed off.
       */
      worktree?: Worktree | null;
      /** The chat's moved folder (`checkout` with `moved: true`), kept alongside `worktree` in each meta record so startup (`open`) recovers it after later meta writes or past `META_SPAN`. */
      folder?: string;
      /** The chat a fork was made from, and its title at fork time; named in each meta record from then on. */
      forkedFrom?: { chat: string; title: string; forked: boolean };
      /** The time the chat's Continue runs on its own agent at its window's reset; null means none. */
      resumeAt?: string | null;
      /** The chat's scheduled tasks held while it is archived or deleted (`src/schedules.ts` `ScheduledTask`). */
      heldSchedules?: unknown[];
      /** Claude Code's Remote Control in the chat's live Claude process: on or off, its address, its state; off when that process ends. */
      remote?: { on: boolean; url: string | null; state: string | null } | null;
      /**
       * The folder the chat's CLI session last reported working in, where that is another working tree of the chat's
       * repository (Claude Code's EnterWorktree, say); null once the session is back in the chat's own folder. The chat's
       * checkout, Files, Changes and terminals follow it; Poly never removes or moves that folder (`src/engine.ts` `follow`).
       */
      followed?: { folder: string } | null;
      /** Side-by-side compare group membership, cleared (`null`) once resolved (`src/compare.ts`). */
      compare?: CompareMeta | null;
    }
  /** The user changed the selection without sending. */
  | ({ type: 'selection' } & Selection)
  /**
   * A turn was accepted. `cause`: `send` is a message from the user, `continue` is the user's Continue, `limit` is an
   * automatic switch. `agent` is work the agent's CLI started by itself in the chat's live process, which runs
   * with what that process runs with and leaves the chat's selection as it was. `why` names the rule that
   * chose the session: `own-settings` is a new Codex session for a thread whose own settings are not known,
   * at a turn that needs them given back; `provider`, a new session where the agent's last turn ran on another
   * provider (`ranOn`, `log-derive.ts` `sessionFor`).
   */
  | ({
      type: 'turn'; turn: string; cause: TurnCause;
      session: SessionMode; why: string; brief: BriefKind; requestId: string | null;
      /** With `cause` `review`, what Codex reviews (its `ReviewTarget`); absent otherwise. */
      review?: ReviewTarget;
      /**
       * With `cause` `continue` on the same agent in its own session, the words sent, which the chat shows as the
       * user's message; read by no note and no choice of session. Absent otherwise, and in older logs.
       */
      words?: string;
      /**
       * With `cause` `import`, where the chat's first turn forks the imported session (a side chat's): the point its
       * source's next turn would resume it from (`Derived.rewind`), so a turn the source withdrew is not in the fork.
       */
      forkAt?: { keep: string; drop: string };
      /**
       * The provider the turn ran on: a Codex maker's provider id (the one its model carries, `provider-catalogue.ts`
       * `codexModel`), or Claude Code's kind and address (`permissions.ts` `claudeTurnProvider`); null for the CLI's own
       * account or default provider. Written on every turn; absent only in older logs, read as
       * `log-derive.ts` `providerChanged` says.
       */
      ranOn?: string | null;
      /**
       * Claude's: the uuid its CLI was given the turn's prompt under, which names Claude Code's own file checkpoint at that
       * message (`Query.rewindFiles`, rewind's code). Absent for other agents, for a Claude turn with no prompt of Poly's (a
       * `!` command, one the CLI began), and in older logs, whose Claude turns rewind their code by Git as other agents' do.
       */
      checkpoint?: string;
      /**
       * Codex's "Yes, clear context and implement" on a plan card: started a fresh Codex thread with no Poly switch note
       * (passing the approved plan via `thread/prepareApprovedPlan`). Later resumed turns on that thread start delta
       * checks from here, never re-sending pre-clear history (`log-derive.ts` `lackedBy`).
       */
      clearContext?: true;
    } & Selection)
  /**
   * The brief sent with this turn, exactly as sent. Written only when `turn.brief` is not `none`. `pins`: the ids of the
   * pins it carried, on a generated note that carried any (none on an edited note or on what a session lacked since).
   */
  | { type: 'brief'; turn: string; text: string; pins?: string[] }
  /**
   * `user`: what the user typed, and only that (`steer` when it joined a running turn). `assistant`: a whole reply, or
   * with `partial` the text so far of a turn that stopped or failed. `error`: an error the agent reported. `notice`:
   * a line Poly adds (an automatic switch, denied tool calls, a compaction the CLI reported). `questions` are Codex's
   * on an assistant reply: the GUI shows the last reply's until the user's next message, and an answer is a send.
   */
  | {
      type: 'message'; id: string; turn: string | null; role: 'user' | 'assistant' | 'error' | 'notice';
      /** The send that gave a user message to the running turn (`SendInput.requestId`); a turn's own is on its `turn`. */
      requestId?: string;
      /** A user message sent from another device by Claude Code's Remote Control. */
      origin?: 'remote';
      /** A user message its agent's chat ran as a `!` command (Codex's `thread/shellCommand`, Claude's shell mode), its text with the `!`. */
      shell?: true;
      /**
       * A user message not sent by the user: who sent it, as Claude Code marks it (its `origin`: a plugin's
       * name, another session's, a channel's server), and the sender's own words, which the chat shows under that name as
       * Claude Code's screen does. `text` stays what the CLI recorded and the model read. `chat`: where another Poly chat
       * sent it (`send_to_chat`), that chat's id, which a later note names it by (`src/brief.ts`, `speaker`).
       */
      from?: { name: string; text: string; chat?: string };
      /**
       * A `notice` this chat's agent sent to another chat (`send_to_chat`, the Poly chats MCP server), its `text` "To
       * <name>: <words>": that chat's id and name; drawn as a line of its own in the turn, never folded with its steps.
       * `text` here: the words alone (legacy format).
       */
      to?: { chat: string; name: string; text?: string };
      /**
       * A `steer` taken while the agent was writing a reply: that reply's id, the one its record has once written whole.
       * Antigravity puts the message into its conversation on arrival and reads it once that reply ends, so the page and
       * the note tell it after the reply (`src/brief.ts` `drawnOrder`, `public/conversation.js` `turnsOf`), as T3 Code
       * places a steer after the reply in flight; a reply never written leaves it where it was sent.
       */
      during?: string;
      agent: Agent | null; text: string; steer?: true; partial?: true; questions?: ReplyQuestion[];
      /** The queued message (`FollowUp.id`) a running turn took: out of the queue, though the record that says so was lost to a crash. */
      followUp?: string;
      displayOnly?: true;
      /** A `displayOnly` notice Claude Code's terminal shows: a background sub-agent's end ("Agent \"…\" finished · 15s";
       *  `src/claude.ts`, `ends`) or Fast mode not serving (`fastTold`): over the turn it leads, else in its place, never folded. */
      agentEnd?: true;
      /** A `displayOnly` notice that a provider's key was refused and its next key put in its place (`src/engine.ts`
       *  `keyRefused`): drawn as one line in the style of a switch's, and in no note an agent is given. `continued`: the same
       *  turn went on by Continue, the turn just after it ("Z.ai: Key 1 ran out. Continued on Key 2."); without it nothing
       *  carried on by itself ("Z.ai: Key 1 ran out. Key 2 is next."). */
      keys?: true;
      continued?: true;
      hook?: ConversationHook;
      hooks?: ConversationHookRun[];
      generated?: string;
      /** A user message's images: file names under `<data>/attachments/<chat id>/`. */
      images?: string[];
      /** The original file name of each image in `images`, in order; absent in older records. */
      imageNames?: string[];
      /**
       * Extra context sent to the model alongside each image in `images`, not shown in the UI (`''` for an image without one).
       * Retained for compatibility with older logs so handoffs preserve what was originally sent.
       */
      imageNotes?: string[];
      audio?: string[];
      /** An assistant message that is Codex's proposed plan (its `plan` item, Markdown), drawn with "Implement this plan?"; absent otherwise. */
      plan?: true;
      /** On the assistant message of a review (Codex's `exitedReviewMode` text), its findings as that text gives them; absent otherwise. */
      findings?: ReviewFinding[];
      autoReview?: AutoReview;
    }
  /**
   * One action of the agent, written when it finishes; one still running when its turn ends is written `interrupted`.
   * `title` is the agent's own name for the tool, unchanged: Claude's `tool_use.name`; for Codex the item type as the
   * adapter reports it (`command_execution`, `file_change`), or the tool's name for an MCP call.
   * `input` is what the agent passed, unchanged: Claude's `tool_use.input`; for Codex `{ command }` for a command,
   * else null. Kept whole.
   * `output` is the tool's result as text, whole as its CLI gave it. By `kind`:
   * - `command`: Claude's `Bash`, Codex's `command_execution`. `input.command` is the command line, a string.
   *   `exitCode` is Codex's; Claude reports none.
   * - `file-change`: Claude's `Edit`, `MultiEdit`, `Write`, `NotebookEdit`; Codex's `file_change`. `files` lists each
   *   file, with its line counts where they are known (reference `src/steps.ts`, `lineCounts` and `fileChanges`).
   * - `plan`: Claude's `TodoWrite`, Codex's plan update. `title` is `plan`; `input` is `{ steps: PlanStep[] }`.
   * - `tool`: every other tool.
   * `status`: `failed` when the tool reported an error or a non-zero exit code, `declined` when the user or the CLI's
   * own reviewer refused it, `background` when the CLI moved the call to the background to give the model a message sent
   * now (Claude Code's web fetch or search) and no result of its own follows. `files` is empty and `exitCode` null where
   * they do not apply.
   */
  | {
      type: 'step'; id: string; turn: string; agent: Agent; kind: StepKind; title: string; input: unknown;
      sourceReads?: string[];
      output: string | null; status: 'ok' | 'failed' | 'declined' | 'interrupted' | 'background'; exitCode: number | null;
      /**
       * On a record sent to the page alone, never in the log: the whole output's length in characters,
       * where `output` is a part of it (the first 60 % and the last 40 % of 16,000 characters, with a line saying what was
       * left out); the whole is `GET /api/chats/:id/output?seq=` → `{ output }`.
       */
      outputLength?: number;
      files: FileChange[];
      /**
       * The sub-agent whose step this is, if any. A step of kind `agent` is the sub-agent itself: `id` is its
       * id, `title` its name as its CLI reports it, `input` `{ type?, task?, path?, model?, effort? }`, and it is written
       * when the sub-agent ends, also after the turn that started it has ended (`turn` stays that turn's id).
       */
      sub?: string;
      /** For a Codex MCP tool call, the server it went to, as Codex names it (Claude's is in its `mcp__{server}__{tool}` title). */
      server?: string;
      /** How long the step took in milliseconds, from its start to its end as its CLI reported them ("Thought for {elapsed}"); absent where not measured. */
      ms?: number;
      /** A sub-agent's tool uses and tokens as its CLI counted them; stored on the record, not in `input`, which the handoff note reads. */
      tools?: number; tokens?: number;
    }
  /** The user answered an approval or a question: what was asked and what they chose, in words. A secret answer is hidden. */
  | { type: 'answer'; turn: string; agent: Agent; kind: 'approval' | 'question' | 'plan'; asked: string; answered: string; sub?: string; choice?: ApprovalChoice['kind'] }
  /**
   * The agent reported its own session: a Claude session id or a Codex thread id. `own`: for a Codex thread that Poly
   * started, what Codex said it starts with. A record without it leaves the session's own settings as an earlier
   * one gave them; a session none gave them to has own settings that are not known. `unresumable`: an ACP agent whose
   * `initialize` offers neither `session/load` nor `session/resume`, so that only the process that opened the session can
   * go on in it (`log-derive.ts` `sessionFor`).
   */
  | { type: 'session'; turn: string; agent: Agent; id: string; own?: OwnSettings; unresumable?: true }
  /**
   * The fork of the chat's resumed Claude session that a process started for Remote Control opened, given the switch's
   * note (`src/engine.ts`, `startBare`; `WorkerConfig.fork`), named from its start: History holds it as the chat's
   * (`heldSessions`), and with "Delete agent history" it goes with the chat. It moves the chat onto no session: a turn the
   * process takes writes its `session` record as any turn does; where it takes none, the chat's next turn resumes the
   * session it forked.
   */
  | { type: 'remote-fork'; agent: Agent; id: string }
  /**
   * The user edited this turn's message: the turn, the last with a user message, is withdrawn from the
   * conversation, from every brief and from its agent's session, whose next turn resumes it as it stood before the turn.
   */
  | { type: 'rewind'; turn: string;
      /** The rewind that withdrew it, where a rewind (not an edit) did: one rewind withdraws a turn and every later one, each by its record. */
      by?: string }
  /**
   * A rewind of the chat to before `turn`: its code and/or its conversation (that turn and every later one withdrawn by
   * `rewind` records naming `rewind`). The code: Claude's files by Claude Code's own `rewindFiles` at the turn's
   * `checkpoint`, then every file the chat changed since as its folder's tree at the turn's start (`turn-trees`) has it
   * (`rewind-service.ts`). `files`: each file the rewind changed, as it was just before (kept in
   * `rewinds/<chat id>/<rewind>/<backup>` while Redo can put it back, `files.json` naming each) and as the rewind left it
   * (`after`, a SHA-256 of its bytes, null where it removed it), so that Redo puts back only what nothing has changed
   * since. `trees`: an older Poly's rewind, each folder's whole tree just before it; empty now.
   */
  | { type: 'restore'; rewind: string; turn: string; code: boolean; conversation: boolean; trees: { folder: string; tree: string }[]; files?: RewoundFile[] }
  /** A rewind undone: its `rewind` records withdraw nothing more, and its folders went back to its `trees`. */
  | { type: 'rewind-undo'; rewind: string }
  /** The user's own notes on the chat, whole; the last one stands. Carried in every switch's note. */
  | { type: 'notes'; text: string }
  /**
   * A pinned excerpt for a switch note. Only the rolling index adds `sourceTurn` for steps absent from its facts.
   * `sourceAgent`, `sourceAt`, `sourceFrom`: as `BriefPin`'s, read from the pinned record; `parent`: a side chat's pin of its
   * parent's record (`recordSeq` that log's), written into the side chat's own log.
   */
  | {
      type: 'brief-pin'; id: string; recordSeq: number; quote: string; role: 'user' | 'assistant' | 'step'; sourceTurn?: string;
      sourceAgent?: Agent | null; sourceAt?: string; sourceFrom?: string; parent?: true;
    }
  /** Removes a previously pinned `<pinned-context>` excerpt by id. */
  | { type: 'brief-unpin'; id: string }
  /** The next note to `agent`, as the user edited it, until a note goes to that agent; `text` null drops the edit. */
  | { type: 'note-edit'; agent: Agent; text: string | null }
  /** The chat's CLI sessions were deleted with it (the opt-in setting): brought back, its next turn on each agent begins a new session, given the note. */
  | { type: 'sessions-deleted' }
  /**
   * A hand-off. From this record on the chat works in `worktree`, or where null in its project's folder;
   * `project`, in a chat handed from another machine, the folder of this machine's project it belongs to now.
   */
  | { type: 'checkout'; worktree: Worktree | null; project?: string;
      /** The chat moved with its project's folder to `project` on this machine (Codex keeps its thread there). */
      moved?: true }
  /**
   * Each of the chat's folders as it was when `turn` began, its own first (`src/git.ts`, `turnTrees`): what a rewind to that
   * turn takes files back to (`rewind-service.ts`). `tree` null for a folder in no repository; `out`: a blob of the names the
   * tree leaves out (`FolderTree`), null for none, absent in an older log.
   */
  | { type: 'turn-trees'; turn: string; trees: { folder: string; tree: string | null; out?: string | null }[] }
  /**
   * The turn is over. `totals` are the agent's cumulative counters for its session after this turn, which the next
   * turn's usage is the difference from. `cache` is set for Claude only.
   */
  | {
      type: 'turn-end'; turn: string; status: TurnStatus; error: ({ category: ErrorCategory; message: string } & TurnErrorDetail) | null;
      usage: Usage | null; totals: Usage | null; context: ContextReading | null; cache: CacheReading | null;
      effectiveModel: string | null; effectiveEffort: string | null;
      /** The session's own figure after this turn, as its CLI reported it; absent in older records. */
      spend?: Spend | null;
      /**
       * Where this turn stands in its session, as its CLI names it: Claude's last session entry's uuid (what
       * `resumeSessionAt` keeps up to), Codex's turn id (what `thread/revert` drops from, `beforeTurnId`), Antigravity's last
       * message (where `session/fork` cuts, `messageId`); absent or null where none.
       */
      anchor?: string | null;
      /**
       * Codex's first turn id in this turn where it ran in more than one (Send now ends one and goes on in another), which
       * `thread/revert` drops from; `anchor` is then the last, what a fork keeps up to (`lastTurnId`). Absent otherwise.
       */
      first?: string;
    };

/** A record as stored: `seq` counts from 1 in each chat, `at` is UTC in ISO 8601. */
export type LogRecord = RecordBody & { seq: number; at: string };

// ---- State, computed from the log plus what is live in memory -------------------------------------------------------

export interface AgentState {
  /** Its session in this chat, null when it has none or the next turn must start a new one. */
  session: string | null;
  /** The model and effort last used with this agent in this chat. */
  model: string | null;
  effort: string | null;
  cache: CacheReading | null;
  context: ContextReading | null;
  totals: Usage | null;
  /**
   * The permission mode the agent's live session reports, where the CLI changed it on user approval (Claude's
   * `acceptEdits` after "Approve for this chat" on an edit), else null. The window shows it.
   */
  mode: string | null;
  /**
   * The permissions its running turn keeps where a choice made while it ran is not one it takes at once (the
   * CLI's own mode or Full access for a live Claude process; for Codex, anything but its reviewer): in force now, until
   * the turn ends; the next turn takes the choice. Absent where the running turn runs with the chat's choice.
   */
  kept?: Pick<Selection, 'access' | 'approval' | 'plan'>;
  /** For an ACP agent, what the user last picked among its selectors in this chat (`Selection.options`); absent for none. */
  options?: Record<string, string>;
  /** Its current session's figure, from the last `turn-end` that gave one in that session; null where none did. */
  spend: Spend | null;
}

/** An approval or a question waiting for the user. `ask` is what the adapter asked, unchanged (`src/worker-types.ts`). */
export interface Settings { upstreamRefresh?: boolean; projectlessFolder?: string }
export interface Project { standalone?: boolean }
/** The project of another app it was imported as (`codex:<id>`), absent for one added by its folder. */
export interface Project { source?: string }
export interface ProjectAppearance { icon: 'folder' | 'code' | 'terminal' | 'globe' | 'pencil' | 'branch'; color: 'default' | 'red' | 'orange' | 'yellow' | 'green' | 'blue' | 'purple' | 'pink'; emoji?: string }
export interface Project { appearance?: ProjectAppearance; updatedAt?: string }
export interface Worktree { owner?: string }
/** `agent`: the fork's agent when different from the reply's; starts a new session with the switch note at its first turn. */
/** The fork ends with `turn` (default the last completed), or at `message`: with a reply, before the user's, which comes back (`ForkedChat.prompt`). */
export interface BranchChatInput { turn?: string; message?: string; worktree?: boolean; agent?: Agent }
/** `prompt`: the user's message the fork was made at, for the new chat's box; nothing is sent. */
export type ForkedChat = ChatSummary & { prompt?: { text: string; images: string[]; imageNames: string[] } };
/** A completed turn: `text`, the message that started it. */
export interface BranchPoint { turn: string; text: string; at: string; agent: string }
export interface Engine {
  /** Tells the pages that the list of projects and chats changed. */
  index(): void;
  keepRemoteStandalone(machine: string, project: Project): void;
  projectAppearance(id: string, value: ProjectAppearance): Project;
  moveChatProject(chatId: string, target: string | null, options?: { folders?: string[]; mode?: 'keep-folder' | 'switch-folder' }): Promise<{ chat?: ChatSummary; folders?: string[] }>;
  createStandaloneChat(): ChatSummary;
  /** `draft`: the reference to the saved copy, for the new chat's message box; nothing is sent. */
  continueChat(chatId: string, input: BranchChatInput): Promise<ChatSummary & { draft: string; reference: string; agent: Agent }>;
  branchPoints(chatId: string): Promise<BranchPoint[]>;
  forkChat(chatId: string, input: BranchChatInput): Promise<ForkedChat>;
  projectEnvironments(id: string, key?: string): Promise<ReturnType<typeof import('./final-projects/environments.ts').listEnvironments>>;
  /** Makes a new project's folder (and missing parents); with `gitInit`, `git init` in it. Answers a warning, or null. */
  createProjectFolder(folder: string, options?: { gitInit?: boolean }): Promise<string | null>;
  projectEnvironment(id: string, value?: unknown): Promise<import('./final-projects/environments.ts').Environment>;
}
export type CompareMode = 'worktree' | 'shared';
export interface CompareMeta {
  group: string;
  source: string | null;
  mode: CompareMode;
  peers: string[];
  label?: string;
  baseCommit?: string | null;
}
export interface CompareImageInput {
  name?: string;
  type?: string;
  data?: string;
  path?: string;
  chatId?: string;
  file?: string;
}
/** One agent of a comparison, on its Settings › Agents defaults: its permissions are its CLI's own (`worktree` mode) or
 * read-only (`shared`). */
export interface CompareTarget {
  agent: Agent;
  model?: string | null;
  effort?: string | null;
  /** An ACP agent's other picks, its mode and effort among them (`Selection.options`); `null` clears an inherited pick. */
  options?: Record<string, string | null>;
  label?: string;
}
/** Where `sourceChatId`'s comparison starts: `turn`, that completed reply; `before`, the last completed reply before that
 * turn (none: fresh chats); neither, the latest completed reply (none: fresh chats). */
export interface CompareCreateInput {
  projectId?: string;
  sourceChatId?: string | null;
  turn?: string | null;
  before?: string | null;
  targets: CompareTarget[];
  mode: CompareMode;
  prompt?: string;
  images?: CompareImageInput[];
  branch?: string;
  setup?: string;
}
export interface CompareCreateResult {
  group: string;
  mode: CompareMode;
  chats: ChatSummary[];
  sends: Record<string, { ok: boolean; turn?: string; error?: string }>;
}
export interface CompareSendInput {
  text?: string;
  images?: CompareImageInput[];
  sourceChatId?: string | null;
}
export interface CompareSendPeerResult {
  ok: boolean;
  turn?: string;
  queued?: boolean;
  skipped?: boolean;
  reason?: 'running' | 'paused' | 'limit';
  error?: string;
}
export interface CompareSendResult {
  group: string;
  results: Record<string, CompareSendPeerResult>;
}
export interface ComparePeerStatus {
  id: string;
  title: string;
  agent: Agent | null;
  model: string | null;
  label: string | null;
  status: 'idle' | 'running';
  last: ChatSummary['last'];
  worktree: boolean;
  cwd: string;
  branch: string | null;
  running: boolean;
  dirtyFiles: number | null;
  changedPaths: string[];
  aheadCommits: number | null;
  hasUnreviewedWork: boolean;
  archived: boolean;
}
export interface CompareGroupStatus {
  group: string;
  mode: CompareMode;
  source: string | null;
  peers: ComparePeerStatus[];
}
export interface CompareResolveInput {
  winnerId: string;
  disposition?: 'archive' | 'keep-all';
  force?: boolean;
}
export interface CompareResolveResult {
  needsConfirm?: boolean;
  resolved?: boolean;
  group: string;
  winnerId: string;
  winner?: ChatSummary;
  closedIds?: string[];
  riskyLosers?: ComparePeerStatus[];
  losers?: ComparePeerStatus[];
  warnings?: string[];
}
export interface ChatSummary { compare?: CompareMeta | null }
export interface ChatState { compare?: CompareMeta | null }
export interface Engine {
  createCompare(input: CompareCreateInput): Promise<CompareCreateResult>;
  compareStatus(group: string): Promise<CompareGroupStatus>;
  sendCompare(group: string, input: CompareSendInput): Promise<CompareSendResult>;
  resolveCompare(group: string, input: CompareResolveInput): Promise<CompareResolveResult>;
}
export interface DurableApproval {
  id: string;
  action: 'factory-integrate';
  repo: string;
  target: string;
  baseSha: string;
  sourceSha: string;
  title: string;
  description: string;
  at: string;
  status: 'pending' | 'executing' | 'closed' | 'denied' | 'unresolved';
  result?: string;
}

export interface PendingRequest {
  id: string;
  /** `plan`: Claude asks to leave plan mode with a plan, or an ACP agent to switch modes (`switch_mode`); `ask.plan` is its text. */
  kind: 'approval' | 'question' | 'plan';
  agent: Agent;
  ask: Record<string, unknown>;
  /** The CLI's own words for the request, where it gives them. */
  title: string | null;
  description: string | null;
  /**
   * What the CLI offers for this request, in order; an approval always has one of kind `once` and one of kind `deny`. A
   * plan's are its CLI's own, in its order: ways to go ahead (Claude's named by the permission mode each sets) and one
   * of kind `deny`.
   */
  choices: ApprovalChoice[];
  /** The CLI marks the request to open on its decline: Return does not approve it. */
  defaultDeny: boolean;
  /** Deny takes a note the CLI passes on (Claude). */
  note: boolean;
  /** The sub-agent that asks, if one does. */
  sub: { id: string; name: string } | null;
  /** When the CLI asked, UTC in ISO 8601, so that "Waiting for your approval 39s" counts across a reload. */
  at: string;
}
/**
 * One option the user can answer an approval with, as the CLI offers it. `label` says what it grants,
 * in the CLI's terms. `kind`: `once` approves this request; `session` is the CLI's own approval for its session;
 * `always` is the CLI's own lasting rule, which the CLI writes; `deny` is the refusal the CLI lists.
 */
export interface ApprovalChoice { id: string; kind: 'once' | 'session' | 'always' | 'deny'; label: string }

/** The running turn. None of this is in the log; it is gone when the turn ends or the server stops. */
export interface LiveTurn {
  id: string;
  agent: Agent;
  startedAt: string;
  /** starting, working, reasoning, responding, tool or compacting; `setup` while the turn waits for its chat's setup script. */
  phase: string;
  lastEventAt: string;
  /** Whether a message sent now can be given to the running agent. */
  steerable: boolean;
  /** The assistant message being written. */
  text: { id: string; text: string } | null;
  /** Steps that have started and not finished, with their output so far; `kind`, `title` and `input` as in the record. */
  steps: { id: string; kind: StepKind; title: string; input: unknown; output: string; sub?: string }[];
  /** Hook runs of this turn at work (`hook/started`), each gone at its `hook/completed` (`src/turn.ts` `keepConversationHook`). */
  hooks?: ConversationHook[];
  /** Latest active/unfinished task list reported in this turn; absent or null when none or all steps are done. */
  plan?: PlanStep[] | null;
  requests: PendingRequest[];
  usage: Usage | null;
  context: ContextReading | null;
  /** The model the CLI named for this turn once it has (its `effectiveModel`), else null; the chosen one is the turn record's. */
  model: string | null;
  /** The CLI waits to try its request again ("Retry in {seconds}s"); absent or null while it does not. */
  retry?: TurnRetry | null;
  /**
   * Stop was sent (`since`), and the CLI has not ended the turn yet; `stuck` once `STUCK_MS` have passed so, when the chat
   * offers Force restart (`restartSession`). Absent while no Stop was sent.
   */
  stopping?: { since: string; stuck: boolean };
}

export interface TurnSummary {
  turn: string;
  agent: Agent;
  cause: TurnCause;
  status: TurnStatus;
  error: ({ category: ErrorCategory; message: string } & TurnErrorDetail) | null;
  startedAt: string;
  endedAt: string;
}

export interface ChatState {
  id: string;
  /** The project's id. */
  project: string;
  /** The last `meta` title; until one is written, the first 64 characters of the first user message; else empty. */
  title: string;
  /** Who wrote the title: null while it is the first message's start. */
  titleBy: 'owner' | 'agent' | null;
  pinned: boolean;
  archived: boolean;
  worktree: Worktree | null;
  /** The chat's folder: its worktree's, else the project's. Its agent, its terminals, Files and Review all work there. */
  cwd: string;
  createdAt: string;
  updatedAt: string;
  lastSeq: number;
  status: 'idle' | 'running';
  /** The last `selection` record, or `turn` record of a turn the user started. Null in an empty chat: `Settings.start` is used. */
  selection: Selection | null;
  agents: Record<Agent, AgentState>;
  /** The plan the running turn last reported, or the last turn's when it did not complete; null when none or all done. */
  plan: PlanStep[] | null;
  turn: LiveTurn | null;
  /** The last turn that ended. */
  last: TurnSummary | null;
  /**
   * The agent a switch at a limit would go to now: the first in `order` that is not the agent of the last
   * turn (the selected agent while the chat has no turn), is installed, and has not hit a limit earlier in the same
   * chain of automatic switches; null when there is none.
   */
  takeover: Agent | null;
  /** The model a send with `takeover` would run (a maker's `<model>@<provider id>` among them), or null for its CLI's own. */
  takeoverModel: string | null;
  /**
   * The catalogue maker Claude Code's settings (or the environment it starts with) point at now, by its name, which every
   * Claude Code turn runs on whatever its model (`permissions.ts` `claudeProvider`, `named`); null for none.
   */
  claudeMaker: string | null;
  /**
   * What waits for the user while no turn runs: a sub-agent's approval or question that came after the turn that
   * started it had ended. A running turn's own are in `turn.requests`. Answered like any other (`answer`).
   */
  pending: PendingRequest[];
  /** What the chat's agent has left running: commands, sub-agents, other tasks; between turns too. */
  background: BackgroundTask[];
  /**
   * For a chat on an ACP agent: the selectors its live session reports, empty while it has no live process; the page then
   * shows the agent's settings list (`acpModels`).
   */
  selectors: AgentSelector[];
  /** As `ChatSummary.tags`. */
  tags: string[];
  /** Every sub-agent of the chat that has ended, oldest first, from its `agent` step; the running ones are `background`'s of kind `agent`. */
  subagents: EndedSubagent[];
  /** What the chat's Sources panel lists, counted as the log is read when the chat is opened and as records are added. */
  sources: ChatSources;
  /** The last review's findings, from the newest message that carries `findings`, for Changes to draw; absent or null with none. */
  review?: { turn: string; findings: ReviewFinding[]; target?: ReviewTarget } | null;
  /** In a rolling view the referenced records can be off screen. */
  patchSeq?: number;
  changesSeq?: number;
  cardSeqs?: { reply?: number; plan?: number };
}
/** A sub-agent that ended. `state` from its `agent` step's status: `ok` done, `failed` failed, `declined` or `interrupted` stopped. */
export interface SourceFileActivity { path: string; activity: 'read' | 'created' | 'changed' | 'deleted' }
export interface ChatSources {
  activity?: SourceFileActivity[];
  /** The agents whose process runs for the chat now (`reconnectMcp`'s own test), whose failed servers can be reconnected. */
  live?: Agent[];
}
export interface Connection { color?: string | null }
export interface Engine {
  setConnectionColor(id: string, color: string | null): ConnectionStatus;
  chatLocations(chatId: string): { folder: string; conversation: string; link: string };
}
export interface EndedSubagent { id: string; agent: Agent; name: string; state: 'done' | 'failed' | 'stopped' }
/**
 * `files`: the images attached to the chat's messages, each by its stored `file` and the original `name`
 * (`imageNames`, else `file`); `servers`: MCP servers used or reported; `searches`: each web search's query
 * (Codex's `search` steps, Claude's `WebSearch` tool), oldest first. Built-in tools are not listed as sources.
 */
export interface ChatSources { files: { file: string; name: string }[]; servers: McpServer[]; searches: string[] }
/**
 * One MCP server the chat's agent used or its CLI reported for the chat. `status` is the CLI's own word as
 * it last reported it in this run of the engine (Claude: connected, failed, needs-auth, pending, disabled; Codex:
 * starting, ready, failed, cancelled), null where it has not; `calls`, the chat's calls to its tools in the log.
 */
export interface McpServer { name: string; agent: Agent; status: string | null; calls: number }

/** One piece of background work, as the agent's CLI reports it. A command under a sub-agent's thread names it in `sub`. */
export interface BackgroundTask {
  id: string;
  /** Original pending toolCallId before promotion to a real child session id (OpenCode/Kilo). */
  pendingId?: string;
  /** `agent`: a sub-agent. `task`: anything else the CLI lists (a monitor, a workflow). */
  kind: 'command' | 'agent' | 'task';
  agent: Agent;
  /** The command line, the sub-agent's name as its CLI reports it, or the task's description. */
  title: string;
  cwd: string | null;
  sub: string | null;
  state: 'running' | 'waiting' | 'done' | 'failed' | 'stopped';
  /** Its own Stop is offered (Claude's tasks; either CLI's sub-agents). Codex's commands stop together (`stopAllTasks`). */
  stoppable: boolean;
  /** Its latest output can be read (`taskOutput`). */
  output: boolean;
  /** A Claude sub-agent at work after the turn that started it ended: that turn, which keeps its row (`engine.ts` `tasks`). */
  turn?: string;
}
/**
 * A sub-agent's conversation as its CLI keeps it, in the shape of the chat's own records, so that its tab draws it with
 * the conversation's own renderer: its messages (the task it was given first, its replies, and any message the
 * user sent it), each tool call with its input and output, as History reads a session (`src/session-records.ts`,
 * `claudeRecords`, `codexRecords`); a step with its call's own id, and Claude Code's note that a background task of the
 * sub-agent ended as a `notice` (`src/claude.ts`, `readClaudeSubagent`).
 */
export type SubagentRecord =
  | { type: 'message'; role: 'user' | 'assistant' | 'notice'; text: string; at: string | null; status?: string | null }
  | { type: 'step'; kind: StepKind; title: string; input: unknown; output: string | null; status: 'ok' | 'failed' | 'declined' | 'interrupted'; exitCode: number | null; files: FileChange[]; server?: string; id?: string };
/** A selector an ACP agent reports: its modes, its models, its thinking levels, or another option of its own. */
export interface AgentSelector {
  id: string;
  name: string;
  category: 'mode' | 'model' | 'thought_level' | 'model_config' | 'other';
  current: string;
  options: { value: string; name: string; description: string | null }[];
}

export interface Worktree { owner?: string }
export interface ManagedReviewWorktree {
  id: string; path: string; repository: string; branch: string | null; project: string | null;
  chats: ChatSummary[]; error?: string;
  /** The tree's display name (its branch; else the chat that made it; else its folder), and the chat that made it, while there is one. */
  name?: string; madeBy?: { chat: string; title: string } | null;
  /** Count of dirty or untracked files in the worktree. */
  uncommitted?: number;
  /** True when the worktree's HEAD is merged into the repository's base branch (including squash and rebase merges). */
  merged?: boolean;
  /** True when merged, clean, unlocked, error-free, and no linked chat is pinned, running, waiting, or holding open terminals. */
  safeToDelete?: boolean;
  /** Pairwise file collisions against other managed worktrees in the same repository. */
  conflicts?: { withId: string; withName: string; files: string[] }[];
}
export interface ReviewDisplayQuery { source: GitPatchSource; ref?: string; path?: string; ignoreWhitespace?: boolean; words?: boolean }
export interface ReviewDisplay extends GitPatch { words?: string; wordsTruncated?: boolean }
export interface ReviewPdfQuery { path: string; oldPath?: string; source: GitPatchSource; ref?: string; side: 'old' | 'new' }
export interface ReviewCommitOptions { message: string; includeUnstaged?: boolean; branch?: string; push?: boolean }
export interface ReviewCommitResult { committed: true; pushed: boolean; pushError?: string }
export interface Settings { forcePush?: boolean }
export interface Engine {
  reviewWorktrees(): Promise<ManagedReviewWorktree[]>;
  createReviewWorktreeChat(id: string): Promise<ChatSummary>;
  deleteReviewWorktree(id: string, options?: { safeOnly?: boolean }): Promise<void>;
  gitReviewDisplay(folder: WorkFolder, query: ReviewDisplayQuery): Promise<ReviewDisplay>;
  reviewIdle(folder: WorkFolder): void;
  /** A turn, or a sub-agent at work after one, in the chat's folder now (`engine.ts` `atWork`). */
  working(chatId: string): boolean;
  gitApplyCommand(folder: WorkFolder, query: { source: GitPatchSource; ref?: string }): Promise<{ command: string }>;
  gitReviewPdf(folder: WorkFolder, input: ReviewPdfQuery): Promise<Buffer | null>;
  gitReviewCommit(folder: WorkFolder, input: ReviewCommitOptions): Promise<ReviewCommitResult>;
  gitInit(folder: WorkFolder): Promise<void>;
  gitReviewRemote(folder: WorkFolder, action: 'push' | 'sync'): Promise<void>;
}
export interface ChatSummary {
  id: string;
  project: string;
  title: string;
  pinned: boolean;
  archived: boolean;
  /** Whether the chat has its own worktree. */
  worktree: boolean;
  /** How many pieces of background work run. */
  background: number;
  createdAt: string;
  updatedAt: string;
  status: 'idle' | 'running';
  /**
   * What the chat is doing (`services/chat-state.ts`), the first that applies: something waits for the person; its last turn
   * failed, or stopped at a limit nothing takes over; its turn has said nothing for 15 minutes; it works, or work it began
   * will wake it; else idle. `failed` holds until the person opens the chat (`Engine.unread`).
   */
  state: 'needs-you' | 'failed' | 'stuck' | 'working' | 'idle';
  /** While `stuck`: when its agent last said anything, UTC ISO 8601. */
  silentSince?: string;
  /** A wake-up, loop or goal of its CLI's is set: it goes on by itself. */
  wakes?: true;
  /** Another chat started it and gets its answer. */
  reports?: true;
  /** The agent of the last turn. */
  agent: Agent | null;
  /**
   * How many things wait for the user: the running turn's approvals and questions; with no turn running, 1 while the offer
   * to switch at a limit waits.
   */
  waiting: number;
  /**
   * What waits, the first that applies: an approval (a plan's too), a question, a turn held by its chat's setup script
   * that did not end with 0, or the offer at a limit; else null. `waiting` counts the held turn as one.
   */
  waitingFor: 'approval' | 'question' | 'setup' | 'limit' | null;
  /** ID of the oldest pending approval, plan, or question request when waiting on the user; omitted or null when none. */
  waitingRequestId?: string | null;
  /** Sanitized project basename (never a full path), for content-free notifications and mobile summaries. */
  projectName?: string | null;
  /** When the oldest pending approval or question waiting on the user began, UTC ISO 8601; omitted when none has a timestamp. */
  waitingSince?: string;
  /**
   * The user's messages given to the running agent and not yet taken, in the order sent, each by the id its
   * `message` record carries once the agent takes it; empty with no turn running.
   */
  queued: { id: string; text: string }[];
  /** How many of `background` are sub-agents that run: with a running turn, what a row's spinner shows. */
  subagents: number;
  /**
   * How the last turn ended, null before one has and while one runs: `stopped`, the user stopped it; `limit`, it failed
   * at a usage limit; `cut`, Poly ended while it ran.
   */
  last: 'completed' | 'failed' | 'stopped' | 'limit' | 'cut' | null;
  /** Who wrote the title: null while it is the first message's start. */
  titleBy: 'owner' | 'agent' | null;
  /**
   * No user message yet, not in its own worktree (which keeps its row whatever it holds), and no
   * turn (such as a detached review's chat, whose turn carries no message). The sidebar lists such a chat only while
   * it is open; History omits it.
   */
  empty: boolean;
  /** The ids of the chat's tags that `Settings.tags` still holds, in that list's order. */
  tags: string[];
  /** Where the chat works, for the list's second line, read from disk when the summary is made. */
  checkout: ChatCheckout;
  /** The follow-ups queued for after the running turn, in order; distinct from `queued` steers above. Absent: none. */
  followUps?: FollowUp[];
  /** Whether the queue waits for Resume. Absent: false. */
  followUpsPaused?: boolean;
  /** Why the queue is paused (`interrupted` or `restart`). Absent when not paused or in legacy logs. */
  followUpsPausedReason?: 'interrupted' | 'restart';
  /** The pull request of the chat's branch as the engine last read it through `gh`; absent or null with none read. */
  pr?: ChatPr | null;
  /** The chat's log path, absolute, on the chat's own machine, which an `@` mention of the chat inserts. */
  log?: string;
  /** Compact progress of the chat's active/unfinished task list; absent or null when none or all steps are done. */
  planProgress?: PlanProgress | null;
  /** Terminal tab waiting on the user (OSC 7501 `blocked`/`error`); absent or null when none. */
  terminalWaiting?: TerminalWait | null;
}
/**
 * `kind`: the chat's own worktree or its project's folder ("Worktree" / "Local"); `branch`: the branch its
 * folder's Git `HEAD` names, null on none or with no `.git`; `commit`: the first seven characters of the commit where it
 * is on no branch; `from`: `Worktree.branch` where it is on no branch; `removed`: its worktree was removed ("Worktree cleaned up").
 * `folder`: the chat's folder, its worktree's, else the project folder it works in.
 */
export interface ChatCheckout { kind: 'worktree' | 'local'; branch: string | null; commit: string | null; from: string | null; removed: boolean; folder: string }

/** Whether a new chat of the project may start in its own worktree: its primary folder is part of a Git
 *  repository that has a commit. `repository`: that repository's top folder's base name, for the Worktree segment's
 *  tooltip; null where `available` is false. */
export interface WorktreeStart { available: boolean; repository: string | null }

/**
 * How a missing worktree folder can be restored at its exact path, found by read-only inspection of its
 * parent Git repository (`src/worktree.ts`, `inspectRecovery`). `detail` names in plain words what comes back and what
 * does not, shown before the user clicks Restore worktree.
 */
export interface WorktreeRecovery {
  source: 'poly-stash' | 'poly-snapshot' | 'codex-snapshot' | 'git-branch' | 'git-commit';
  repository: string;
  top: string;
  ref: string;
  branch?: string | null;
  commit?: string | null;
  detached?: boolean;
  detail: string;
}

/** A chat's working folder as the engine finds it when asked. `none`: non-worktree folder exists.
 *  `available`: worktree folder exists. `restorable`: folder is missing, and its parent Git repository still holds a
 *  Poly snapshot (`refs/poly/snapshots/<id>`), a Codex snapshot (`refs/codex/snapshots/<sha1>` or `refs/codex/archives/`),
 *  or a branch/commit for the worktree (`recovery`). `gone`: folder is missing and no worktree snapshot or branch was
 *  found (or the worktree's top folder exists without the chat's subfolder). `unavailable`: its repository could not be
 *  read (Git refusing, or a Poly worktree whose project folder is also missing). */
export interface WorktreeState {
  kind: 'none' | 'available' | 'restorable' | 'gone' | 'unavailable';
  folder?: string;
  recovery?: WorktreeRecovery;
}

/**
 * A project: one or more folders. `id` is derived from the path it was first added with, whatever folders
 * change later, so adding that folder again gives the same project and its chats; for a project on another
 * machine, from its connection's id and that path. `path` is the primary folder, where new chats start.
 */
export interface Project {
  id: string; path: string; name: string; available: boolean;
  /** Every folder of the project, in user-defined order, the primary among them; one for a remote project. */
  folders: ProjectFolder[];
  /** The connection whose machine holds the project, null for this Mac's. */
  connection: string | null;
  /** The folder holds `.git`: read with one stat, no process. Whether a new chat may start in its own worktree is `worktreeStart`'s. */
  repo: boolean;
  pinned: boolean;
  /** Its place in the sidebar, lowest first; the user drags to reorder. */
  order: number;
  /** Commands the user saved for it; one runs in a new terminal tab of the active chat. */
  actions: ProjectAction[];
  /**
   * The setup script run in a chat's new worktree before its first turn; '' for none. A remote project's
   * script is kept on this Mac and carried to that machine's engine with the request that makes a chat there.
   */
  setup: string;
}
export interface ProjectAction { id: string; name: string; command: string }
/** One of a project's folders; `name` its base name; `available` whether it exists as a directory now. */
export interface ProjectFolder { path: string; name: string; available: boolean; primary: boolean }

/** Poly's harness choices are one app-wide preference. A remote keeps a local copy so it can work while detached. */
export const GLOBAL_HARNESS_SETTINGS_KEYS = [
  'order', 'start', 'hidden', 'hiddenModels', 'agentDefaults', 'agents', 'atLimit', 'bypassNeverAsks', 'continueEnabled', 'chatMessageLimit',
] as const;

/** Other shared settings may still be overridden on one machine. Global harness settings may not. */
export const SHARED_SETTINGS_KEYS = [
  'tags', ...GLOBAL_HARNESS_SETTINGS_KEYS,
  'autoDeleteWorktrees', 'worktreesToKeep', 'upstreamRefresh', 'forcePush', 'deleteAgentHistory', 'resumeOnRestart',
] as const;

/** The names `Settings.page` takes (`public/core.js` `SHARED`); `moved`: the Mac app's page has given those it kept before. */
export const PAGE_SETTINGS_KEYS = [
  'moved',
  'follow-up', 'switch-defaults', 'prompts', 'hidden-efforts', 'review-delivery', 'review-disabled', 'branch-prefix', 'pr-draft', 'pr-merge-method', 'review-bases',
  'files-auto-save', 'terminal-shell', 'voice-auto-send', 'ask-delete-worktrees', 'full-access-confirmed', 'full-access-warning-until', 'clear-unreads-ask',
] as const;

/**
 * User settings persisted in `settings.json`. `GLOBAL_HARNESS_SETTINGS_KEYS` always copy from the primary Mac.
 * Other `SHARED_SETTINGS_KEYS` copy unless named in that machine's `localOverrides`. Local to each machine:
 * `keepAwake`, `largeFileMb`, `programs`, `connections`, `worktreeRoot`, `projectlessFolder`, `provider`, `sitrep`,
 * `claudeChrome`, and `localOverrides`.
 */
export interface ChecksReading {
  provider?: 'github' | 'gitlab';
  /** The folder has no Git remote: an ordinary state, with no pull request and no checks to read (`gh`: "no git remotes found"). */
  remote?: false;
}
export interface PrState { provider?: 'github' | 'gitlab' }
export interface ReviewWrite { thread?: string }
export interface ReviewDetail {
  item: ReviewItem; body: string; head: string; base: string;
  files: { path: string; status: string; additions: number | null; deletions: number | null; patch: string | null }[];
  filesIncomplete: boolean; comments: PrComment[];
  timeline: { event: string; author: string; at: string; body: string; url: string | null }[];
  stack: ReviewItem[]; stackError?: string; reading: ChecksReading | null;
}
export interface ReviewWrite { url: string; action: 'comment' | 'reply' | 'line' | 'review'; body: string; head?: string; path?: string; line?: number; side?: 'LEFT' | 'RIGHT'; comment?: number; decision?: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES' }
export interface Engine {
  reviewDetail(folder: WorkFolder, url: string): Promise<ReviewDetail>;
  writeReview(folder: WorkFolder, input: ReviewWrite): Promise<void>;
}
export interface Engine {
  reviewInstructions(): string;
  saveReviewInstructions(text: string): void;
}
export interface ReviewItem { url: string; number: number; title: string; state: string; author: string; updatedAt: string }
export interface PrAction { url?: string }
export interface Engine {
  checksReading(folder: WorkFolder, chatId: string | null, refresh: boolean): Promise<ChecksReading | null>;
  attachPr(folder: WorkFolder, chatId: string, url: string | null): Promise<void>;
  prContext(folder: WorkFolder, url: string): Promise<{ name: string; text: string }>;
  linkedPrComments(folder: WorkFolder, chatId: string | null): Promise<{ comments: PrComment[] }>;
}
export interface PrState { reviewDecision?: string; inMergeQueue?: boolean; queueError?: string }
export interface PrActionResult { reading: ChecksReading | null; workspace: 'kept' | 'removed' | 'scheduled' }
export interface PrComment { thread?: string; resolved?: boolean; outdated?: boolean; id?: number }
export interface Engine {
  actPr(folder: WorkFolder, input: PrAction & { deleteWorkspace?: boolean }, chatId: string | null): Promise<PrActionResult>;
  prBases(folder: WorkFolder): Promise<{ current: string | null; branches: string[]; provider: 'github' | 'gitlab' }>;
  createPr(folder: WorkFolder, input: PrInput & { includeLocal?: boolean; message?: string }): Promise<{ url: string }>;
}
export interface Settings {
  /** Which agent takes over at a limit, the first that qualifies. Default: claude, codex. New chats start on `start`. */
  order: Agent[];
  /** Default `ask`. */
  atLimit: 'ask' | 'switch' | 'stop';
  /** "Keep the Mac awake while an agent works": `caffeinate -i` held while any turn runs, on any machine. Default false. */
  keepAwake: boolean;
  /** ACP agents the user added by their command. */
  agents: CustomAgent[];
  /** What a new chat starts on. Default: the first of `order` with its CLI's own model and effort; a file without it takes its own order's first. */
  start: StartWith;
  /** Custom binary path the user configured for an agent, by id, checked before `POLY_<AGENT>_BIN` and PATH search; empty by default. */
  programs: Record<Agent, string>;
  /** Agents hidden via "Show in the model menu": omitted from menus and excluded from limit takeover. Default none. */
  hidden: Agent[];
  /** For Claude and Codex, the model ids unticked in "Edit models…"; "{agent} default" is never among them. Default none. */
  hiddenModels: Record<Agent, string[]>;
  /** The user's tags, in the order they were added; starts empty. */
  tags: Tag[];
  /** Remote machines configured on this machine; set by `/api/connections`, never by `POST /api/settings`. */
  connections: Connection[];
  /** "Automatically delete old worktrees": while on, each engine keeps at most `worktreesToKeep` removable worktrees. Default true. */
  autoDeleteWorktrees: boolean;
  /** "Worktrees to keep", a whole number of 1 or more. Default 15. */
  worktreesToKeep: number;
  /** "Large file threshold (MB)", an integer from 1 to 1024: remote files ask above this size and editor files defer syntax highlighting/word wrap. Default 100. */
  largeFileMb: number;
  /**
   * Each agent's own default model and effort (Settings › Agents, "Default model & effort"), and an ACP agent's other
   * defaults ("Default mode", an effort of its own) in `options`: used by a new chat and when switching or taking over to
   * an agent the chat has not worked in; an agent left out takes its CLI's own. Default none.
   */
  agentDefaults: Partial<Record<Agent, StartWithModel>>;
  /**
   * "Worktree root": the absolute folder a chat's worktree is made in, at `{root}/{chat id}/{the repository's folder
   * name}`; '' for the default, `<data folder>/worktrees`. This machine's own. Default ''.
   */
  worktreeRoot: string;
  /**
   * Non-harness shared keys explicitly customized on this machine. Global harness keys from the primary always win.
   */
  localOverrides?: string[];
}
/**
 * What `GET` and `POST /api/settings` answer: the settings, and `worktreeRootDefault`, read-only: this engine's
 * own `<data folder>/worktrees`, absolute, for "Worktree root"'s placeholder; never written to `settings.json`, never
 * taken by `POST`, never carried to another machine.
 */
export type SettingsAnswer = Settings & { worktreeRootDefault: string; syncWarnings?: string[] };
/**
 * `model` and `effort` null mean the CLI's own defaults ("{agent} default", "Default"); `options`, an ACP agent's picks
 * among its selectors by id (`Selection.options`), its effort among them.
 */
export interface StartWith { agent: Agent; model: string | null; effort: string | null; options?: Record<string, string> }
/** An agent's own default; `model` and `effort` null mean its CLI's own defaults ("{agent} default", "Default"); `options`, as `StartWith`'s. */
export interface StartWithModel { model: string | null; effort: string | null; options?: Record<string, string> }
/** A tag, its `id` engine-generated so that a rename changes no chat. */
export interface Tag { id: string; name: string; color: TagColor }
/** Tag swatch colours: grey, blue, amber, green, red, purple, teal and pink, each readable on every theme. */
export type TagColor = 'grey' | 'blue' | 'amber' | 'green' | 'red' | 'purple' | 'teal' | 'pink';
/** What `POST /api/settings` takes: any field except `connections`; a tag without `id` is new and gets one. `_sharedSync` marks a primary-to-remote copy (global harness keys win; other overrides stay); `_localOnly` keeps an ordinary shared change local; `_markOverride` / `_clearOverride` manage per-machine non-harness overrides. */
export type SettingsPatch = Partial<Omit<Settings, 'tags' | 'connections'>> & {
  tags?: (Omit<Tag, 'id'> & { id?: string })[];
  _sharedSync?: boolean;
  _localOnly?: boolean;
  _markOverride?: boolean;
  _clearOverride?: string;
};

/** A remote machine, named as after `ssh`: `host` as typed, passed to `ssh` as it is; `name` the host until renamed; `on` its switch. */
export interface Connection { id: string; host: string; name: string; on: boolean }
/** A connection's state, matching the UI status text ("Connected", "Connecting…", "Installing Poly…", …, "In use"). */
export type ConnectionState =
  | 'connected' | 'connecting' | 'installing' | 'reconnecting' | 'off'
  | 'sign-in' | 'cannot-connect' | 'needs-node' | 'install-failed' | 'in-use';
/** Whether the host keeps Poly's background work running after SSH logout (`server/remote-linger.ts` `checkLinger`); `reason: 'kill-user-processes'` means logind ends the login session at logout and only an admin can change `KillUserProcesses`. */
export interface ConnectionLinger { keepsRunning: boolean | null; user: string | null; reason?: 'kill-user-processes' }
/** A connection as Settings › Connections shows it (`line`: short error; `details`: extended output; `signIn`: interactive SSH command; `silent`: holder not answering). */
export interface ConnectionStatus extends Connection {
  state: ConnectionState;
  line: string | null;
  details: string | null;
  signIn: string;
  linger?: ConnectionLinger | null;
  /** The Poly version its engine runs, once Connected; `upgradePending`, that it is another build than this Mac's, which takes its place once nothing runs there. */
  version?: string;
  upgradePending?: boolean;
  silent?: boolean;
}

// ---- The engine's interface to the server ---------------------------------------------------------------------------

export type ErrorCode =
  | 'invalid'        // a field is missing, malformed or too long
  | 'not-found'      // no such project, chat or request
  | 'running'        // a turn is running and the action needs none
  | 'idle'           // no turn is running and the action needs one
  | 'not-steerable'  // the running agent cannot take a message now
  | 'reused-id'      // the request id was used for another message
  | 'cancelled'      // the person cancelled the send before it reached the agent (`Engine.cancelSend`)
  | 'unavailable'    // the project's folder is missing
  | 'not-installed'  // the agent's CLI was not found
  | 'conflict'       // the file changed on disk since it was read; the error carries the new `mtime`
  | 'uncertain';     // the remote link dropped after the request was written; outcome unknown

/** What a refused action throws. The server maps `code` to an HTTP status. */
export interface Engine { fileBlame(folder: WorkFolder, relative: string): Promise<import('./git.ts').FileBlameLine[]> }
export interface Engine { fileTerminalEditor(folder: WorkFolder, relative: string, app: string): Promise<void> }
export interface Engine { fileGithub(folder: WorkFolder, relative: string): Promise<string> }
export interface Engine { fileRepositoryPath(folder: WorkFolder, relative: string): Promise<string> }
export interface Engine { terminalShells(): string[] }
export class PolyError extends Error {
  code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** A message from the user, or with `continue` the user's Continue (no `text`). Left-out fields keep the chat's selection. */
export interface SendInput extends Partial<Selection> {
  text?: string;
  continue?: true;
  /** Makes a retried send safe: a repeat with the same id starts nothing new. */
  requestId?: string;
  /** File names `saveImage` returned for this chat. A message may be images alone, with no text. */
  images?: string[];
  /** The original file name of each image in `images`, in order; written as the message's `imageNames`. */
  imageNames?: string[];
  /** Codex plan card ("Yes, clear context and implement"): starts a fresh Codex thread with `plan: false`, no Poly switch note, and `thread/prepareApprovedPlan`. */
  clearContext?: boolean;
}

/** The user's answer to a request: allow or deny for an approval; one list of answers per question, or null to skip. */
export type Answer =
  /** `choice`: the id of the `ApprovalChoice` the user took; left out, the plain approve or deny. `note`: with a refusal. */
  | { allow: boolean; choice?: string; note?: string }
  | { answers: string[][] | null };

export interface BriefPreview { session: SessionMode; why: string; brief: BriefKind; text: string; bytes: number }

export type AlertKind = NonNullable<ChatSummary['waitingFor']> | 'terminal' | 'stuck' | 'failed' | 'finished' | 'message';
export type EngineEvent =
  /** Something about this chat changed: a record was appended, or its live turn moved. */
  | { type: 'chat'; chat: string; project: string;
    /** Notification text shown for the chat: e.g. its worktree cleaned up, or kept when removal stopped. */
    notice?: string }
  /** The list of projects or chats changed. One chat's change comes as `summary`, not as this. */
  | { type: 'index' }
  /** The settings changed, from whichever page: every other reads them again. */
  | { type: 'settings' }
  /** One chat's summary changed: the page redraws that row and nothing else. */
  | { type: 'summary'; summary: ChatSummary }
  /** A terminal wrote: `data` is what it wrote since `seq` (a count of bytes kept); batches come every few ms. */
  | { type: 'terminal'; id: string; chat: string; seq: number; data: string }
  /** A terminal's list changed for a chat: one opened, closed, exited or was renamed. */
  | { type: 'terminals'; chat: string }
  /** A chat's aggregate terminal OSC 7501 wait state changed (`blocked` / `error` / cleared). */
  | { type: 'terminal-wait'; chat: string; waiting: TerminalWait | null }
  /** A terminal's burst backlog exceeded the flood cap; clients resync from `GET /api/terminals/:id`. */
  | { type: 'terminal-reset'; id: string; chat: string; seq: number }
  /** A window gave it another size, which a phone showing it follows. */
  | { type: 'terminal-resized'; id: string; chat: string; cols: number; rows: number }
  /**
   * An agent's CLI reported its plan usage. `connection`: the machine whose CLI it was, where it was another
   * machine's; the Mac's engine adds it to what that machine's engine sends.
   */
  | { type: 'usage'; agent: Agent; reading: PlanUsage; connection?: string }
  /**
   * An agent's lists changed: its models or providers (a refresh, a change to its own sign-in or configuration files, a
   * session reporting models the list lacked), its modes or `/` commands, or what its `initialize` said of it (`AgentInfo`).
   * Every open view of that agent (model menu, message box, usage, Settings) reads them again (`agents`, `acpModels`,
   * `agentKeys`, plan usage). `stamp`: when the engine saw the change. `connection`: the machine whose agent it is, where it
   * is another machine's; the Mac's engine adds it to what that machine's engine sends.
   */
  | { type: 'agent-lists'; agent: Agent; stamp: string; connection?: string }
  /** A connection's state changed, or it was added, renamed, turned on or off. */
  | { type: 'connection'; status: ConnectionStatus }
  /** Live CUA state or preview frame changed. */
  | { type: 'cua'; status: CuaLiveStatus; frame?: CuaFrame | null }
  /** A chat has something to tell the person. `text`: Claude's own message (its PushNotification tool), else absent. */
  | { type: 'alert'; chat: string; kind: AlertKind; text?: string }
  /** Cross-device unread chat IDs changed. */
  | { type: 'unread'; ids: string[] }
  /** Remote Access status, pairing, devices, or push subscriptions changed. */
  | { type: 'remote-access' }
  /** Speech download progress, model state, or settings changed. */
  | import('./speech/types.ts').SpeechEvent;

/**
 * Plan usage as a live session reported it. `used` is the share of the window used, as a percentage from 0 to 100,
 * whatever unit the CLI gave it in; `name` is the CLI's own label for the window; `scope` names the model a window is
 * for, where it is one model's own. A number the CLI did not give is null. Claude's `seven_day_oauth_apps`
 * is one more window, "Weekly · OAuth apps".
 */
export interface PlanUsage {
  at: string; windows: { name: string; used: number | null; resetsAt: string | null; status: string | null; scope: string | null }[];
  /** Claude's `extra_usage`, where `is_enabled`: `used_credits`, `monthly_limit`, `currency`, `utilization` (0 to 100), as given. */
  extra?: { used: number | null; limit: number | null; currency: string | null; utilization: number | null };
  /** Codex's `credits`, as its snapshot gives them ("Credits": "{balance} credits", "Unlimited", or "Available" with no balance). */
  credits?: { balance: string | null; hasCredits: boolean; unlimited: boolean };
}
/**
 * What `GET /api/providers/:agent/usage` answers: the reading, in the shape a turn's `usage` event carries, or why there is
 * none (moved here from `src/providers.ts`, unchanged except for its two fields).
 */
export interface StorageReport {
  at: string;
  folders: { label: string; path: string; bytes: number | null; error: string | null }[];
  chats: { id: string; title: string; updatedAt: string; archived: boolean; bytes: number | null; error: string | null }[];
}
export interface Engine { storageUsage(): Promise<StorageReport> }
export interface UsageAccount {
  loggedIn: boolean;
  email?: string;
  /** Workspace (Codex) or organization (Claude), omitted when identical to email. */
  org?: string;
  /** Plan tier detail when richer than `runsOn` (e.g. Claude `max_20x` -> `Max 20x`). */
  tier?: string;
  /** CLI's own auth method label (e.g. `claude.ai`, `ChatGPT`, `Google OAuth`, `API key`, `Amazon Bedrock`). */
  authMethod?: string;
  /** ISO timestamp when the CLI's login/session expires, when reported (Claude `loginExpiresAt`). */
  expiresAt?: string;
}
export interface UsageAnswer {
  available: boolean; reason: string | null; reading: PlanUsage | null;
  /** What the agent's CLI says it runs on, in one or two words ("Claude Max", "API key", "Amazon Bedrock"); absent where it says nothing. */
  runsOn?: string;
  /**
   * The reading says the agent is not on a plan ("Pay per token"): Claude's `rate_limits_available` false with no
   * `subscription_type` and a provider, token or key that `runsOn` names; Codex's `account/read` an account that is
   * not `chatgpt`, or none on a provider that needs no OpenAI sign-in. A CLI with no sign-in is neither: `reason` says why.
   */
  offPlan?: boolean;
  /** The maker's plan Claude Code is set to (`acp-settings.ts` `makerPlan`: "Z.AI Coding Plan"), which is a plan: never `offPlan`. */
  plan?: string;
  /**
   * `unreachable` when plan usage could not be read due to network/transport/CLI error (`reason` is the
   * plain message, `detail` the raw error for its tooltip); `account` when the account is ineligible ("Not available for this account").
   */
  errorKind?: 'unreachable' | 'account';
  detail?: string;
  /** Account identity & session status reported by the CLI's own status/RPC (never read from credential files or persisted). */
  account?: UsageAccount;
}

/** Current summarized OSC 7501 program status for a terminal tab. */
export interface TerminalProgramStatus {
  state: 'idle' | 'working' | 'done' | 'blocked' | 'error';
  kind: string | null;
  app: string | null;
  detail: string | null;
}

/** A shell in a chat. `running`: the command the shell runs now, else null (`exited` is its code). */
export interface TerminalInfo {
  id: string; chat: string; title: string; cwd: string; cols: number; rows: number; running: string | null; exited: number | null;
  /** Opened on a phone, and sized by no window since: it fits the phone. Any other keeps the size its window gave it. */
  phone?: boolean;
  programStatus?: TerminalProgramStatus | null;
  foregroundApp?: string | null;
  lastCwd?: string;
}

/** The engine's shells. Built by `src/terminal.ts`; the engine ends a chat's with the chat, and all at `close`. */
export interface Terminals {
  list(chatId: string): TerminalInfo[];
  /** One shell by its id; throws `not-found`. */
  info(id: string): TerminalInfo;
  /**
   * A login shell in `cwd`; with `command`, the shell runs it first (a project's action). With `script` (used internally
   * by the engine), the tab's program is Bash running it, as the Codex app runs a setup script, with `env` added to the
   * environment and `title` its name; a Restart runs it again.
   */
  open(chatId: string, options: { cwd: string; cols: number; rows: number; command?: string; script?: string; env?: Record<string, string>; title?: string; shell?: string; phone?: boolean }): TerminalInfo;
  /**
   * Opens an ephemeral host-level shell in the user's home directory (not tied to a chat or project and never persisted
   * across restarts), used by Settings for interactive sign-in, logout, provider setup, and CLI installation on this Mac
   * or any connected SSH host.
   */
  openHost(options: { cols: number; rows: number; command?: string; title?: string; shell?: string }): TerminalInfo;
  write(id: string, data: string): void;
  /** `phone`: a phone's page asks, which sizes only a shell that is `TerminalInfo.phone`. */
  resize(id: string, cols: number, rows: number, phone?: boolean): void;
  /**
   * Ends the shell and its children, and forgets the tab. `removeChat`: requests that a chat created for a terminal,
   * with no draft in its box, go with its last terminal where it holds nothing else (`Engine`'s `lastTerminalClosed`).
   */
  close(id: string, removeChat?: boolean): void;
  /** Ends the shell and its children as `close` does, and keeps the tab, its output and its Restart (used when stopping a turn held by setup). */
  kill(id: string): void;
  /** A new shell in an exited tab, with its output kept above. */
  restart(id: string): TerminalInfo;
  rename(id: string, title: string): TerminalInfo;
  /**
   * The last 256 KB the shell wrote, with the count of bytes written so far, for a page that draws the tab anew; and the
   * size each run of it was written at, in order, `length` characters of `data` at `cols` by `rows`, so that the page
   * draws each run at its own size and ends at its own (VS Code's terminal replay).
   */
  snapshot(id: string): { data: string; seq: number; sizes: { cols: number; rows: number; length: number }[]; programStatus?: TerminalProgramStatus | null };
  /** How many shells run a command now: all, or one chat's (for Quit confirmation and closing a tab). */
  busy(chatId?: string): number;
  /** How many shells have a live PTY (whether idle at a prompt or running a command). */
  liveCount(): number;
  /** Ends each of the chat's shells and resolves once each and its process group has ended, as `endAll` waits. */
  endFor(chatId: string): Promise<void>;
  endAll(): Promise<void>;
  /** First active `blocked` or `error` OSC 7501 wait across this chat's live terminals, else null. */
  waitingFor(chatId: string): TerminalWait | null;
  on(listener: (event: Extract<EngineEvent, { type: 'terminal' | 'terminals' | 'terminal-wait' | 'terminal-reset' | 'terminal-resized' }>) => void): () => void;
}

/**
 * What an import offers at the start, on this machine (or on another machine, read by its own engine).
 * `ticked`: a Git repository with at least three sessions, last used in the last 30 days (T3 Code's). No folder of Poly's
 * own data folder is listed.
 */
export interface ImportSources {
  /** One entry for each Codex project, `id` Codex's, its name as Codex gives it; `folders` all its
   *  folders in Codex's order, `path` the first of them, the primary; `missing` those of them not there now. */
  codexProjects: { id: string | null; path: string; name: string; folders: string[]; missing: string[] }[];
  folders: { path: string; sessions: number; lastUsed: string; ticked: boolean }[];
  /** What could not be read, in the CLI's own words; `not-installed` where the CLI was not found. */
  failed: { agent: Agent; code: 'not-installed' | 'failed'; message: string }[];
}
/** One place a word was found in a chat's log. `archived`: the chat is archived. */
export interface NativeConfigLayer {
  id: string; kind: string; file: string | null; version: string; editable: boolean; reason: string | null;
  values: Record<string, unknown>;
  providers: NativeModelProvider[];
  writableKeys: string[] | null;
}
/** A provider Codex's configuration defines. `named`: one whose address is a maker's in the catalogue
 *  (`src/final-machines/provider-catalogue.ts`), by maker and option, what the option asked, and the provider id the option
 *  saves under (where it is this table's, the maker's models are in the model menu); `hasToken`: its table holds a key
 *  (`experimental_bearer_token`), said without its value. */
export interface NativeModelProvider {
  id: string; name: string; baseUrl: string; envKey: string; builtIn: boolean;
  named?: { maker: string; makerName: string; option: string; optionLabel: string; fields: Record<string, string>; provider: string } | null;
  hasToken?: boolean;
}
export interface NativeConfigView {
  layers: NativeConfigLayer[]; values: Record<string, unknown>; userAgent: string;
  supported: Record<string, string[]>;
  requestUserInput?: boolean;
  providers: NativeModelProvider[]; selectedProvider: string | null;
}
export interface NativeConfigAction {
  operation: 'open' | 'write'; layer: string; version: string;
  edits?: { keyPath: string; value: unknown }[];
  custom?: boolean;
  /** `named`: a maker of the catalogue by its id and option, its key (empty keeps the one saved) and what it asks
   *  (`fields`), saved and selected with the model its page names, or with `edit` saved alone; `id` is then the page's
   *  provider id, filled in by the engine. A key typed is the table's key; where Poly keeps the maker's keys
   *  (`final-machines/keys.ts` `saving`), it is kept with them; `keysFrom: 'claude'`, the offer after Claude Code's Save, takes the
   *  maker's key from the engine, never from the page. */
  provider?: { operation: 'save' | 'remove' | 'select' | 'named'; id: string; name?: string; baseUrl?: string; envKey?: string;
    maker?: string; option?: string; key?: string; fields?: Record<string, string>; edit?: boolean; keysFrom?: 'claude' };
}
/**
 * A provider's several keys (`final-machines/keys.ts`), as the page is sent them: each provider with keys kept or held,
 * by whose keys they are (`group`: a maker's id and key page, or Claude Code's gateway by its address), each key by its id, name and
 * state, never a character of it. `inUse`: the CLIs whose own setting holds it now (OpenCode's, Kilo's and Pi's, `opencode`, `kilo`, `pi-acp`: the key Poly
 * last gave it, `final-machines/agent-keys.ts`); `out`: refused for it, a limit or an
 * empty balance (`limit`) or the key itself (`refused`). A key a CLI holds that Poly does not keep yet has the id
 * `held:<cli>`, and is kept at the first act on the list.
 */
export interface KeyRow { id: string; name: string; inUse: string[]; out: 'limit' | 'refused' | null }
/** `provider`: the id the key-carrying agents name it by, where they hold its keys (`final-machines/agent-keys.ts`). */
export interface KeyGroupRows { id: string; maker: string | null; keyPage: string | null; provider?: string; keys: KeyRow[] }
/** The person's acts on a provider's list: Rename (`name`), Move (`to`, its place), Use now and Remove (for `cli`'s dialog). */
export type KeyAction = { action: 'rename' | 'move' | 'use' | 'remove'; group: string; id: string; cli?: string; name?: string; to?: number };
/**
 * A key-carrying agent's key window (OpenCode, Kilo, Pi; `final-machines/agent-keys.ts`): the providers it offers, the
 * ones it holds a key for by its own list (`id` where Poly knows it, `kind` as OpenCode and Kilo list it), Poly's kept keys
 * (`groups`), and what failed reading its list.
 */
export interface AgentKeysView {
  /**
   * `offered`: the providers the agent's own login offers, by one name each (`agent-keys.ts` `providerName`); `login`, one
   * that connects by the agent's own sign-in (an account, OAuth, a device code, a command), run in a terminal; `key`
   * false, one that takes no API key (OpenCode 2.x lists every provider its login offers; OpenCode 1.x, Kilo and Pi a
   * fixed list of key providers).
   */
  agent: string; offered: { id: string; name: string; login?: true; key?: false }[]; connected: { id: string | null; name: string; kind: string | null }[];
  groups: KeyGroupRows[]; error: string | null;
}
export interface Engine {
  agentKeys(agent: string): Promise<AgentKeysView>;
  agentKeysAct(input: { agent?: unknown; action?: unknown; provider?: unknown; key?: unknown }): Promise<AgentKeysView>;
  /** OpenCode's models turned off in its own configuration, or turned off or on there, one or several in one edit (`final-machines/agent-models.ts`). */
  agentModels(input: { agent?: unknown; action?: unknown; model?: unknown; changes?: unknown }): Promise<import('./final-machines/agent-models.ts').AgentModelsView>;
  providerKeys(): KeyGroupRows[];
  providerKeysAct(input: KeyAction): Promise<KeyGroupRows[]>;
}
export interface NativeConfigResult extends NativeConfigView {
  saved?: { status: string; filePath: string; message: string | null };
}
export interface Engine {
  nativeConfig(cwd?: string, action?: NativeConfigAction): Promise<NativeConfigResult>;
}
export interface SearchHit { chat: string; project: string; title: string; seq: number; role: 'user' | 'assistant'; snippet: string; at: string; archived: boolean;
  agent?: Agent; // the agent of the message that matched
}

/** Agents with History session listing support (native CLIs, Antigravity, and ACP agents advertising `sessionCapabilities.list`). */
export type HistoryAgent = Agent;

/**
 * A CLI session as its harness's own listing gives it, read with no folder.
 * `folder` is its `cwd`, null for a Claude session whose transcript names none Poly could find ("Folder unknown" in
 * History); `createdAt` null where the CLI gives none, and `updatedAt` empty when omitted.
 */
export interface CliSession { agent: HistoryAgent; id: string; title: string; folder: string | null; branch: string | null; createdAt: string | null; updatedAt: string }
/** A session History lists that no chat holds; `project` is the project that holds its folder, or null where none does. */
export interface HistorySession extends CliSession { project: string | null }
/** What History asks of one machine's sessions (`GET /api/history/list`): its search words, scope (`folder` with `folder`,
 *  `project` with `project`, `none` for none here), whether sessions are listed, sort, View options, and the page. */
export interface HistoryListParams {
  q: string; scope: 'all' | 'none' | 'folder' | 'project'; folder: string | null; project: string | null; sessions: boolean;
  sort: 'updated' | 'created' | 'name' | 'size'; hiddenAgents: string[]; hiddenKinds: string[]; hideEmpty: boolean;
  offset: number; limit: number; fresh: boolean; version: string | null;
  /** Bring each agent's index up to date first (History opened, asked again while open); a search typed does not. */
  wait: boolean;
}
/** One page of a machine's CLI sessions for History (`HistoryService.historyList`), or `unchanged` where it is the one `version` named. */
export type HistoryList = { version: string; unchanged: true; syncing: string[] } | {
  version: string; syncing: string[]; rows: HistorySession[]; held: HistorySession[]; children: HistorySession[]; next: number | null;
  count: number; more: number; total: number; kinds: string[]; indexing: string[]; failed: { agent: string; message: string }[];
};

// ---- Git and Checks: what the right panel's Changes and Checks read ------------------------------------------------

/** Which reading `GET /api/git` makes: omitted for default; `changes` while Changes is in view; `commits` while Commits is in front. */
export type GitView = 'changes' | 'commits';
/** A commit as `GET /api/git`'s `commits` lists it (`src/git.ts` `workspaceGit`). */
export interface GitCommit { hash: string; shortHash: string; author: string; date: string; subject: string; url: string | null }
/**
 * What `GET /api/git` adds to each available repository of its answer (`src/git.ts` `workspaceGit`): `lines` in
 * every reading; with `view`, for the chat's folder only (the first repository), `upstream`, `base` and
 * `operation`. Each entry in `changes` gains `added` and `removed` where `--numstat` counts the file.
 */
export interface GitReadingAdded {
  /** What the tracked files add and remove against HEAD (`git diff --numstat HEAD`); null with no commit. */
  lines: { added: number; removed: number } | null;
  /** The upstream, `↓behind ↑ahead` from local refs; null where the branch has none ("Push first"). */
  upstream?: { name: string; ahead: number; behind: number } | null;
  /**
   * The base (`origin/HEAD`'s branch, else `origin/main`, `origin/master`, `main`, `master`), what the branch adds
   * and removes since it left it; null on the base itself, with no base, or with no shared commit. With `view` `commits`
   * also `files` ("Committed on {branch}") and `commits` (`git log {base}..HEAD`).
   */
  base?: {
    ref: string; added: number; removed: number;
    files?: { path: string; code: string; added: number | null; removed: number | null; originalPath?: string }[];
    commits?: GitCommit[];
  } | null;
  /** A merge or rebase in progress (`MERGE_HEAD`, `rebase-merge`, `rebase-apply`), with the files marked U; null where none is. */
  operation?: { kind: 'merge' | 'rebase'; conflicts: number } | null;
}
/**
 * What Checks shows, read through the user's own `gh` when the user opens Checks or refreshes it. `pr` null:
 * "No pull request for {branch}"; `checks` empty: "No checks".
 */
export interface ChecksReading {
  checkedAt: string;
  branch: string | null;
  pr: ({ number: number; title: string; draft: boolean; url: string } & PrState) | null;
  checks: CheckRun[];
}
/** One check, from `gh pr checks --json name,state,bucket,link,workflow`; `bucket` is gh's own; `job` is the id Show log reads, from its link. */
export interface CheckRun { name: string; workflow: string | null; bucket: 'pass' | 'fail' | 'pending' | 'skipping' | 'cancel'; link: string | null; job: string | null }

/**
 * One command an agent lists for the `/` menu, as its CLI gives it: `name` without its "/", `description`,
 * `hint` its argument hint ('' for none), `aliases` other names it answers to. `disabled` on the turn that hands the
 * chat to another agent, which a command cannot start, and Codex's "/compact" while a
 * Codex turn runs in the chat.
 */
export type { IntegrationInput } from './final-machines/integrations.ts';
/** Native sub-agent model & effort defaults in each CLI's own configuration. */
export interface SubagentDefaults {
  agent: 'claude' | 'codex';
  model: string | null;
  effort: string | null;
  file: string | null;
}
/** Computer & Browser Use prerequisites, TCC permissions, Codex native policy, presets, and live stream types. */
export type CuaPresetId = 'poly-cua' | 'noca' | 'noca-controllers' | 'lightpanda' | 'agent-browser' | 'chrome-devtools' | 'playwright-cli' | 'playwright-mcp' | 'peekaboo';
export interface CuaPermissions {
  accessibility: boolean | null;
  screenRecording: boolean | null;
}
export interface CuaPrerequisites {
  chrome: { installed: boolean; version: string | null; autoConnect: boolean };
  noca: boolean;
  nocaControllers: boolean;
  lightpanda: boolean;
  agentBrowser: boolean;
  playwrightCli: boolean;
  npx: boolean;
}
export interface CuaCodexPolicy {
  browserUse: boolean | null;
  computerUse: boolean | null;
  available: boolean;
}
export interface CuaPresetStatus {
  id: CuaPresetId;
  name: string;
  kind: 'cli' | 'mcp';
  /** True for CLI presets that offer per-agent native skill toggles (e.g. `noca agent-skill`). */
  skillAgents?: boolean;
  /** Restricts the preset to specific Node platforms (e.g. `['darwin']`); omitted means cross-platform. */
  platforms?: string[];
  description: string;
  ready: boolean;
  installed: boolean;
  installCommand: string | null;
  serverName: string | null;
  agents: { claude: boolean | null; codex: boolean | null; antigravity: boolean | null; [agent: string]: boolean | null | undefined };
  /** `poly-cua` only, in the Mac app: the CLIs whose settings still run Poly's own MCP servers through Node. */
  legacyAgents?: ('claude' | 'codex' | 'antigravity')[];
  /** With `legacyAgents`: which of the servers, computer use's or Message other chats', still run through Node. */
  legacyServers?: ('poly-cua' | 'poly-chats')[];
  /** With `legacyAgents`: each of those CLIs' servers that still run through Node. */
  legacyByAgent?: Partial<Record<'claude' | 'codex' | 'antigravity', ('poly-cua' | 'poly-chats')[]>>;
}
export interface CuaState {
  platform?: string;
  prerequisites: CuaPrerequisites;
  codexPolicy: CuaCodexPolicy;
  presets: CuaPresetStatus[];
  permissions?: CuaPermissions;
}
export interface CuaLiveStatus {
  active: boolean;
  mode: 'browser' | 'desktop' | null;
  paused: boolean;
  pauseReason: string | null;
  target: string | null;
  lastAction: string | null;
  permissions: CuaPermissions;
  startedAt?: string | null;
  updatedAt: string | null;
  available?: boolean;
  takenOver?: boolean;
  killed?: boolean;
  /**
   * The chat whose agent acted last in this session: the chat whose worker is among the process that acted and its
   * parents, as the helper saw them (`CuaHost.ancestry`, `cua-stream.ts`). Null while idle, and where no chat's worker is
   * among them (an agent Poly did not start, as one in a terminal).
   */
  chat?: string | null;
}
export interface CuaFrame {
  image: string | null;
  mime: 'image/jpeg' | 'image/png';
  width: number;
  height: number;
  target: string | null;
  action: string | null;
  at: string | null;
}
export type CuaControlAction = 'pause' | 'resume' | 'takeover' | 'kill' | 'open-permissions';
export interface CuaControlInput {
  action: CuaControlAction;
  kind?: 'accessibility' | 'screenRecording';
  reason?: string;
}
export interface Engine {
  integrations(input: import('./final-machines/integrations.ts').IntegrationInput, project?: string, options?: { fresh?: boolean }): Promise<unknown>;
  cuaStatus(): Promise<CuaLiveStatus>;
  cuaFrame(): Promise<CuaFrame>;
  cuaControl(input: CuaControlInput): Promise<CuaLiveStatus>;
}
export interface ProjectPorts { ports: { address: string; port: number; pid: number; process: string; cwd: string }[]; warnings: string[]; readAt: string }
export interface Engine { projectPorts(project: string): Promise<ProjectPorts> }
export interface HostAgent extends Omit<AgentInfo, 'version'> { version: string | null; versionError: string | null }
export interface Engine { hostAgents(): Promise<HostAgent[]> }
export interface Engine { discoverHosts(): Promise<{ hosts: string[]; warnings: string[] }>; cliConfigChanged(agent: 'claude' | 'codex' | 'antigravity'): void }
export interface Connection { port?: number | null; identityFile?: string | null }
export interface AgentCommand { name: string; description: string; hint: string; aliases: string[]; disabled?: true;
  /**
   * One of Codex's enabled skills (`skills/list`), listed under `/` in a group "Skills", as the Codex app lists them
   * (`composer.slashCommands.skillsGroup`; "Enabled skills also appear in the slash command list"), and also under `$`;
   * absent for a command.
   */
  skill?: true }
/**
 * What `GET /api/chats/:id/commands` and, for a chat not yet made, `GET /api/projects/:id/commands` answer: the
 * commands, and the list's one note, null where it has none. The engine's `disabled` and note are final.
 */
export interface CommandsAnswer { commands: AgentCommand[]; note: string | null }

/** An editor found on this Mac: `name` as the Codex app names it ("VS Code"), `app` what `open -a` takes. */
export interface Editor { name: string; app: string;
  /** Target kind (`editor` or `terminal`); a terminal app opens a file's folder. Absent: `editor`. */
  kind?: 'editor' | 'terminal' }

// ---- Other machines -------------------------------------------------------------------------------------------------

/** What another machine's engine answered a request with: its status, its content type and its body, as `server/routes.ts` answers. */
export interface RelayReply { status: number; type: string; body: string | Buffer }

/**
 * The engine's other machines. Built by `src/remote.ts` (`openRemotes`); the engine holds one, as it holds its
 * `terminals`, and ends it at `close`. Each machine's engine is `server/stdio.ts --remote <connection id>`, run over the
 * system's `ssh`; its JSON lines follow the same protocol as the app's stdio pipe. An engine with `remote` (one that runs on
 * another machine) holds one that connects to none.
 */
/** A reachable chat returned by `list_chats` (locally or across connected remote machines). */
export interface MailboxChatInfo {
  id: string; title: string; agent: string; project: string | null; working: boolean; sideOf: string | null;
  /** Connection or machine display name when the chat lives on another machine; omitted for local chats. */
  machine?: string;
}
/** One message returned by `read_chat`. */
export interface MailboxMessageInfo { role: 'user' | 'assistant'; from: string | null; agent: string | null; text: string }
/** Sender metadata carried with a cross-machine or local `send_to_chat` delivery. */
export interface MailboxSenderMeta {
  id: string; title: string; agent: string;
  /** Display name of the sender's machine when crossing machines; omitted for same-machine delivery. */
  machine?: string;
  access: { level: number | null; key: string };
}
/** Force restart's question to a machine (`Remotes.reach`). */
export type Reached = { poly: 'answers' } | { poly: 'silent' } | { poly: 'away'; why: string | null };
/** Outcome returned by `mailboxDeliverIncoming` so the sending machine can record its `To …` notice. */
export interface MailboxDeliverResult { answer: string; targetTitle: string; targetMachine?: string }
/** Reverse mailbox RPC sent from a `--remote` engine to the primary Mac engine over the existing SSH stdio pipe. */
export type RemoteMailboxRequest =
  | { op: 'list' }
  | { op: 'read'; target: string }
  | { op: 'title'; target: string }
  | { op: 'send'; sender: MailboxSenderMeta; target: string; text: string; hop: number };
/** Bridge wired by `server/stdio.ts --remote` so a remote engine can reach chats on the Mac and other remotes. */
export interface RemoteMailboxBridge { call<T = unknown>(request: RemoteMailboxRequest): Promise<T> }

export interface Remotes {
  /** Every connection with its state, in `Settings.connections`' order. */
  list(): ConnectionStatus[];
  /** Updates active connections: each `on` one not connected connects in the background with backoff; one off or removed is detached (or stopped if in `options.stop`). */
  update(connections: Connection[], options?: { stop?: ReadonlySet<string> }): void;
  /** Connects immediately, resetting backoff. Throws `not-found`. */
  connect(id: string): void;
  /**
   * Whether Poly's engine there answers on its own socket, asked over a new `ssh` in place of the link it has: `answers`, and
   * the machine is Connected again with everything there still running; `silent`; or `away`, no `ssh` gets there, with why.
   */
  reach(id: string): Promise<Reached>;
  /**
   * Force restart where the machine's engine does not answer: asked once more over a new `ssh`, ended there only if it gives
   * no answer, and started again, every agent and terminal there ended with it. Resolves once Connected (`restarted` false:
   * it answered after all, and only the link was made again); `unavailable`, with why, if it is not within a minute. With
   * `update`, Update now: an engine there of another version than this Mac's is ended though it answers (`restarted`: it now runs this Mac's).
   */
  restart(id: string, options?: { update?: boolean }): Promise<{ restarted: boolean }>;
  /** Syncs shared fields now and on future connects. Answers warnings from machines connected for this save. */
  settings(fields: SettingsPatch): Promise<string[]>;
  /**
   * Carries one request to the machine's engine as one line and resolves with its answer. Refused with
   * `unavailable`, "{name} is not connected.", while it is not Connected, or with `waits` once a link that just dropped
   * is not back within a minute; `not-found` for no such connection.
   */
  request(id: string, request: { method: 'GET' | 'POST'; path: string; body?: string; range?: string; remoteClient?: boolean; waits?: boolean }): Promise<RelayReply>;
  /** The connection whose machine holds a chat, terminal, or compare group, learned from what each machine's engine answered or sent; null for the local machine. */
  machineOf(ref: { chat?: string; terminal?: string; group?: string }): string | null;
  /** The chat id owning a known remote terminal (`''` for host-level terminals, null if unknown). */
  chatOfTerminal(terminalId: string): string | null;
  /** How many chats run a turn on connected machines, as their engines' `summary` events last said ("Keep the Mac awake"). */
  turns(): number;
  /** Registers the handler for reverse mailbox RPCs sent by connected `--remote` engines over their stdio pipes. */
  setMailboxHandler(handler: ((connectionId: string, request: RemoteMailboxRequest) => Promise<unknown>) | null): void;
  /** Every event of each connected machine's engine, as it sent it, a `usage` with its `connection`; and each `connection` event. */
  on(listener: (event: EngineEvent) => void): () => void;
  /** Closes each machine's pipe, waits for its engine to end, then runs `ssh -O exit` on each control master. */
  close(): Promise<void>;
}

// ---- Core conversation, review, and git types -----------------------------------------------------------------------

/** Codex's guided-diagnostics categories (`localConversation.guidedDiagnostics.category`), excluding `platform_incident`, which relies on OpenAI's status page. */
export type Diagnosis = 'network' | 'auth' | 'permissions' | 'workspace_setup' | 'sandbox_approval' | 'quota_rate_limit' | 'unknown';
/** Additional error details: `code`, the CLI's own word (Codex's `codexErrorInfo` variant, Claude's `SDKAssistantMessageError`); `diagnosis`, the adapter's reading of it. Absent where none. */
export interface TurnErrorDetail { code?: string; diagnosis?: Diagnosis;
  /** At a usage limit, the model that is out where the CLI names one (Claude's spent window's model; the turn's model). */
  model?: string; resetsAt?: string }
/** The CLI's own retry while a turn runs (Claude's `api_retry`; Codex's `error` notification with `willRetry`): `at`, when it tries again (UTC ISO 8601), null with no delay given; `code` as above. */
export interface TurnRetry { attempt: number | null; max: number | null; at: string | null; code: string | null }

/** Codex's `ReviewTarget` (`app-server-protocol/src/protocol/v2/review.rs`). */
export type ReviewTarget = { type: 'uncommittedChanges' } | { type: 'baseBranch'; branch: string } | ComposeReviewTarget;
/** One finding as Codex's own text writes it ("- {title} — {path}:{start}-{end}", the body indented); `path` absolute. */
export interface ReviewFinding { title: string; body: string; path: string; start: number; end: number }
/** A review request: `delivery` `inline` in this chat, or `detached` in a new chat of the project's folder; the rest is the send selection (agent Codex). */
export interface ReviewInput extends Partial<Selection> { target: ReviewTarget; delivery: 'inline' | 'detached' }

/**
 * A follow-up queued for after the running turn (Codex's `QueuedSubmission`), sent with the
 * chat's selection when its turn starts; `shell` marks a Codex `!` command when queued (`QueuedInputAction::RunShell` /
 * `Plain`, `tui/src/bottom_pane/chat_composer/slash_input.rs`), never re-parsed later; `failed`: its turn could not
 * start, `error` says why, and the queue waits on it.
 */
/**
 * A message queued for after the running turn. `from`: one another chat sent (its `send_to_chat`, the Poly chats MCP
 * server), its sender's name and words as the message record's `from` holds them, `text` being what its agent will read,
 * the sender's chat (`chat`), and the sender's permission class as Claude Code's `origin` names it (`mode`, absent where
 * not known). The log keeps the words once (`storedFollowUp`). `held`: one from a chat with less access than this one,
 * which goes only when the user sends it, and holds back nothing queued after it.
 */
export interface FollowUp { id: string; text: string; images?: string[]; imageNames?: string[]; shell?: true; from?: FollowUpFrom; held?: true; state: 'queued' | 'failed'; error?: string }
export interface FollowUpFrom { name: string; text: string; chat?: string; mode?: 'bypass' | 'prompting' }
/** A follow-up added, `before` the id it goes before (null or absent: at the end; an Undo puts one back where it was), or its text and images replaced. */
export interface FollowUpInput { /** The queued message's id, the page's own: asked again with it, it is queued once. */ requestId?: string; text?: string; images?: string[]; imageNames?: string[]; before?: string | null; /** Restore this deleted id from the engine's log, without sending; pause if idle. */ restore?: string }

/** The user's last message edited and sent again: `turn`, the turn whose message it replaces; the rest as a send. */
export interface EditInput extends SendInput { turn: string }

/** Move chat to its worktree (the one it had, else a new one), or to its project's folder with `branch` checked out. */
export type HandoffInput = { to: 'worktree' } | { to: 'local'; branch: string };

/**
 * The chat's folder as Codex's own `config/read` (with `cwd`) gives it: `key`, the project Codex keys its trust by
 * (`projects."<key>".trust_level`); `level` null with no decision; `ask`, Codex's own screen would ask "Trust" here: no
 * decision, in a folder with a project marker (`tui/src/config_update.rs`, `read_remote_project_trust`, its `projectless`);
 * false where it is trusted, marked untrusted (which Poly does not trust from here), or under no project marker.
 */
export interface FolderTrust { folder: string; key: string; level: 'trusted' | 'untrusted' | null; ask: boolean }

/**
 * Codex's `/memories`, as its screen's picker reads them (Codex 0.173, `tui/src/chatwidget.rs`, `open_memories_popup`):
 * `enabled`, its memories feature (`experimentalFeature/list`, `memories`), without which its screen asks to turn it on;
 * `use` and `generate`, `memories.use_memories` and `memories.generate_memories` as `config/read` gives them for the
 * chat's folder, each true where unset (`config/src/types.rs`, `MemoriesConfig::default`).
 */
export interface CodexMemories { enabled: boolean; use: boolean; generate: boolean }
/** A choice in Codex's `/memories`: its feature turned on, its two settings saved, or every memory reset. */
export type CodexMemoriesInput = { action: 'enable' } | { action: 'save'; use: boolean; generate: boolean } | { action: 'reset' };

/** One folder of a machine, browsed (the Codex app's `remoteCwdPicker.*`): `path` absolute as that machine resolved it, `parent` null at the root, `folders` its folders' names, sorted, refusing protected paths. */
export interface FolderListing { path: string; parent: string | null; folders: string[] }

/** A Codex plugin installed and enabled, as its `plugin/installed` gives it (`PluginSummary.id`, `.name`). */
export interface Plugin { id: string; name: string }

/** The folder a Files or Git request works in, as `server/routes.ts` resolves it (`folderOf`); `src/git.ts`'s `GitFolder` takes it. */
export interface WorkFolder { id: string; name: string; path: string }
/** The working tree against the index, the index against HEAD, the branch against `ref` since they parted, the commit `ref` against its parent, or a turn's own change (`TurnTree`). */
export type GitPatchSource = 'unstaged' | 'staged' | 'base' | 'commit' | 'turn';
/** A folder a turn changed, its tree at the turn's start and at its end (`src/git.ts`, `turnFiles`); `turn`'s `ref` is `<from>..<to>`. */
export interface TurnTree { folder: string; from: string; to: string }
/** One source's whole unified diff (`diff`, `truncated`). */
export interface GitPatch { diff: string; truncated: boolean }
/** A changed file's two sides whole, so that any unchanged line can be shown. */
export interface GitContents { oldContents: string; newContents: string }
/** One hunk staged, unstaged or reverted: `patch`, the file's header and that one hunk as the page got them from Git's diff. */
export interface HunkInput { path: string; patch: string; action: 'stage' | 'unstage' | 'revert' }
/** `POST /api/git/pr`'s body: `title`, `body`, `draft`, and `base`, the branch it merges into (`gh pr create --base`); absent uses `gh`'s default. */
export interface PrInput { title: string; body: string; draft?: boolean; base?: string }
/** Action run via the user's `gh` on the chat's pull request; `head`, the head commit seen (`--match-head-commit`). */
export interface PrAction { action: 'merge' | 'auto-merge' | 'cancel-auto-merge' | 'close' | 'reopen' | 'ready' | 'draft'; number: number; method?: 'merge' | 'squash' | 'rebase'; head?: string }
/** Pull request status fields in `gh pr view --json`'s terms: `state`, `mergeable`, `mergeStateStatus`, `autoMergeRequest` set, `headRefOid`, `baseRefName`. */
export interface PrState { state?: 'OPEN' | 'CLOSED' | 'MERGED'; mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'; mergeState?: string; autoMerge?: boolean; head?: string; base?: string }
/** A comment on the chat's pull request (`gh pr view --json comments,reviews`; line comments from `gh api …/pulls/{n}/comments`); `path`, `line` null off a line. */
export interface PrComment { author: string; body: string; path: string | null; line: number | null; url: string | null; at: string }
/** A chat's pull request summary for its sidebar row. */
export interface ChatPr { number: number; url: string; state: 'open' | 'draft' | 'merged' | 'closed'; checks: 'failing' | 'pending' | 'passing' | null; conflicts: boolean }

/** `/api/files/find` options: `regex`, `caseSensitive`, plus `include` (file patterns like `*.ts`) and `dir` (a subfolder below the searched root), passed as `git grep` pathspecs. */
export interface FindOptions { regex?: boolean; caseSensitive?: boolean; include?: string[]; dir?: string }
/** `POST /api/projects/:id/chats` body: `worktree`, `folder`, `setup`, `branch` (the worktree's starting branch), `carry` (apply uncommitted changes), and `noSetup` (skip setup script). */
export interface CreateChatOptions { worktree?: boolean; folder?: string; setup?: string; branch?: string; carry?: boolean; noSetup?: boolean }

export interface Engine {
  /**
   * For a project of another machine, what this engine keeps of it (`connection`, its path there, name, pin, order,
   * actions) with `available` and `repo` false and its one folder; `GET /api/projects` takes the rest from that
   * machine's engine while it is connected.
   */
  projects(): Project[];
  /**
   * `folders`: the project's other folders, after `path` (the primary), even if other projects also list them.
   * A folder that is a project's primary, or the folder a project was first added with, opens that project and
   * changes nothing of it; that first folder, if removed since, comes back into it. Any other folder is a
   * project of its own. `connection`: a folder on that remote machine, `path` as its engine resolved it; nothing of
   * it is read here.
   */
  addProject(path: string, name?: string, options?: { folders?: string[]; connection?: string; source?: string }): Project;
  /**
   * Renames, pins, reorders, or replaces the saved actions. `folders` and `primary`: the
   * project's folders whole, in order, and the primary among them (any of them may belong to another project too);
   * refused for a path that is not a folder, one listed twice, or a primary that is another project's
   * primary or the folder another project was first added with.
   */
  updateProject(id: string, patch: Partial<Pick<Project, 'name' | 'pinned' | 'order' | 'actions' | 'setup'>> & { folders?: string[]; primary?: string }): Project;
  /**
   * Forgets the project and ends its chats' agent processes and terminals. Its chats stay on disk and return when the
   * same folder is added again. Throws `running` while one of its chats runs a turn, unless `stop` is set: the page asks
   * "Stop and remove" first.
   */
  removeProject(id: string, options?: { stop?: boolean }): void;
  /** Restores a project removed during this launch (Undo of Remove project). */
  restoreProject(id: string): Project;
  /** What an import can bring in. */
  importSources(from?: 'codex' | 'recent'): Promise<ImportSources>;

  /** Every chat of every listed project, archived ones too, excluding empty chats with no message; newest first. */
  historyChats(): ChatSummary[];
  /** The sessions of `agent` the listed Poly chats hold, from their logs (read once a run, then kept as `session` records are written). */
  historySessions(agent: HistoryAgent): Promise<HistorySession[]>;
  /** One page of this machine's CLI sessions for History, from its index (`<data>/cache/history.db`). */
  historyList(params: HistoryListParams): Promise<HistoryList>;
  /** Where a session left off, read through its CLI in its folder: its last message and the start of its last reply. */
  historyPreview(session: { agent: HistoryAgent; id: string; folder: string }): Promise<{ lastMessage: string | null; lastReply: string | null }>;
  /**
   * Creates a chat that continues the session, in the project that holds its folder (adding the project
   * last if none holds it); refused for a protected folder, or with "A chat in Poly already continues this session."
   */
  continueSession(session: { agent: HistoryAgent; id: string; folder: string }): Promise<ChatSummary>;
  /** Opens a CLI session as a standalone agent session, like a side chat with no parent chat (`sideParent` `session:{agent}:{id}`). */
  openSession(session: { agent: HistoryAgent; id: string; folder: string }): Promise<ChatSummary>;

  /** `archived`: the archived ones instead. `sides`: its side chats too, each with its `sideParent` (the project
   * list's payload, which the page keeps apart). */
  chats(projectId: string, options?: { archived?: boolean; sides?: boolean }): ChatSummary[];
  /** Whether a new chat of the project may start in its own worktree; a project whose folder is gone returns `{ available: false, repository: null }`. */
  worktreeStart(projectId: string): Promise<WorktreeStart>;
  /**
   * `worktree`: in its own Git worktree, detached at the commit the project's primary folder has checked out, made with
   * the chat, with the ignored files `.worktreeinclude` names copied in; then runs background worktree pruning.
   * In a project with a setup script, the worktree's "Setup" tab runs it, and the chat's first turn waits for it.
   * `setup`: on another machine's engine, the script the Mac keeps for the project, carried with the request; elsewhere
   * ignored. `branch`, `carry`, `noSetup` are defined in `CreateChatOptions`.
   */
  createChat(projectId: string, options?: CreateChatOptions): Promise<ChatSummary>;
  /** A rename (`title`, by the user), a pin, the archived state, or `tags` (the chat's full tag id list). Archiving ends
   *  the chat's process and terminals, and removes its worktree after snapshotting it, the chat archived whether or
   *  not the removal went through; throws `running` while a turn runs unless `stop` is set (the page asks first). */
  updateChat(chatId: string, patch: { title?: string; pinned?: boolean; archived?: boolean; tags?: string[]; stop?: boolean }): Promise<ChatSummary>;
  /**
   * `cd '<folder>' && claude --resume <id>` or `… && codex resume <id>` for the agent of the chat's last turn, its
   * last `session`, the chat's folder single-quoted (no `cd` where it is gone); first ends the chat's process where it
   * holds nothing. Refused: `running` "Stop the turn to resume it in a terminal"; `invalid` "Only Claude Code, Codex and
   * Antigravity sessions resume in a terminal", or "Nothing to resume yet".
   */
  resumeCommand(chatId: string): Promise<{ command: string }>;
  /** The chat's MCP servers, their status asked of its live process now (`mcpServerStatus()`, `mcpServerStatus/list`), as `ChatState.sources.servers`. */
  mcpServers(chatId: string): Promise<McpServer[]>;
  /** Claude Code's own `reconnectMcpServer(name)` on the chat's live Claude process; refused with `idle` where it has none, in Claude's words where it fails. */
  reconnectMcp(chatId: string, name: string): Promise<void>;
  /**
   * Moves the chat's log, with its images, to `trash/`, ends its terminals and removes its worktree after snapshotting it.
   * Throws `running` while a turn runs, and, where the removal stopped, in its words, leaving the chat as it was.
   * `failed`: the CLI sessions the opt-in setting asked to delete that their CLI did not delete, each with its CLI's error.
   */
  deleteChat(chatId: string, options?: { stop?: boolean }): Promise<{ failed: { agent: Agent; id: string; error: string }[] }>;
  /** The chat's worktree state as the engine finds it now. */
  worktreeState(chatId: string): Promise<WorktreeState>;
  /** Restores a missing worktree (Poly's, Codex's, or another Git worktree) at its exact path; no-op when `available`. */
  restoreWorktree(chatId: string): Promise<ChatSummary>;
  /**
   * Continues a chat in another existing folder via Poly's move record (`checkout` with `moved: true`).
   * `stop`: the work the chat's processes hold ends with them; without it a move that would end such work is refused `running`.
   */
  moveChatFolder(chatId: string, folder: string, options?: { stop?: boolean }): Promise<ChatSummary>;
  /**
   * Runs a request's write into a chat's folder (Files' and Changes' writes, `server/routes.ts`): refused
   * `unavailable`, "Worktree cleanup is in progress. Retry when it finishes.", while its worktree is being removed or
   * restored; else held until it ends, and a removal begun meanwhile waits for it. With no chat it only runs.
   */
  writeIn<T>(chatId: string | null, write: () => Promise<T> | T): Promise<T>;
  /** Searches message text across chat logs; newest first, at most `limit` (default 50). */
  search(query: string, options?: { projectId?: string; limit?: number }): Promise<SearchHit[]>;

  /** The location needed by Files and Git, without opening the chat or reading its transcript. */
  chatFolder(chatId: string): Pick<ChatState, 'id' | 'project' | 'cwd' | 'worktree'>;
  chat(chatId: string, window?: boolean): Promise<ChatState>;
  /**
   * Records in `seq` order, at most `limit` (default 200): with no bound the newest; with `after` the oldest that
   * follow it; with `before` the newest that precede it. `more` says whether records remain in that direction.
   * `window` budgets a page by serialized bytes as well, admitting a single oversized line. `messageId` or `turnId`
   * ends a window at that record. `prompts` or `briefs` pages forward over that turn's matching records only.
   */
  records(chatId: string, range?: RecordRange): Promise<RecordPage>;
  /** A step's whole output, by its record's `seq` (`outputLength`). */
  stepOutput(chatId: string, seq: number): Promise<{ output: string | null }>;

  /**
   * Starts a turn. While a turn runs, a message with text is given to the running agent instead (`steered`), and waits in
   * `ChatSummary.queued` until the agent takes it, when its record is written with the id `message`. Refused
   * `unavailable` for a chat whose worktree is missing, or while it is being removed.
   */
  send(chatId: string, input: SendInput): Promise<{ turn: string; duplicate: boolean; steered: boolean; message?: string }>;
  /** Stop: the CLI's own interrupt, never a kill; its process stays (`LiveTurn.stopping`). */
  stop(chatId: string): void;
  /** Force restart: ends the chat's agent now, by force where it does not; the next message starts it again on the same session. */
  restartSession(chatId: string): Promise<void>;
  /**
   * Cancel a send still marked "Sending…", by its request id. `withdrawn`: it had not reached the agent, and
   * never will (its send answers `cancelled`); `stopped`: it had started a turn or joined the running one, which is
   * stopped as Stop stops it, by the CLI's own interrupt; `ended`: it had started a turn that has already ended.
   */
  cancelSend(chatId: string, requestId: string): Promise<{ outcome: 'withdrawn' | 'given' | 'ended' }>;
  /**
   * Take back: each message still waiting in a Claude turn, dropped from Claude Code's queue by its id; answers
   * those Claude Code dropped, in the order sent, which leave `queued` and are never written. Refused `unavailable` in a
   * chat that is not Claude's.
   */
  takeBack(chatId: string): Promise<{ taken: { id: string; text: string }[] }>;
  /**
   * Send now, a waiting message of a Claude or Codex turn (`id`, of `ChatSummary.queued`), by the CLI's own Send now, the
   * message running next in the same turn. Claude: Claude Code's `send_now`, which cuts the running tool or request; answers
   * `stopped`, `delivering`, or `nothing_waiting` for one not waiting. Codex: its screen's Esc while messages wait, the turn
   * interrupted and every waiting message sent again as one; answers `stopped` or `nothing_waiting`. Refused `idle` with no
   * turn running, `running` while it stops, `unavailable` in a turn of another agent.
   */
  sendNow(chatId: string, id: string): Promise<{ outcome: 'stopped' | 'delivering' | 'nothing_waiting' }>;
  /** Continue anyway: the turn held by a setup script that did not end with 0 starts its agent. */
  continueSetup(chatId: string): void;
  /**
   * What the `/` menu lists for `agent` in the chat (the composer's selected agent, or if omitted the
   * chat's selected agent, else what a new chat of its project starts with): Claude's and an ACP agent's, the last list
   * its process reported in this chat in this run; Codex's, "/compact" once the chat has a thread, `disabled` while a
   * Codex turn runs, and the enabled skills of the chat's folder, which Codex lists
   * (`src/providers.ts`); never `model`, `config` or `autocompact`. On the turn that hands the chat to another agent each
   * is `disabled`, with the note.
   */
  commands(chatId: string, agent?: Agent): Promise<CommandsAnswer>;
  /**
   * What the `/` menu lists for `agent` in a chat of the project not yet made: for Codex, the skills Codex lists
   * as enabled for the project's primary folder, where such a chat begins, and no "/compact"; for Claude and an ACP agent,
   * none, with the note "{agent}'s commands show once it is running in this chat.". Refused `unavailable` for another
   * machine's project, whose engine answers it.
   */
  projectCommands(projectId: string, agent: Agent): Promise<CommandsAnswer>;
  answer(chatId: string, requestId: string, answer: Answer): void;
  /**
   * Keeps an image under the data folder and returns its file name, for `SendInput.images`: a pasted one by
   * its bytes (`data`, base64), or one the user chose with + or dropped by its absolute `path`, which the engine reads
   * itself, copying it as it is. A protected path or a file that is not an image is refused.
   */
  saveImage(chatId: string, image: { name: string; type: string; data: string } | { path: string }): Promise<string>;
  /** The image's bytes, for the page to show it. */
  image(chatId: string, file: string): { type: string; data: Buffer };
  /** Stops one piece of background work. */
  stopTask(chatId: string, taskId: string): Promise<void>;
  /** Codex: ends the commands of the chat's thread, or with `sub` those of that sub-agent's; with `agents`, interrupts
   *  every sub-agent (its app's "Stop all subagents"). Claude, with `agents`: stops each running sub-agent. `agent`: the
   *  CLI whose process is asked, where the chat has more than one. */
  stopAllTasks(chatId: string, options?: { sub?: string; agents?: boolean; agent?: Agent }): Promise<void>;
  /** The latest output of a command or a monitor. */
  taskOutput(chatId: string, taskId: string): Promise<{ text: string }>;
  /** A sub-agent's conversation, as its CLI keeps it (`SubagentRecord`); `session`, the chat id of the session of its own it continues in, null where none. */
  subagent(chatId: string, subId: string): Promise<{ records: SubagentRecord[]; session: string | null }>;
  /** The standalone session a Claude Code sub-agent continues in, created on the user's first message to it. */
  subagentSession(chatId: string, subId: string): Promise<ChatSummary>;
  /** Saves the selection without sending. Throws `running` when it would change the agent of a running turn. */
  select(chatId: string, selection: Partial<Selection>): Promise<ChatState>;
  /** What a send to this agent would use now. */
  previewBrief(chatId: string, agent?: Agent): Promise<BriefPreview>;

  settings(): SettingsAnswer;
  /**
   * Each field given replaces its own; synced fields then go to every connected machine (`remotes.settings`). A change of
   * `autoDeleteWorktrees` or `worktreesToKeep` triggers background pruning. `worktreeRoot` is refused where it is not
   * absolute, where it points to a protected path, or where the engine cannot make a folder. Claude in Chrome waits, without holding the
   * engine, for Claude Code's own lock on its global config (`settings-service.ts`, `claudeLock`).
   */
  setSettings(patch: SettingsPatch): Promise<SettingsAnswer>;
  /** Claude, Codex, built-in ACP agents (including those not found on PATH), and user-added custom agents. */
  agents(): AgentInfo[];
  /**
   * An ACP agent's settings list on this machine (`GET /api/providers/:agent/models`, `src/acp-settings.ts`): its models,
   * each with its own effort values; `effort`, the selector an effort pick goes under in `Selection.options`; `selectors`,
   * its mode and other choices; `pending` while a slow list is still read (`wait` waits for it); `error`, what failed.
   */
  acpModels(agent: Agent, options?: { refresh?: boolean; wait?: boolean; workspace?: string; force?: boolean }): Promise<Record<string, unknown>>;
  /**
   * Refresh (`POST /api/agents/refresh`, `{ agent? }`): reads an agent's lists anew, or every installed agent's: its models
   * and providers and its plan usage where it reports one. Each agent read is told as `agent-lists` (and `usage` with a
   * reading), so that every open view reads it again; answers with the agents read.
   */
  refreshAgents(agent?: Agent, options?: { auth?: boolean }): Promise<{ refreshed: Agent[] }>;
  /** The engine's shells. */
  terminals: Terminals;
  /** The engine's remote machines. */
  remotes: Remotes;
  /** Speech-to-text, local GGUF models, cloud STT, and opt-in AI dictation cleanup. */
  readonly speech: import('./speech/types.ts').SpeechEngine;
  /** Adds a connection, persisted in `settings.json` with an engine-generated id (or reusing `id` on undo), then connects. Refused: "Hostname is required", "That is not a host.", "{host} is already a connection." */
  addConnection(input: { host: string; name?: string; id?: string; on?: boolean } & Pick<Connection, 'port' | 'identityFile'>): ConnectionStatus;
  /** Renames (empty restores the host), edits, or toggles a connection; turning off while a chat runs there is refused with `running` unless `stop` is set. */
  updateConnection(id: string, patch: { name?: string; on?: boolean; stop?: boolean; host?: string; port?: number | null; identityFile?: string | null }): Promise<ConnectionStatus>;
  /** Ends the remote engine and control master and removes its projects from the list; `running` while a chat runs there unless `stop` is set. */
  removeConnection(id: string, options?: { stop?: boolean }): Promise<void>;
  /**
   * What Quit asks about: how many chats run a turn, how many others have work their agent left running,
   * and how many shells run a command.
   */
  running(): { chats: number; background: number; terminals: number; resumable?: number };

  // ---- Follow-ups, editing, handoff, reviews, trust, memories, and git ----------------------------------------------
  /** Queues a follow-up at the end (or `before`); where no turn runs and the queue is not paused, its turn starts now. */
  addFollowUp(chatId: string, input: FollowUpInput): Promise<FollowUp & { given?: { turn: string; message: string } }>;
  /** Replaces a follow-up's text and images; a failed one is queued again. */
  updateFollowUp(chatId: string, id: string, input: FollowUpInput): Promise<FollowUp>;
  /** Removes a follow-up from the queue. */
  deleteFollowUp(chatId: string, id: string): void;
  /** Steers into the running turn (where its agent accepts messages) or retries immediately; answers as `send`. */
  sendFollowUp(chatId: string, id: string): Promise<{ turn: string; duplicate: boolean; steered: boolean; message?: string }>;
  /**
   * Send now on a follow-up (Zed's queue): while a turn runs, it is stopped as Stop stops it, pausing no queue, and the
   * follow-up goes first, as the next turn, once it has ended (`{ next: true }`); with none running, as `sendFollowUp`.
   */
  sendFollowUpNow(chatId: string, id: string): Promise<{ turn: string; duplicate: boolean; steered: boolean; message?: string } | { next: true }>;
  /** Resumes a paused follow-up queue, starting its first follow-up now when no turn runs. */
  resumeFollowUps(chatId: string): Promise<void>;
  /** Writes `rewind` for `input.turn` (the chat's last user turn, while idle), then sends the edit as `send`. */
  editLast(chatId: string, input: EditInput): Promise<{ turn: string; duplicate: boolean; steered: boolean; message?: string }>;
  /** Hands the chat and its code to another checkout, stopping any running turn first; also handles remote chats. */
  handoff(chatId: string, input: HandoffInput): Promise<ChatSummary>;
  /** Starts Codex's `review/start` as a turn of this chat (`inline`) or of a new chat in the project's folder (`detached`). */
  review(chatId: string, input: ReviewInput): Promise<{ chat: string; turn: string }>;
  /** Reads the chat's folder trust via Codex's `config/read`. */
  folderTrust(chatId: string): Promise<FolderTrust>;
  /** Marks the chat's folder trusted via Codex's `config/batchWrite` (`projects."<key>".trust_level` = `trusted`); returns updated trust. */
  trustFolder(chatId: string): Promise<FolderTrust>;
  /** Codex's `/memories` for the chat's folder, read by Codex's own requests in the engine's reading child, as trust is. */
  codexMemories(chatId: string): Promise<CodexMemories>;
  /** A choice of Codex's `/memories`, made by the requests its screen makes; answers the memories after. */
  setCodexMemories(chatId: string, input: CodexMemoriesInput): Promise<CodexMemories>;
  /** Lists subdirectories of a folder on this machine (`~` for home), used by the remote folder picker. */
  listFolders(path: string): Promise<FolderListing>;
  /** Lists Codex's installed plugins for the chat's folder via `plugin/installed` in the reader child. */
  plugins(chatId: string): Promise<Plugin[]>;
  /** Returns one source's whole unified diff in the folder. */
  gitPatch(folder: WorkFolder, query: { source: GitPatchSource; ref?: string }): Promise<GitPatch>;
  /** Returns a changed file's old and new contents in full. */
  gitContents(folder: WorkFolder, query: { path: string; oldPath?: string; source: GitPatchSource; ref?: string }): Promise<GitContents>;
  /** Stages, unstages, or reverts a single hunk using `git apply`. */
  gitHunk(folder: WorkFolder, input: HunkInput): Promise<void>;
  /** Lists repositories accessible to the user's `gh` account for Clone Repository. */
  listGithubRepos(limit?: number): Promise<GithubRepository[]>;
  /** Clones a GitHub repository or Git URL into `destination` and adds it as a project. */
  cloneProject(input: CloneRepoInput): Promise<Project>;
  /** Lists open pull requests for a project via the user's `gh` CLI. */
  listProjectPrs(projectId: string, query?: string): Promise<PullRequestSummary[]>;
  /** Checks out a pull request into a dedicated worktree and opens a chat in it. */
  createPrChat(projectId: string, prRef: string, options?: { setup?: string; noSetup?: boolean }): Promise<ChatSummary>;

  /** Reachable chats on this engine alone, without querying remote machines (`GET /api/mailbox/chats`). */
  localMailboxChats(): MailboxChatInfo[];
  /** Messages of a reachable chat on this engine alone (`GET /api/mailbox/messages`). */
  localMailboxMessages(chatId: string): Promise<{ title: string; messages: MailboxMessageInfo[] }>;
  /** Queues an incoming chat-to-chat message on this engine, enforcing queue bounds, access gating, and hop tracking (`POST /api/mailbox/deliver`). */
  mailboxDeliverIncoming(sender: MailboxSenderMeta, targetId: string, text: string, hop: number): Promise<MailboxDeliverResult>;
  /** Connects a `--remote` engine's reverse mailbox RPC channel back to the primary Mac engine (`server/stdio.ts`). */
  setRemoteMailboxBridge(bridge: RemoteMailboxBridge | null): void;

  /** Remote Access session info for the current client (local Mac or paired device). */
  remoteAccessSession(deviceId?: string | null): RemoteAccessSession;
  /** Full Remote Access status for Settings › Remote Access (Mac host only). */
  remoteAccessStatus(): Promise<RemoteAccessStatus>;
  /** Updates Remote Access settings and reconciles the HTTP listener / Tailscale serve. */
  updateRemoteAccessSettings(patch: Partial<RemoteAccessSettings>): Promise<RemoteAccessStatus>;
  /** Enables or disables `tailscale serve --https=443` proxying to the Remote Access listener. */
  setRemoteAccessTailscale(on: boolean): Promise<RemoteAccessStatus>;
  /** Generates a single-use 10-minute pairing QR URL and manual code. */
  createRemoteAccessPairing(baseUrl?: string): Promise<{ pairing: RemoteAccessPairing; status: RemoteAccessStatus }>;
  /** Cancels any active pairing ticket or pending pairing confirmation. */
  cancelRemoteAccessPairing(): Promise<RemoteAccessStatus>;
  /** Approves a pending 6-digit SAS pairing confirmation on the Mac and mints the device token. */
  approveRemoteAccessPairing(claimId: string): Promise<RemoteAccessStatus>;
  /** Denies a pending 6-digit SAS pairing confirmation on the Mac. */
  denyRemoteAccessPairing(claimId: string): Promise<RemoteAccessStatus>;
  /** Revokes a single paired device, its push subscriptions, and its SSE streams. */
  revokeRemoteAccessDevice(id: string): Promise<RemoteAccessStatus>;
  /** Revokes all paired devices, push subscriptions, and SSE streams. */
  revokeAllRemoteAccessDevices(): Promise<RemoteAccessStatus>;
  /** Registers a Web Push subscription for the calling device. */
  pushSubscribe(input: { endpoint: string; keys: { p256dh: string; auth: string } }, deviceId?: string | null): { ok: true; subscribed: boolean };
  /** Removes a Web Push subscription (or all for the calling device when `endpoint` is omitted). */
  pushUnsubscribe(endpoint?: string | null, deviceId?: string | null): { ok: true; subscribed: boolean };
  /** Sends a test content-free Web Push notification to all subscribed devices. */
  pushTest(): Promise<PushTestResult>;
  /** Current cross-device unread chat IDs. */
  unreadIds(): string[];
  /** Marks a chat as read across devices. */
  markUnreadRead(chatId: string): string[];
  /** Explicitly marks a chat unread or read across devices. */
  setUnread(chatId: string, unread: boolean): string[];
  /** Clears all unread chats across devices. */
  clearUnread(): string[];
  /** Updates a client's active visible chat presence for cross-device unread and push suppression. */
  setPresence(clientId: string, chatId: string | null, visible: boolean, chatIds?: string[], deviceId?: string): void;

  on(listener: (event: EngineEvent) => void): () => void;
  /** Stops every running turn and waits for their processes to end. */
  close(): Promise<void>;
}

/**
 * `src/index.ts` exports `openEngine: OpenEngine`, `PolyError`, the types of this file, `listModels` and `providerUsage`
 * of `src/providers.ts`, and the helpers of `src/git.ts`. The server reads `POLY_DATA` and `POLY_PORT`; the engine reads
 * `POLY_CLAUDE_BIN` and `POLY_CODEX_BIN` itself. `remote`: this engine runs on another machine for that
 * connection, as `server/stdio.ts --remote <connection id>`: a project's id is the first 16 hex of the SHA-256 of the
 * connection's id, a NUL and the folder's path, and the engine connects to no machine.
 */
export interface GithubRepository {
  nameWithOwner: string;
  name: string;
  description: string;
  isPrivate: boolean;
  isArchived: boolean;
  url: string;
  pushedAt: string | null;
}

export interface CloneRepoInput {
  source: 'github' | 'url';
  repository?: string;
  url?: string;
  destination: string;
  branch?: string;
}

export interface PullRequestSummary {
  number: number;
  title: string;
  url: string;
  headRefName: string;
  baseRefName: string;
  author: string;
  draft: boolean;
  updatedAt: string;
}

export interface UpdateFromBaseResult {
  status: 'up-to-date' | 'merged' | 'conflicts';
  base: string;
  conflicts: number;
  message: string;
}

/** Settings for Poly's opt-in Mobile Remote Access listener, stored in `<dataDir>/remote-access.json` (mode 0600). */
export interface RemoteAccessSettings {
  enabled: boolean;
  port: number;
  tailscale: boolean;
  tunnelHost: string;
  pushEnabled: boolean;
  keepAwake: boolean;
}

export interface RemoteAccessTailscaleStatus {
  installed: boolean;
  running: boolean;
  dnsName: string | null;
  serving: boolean;
  serveTarget: string | null;
  error: string | null;
}

export interface RemoteAccessDevice {
  id: string;
  name: string;
  createdAt: string;
  lastSeenAt: string;
  userAgent: string;
  pushSubscribed: boolean;
}

export interface RemoteAccessPairing {
  url: string;
  code: string;
  expiresAt: string;
  baseUrl: string;
}

export interface RemoteAccessPendingApproval {
  claimId: string;
  verifyCode: string;
  deviceName: string;
  createdAt: string;
  expiresAt: string;
}

export interface RemoteAccessUrls {
  loopback: string | null;
  tailscale: string | null;
  tunnel: string | null;
  recommended: string | null;
}

export interface RemoteAccessStatus {
  settings: RemoteAccessSettings;
  running: boolean;
  bindHost: string | null;
  port: number | null;
  error: string | null;
  urls: RemoteAccessUrls;
  tailscale: RemoteAccessTailscaleStatus;
  devices: RemoteAccessDevice[];
  activePairing: RemoteAccessPairing | null;
  pendingApproval: RemoteAccessPendingApproval | null;
  push: {
    enabled: boolean;
    publicKey: string | null;
    subscriptionCount: number;
  };
}

export interface RemoteAccessSession {
  remote: boolean;
  deviceId: string | null;
  deviceName: string | null;
  hostName: string;
  waitingCount: number;
  pushEnabled: boolean;
  vapidPublicKey: string | null;
  subscribed: boolean;
}

export interface PushTestResult {
  sent: number;
  failed: number;
  results: { deviceId: string; status: number; ok: boolean; error?: string }[];
}

export type OpenEngine = (options: { dataDir: string; remote?: string; holder?: { socket: string; version: string } }) => Engine;
