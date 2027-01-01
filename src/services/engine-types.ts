// Shared internal types and pure constants/helpers used across Poly's backend services.
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  AGENTS, PolyError, type Agent, type AgentCommand, type AgentSelector, type CompareMeta, type DurableApproval, type FollowUp, type HistoryAgent,
  type LogRecord, type ProjectAction, type ProjectAppearance, type Selection, type Settings, type Worktree,
} from '../contract.ts';
import { imageSignature } from '../final-files/images.ts';
import type { TurnKey } from '../final-machines/keys.ts';
import type { turnTrees } from '../git.ts';
import { shellWord } from '../remote.ts';
import type { ScheduledTask } from '../schedules.ts';
import type { OpenSub, SubStep, Turn } from '../turn.ts';
import type { McpStatus, Question, TaskInfo, WorkerConfig } from '../worker-types.ts';

export type { HistoryAgent };

export const TAG_COLORS = ['grey', 'blue', 'amber', 'green', 'red', 'purple', 'teal', 'pink'];
export const SELECTION_FIELDS = ['agent', 'model', 'effort', 'access', 'approval', 'speed', 'plan'] as const;
export const NEWBORN_MS = 60 * 60_000;
export const KEPT_OUTPUT = 16_000;

export const DEFAULT_SETTINGS: Settings = {
  order: ['claude', 'codex'], atLimit: 'ask', keepAwake: false, agents: [],
  start: { agent: 'claude', model: null, effort: null }, programs: {}, hidden: [], hiddenModels: {}, tags: [], connections: [],
  autoDeleteWorktrees: true, worktreesToKeep: 15, largeFileMb: 100, agentDefaults: {}, worktreeRoot: '',
  upstreamRefresh: false, forcePush: false, deleteAgentHistory: false, resumeOnRestart: true, continueEnabled: true, chatMessageLimit: 0,
};

export const IMAGE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
export const IMAGE_NAME = /^[0-9a-f-]{36}\.(png|jpg|gif|webp)$/;
export const IMAGE_BYTES = 64 * 1024 * 1024;
export const TOO_LARGE = 'An image Poly carries or shows is at most 64 MB.';

export function imageExtension(bytes: Buffer): string | undefined {
  const kind = imageSignature(bytes);
  if (kind?.extension === 'png' && bytes.length <= 8 || kind?.extension === 'jpg' && bytes.length <= 3) return undefined;
  return kind && IMAGE_TYPES[kind.extension] ? kind.extension : undefined;
}

export type Of<T extends LogRecord['type']> = Extract<LogRecord, { type: T }>;
export type SendAnswer = { turn: string; duplicate: boolean; steered: boolean; message?: string };
export type EngineSettings = Settings & { claudeChrome?: boolean };
/** `ranOn`: the provider the turn runs on (`log-derive.ts` `providerOf`), kept by the process it starts for a turn its
 *  agent starts by itself (`Proc.ranOn`). `deferred`, the engine's alone, never sent to a worker: a turn begun while a
 *  process started for Remote Control holds the chat's note (`Proc.note`), whose note, notices and `brief` record wait for
 *  `give`, which knows whether that process takes the turn, holding the note already (`begin`). */
/** `sideTo`: the parent's last record a side chat's first turn takes, by its fork and its note together (`engine.ts` `markFork`). */
export type EngineWorkerConfig = WorkerConfig & { claudeChrome?: boolean; ranOn?: string | null; deferred?: DeferredNote; sideTo?: number };
/**
 * The note a turn would carry in a process of its own (`brief`, '' for none) and its notices; and what it is given in the
 * process that holds the chat's note (`taken`): its prompt and, apart, its note, where its session lacks anything since
 * that note (`since`, '' for nothing), or null where that process cannot take it (`engine.ts` `lackedSince`). `pins`: the
 * ids of the pins `brief` carries, for its record (absent where it carries none).
 */
export type DeferredNote = { brief: string; notices: string[]; taken: { prompt: string; note?: string; since: string } | null; pins?: string[] };
/**
 * The switch's note given to a process started for Remote Control as it started (`startBare`), until a turn of that process
 * records it: with the last record of the chat's log it was written from (`upTo`), and the turns withdrawn, active pinned
 * excerpt ids, and the person's edit of the next note then, by which what its session lacks later is read (`engine.ts` `lackedSince`).
 * `sent`: the ids of the pins its text carries, for its record (none for an edited note).
 */
export type HeldNote = {
  text: string; session: 'new' | 'resume'; why: string; brief: 'full' | 'delta'; upTo: number; withdrawn: string[]; edit: string | null; pins: string[];
  sent: string[];
};

export type Meta = {
  projectId?: string | null;
  sideParent?: string;
  sideNumber?: number;
  sideSeq?: number;
  sideOwnHistory?: boolean;
  /** Attached under a chat of another project: the project it is from (null for General), whose folders stay its agent's (`otherFolders`); null once back in it. */
  ownProject?: { id: string | null } | null;
  promotedFrom?: string;
  subagent?: { chat: string; id: string; type: string | null };
  factoryWorker?: boolean;
  factoryStoppedTurn?: string;
  durableApprovals?: DurableApproval[];
  title: { text: string; by: 'owner' | 'agent'; turn?: string } | null;
  /** The chat's name from its first message, kept once a withdrawal changed it (`src/engine.ts`, `named`). */
  first?: string | null;
  pinned: boolean;
  archived: boolean;
  tags: string[];
  followUps: FollowUp[];
  followUpsPaused: boolean;
  followUpsPausedReason?: 'interrupted' | 'restart';
  forkedFrom?: { chat: string; title: string; forked: boolean };
  resumeAt?: string | null;
  heldSchedules?: ScheduledTask[];
  remote?: { on: boolean; url: string | null; state: string | null } | null;
  /** The working tree the chat's CLI session moved to by itself (`contract.ts`, the meta record's `followed`); never Poly's to remove. */
  followed?: { folder: string } | null;
  compare?: CompareMeta | null;
};

export type StoredProject = {
  standalone?: boolean;
  appearance?: ProjectAppearance;
  updatedAt?: string;
  path: string;
  name: string;
  pinned?: boolean;
  order?: number;
  actions?: ProjectAction[];
  folders?: string[];
  primary?: string;
  former?: string[];
  connection?: string;
  setup?: string;
  source?: string;
};

export interface Run {
  id: string;
  agent: Agent;
  self: boolean;
  turn: Turn;
  proc: Proc | null;
  ending: boolean;
  finished: boolean;
  steers: Map<string, (ok: boolean, error?: string | null) => void>;
  /** `from`: another chat's message, which its queue holds (`followUp`) until it is taken. */
  queued: { id: string; requestId?: string; text: string; images?: string[]; imageNames?: string[]; shell?: true; from?: FollowUp['from']; followUp?: string }[];
  trees: ReturnType<typeof turnTrees>;
  /** The person cancelled the send that began it: once it has ended, it is withdrawn, as an edit withdraws one (`cancelSend`). */
  withdrawn?: true;
  /** Send now on a queued message: the turn was stopped for it, and it goes first, as the next turn (`sendFollowUpNow`). */
  sendNext?: string;
  /** The provider's key it runs on, by id, where Poly keeps that provider's keys: its process's (`Proc.key`). */
  key?: TurnKey;
  /** True while this turn is a user `!` shell command (no agent ran; never auto-resumed or offered Resume). */
  shell?: true;
  /** Stopped explicitly via `stopRun` (including during `keyRetry`'s cancel window), so `keyRefused` will not rotate or continue. */
  userStopped?: boolean;
  /** True when stopped solely by the spawning parent lead's `stop_chat` (cleared if the user also presses Stop). */
  stoppedByParent?: boolean;
  /** From Stop until the turn ends: marks the Stop unanswered once `STUCK_MS` pass, when Force restart is offered (`engine.ts` `cancel`). */
  stuck?: NodeJS.Timeout;
  /** Last CLI activity timestamp (ms), the timer that watches for silence, and whether it has lasted too long (`engine.ts` `watchSilence`). */
  lastActivityAt?: number;
  silent?: true;
  stallTimer?: NodeJS.Timeout;
  stallNotified?: boolean;
  /** Set when parent lead explicitly invokes `stop_chat` on its hung factory worker so an unresponsive process is retired after `STUCK_MS`. */
  forceStopOnStuck?: boolean;
}

export interface Setup {
  terminal: string | null;
  code: number | null;
  released: boolean;
  held: { run: Run; go: () => void; failed: boolean } | null;
}

export interface Proc {
  chat: string;
  agent: Agent;
  selection: Selection;
  folders: string[];
  provider: string;
  /** The provider its turns run on, as their records keep it (`EngineWorkerConfig.ranOn`); null for the CLI's own account. */
  ranOn: string | null;
  said?: boolean;
  bare?: boolean;
  /** Started for Remote Control (`startBare`): the session its start opened (`engine.ts` `startsOn`), which a turn that would start the same takes (`give`). */
  bareStart?: string;
  /** Started for Remote Control on a session that lacked the chat's note: the note it was given, until its first turn records it (`agentTurn`, `give`). */
  note?: HeldNote;
  child: ChildProcess;
  run: Run | null;
  /** The `turn-end`s heard of it (`worker-types.ts` `steer`). */
  ended: number;
  tasks: TaskInfo[];
  scheduled: number | null;
  selectors: AgentSelector[];
  mode: string | null;
  own: string | null;
  /** Claude's and Antigravity's: the mode its settings files named when it last took its own, and as last read for the menu; whether Claude was started with Bypass allowed; what Antigravity was started with (`launched`). */
  ownFrom?: string | null; ownNow?: string | null; bypass?: boolean; launched?: string;
  repick: boolean;
  closing: boolean;
  exiting: boolean;
  stderr: string;
  killTimer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
  done: Promise<void>;
  resolve(): void;
  /** Made at its start where its CLI has Message other chats on: the token its chat's requests carry (`spawn`, `mailbox-service.ts` `speaker`). */
  token?: string;
  /** The provider's key it started with, where Poly keeps that provider's keys (`final-machines/keys.ts` `forProcess`): its
   *  turns are tracked by it (`give`). Null where Poly keeps none for it, and for a process kept for its work after
   *  its provider's key rotated: the key it sends then is not known (Claude Code's) or not the one in use
   *  (Codex's). */
  key?: TurnKey | null;
  /** OpenCode's, Kilo's and Pi's: the keys Poly had given the agent as it started (`ProviderKeys.revision`); -1 once a
   *  change came while it held work, its turns then named by no key (`engine.ts` `give`). */
  keyRevision?: number;
  /** `provider` with Codex's table hashed without its key (`log-derive.ts` `providerKeys`): a change of that key alone, to
   *  another the provider keeps, without a Save in Codex's dialog (`codexSaved`), is a key rotation, which never ends work the
   *  process holds (`give`). */
  keyless: string;
  /**
   * The person took a choice for this session in it: a "for this session" grant on a card, or the session mode a plan
   * card set. Each CLI keeps it in this process alone, so a new process would not have it: its idle end waits (`idle`),
   * and any other end says it went (`give`).
   */
  granted?: true;
  /** Its agent was signed in to another account, or set up again, since it started: its first turn with no work of its own under way goes to a new process (`engine.ts` `renew`). */
  renew?: true;
  /** Claude's: the point it took its session back to (`WorkerConfig.rewind`, `keep`) with no turn since, and whether it could (`engine.ts` `takenBack`). */
  rewound?: { keep: string; done: Promise<boolean> };
}

export type OwnRecord = {
  messages: { role: 'user' | 'assistant'; text: string; images?: number; shell?: true }[];
  compactedAt: string | null;
  file?: string | null;
  stamp?: string | null;
};
export type OwnRead = OwnRecord | { unreadable: string };

export interface ChatEntry {
  id: string;
  file: string;
  project: string;
  worktree: Worktree | null;
  createdAt: string;
  updatedAt: string;
  lastSeq: number;
  size: number;
  metaAt: number | null;
  first: string | null;
  meta: Meta;
  lastTurn: string | null;
  end: { status: string; category: string | null } | null;
  /** The last turn in which the person denied what the agent asked. */
  denied?: string;
  planProgress?: import('../contract.ts').PlanProgress | null;
  agent: Agent | null;
  chain: Agent[];
  limited: boolean;
  switching?: boolean;
  /** A refused key's next key being put in place, before the turn goes on (`engine.ts` `keyRefused`): no limit is offered
   *  meanwhile; `stopped`, the user's Stop pressed meanwhile, which the Continue then does not begin. */
  keying?: { stopped: boolean };
  /** The keys the chain of turns has tried (`keyRefused`): the user's turn, its Continues and the takeovers after them,
   *  reset with each new chain (`track`). */
  tried?: Set<string>;
  /** Set while `keyRefused` begins its Continue, which carries on the chain of the turn before it (`track`). */
  carry?: boolean;
  ownRead?: { key: string; read: OwnRecord };
  run: Run | null;
  /** When the person last began a turn here, and when the last turn ended, in this run (`engine.ts` `workOf`). */
  askedAt?: string;
  restedAt?: number;
  /** By request id. `refused`: its CLI said it will not run it (`untaken`). */
  steers: Map<string, { turn: string; text: string; message: string; refused?: true }>;
  commands: Map<Agent, AgentCommand[]>;
  setup: Setup | null;
  handed: boolean;
  questions: Map<string, Question[]>;
  subs: Map<string, OpenSub>;
  subSteps: Map<string, SubStep>;
  ended: Set<string>;
  idle: { turn: Turn; proc: Proc } | null;
  outputs: Map<string, string>;
  mcp: Map<Agent, McpStatus[]>;
  liveTimer?: NodeJS.Timeout;
  /** The files its ended turns changed, still being listed (`engine.ts` `finish`). */
  listing?: Promise<void>;
}

export const invalid = (message: string) => new PolyError('invalid', message);

export const projectId = (folder: string, connection: string | null = null): string =>
  createHash('sha256').update(connection ? `${connection}\0${folder}` : folder).digest('hex').slice(0, 16);

export const storedId = (project: StoredProject, connection: string | null): string =>
  projectId(project.source && !connection ? `${project.path}\0${project.source}` : project.path, connection);

export const isDirectory = (folder: string): boolean => {
  try { return fs.statSync(folder).isDirectory(); } catch { return false; }
};

export const foldersOf = (project: StoredProject): string[] => (project.folders?.length ? project.folders : [project.path]);

export const primaryOf = (project: StoredProject): string => {
  const folders = foldersOf(project);
  return project.primary && folders.includes(project.primary) ? project.primary : folders[0];
};

export const nearness = (project: StoredProject, folder: string): number =>
  (primaryOf(project) === folder ? 0 : project.path === folder ? 1 : foldersOf(project).includes(folder) ? 2 : 3);

export const quoted = (word: string): string => shellWord(word, true);
export const isNative = (agent: Agent): boolean => (AGENTS as readonly string[]).includes(agent);
export const running = (task: TaskInfo): boolean => task.state === 'running' || task.state === 'waiting';
export const holdsWork = (proc: { tasks: TaskInfo[]; scheduled: number | null }): boolean =>
  proc.tasks.some(running) || proc.scheduled !== 0;
/**
 * A sub-agent at work after its turn (Claude's in the background, or Codex's), in its chat's folder now: with a turn,
 * what Keep awake and the Git guards count (`engine.ts` `atWork`), as they did while a Claude turn waited for its
 * background sub-agents. Not a background command, which never held a turn (a dev server would keep the Mac awake and
 * Git refused for as long as it runs), nor a scheduled wake-up; and not shown as the chat running.
 */
export const leftRunning = (proc: { tasks: TaskInfo[]; exiting: boolean }): boolean =>
  !proc.exiting && proc.tasks.some(task => task.kind === 'agent' && running(task));

export const sessionSide = (agent: Agent, id: string): string => `session:${agent}:${id}`;
export const ofSession = (entry: { meta: { sideParent?: string | null } }): boolean => Boolean(entry.meta.sideParent?.startsWith('session:'));
export const subagentSide = (chatId: string, subId: string): string => `session:subagent:${chatId}:${subId}`;
export const isTranscript = (session: string | null): boolean => session !== null && path.isAbsolute(session);
