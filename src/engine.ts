// Poly's engine coordinator (implements contract `Engine`). Each chat is its log; everything else is computed
// from it or live in memory. Core turn/worker coordination lives here; cohesive domains delegate to `src/services/*`.
import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { antigravitySubagentInfo, antigravitySubagentsFor, messageAntigravitySubagent, modeFor, onAcpFacts, readAcpSession, readAntigravitySubagent, type OfflineSubagentHandle } from './acp.ts';
import { makerPlan, modelLabel, modelProvider, otherProviders, planOf } from './acp-settings.ts';
import { resolveBinary } from './binaries.ts';
import { brief, continueText, drawnOrder, pinFits, PROMPT_LIMIT, readWorkspace, type Workspace } from './brief.ts';
import { onReading, prOf, readAfterTurn } from './checks.ts';
import { readClaudeSubagent } from './claude.ts';
import { approveCodexDenial, CODEX_COMPACT, codexHookInventory, nameThread, readCodexSubagent, storedGoal } from './codex.ts';
import { CompareService, normalizeCompareMeta } from './compare.ts';
import {
  GLOBAL_HARNESS_SETTINGS_KEYS, PolyError, SHARED_SETTINGS_KEYS, type Agent, type AgentCommand, type AgentInfo, type AgentSelector, type AgentState, type Answer,
  type ApprovalChoice, type BackgroundTask, type BranchChatInput, type BranchPoint, type BriefPin, type BriefPreview,
  type ChatCheckout, type ChatSession, type ChatSitrep, type ChatSources, type ChatState, type ChatSummary,
  type Checkpoint, type CloneRepoInput, type CommandsAnswer, type CompareCreateInput, type CompareCreateResult,
  type CompareGroupStatus, type CompareResolveInput, type CompareResolveResult, type CompareSendInput,
  type CompareSendResult, type ConnectionStatus,
  type ConversationNavigation, type CreateChatOptions,
  type CuaControlInput, type CuaFrame, type CuaLiveStatus, type EditInput, type EndedSubagent, type Engine, type ErrorCode,
  type CodexMemories, type CodexMemoriesInput, type EngineEvent, type FolderListing, type FolderTrust, type FollowUp, type FollowUpInput, type GitContents,
  type GitPatch, type GitPatchSource, type GithubRepository, type HandoffInput, type HistoryAgent, type HistoryList, type HistoryListParams, type HistorySession, type HookInventory,
  type HookTrust, type HostAgent, type HunkInput, type ImportSources, type KeyAction, type KeyGroupRows, type AgentKeysView, type LimitState, type LogRecord, type MailboxDeliverResult, type MailboxSenderMeta, type McpServer,
  type NativeConfigAction, type NativeConfigResult, type OpenEngine, type PendingRequest, type PlanUsage, type Plugin,
  type PrAction, type PrActionResult, type PrComment, type PrInput, type Project, type ProjectAppearance,
  type ProjectPorts, type ProjectTree, type PullRequestSummary, type PushTestResult, type RecordBody, type RecordPage, type RecordRange, type RelayReply,
  type RemoteAccessPairing, type RemoteAccessSession, type RemoteAccessSettings, type RemoteAccessStatus,
  type RemoteMailboxBridge, type RemoteMailboxRequest, type Remotes, type ReviewFinding, type ReviewInput, type ReviewWrite,
  type RewindAnswer, type RewindPreview, type SearchHit, type Selection, type SendInput, type Settings,
  type SettingsAnswer, type SettingsPatch, type SideChat, type SitrepStatus, type SourceFileActivity,
  type StartWithModel, type StorageReport, type SubagentRecord, type Terminals, type TurnCause, type Usage,
  type UsageReadings, type WorkFolder, type ContextReading, type Spend, type Worktree, type WorktreeStart, type WorktreeState, type ComposeGoal, type ComposeGoalInput,
} from './contract.ts';
import { CODEX_INIT_PROMPT } from './final-compose/init.ts';
import { acpMcpOn } from './final-machines/acp-mcp.ts';
import { chatsOn, chatsServer } from './final-machines/chats.ts';
import { MAILBOX_TEXT_LIMIT } from './final-machines/chats-mcp.ts';
import { cuaServer } from './final-machines/cua.ts';
import type { IntegrationInput } from './final-machines/integrations.ts';
import { KeysUnreadable, keyFault, type ProviderKeys, type TurnKey } from './final-machines/keys.ts';
import { acpStatus, isKeyAgent, providerTitle, type KeyAgent } from './final-machines/agent-keys.ts';
import { cloneRepository, endGit, gitIn, listGithubRepos, turnFiles, turnTrees } from './git.ts';
import { lockDataFolder } from './lock.ts';
import { appendLines, appendRecord, closeLog, expandLog, expandMentioned, flushAllLogs, parseLine, readLog, recordStamp, scanLog, typeOf } from './log.ts';
import { keepAwake, type AwakeGuard } from './platform/index.ts';
import { claudeCommandsIn, classifyError, codexCommands, harnessAcp, knownModels, ownPlanPicked } from './providers.ts';
import { checkAnswers, cleanQuestions } from './questions.ts';
import { Schedules, scheduledResult, type ScheduleInput } from './schedules.ts';
import { openTerminals } from './terminal.ts';
import { closeSubSteps, endSub, planProgressOf, POLY_STOPPED, Turn } from './turn.ts';
import { unknownUsage } from './usage.ts';
import type { ApprovalAnswer, ApprovalAsk, ChildMessage, ClaudeRewindFiles, ParentMessage, ProviderEvent, QuestionAsk, SendNowOutcome, WorkerConfig } from './worker-types.ts';
import { CLEANUP } from './worktree.ts';
import { codexHome, refusedPaths } from '../server/explorer.ts';
import { ChatIndex, logVersion, sideRecords } from './services/chat-index.ts';
import { ChatBranchService } from './services/chat-branch-service.ts';
import { CuaStreamService } from './services/cua-stream.ts';
import {
  IMAGE_BYTES, IMAGE_NAME, IMAGE_TYPES, SELECTION_FIELDS, TOO_LARGE, foldersOf, holdsWork, imageExtension, invalid, isDirectory,
  isNative, isTranscript, leftRunning, ofSession, primaryOf, running, subagentSide,
  type ChatEntry, type DeferredNote, type EngineWorkerConfig, type HeldNote, type Meta, type Of, type OwnRead, type OwnRecord, type Proc, type Run,
  type SendAnswer, type Setup,
} from './services/engine-types.ts';
import { FollowUpService } from './services/followup-service.ts';
import { GitReviewService } from './services/git-review-service.ts';
import { HistoryService } from './services/history-service.ts';
import {
  CHAIN_LIMIT, MailboxService, type MailboxChat, type MailboxMessage, type MailboxStartInput, type MailboxStartResult,
  type MailboxTurnOutcome, type MailboxWaitKind,
} from './services/mailbox-service.ts';
import {
  agentRecordFilter, asked, carriedRecord, checkSelection, chosen, claudeServerName, codexProviderGone, copyFollowUp, decide, derive, followUpsOf, givenMode,
  storedFollowUp, gone, hidden, inPlace, keptRecord, lastOf, providerKey, providerKeys, providerOf, sameSelection, scopeMatches, sessionFor, shellOf, shown,
  settledTurn, splitTurnPatch, stateOf, titleOf, withdrawnOf, type Choice, type Derived, type Reach, type TurnInfo,
} from './services/log-derive.ts';
import { codexModel, makerListFile, makerOptionOf, providerName } from './final-machines/provider-catalogue.ts';
import { claudeProvider } from './final-machines/permissions.ts';
import { carried, profileOf, settled } from './permission-modes.ts';
import { ProjectService } from './services/project-service.ts';
import { ReaderPool } from './services/reader-pool.ts';
import { RemoteAccessService } from './services/remote-access.ts';
import { RemoteService } from './services/remote-service.ts';
import { RewindService } from './services/rewind-service.ts';
import { SettingsService } from './services/settings-service.ts';
import { UnreadService, type SummarySnapshot } from './services/unread-service.ts';
import { WorktreeService } from './services/worktree-service.ts';

export { splitTurnPatch };

const WORKER = fileURLToPath(new URL('./provider-worker.ts', import.meta.url));
const LIVE_MS = 100;
/** A process told to end (`retire`) gets SIGTERM after this, and SIGKILL after as long again (`escalate`); Force quit, SIGKILL after it. */
const KILL_MS = 3000;
const LEFT_MS = 5000;
const IDLE_MS: Record<string, number> = { claude: 65 * 60_000, codex: 30 * 60_000 };
/**
 * How long after Stop a turn may go on before the chat says the agent is not responding and offers Force quit agent, the
 * person's own act (`cancel`, `forceQuit`). T3 Code's wait for each of its agents to confirm a Stop before it offers
 * "Force stop" (`ClaudeAdapterV2.ts` `CLAUDE_STOP_CONFIRM_TIMEOUT_MS`, `CodexAdapterV2.ts` `CODEX_STOP_CONFIRM_TIMEOUT_MS`,
 * `provider-acp` `ACP_STOP_CONFIRM_TIMEOUT_MS`: 10 s each). Stop itself never ends a process: neither CLI does at Esc.
 */
const STUCK_MS = 10_000;
/** How long a send waits on a read of the reading child (`ReaderPool.readWithin`): a large session's record takes seconds. */
const READ_MS = 30_000;
/**
 * How long Remote Control waits for the chat's Claude process to end or start (`remoteControl`), and a read of the live
 * adapter no turn waits for (`control`'s `PROBES`) for its answer. A request the person makes of the CLI waits as long as
 * the CLI takes, as its own client waits: neither Codex's TUI nor Claude Code's sets a limit (`tui/src/app_server_session.rs`).
 */
const CONTROL_MS = 15_000;
/** Bounded reads and refreshes. Hook approval writes wait for Codex, only the subsequent reload in other workers is bounded. */
const PROBES = new Set(['task-output', 'subagent', 'mcp-status', 'reload-hooks']);
const META_SPAN = 64 * 1024;
/**
 * How much heap the chat indexes kept beyond the six used last may hold together (`chatIndex`, `ChatIndex.weight`). An
 * index holds about 0.2 to 0.8 KB a record while its log takes 1 to 18 KB a record, and a whole read of a log holds the
 * engine's one thread 1.3 to 8 ms a MB: this keeps dozens of ordinary chats, or a 250 MB chat and its 880 MB side chat,
 * from being read again whole when a person switches among them.
 */
const INDEX_BUDGET = 64 * 1024 * 1024;
/**
 * At most this many messages from other chats wait in one chat (`mailboxDeliver`): each is kept in the chat's log until it
 * goes, written again with every change of its queue (`metaRecord`); the next is refused, its sender told to tell its person.
 */
const MAILBOX_WAITING = 10;
/**
 * And together at most this many bytes, as they stand in the queue the log keeps (`storedFollowUp`, serialized, JSON's
 * escapes counted): each change of the queue writes it whole again, and again for each 64 KB the chat writes (`append`).
 */
const MAILBOX_BYTES = 131_072;
/** Per-remote timeout when fanning out `list_chats` so a sluggish remote never stalls local chat listing. */
const REMOTE_MAILBOX_LIST_MS = 3_000;
/** Timeout for a cross-machine `read_chat` or `send_to_chat` request over SSH stdio. */
const REMOTE_MAILBOX_OP_MS = 12_000;
/** TTL for cached `isDirectory(cwd)` checks on the 120 ms `poly.chat(id)` streaming poll path. */
const DIR_CACHE_TTL_MS = 2_000;
/** Synthetic toolCallId prefixes that are never real persisted OpenCode/Kilo session ids. */
const SYNTHETIC_TOOL_CALL_ID = /^(?:call_|toolu_|tooluse_|tool_|fc_|tc_|function_call_|chatcmpl-)/i;
const isRealOcSubagentId = (id: string): boolean =>
  Boolean(id) && id.length <= 200 && !/\s/.test(id) && !SYNTHETIC_TOOL_CALL_ID.test(id);

interface ExtrasBase {
  agySessions: string[];
  subagents: Map<string, EndedSubagent>;
  files: ChatSources['files'];
  searches: string[];
  servers: Map<string, McpServer>;
  activity: SourceFileActivity[];
}

interface ChatDerivedCache {
  records: LogRecord[];
  seq: number;
  length: number;
  derived: Derived;
  ended: TurnInfo | undefined;
  reviewed: { turn: string; findings: ReviewFinding[] } | null;
  automaticReviews: NonNullable<ChatState['automaticReviews']>;
  extrasBase: ExtrasBase;
}

class PolyEngine implements Engine {
  readonly terminals: Terminals;
  readonly remotes: Remotes;
  private readonly root: string;
  private readonly chatsDir: string;
  private readonly trashDir: string;
  private readonly attachmentsDir: string;
  private readonly projectsFile: string;
  private readonly settingsFile: string;
  private readonly remote: string | null;
  private readonly readerPool = new ReaderPool();
  private readonly settingsService: SettingsService;
  private readonly projectService: ProjectService;
  private readonly remoteService: RemoteService;
  private readonly worktreeService: WorktreeService;
  private readonly historyService: HistoryService;
  private readonly gitReviewService: GitReviewService;
  private readonly rewindService: RewindService;
  private readonly branchService: ChatBranchService;
  private readonly compareService: CompareService;
  private readonly followUpService: FollowUpService;
  private readonly mailbox: MailboxService;
  /** Each queued message of another chat's place in its chain, by its id, until its turn begins (`mailboxDeliver`, `deliverOnce`). */
  private readonly mailboxHops = new Map<string, { chat: string; hop: number }>();
  /** Reverse mailbox RPC channel wired by `server/stdio.ts --remote` back to the primary Mac engine. */
  private remoteMailboxBridge: RemoteMailboxBridge | null = null;
  /** Mac-side cache of remote chat id → connection id learned from `/api/mailbox/chats`. */
  private readonly remoteChatOwners = new Map<string, string>();
  private readonly cuaStream: CuaStreamService;
  private readonly unreadService: UnreadService | null = null;
  private readonly remoteAccess: RemoteAccessService | null = null;
  private readonly lastSummaries = new Map<string, SummarySnapshot>();
  private readonly remoteWaiting = new Set<string>();
  private readonly offlineSubs = new Map<string, { chatId: string; subId: string; title: string; cwd: string; startedAt: string; handle: OfflineSubagentHandle }>();
  private readonly offlineSubLocks = new Map<string, Promise<void>>();
  private readonly entries = new Map<string, ChatEntry>();
  private readonly procs = new Set<Proc>();
  /** A chat whose Remote Control process is being started, while the note it is given is read (`remoteControl`). */
  private readonly bareStarts = new Map<string, Promise<void>>();
  /** The name each Claude session of a chat was last given this run, by `<chat>\n<session>` (`nameSessions`). */
  private readonly claudeNames = new Map<string, string>();
  private readonly listeners = new Set<(event: EngineEvent) => void>();
  private readonly pendingChats = new Set<ChatEntry>();
  private readonly pendingSummaries = new Set<ChatEntry>();
  private readonly controls = new Map<string, { proc: Proc; settle: (error: Error | null, value?: unknown) => void }>();
  private readonly storingImages = new Set<string>();
  private readonly readings = new Map<Agent, PlanUsage>();
  private readonly resumeTimers = new Map<string, NodeJS.Timeout>();
  private readonly sessionLists = new WeakMap<ChatEntry, { version: string; agent: Agent | null; sessions: Omit<ChatSession, 'kind'>[] }>();
  private readonly chatCache = new WeakMap<ChatEntry, ChatDerivedCache>();
  // A side chat's state over its note's conversation, by the facts it was derived from (`noteState`).
  private readonly noteStates = new WeakMap<ChatEntry, { key: unknown[]; derived: Derived }>();
  private readonly dirCache = new Map<string, { ok: boolean; at: number }>();
  private readonly bringing = new Map<string, Promise<void>>();
  private readonly unreadable: { file: string; error: string }[] = [];
  private scheduledTasks: Schedules | null = null;
  private lastDeleted: { id: string; sides: string[] } | null = null;
  private readonly pages = new Map<ChatEntry, ChatIndex>();
  /** Kept indexes only a parent's poll of its sides read (`sessionList`), never a use of their own (`chatIndex`). */
  private readonly polledOnly = new WeakSet<ChatEntry>();
  // Chats whose Trace View asked for its facts in this run: their index is rebuilt with them (`ChatIndex` `trace`).
  private readonly traced = new WeakSet<ChatEntry>();
  private awakeGuard: AwakeGuard | null = null;
  private pendingIndex = false;
  private scheduled = false;
  private closed = false;
  private readonly unlock: () => void;
  private readonly unhear: () => void;

  private get current(): Settings { return this.settingsService.current; }
  private get infos(): AgentInfo[] { return this.settingsService.infos; }
  get dataDir(): string { return this.root; }

  constructor(dataDir: string, remote: string | null, holder?: { socket: string; version: string }) {
    this.remote = remote;
    fs.mkdirSync(path.join(path.resolve(dataDir), 'chats'), { recursive: true, mode: 0o700 });
    const root = fs.realpathSync(path.resolve(dataDir));
    this.unlock = lockDataFolder(root, { remote, ...(holder ? { mode: 'holder', socket: holder.socket, version: holder.version } : {}) });
    this.root = root;
    this.chatsDir = path.join(root, 'chats');
    this.trashDir = path.join(root, 'trash');
    this.attachmentsDir = path.join(root, 'attachments');
    this.projectsFile = path.join(root, 'projects.json');
    this.settingsFile = path.join(root, 'settings.json');

    this.settingsService = new SettingsService(root, this.settingsFile);
    this.cuaStream = new CuaStreamService(event => this.emit(event), pids => this.chatOfProcesses(pids));
    this.projectService = new ProjectService({
      root,
      remote,
      projectsFile: this.projectsFile,
      settings: this.settingsService,
      entries: this.entries,
      procs: this.procs,
      getTerminals: () => this.terminals,
      entry: id => this.entry(id),
      title: entry => this.title(entry),
      summary: entry => this.summary(entry),
      tasks: entry => this.tasks(entry),
      chatWork: entry => this.chatWork(entry),
      stopRun: (entry, run) => this.stopRun(entry, run),
      retire: proc => this.retire(proc),
      append: (entry, body) => this.append(entry, body),
      newChat: (folder, worktree) => this.newChat(folder, worktree),
      setMeta: (entry, patch) => this.setMeta(entry, patch),
      writeIn: (chatId, write) => this.writeIn(chatId, write),
      index: () => this.index(),
    });
    this.worktreeService = new WorktreeService({
      root,
      remote,
      isClosed: () => this.closed,
      settings: this.settingsService,
      projects: this.projectService,
      entries: this.entries,
      procs: this.procs,
      getTerminals: () => this.terminals,
      getRemotes: () => this.remotes,
      entry: id => this.entry(id),
      cwd: entry => this.cwd(entry),
      title: entry => this.title(entry),
      holds: entry => this.holds(entry),
      load: entry => this.facts(entry),
      summary: entry => this.summary(entry),
      append: (entry, body) => this.append(entry, body),
      metaRecord: (entry, tags, queue) => this.metaRecord(entry, tags, queue),
      setMeta: (entry, patch) => this.setMeta(entry, patch),
      newChat: (folder, worktree, chat) => this.newChat(folder, worktree, chat),
      notice: (entry, text) => this.notice(entry, text),
      runSetup: (entry, script) => this.runSetup(entry, script),
      stopRun: (entry, run) => this.stopRun(entry, run),
      retire: proc => this.retire(proc),
      hasOfflineWork: chatId => this.hasOfflineWork(chatId),
      stopOfflineWork: chatId => this.stopOfflineWork(chatId),
      emit: event => this.emit(event),
      touched: entry => this.touched(entry),
      markSummaryPending: entry => { this.pendingSummaries.add(entry); this.schedule(); },
      savePrLink: (chatId, url) => this.gitReviewService.savePrLink(chatId, url),
      index: () => this.index(),
    });
    this.branchService = new ChatBranchService({
      reader: this.readerPool,
      settings: this.settingsService,
      entries: this.entries,
      procs: this.procs,
      entry: id => this.entry(id),
      unarchivedEntry: id => this.unarchivedEntry(id),
      cwd: entry => this.cwd(entry),
      title: entry => this.title(entry),
      summary: entry => this.summary(entry),
      load: entry => this.load(entry),
      facts: entry => this.facts(entry),
      selectedAgent: entry => this.sessionList(entry).agent,
      wholeRecords: entry => this.wholeRecords(entry),
      pick: (d, input) => this.pick(d, input),
      append: (entry, body) => this.append(entry, body),
      appendMany: (entry, bodies) => this.appendMany(entry, bodies),
      setMeta: (entry, patch) => this.setMeta(entry, patch),
      newChat: (folder, worktree, chat) => this.newChat(folder, worktree, chat),
      notice: (entry, text) => this.notice(entry, text),
      attachments: entry => this.attachments(entry),
      audio: (chatId, file) => this.audio(chatId, file),
      worktreeRoot: () => this.worktreeService.worktreeRoot(),
      runSetup: (entry, script) => this.runSetup(entry, script),
      stopRun: (entry, run) => this.stopRun(entry, run),
      retire: proc => this.retire(proc),
      touched: entry => this.touched(entry),
      index: () => this.index(),
      writeIn: (chatId, write) => this.writeIn(chatId, write),
      deleteChat: (chatId, options) => this.deleteChat(chatId, options),
      discardChat: id => this.discardChat(id),
    });
    this.compareService = new CompareService({
      entries: this.entries,
      settings: this.settingsService,
      agents: () => this.agents(),
      entry: id => this.entry(id),
      projectFolder: id => primaryOf(this.projectService.project(id)),
      projectOf: entry => this.projectService.projectOf(entry),
      cwd: entry => this.cwd(entry),
      title: entry => this.title(entry),
      summary: entry => this.summary(entry),
      load: entry => this.facts(entry),
      wholeRecords: entry => this.wholeRecords(entry),
      pick: (d, input) => this.pick(d, input),
      append: (entry, body) => this.append(entry, body),
      setMeta: (entry, patch) => this.setMeta(entry, patch),
      touched: entry => this.touched(entry),
      index: () => this.index(),
      chatWork: entry => this.chatWork(entry),
      isRunning: entry => entry.run !== null,
      isPaused: entry => entry.meta.followUpsPaused === true,
      isAtLimit: entry => !entry.run && Boolean(entry.limited) && !entry.keying,
      attachments: entry => this.attachments(entry),
      saveImage: async (chatId, image) => {
        if (typeof image.path === 'string' && image.path.trim()) {
          const file = await this.saveImage(chatId, { path: image.path });
          return { file, name: typeof image.name === 'string' && image.name.trim() ? image.name.trim() : path.basename(image.path) };
        }
        let type = typeof image.type === 'string' ? image.type.trim().toLowerCase() : '';
        let data = typeof image.data === 'string' ? image.data.trim() : '';
        if (data.startsWith('data:')) {
          const match = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(data);
          if (!match) throw invalid('Send a valid base64 image.');
          if (!type) type = match[1].trim().toLowerCase();
          data = match[2];
        }
        const name = typeof image.name === 'string' && image.name.trim() ? image.name.trim() : 'image';
        const file = await this.saveImage(chatId, { name, type, data });
        return { file, name };
      },
      audio: (chatId, file) => this.audio(chatId, file),
      branchPoints: chatId => this.branchPoints(chatId),
      branchDestination: (source, worktree) => this.branchService.branchDestination(source, worktree),
      writeIn: (chatId, write) => this.writeIn(chatId, write),
      createChat: (projectId, options) => this.createChat(projectId, options),
      forkChat: (chatId, input) => this.forkChat(chatId, input),
      select: (chatId, input) => this.select(chatId, input),
      send: (chatId, input) => this.send(chatId, input),
      sendWait: async (chatId, input) => {
        const entry = this.entries.get(chatId);
        if (entry) this.clearResume(entry);
        this.mailbox.heard(chatId);
        await this.cuaStream.clearKilledForUserTurn();
        return this.deliver(chatId, input, { wait: true });
      },
      addFollowUp: (chatId, input) => this.addFollowUp(chatId, input),
      updateChat: (chatId, patch, onWorktreeRefused) => this.updateChat(chatId, patch, onWorktreeRefused),
      discardChat: id => this.discardChat(id),
    });
    this.historyService = new HistoryService({
      reader: this.readerPool,
      entries: this.entries,
      procs: this.procs,
      holderFor: (folder, real) => this.projectService.holderFor(folder, real),
      holderResolver: () => this.projectService.holderResolver(),
      idOf: project => this.projectService.idOf(project),
      projectOf: entry => this.projectService.projectOf(entry),
      title: entry => this.title(entry),
      cwd: entry => this.cwd(entry),
      name: agent => this.settingsService.name(agent),
      summary: entry => this.summary(entry),
      listedEntry: entry => this.projectService.listedEntry(entry),
      unsent: entry => this.unsent(entry),
      addProject: folder => this.projectService.addProject(folder),
      newChat: (folder, worktree) => this.newChat(folder, worktree),
      setMeta: (entry, patch) => this.setMeta(entry, patch),
      append: (entry, body) => this.append(entry, body),
      writeImported: (entry, turn, agent, read) => this.branchService.writeImported(entry, turn, agent, read),
      discardChat: id => this.discardChat(id),
      retire: proc => this.retire(proc),
      holdingWords: (entry, agent) => this.holdingWords(entry, agent),
      load: entry => this.facts(entry),
      program: agent => this.settingsService.program(agent),
      agentLaunch: agent => {
        const info = this.infos.find(item => item.id === agent);
        return { known: Boolean(info), bin: info?.command ?? null, args: info ? [...info.args] : [] };
      },
      agentInfo: agent => (isNative(agent) ? null : this.settingsService.agents().find(item => item.id === agent) ?? null),
      root,
      installed: () => this.infos.filter(info => info.installed).map(info => info.id),
      projectFolders: () => [...this.projectService.holding],
    });
    this.gitReviewService = new GitReviewService({
      root,
      settings: this.settingsService,
      entry: id => this.entry(id),
      cwd: entry => this.cwd(entry),
      writeIn: (chatId, write) => this.writeIn(chatId, write),
      removeWorktree: (id, reason) => this.worktreeService.removeWorktree(id, reason),
      markSummaryPending: entry => { this.pendingSummaries.add(entry); this.schedule(); },
    });
    this.rewindService = new RewindService({
      entries: this.entries,
      entry: id => this.entry(id),
      unarchivedEntry: id => this.unarchivedEntry(id),
      cwd: entry => this.cwd(entry),
      load: entry => this.load(entry),
      append: (entry, body) => this.append(entry, body),
      touched: entry => this.touched(entry),
      writeIn: (chatId, write) => this.writeIn(chatId, write),
      root,
      claudeFiles: (entry, session, checkpoint, dryRun) => this.claudeFiles(entry, session, checkpoint, dryRun),
    });
    this.followUpService = new FollowUpService({
      isClosed: () => this.closed,
      entries: this.entries,
      entry: id => this.entry(id),
      holds: entry => this.holds(entry),
      load: entry => this.load(entry),
      resolve: (entry, input) => this.resolve(entry, input),
      setMeta: (entry, patch) => this.setMeta(entry, patch),
      imageFile: (entry, file) => this.imageFile(entry, file),
      deliver: (chatId, input, options) => this.deliver(chatId, input, options ?? {}),
      stop: chatId => this.stop(chatId),
    });
    this.mailbox = new MailboxService(root, {
      chats: () => this.mailboxChats(),
      messages: chatId => this.mailboxMessages(chatId),
      speaker: (chatId, token) => this.mailboxSpeaker(chatId, token),
      deliver: (sender, target, text, hop) => this.mailboxDeliver(sender, target, text, hop),
      move: (chatId, folder) => this.worktreeService.moveAsked(chatId, folder),
      start: (sender, input, hop, onCreated) => this.mailboxStart(sender, input, hop, onCreated),
      active: chatId => this.mailboxActive(chatId),
      canReach: chatId => { const entry = this.entries.get(chatId); return Boolean(entry && this.reachable(entry)); },
      title: chatId => this.mailboxTitle(chatId),
      agentName: chatId => { const entry = this.entries.get(chatId); return entry ? this.agentOf(entry) : 'Agent'; },
    });
    this.settingsService.bind({
      reader: this.readerPool,
      folderAt: given => this.projectService.folderAt(given),
      project: id => this.projectService.project(id),
      entries: this.entries,
      cwd: entry => this.cwd(entry),
      checkCheckout: (chatId, folder, restoring) => this.worktreeService.checkCheckout(chatId, folder, restoring),
      writeIn: (chatId, write) => this.writeIn(chatId, write),
      touched: entry => this.touched(entry),
      chatSessions: chatId => this.chatSessions(chatId),
      onAwake: () => this.awake(),
      onIndex: () => this.index(),
      onWorktreeSettingsChanged: () => this.worktreeService.count(),
      onLists: agent => this.emit({ type: 'agent-lists', agent, stamp: new Date().toISOString() }),
    });
    // What an ACP agent's `initialize` said of it, wherever Poly started it: a settings read here, History's reading child,
    // a chat's worker (`worker`, `facts`).
    this.unheard = onAcpFacts((agent, facts) => this.settingsService.sawFacts(agent, facts));
    this.readerPool.onFacts = (agent, facts) => this.settingsService.sawFacts(agent, facts);

    for (const name of fs.readdirSync(this.chatsDir)) {
      if (!name.endsWith('.jsonl')) continue;
      try { this.openConversationEntry(name); } catch (error) {
        this.entries.delete(name.slice(0, -6));
        this.unreadable.push({ file: path.join(this.chatsDir, name), error: (error as Error).message });
        console.error(`Poly could not read the chat log ${name}:`, (error as Error).message);
      }
    }
    queueMicrotask(() => { for (const entry of this.entries.values()) if (entry.meta.resumeAt) this.armResume(entry); });
    this.terminals = this.worktreeService.guardTerminals(openTerminals({
      dataDir: root, lastClosed: chat => this.lastTerminalClosed(chat),
      check: chat => { if (this.worktreeService.isRemoving(chat)) throw new PolyError('unavailable', CLEANUP); },
      exited: (id, chat, code) => this.setupEnded(id, chat, code),
    }));
    this.terminals.on(event => {
      if (event.type !== 'terminal-wait') this.emit(event);
      const entry = event.type === 'terminals' || event.type === 'terminal-wait' ? this.entries.get(event.chat) : undefined;
      if (entry) {
        this.pendingSummaries.add(entry);
        const parent = event.type === 'terminal-wait' && entry.meta.sideParent ? this.entries.get(entry.meta.sideParent) : undefined;
        if (parent) this.pendingSummaries.add(parent);
        this.schedule();
      }
    });
    this.worktreeService.finishRemovals();
    this.remoteService = new RemoteService({
      root,
      remote,
      settings: this.settingsService,
      emit: event => this.emit(event),
      onAwake: () => this.awake(),
      onIndex: () => this.index(),
    });
    this.remotes = this.remoteService.remotes;
    // Only now that `remotes` is held: the connections it lists tell of themselves at once, and Keep awake counts their turns.
    this.remoteService.start();
    if (this.remote === null) {
      this.remotes.setMailboxHandler((connectionId, request) => this.handleRemoteMailbox(connectionId, request));
      void this.syncRemoteSettings().then(warnings => {
        for (const warning of warnings) console.error(`Poly could not sync its global settings to ${warning}`);
      });
    }
    this.unhear = onReading(folder => {
      for (const entry of this.entries.values()) if (path.resolve(this.cwd(entry)) === folder) this.pendingSummaries.add(entry);
      this.schedule();
    });
    this.initSchedules();
    queueMicrotask(() => { this.scheduledTasks?.start(); });
    try { this.mailbox.start(); } catch (error) { console.error('Poly could not open its mailbox, so its chats cannot message each other:', (error as Error).message); }
    // Computer use left on: its helper again, as the engine starts (`CuaStreamService.follow`), read from the three CLIs'
    // MCP settings files alone (`cua.ts` `enabled`), so a launch with it off starts no Codex app-server and checks no Chrome.
    if (this.cuaStream.helper) {
      queueMicrotask(() => {
        const seq = this.cuaStream.reading();
        this.settingsService.integrations({ kind: 'cua', action: 'enabled' })
          .then(result => this.cuaStream.follow(result, null, seq))
          .catch(error => {
            console.error('Poly could not read whether computer use is on:', (error as Error).message);
          });
      });
    }
    if (this.remote === null) {
      for (const entry of this.entries.values()) {
        const waitingFor = entry.setup?.held?.failed ? 'setup' : entry.limited ? 'limit' : null;
        this.lastSummaries.set(entry.id, {
          status: 'idle',
          waitingFor,
          waitingRequestId: null,
          projectName: this.projectNameOf(entry),
        });
      }
      this.unreadService = new UnreadService(root, event => this.emit(event));
      this.remoteAccess = new RemoteAccessService({
        dataDir: root,
        engine: this,
        emit: event => this.emit(event),
        onAwake: () => this.awake(),
        onDisconnect: id => this.unreadService?.disconnectRemote(id),
        waitingCount: () => this.waitingCount(),
      });
      if (process.env.POLY_NO_REMOTE_ACCESS !== '1') {
        queueMicrotask(() => { this.remoteAccess?.startIfEnabled(); });
      }
    }
  }

  private reviewTarget(target: ReviewInput['target']): ReviewInput['target'] {
    if (target?.type === 'uncommittedChanges') return { type: target.type };
    if (target?.type === 'baseBranch' && typeof target.branch === 'string' && target.branch.trim() && target.branch.length <= 1000) return { type: target.type, branch: target.branch };
    if (target?.type === 'commit' && typeof target.sha === 'string' && /^[a-f0-9]{7,64}$/i.test(target.sha)) return { type: target.type, sha: target.sha, title: null };
    if (target?.type === 'custom' && typeof target.instructions === 'string' && target.instructions.trim()) return { type: target.type, instructions: target.instructions };
    throw invalid('Choose uncommitted changes, a base branch, a commit hash or custom review instructions.');
  }

  async initInstructions(chatId: string, selection: Partial<Selection>): Promise<unknown> {
    const entry = this.entry(chatId);
    const selected = this.resolve(entry, selection);
    if (selected.agent !== 'codex') throw invalid('Use the selected CLI’s own /init command.');
    if (fs.existsSync(path.join(this.cwd(entry), 'AGENTS.md'))) throw invalid('AGENTS.md already exists here. Skipping /init to avoid overwriting it.');
    return this.send(chatId, { ...selected, text: CODEX_INIT_PROMPT });
  }

  private projectOf(entry: ChatEntry): string {
    return this.projectService.projectOf(entry);
  }

  /**
   * Reads one log at start, from its two ends: from its start, its `chat` record and the first message the
   * user typed; from its end, back only as far as needed, its last record, its newest `meta` (kept within `META_SPAN` of
   * the end, `append`), its last turn and whether that turn ended, and the turns of that turn's chain of automatic
   * switches. A turn the engine never ended gets its end.
   */
  private open(name: string): void {
    const file = path.join(this.chatsDir, name);
    const head: { chat?: Of<'chat'>; text?: string } = {};
    scanLog(file, 'start', line => {
      if (!head.chat) {
        const record = parseLine(file, line);
        if (record.type !== 'chat' || `${record.id}.jsonl` !== name) throw new Error(`The chat log ${file} does not begin with its own chat record.`);
        head.chat = record;
        return true;
      }
      const type = typeOf(line);
      if (type === 'message') {
        const record = parseLine(file, line);
        if (record.type === 'message' && record.role === 'user') {
          head.text = record.from?.text ?? record.text;
          return false;
        }
      }
      // The first turn's message comes before that turn's end.
      return type !== 'turn-end';
    });
    // A crash during the first record leaves nothing to read.
    if (!head.chat) return;
    // `folder`: the chat's folder by its newest hand-off (a `checkout` record, or a meta naming it via `metaRecord`).
    const tail: { last?: LogRecord; active?: string; meta?: Of<'meta'>; metaAt?: number; end?: Of<'turn-end'>; turns: Of<'turn'>[]; folder?: { worktree: Worktree | null; project?: string }; plan?: Of<'step'> } = { turns: [] };
    let size = 0;
    let lastBytes = 0;
    // A Continue begun by a provider's next key (the turn just after its `continued` line, `keyRefused`) carries on the
    // chain of the turn before it, as `track` keeps it: `check`, the turn last read was a Continue whose record before it is
    // still to read; `carried`, it was such a Continue, so the turn before it is read too.
    let check = false;
    let carried = false;
    scanLog(file, 'end', (line, end) => {
      if (!tail.last) {
        tail.last = parseLine(file, line);
        size = end;
        lastBytes = line.length + 1;
      }
      const type = typeOf(line);
      if (type !== 'meta' && !tail.active) tail.active = (tail.last.type !== 'meta' ? tail.last : parseLine(file, line)).at;
      if (type === 'checkout') {
        const record = parseLine(file, line) as Of<'checkout'>;
        if (!tail.folder) tail.folder = { worktree: record.worktree ?? null, ...(record.moved && record.project ? { project: record.project } : {}) };
        else if (tail.folder.project === undefined && record.moved && record.project) tail.folder.project = record.project;
      }
      if (type === 'meta' && !tail.meta) {
        tail.meta = parseLine(file, line) as Of<'meta'>;
        tail.metaAt = end;
        if (!tail.folder && tail.meta.worktree !== undefined) {
          tail.folder = { worktree: tail.meta.worktree ?? null, ...(typeof tail.meta.folder === 'string' ? { project: tail.meta.folder } : {}) };
        }
      } else if (type === 'turn-end' && !tail.turns.length && !tail.end) {
        tail.end = parseLine(file, line) as Of<'turn-end'>;
      } else if (type === 'step' && !tail.turns.length && !tail.plan && line.includes('"plan"')) {
        const record = parseLine(file, line);
        if (record.type === 'step' && record.kind === 'plan' && !record.sub) tail.plan = record;
      } else if (type === 'turn' && (!tail.turns.length || tail.turns.at(-1)?.cause === 'limit' || carried)) {
        tail.turns.push(parseLine(file, line) as Of<'turn'>);
        carried = false;
        check = tail.turns.at(-1)?.cause === 'continue';
      } else if (check && type !== 'meta') {
        check = false;
        const record = type === 'message' ? parseLine(file, line) : null;
        carried = record?.type === 'message' && record.continued === true;
      }
      const turnsRead = tail.turns.length > 0 && tail.turns.at(-1)?.cause !== 'limit' && !check && !carried;
      const metaRead = Boolean(tail.meta) || size - end > META_SPAN + lastBytes;
      return !(turnsRead && metaRead && tail.active);
    });
    const last = tail.last ?? head.chat;
    const lastTurn = tail.turns[0];
    const ended = lastTurn && tail.end?.turn === lastTurn.turn ? tail.end : null;
    const planSteps = lastTurn && ended?.status !== 'completed' && tail.plan?.turn === lastTurn.turn
      ? (tail.plan.input as { steps?: Parameters<typeof planProgressOf>[0] } | null)?.steps
      : null;
    const planProgress = planProgressOf(planSteps);
    const meta = tail.meta;
    // A side chat's own first message (including one later promoted to a main chat) is the first after its first `selection`
    // record: before it stand its parent's messages, copied, or its parent's session, imported (`ChatBranchService`).
    if ((meta?.sideParent && !ofSession({ meta })) || meta?.promotedFrom) head.text = sideFirst(file);
    // The setup script as the newest meta names it, run in no tab now: a turn waits for it as before (`gated`), and
    // nothing runs it again. A meta that names none waits for nothing.
    const kept = meta?.setup;
    const setup: Setup | null = kept && typeof kept === 'object'
      ? { terminal: null, code: Number.isInteger(kept.code) ? kept.code : null, released: kept.released === true, held: null }
      : null;
    // The queue as the newest meta keeps it (each meta record is whole, `metaRecord`); a meta without it holds none.
    const followUps = followUpsOf(meta?.followUps);
    const followUpsPaused = meta?.followUpsPaused === true && followUps.some(each => !each.held);
    const followUpsPausedReason: 'interrupted' | 'restart' | undefined = followUpsPaused
      ? (meta?.followUpsPausedReason === 'restart' ? 'restart' : 'interrupted')
      : undefined;
    const entry: ChatEntry = {
      // Where its newest hand-off left it, else its first record's worktree.
      id: head.chat.id, file, project: tail.folder?.project ?? head.chat.project, worktree: tail.folder ? tail.folder.worktree : head.chat.worktree ?? null, createdAt: head.chat.at,
      updatedAt: tail.active ?? last.at, lastSeq: last.seq, size, metaAt: meta ? tail.metaAt ?? null : null,
      first: meta && meta.first !== undefined ? meta.first : head.text !== undefined ? titleOf(head.text) : null,
      meta: {
        ...(meta && meta.first !== undefined ? { first: meta.first } : {}),
        projectId: meta?.projectId,
        ...(meta?.sideParent ? { sideParent: meta.sideParent } : {}),
        ...(meta?.subagent ? { subagent: meta.subagent } : {}),
        ...(typeof meta?.sideNumber === 'number' ? { sideNumber: meta.sideNumber } : {}),
        ...(typeof meta?.sideSeq === 'number' ? { sideSeq: meta.sideSeq } : {}),
        ...(meta?.promotedFrom ? { promotedFrom: meta.promotedFrom } : {}),
        title: sidePlaceholder(meta) ? null : meta?.title ?? null, pinned: meta?.pinned === true, archived: meta?.archived === true,
        tags: Array.isArray(meta?.tags) ? meta.tags.filter(tag => typeof tag === 'string') : [],
        followUps, followUpsPaused, ...(followUpsPausedReason ? { followUpsPausedReason } : {}),
        ...(meta?.forkedFrom ? { forkedFrom: meta.forkedFrom } : {}), ...(typeof meta?.resumeAt === 'string' ? { resumeAt: meta.resumeAt } : {}),
        ...(Array.isArray(meta?.heldSchedules) && meta.heldSchedules.length ? { heldSchedules: meta.heldSchedules as import('./schedules.ts').ScheduledTask[] } : {}),
        // Null kept as null: a side chat whose agent named its own folder follows its main chat no more (`following`).
        ...(meta?.followed === null || (meta?.followed && typeof meta.followed.folder === 'string') ? { followed: meta.followed } : {}),
        ...(meta?.compare !== undefined ? { compare: normalizeCompareMeta(meta.compare) } : {}),
        // No process lives at start, so no Remote Control does either.
      },
      lastTurn: lastTurn?.turn ?? null, end: ended ? { status: ended.status, category: ended.error?.category ?? null } : null,
      planProgress,
      agent: lastTurn?.agent ?? null, chain: [...new Set([...tail.turns].reverse().map(turn => turn.agent))],
      // A review at its limit offers no takeover (`atLimit`).
      limited: ended?.status === 'failed' && ended.error?.category === 'limit' && lastTurn.cause !== 'review',
      records: null, run: null, steers: new Map(), questions: new Map(), subs: new Map(), subSteps: new Map(), ended: new Set(), idle: null, outputs: new Map(),
      mcp: new Map(), commands: new Map(), setup, handed: tail.folder !== undefined,
    };
    this.entries.set(entry.id, entry);
    if (lastTurn && !ended) {
      this.append(entry, {
        type: 'turn-end', turn: lastTurn.turn, status: 'interrupted', error: POLY_STOPPED,
        usage: null, totals: null, context: null, cache: null, effectiveModel: null, effectiveEffort: null,
      });
    }
    // A queue found running on startup (its first follow-up not failed) waited for a turn's end or a start that Poly's stopping
    // or a crash cut short: it waits for the user's Resume, marked as paused after restart (never "because you interrupted"),
    // as T3 holds a recovered queue (`ProviderRuntimeRecoveryService.ts`, `queueHeld`) and Codex holds a restored one (`tui/src/chatwidget/input_queue.rs`, `recovered_queue`).
    if (entry.meta.followUps.find(each => !each.held)?.state === 'queued' && !entry.meta.followUpsPaused) this.setMeta(entry, { followUpsPaused: true, followUpsPausedReason: 'restart' });
  }

  // ---- Events -------------------------------------------------------------------------------------------------------

  on(listener: (event: EngineEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(event: EngineEvent): void {
    for (const listener of [...this.listeners]) {
      try { listener(event); } catch (error) { console.error('A Poly listener failed:', error); }
    }
    if (event.type === 'summary' && this.remote === null) {
      this.observeSummaryEvent(event.summary);
    }
  }

  private observeSummaryEvent(next: ChatSummary): void {
    // The sidebar tracks side chats through their last subagent, excluding History session previews.
    if (next.sideParent?.startsWith('session:')) return;
    if (next.sideParent && next.subagents > 0 && next.status !== 'running') next = { ...next, status: 'running' };
    if (!this.entries.has(next.id)) {
      if (!next.archived && next.waitingFor !== null) this.remoteWaiting.add(next.id);
      else this.remoteWaiting.delete(next.id);
    }
    const prev = this.lastSummaries.get(next.id);
    this.lastSummaries.set(next.id, {
      status: next.status,
      waitingFor: next.waitingFor,
      waitingRequestId: next.waitingRequestId ?? null,
      projectName: next.projectName ?? null,
    });
    this.unreadService?.observeSummary(prev, next);
    this.remoteAccess?.notifySummary(
      prev,
      next,
      chatId => this.unreadService?.viewingDevices(chatId) ?? { local: false, devices: new Set<string>() },
    );
  }

  /** What changed goes out once per step: each chat's `chat`, its `summary` where its row changed, and `index`. */
  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      const chats = [...this.pendingChats].filter(entry => this.holds(entry));
      const summaries = [...this.pendingSummaries].filter(entry => this.holds(entry));
      this.pendingChats.clear();
      this.pendingSummaries.clear();
      const index = this.pendingIndex;
      this.pendingIndex = false;
      for (const entry of chats) this.emit({ type: 'chat', chat: entry.id, project: this.projectOf(entry) });
      for (const entry of summaries) this.emit({ type: 'summary', summary: this.summary(entry) });
      if (index) this.emit({ type: 'index' });
    });
  }

  /** The list of projects or chats changed: a project added, changed or removed, a chat made, archived or deleted. */
  private index(): void {
    this.pendingIndex = true;
    this.schedule();
  }

  /** Whether the chat is still the engine's: a deleted one's process can report after its log has gone to `trash/`. */
  private holds(entry: ChatEntry): boolean {
    return this.entries.get(entry.id) === entry;
  }

  /** Something about the chat changed: at once, with its row, or for live movement at most every LIVE_MS. */
  private touched(entry: ChatEntry, live = false): void {
    if (!this.holds(entry)) return;
    // A side chat's state is its parent's too (`ChatState.sides`), so the parent's Agents section redraws with it.
    const parent = !live && entry.meta.sideParent ? this.entries.get(entry.meta.sideParent) : undefined;
    if (parent) {
      this.pendingChats.add(parent);
      this.pendingSummaries.add(parent);
    }
    if (live) {
      entry.liveTimer ??= setTimeout(() => {
        entry.liveTimer = undefined;
        this.pendingChats.add(entry);
        this.schedule();
      }, LIVE_MS).unref();
      return;
    }
    clearTimeout(entry.liveTimer);
    entry.liveTimer = undefined;
    this.pendingChats.add(entry);
    this.pendingSummaries.add(entry);
    this.schedule();
  }

  // ---- The log ------------------------------------------------------------------------------------------------------

  // Nothing is written for a chat the engine no longer holds: a write would make a new log that is not a chat's.
  // A side chat is persisted like any other chat and opens with the engine.
  private openConversationEntry(name: string): void {
    this.open(name);
  }
  closeSideConversation(chatId: string): Promise<void> {
    return this.branchService.closeSideConversation(chatId);
  }
  promoteSideChat(chatId: string): Promise<ChatSummary> {
    return this.branchService.promoteSideChat(chatId);
  }
  /** The chat's side chats. */
  private sidesEntries(chatId: string): ChatEntry[] {
    return this.branchService.sidesEntries(chatId);
  }
  private hasOfflineWork(chatId: string): boolean {
    return [...this.offlineSubs.values()].some(item => item.chatId === chatId);
  }
  private async stopOfflineWork(chatId: string): Promise<void> {
    const offline = [...this.offlineSubs.values()].filter(item => item.chatId === chatId);
    for (const item of offline) item.handle.close();
    await Promise.all(offline.map(item => item.handle.done));
  }
  /**
   * At work in its folder now: a turn, or a sub-agent at work after one (`leftRunning`), such as a Claude background
   * sub-agent the turn no longer waits for. Keep awake and the Git guards (`working`) count it; the chat's status shows
   * only the turn.
   */
  private atWork(entry: ChatEntry): boolean {
    return Boolean(entry.run) || [...this.procs].some(proc => proc.chat === entry.id && leftRunning(proc));
  }
  working(chatId: string): boolean {
    const entry = this.entries.get(chatId);
    return Boolean(entry && this.atWork(entry));
  }
  /**
   * Work that archiving, deleting, or quitting would stop: a turn, a background command, a running sub-agent,
   * Claude's scheduled wake-ups and loops (`holdsWork`), a side chat's turn, Remote Control on, and (with `shells`) a shell running a command.
   */
  private chatWork(entry: ChatEntry, shells = true): boolean {
    if (entry.run || this.remoteLive(entry)) return true;
    if ([...this.procs].some(proc => proc.chat === entry.id && !proc.exiting && holdsWork(proc))) return true;
    if (this.hasOfflineWork(entry.id)) return true;
    if (this.sidesEntries(entry.id).some(side => side.run)) return true;
    return shells && Boolean(this.terminals?.busy(entry.id));
  }
  /**
   * Ends the chat's processes (their tasks, wake-ups and Remote Control with them), a stopped turn's too, which Stop's
   * interrupt alone leaves running (`cancel`), and closes its busy shells.
   */
  private async stopWork(entry: ChatEntry): Promise<void> {
    // Remote Control turns off when the chat is archived or deleted (its claude.ai session is kept offline).
    if (entry.meta.remote?.on) this.setMeta(entry, { remote: { on: false, url: null, state: null } });
    const procs = [...this.procs].filter(proc => proc.chat === entry.id);
    for (const proc of procs) this.retire(proc);
    const offlineDone = this.stopOfflineWork(entry.id);
    if (this.terminals?.busy(entry.id)) await this.terminals.endFor(entry.id);
    await Promise.all([...procs.map(proc => proc.done), offlineDone]);
  }
  /** Saves the chat's scheduled tasks into its meta while it is archived or deleted. */
  private holdSchedules(entry: ChatEntry): void {
    const tasks = this.scheduledTasks?.snapshot().tasks.filter(task => task.chatId === entry.id) ?? [];
    if (!tasks.length) return;
    for (const task of tasks) this.scheduledTasks!.remove(task.id);
    this.setMeta(entry, { heldSchedules: [...(entry.meta.heldSchedules ?? []), ...tasks] });
  }
  /** Restores scheduled tasks held by `holdSchedules` on unarchive or undo-delete. */
  private releaseSchedules(entry: ChatEntry): void {
    const held = entry.meta.heldSchedules ?? [];
    if (!held.length || !this.scheduledTasks) return;
    const left = held.filter(task => {
      try { this.scheduledTasks!.restore(task); return false; } catch (error) {
        this.notice(entry, `Poly could not put back the scheduled task "${task.name}": ${(error as Error).message}`);
        return true;
      }
    });
    this.setMeta(entry, { heldSchedules: left });
  }
  createSideConversation(chatId: string, chosen?: Agent): Promise<ChatSummary> {
    return this.branchService.createSideConversation(chatId, chosen);
  }
  private unarchivedEntry(chatId: string): ChatEntry {
    const entry = this.entry(chatId);
    if (entry.meta.archived) throw new PolyError('unavailable', 'Unarchive this chat to continue.');
    return entry;
  }
  private conversationMeta(entry: ChatEntry, body: RecordBody): RecordBody {
    return body.type === 'meta' && body.turnPatch !== undefined
      ? { ...this.metaRecord(entry), ...body } : body;
  }
  private keepConversationImage(entry: ChatEntry, turn: string, event: import('./worker-types.ts').ProviderEvent): boolean {
    const image = event.generated;
    if (event.type !== 'conversation.image' || !image) return false;
    const key = `${entry.id}:${image.id}`;
    if (this.storingImages.has(key) || this.facts(entry).some(record => record.type === 'message' && record.generated === image.id)) return true;
    this.storingImages.add(key);
    void (async () => {
      try {
        let input: { name: string; type: string; data: string };
        if (image.path) input = await readGeneratedImage(image.path);
        else {
          const data = Buffer.from(image.data || '', 'base64');
          const extension = imageExtension(data);
          if (!extension) throw invalid('The generated image is not a PNG, JPEG, GIF or WebP image.');
          if (data.length > IMAGE_BYTES) throw invalid(TOO_LARGE);
          input = { name: `Generated image.${extension}`, type: IMAGE_TYPES[extension], data: data.toString('base64') };
        }
        const file = await this.saveImage(entry.id, input);
        this.append(entry, { type: 'message', id: randomUUID(), turn, agent: 'codex', role: 'notice', text: '', displayOnly: true, generated: image.id, images: [file] });
      } catch (error) {
        this.append(entry, { type: 'message', id: randomUUID(), turn, agent: 'codex', role: 'notice', displayOnly: true, generated: image.id, text: `Generated image could not be stored: ${(error as Error).message}` });
      } finally { this.storingImages.delete(key); }
    })();
    return true;
  }

  forkConflictedConversation(chatId: string): Promise<ChatSummary> {
    return this.branchService.forkConflictedConversation(chatId);
  }
  applyConversationPatch(chatId: string, turn: string, undo: boolean): Promise<{ skipped: string[] }> {
    return this.rewindService.applyConversationPatch(chatId, turn, undo);
  }
  conversationNavigation(chatId: string, window = false, all = false, trace = false): ConversationNavigation[] {
    const entry = this.entry(chatId);
    if (trace && !all) this.traced.add(entry);
    return this.chatIndex(entry).navigation(entry, window, all, trace);
  }

  /** Each agent's latest plan-usage reading in this run, from its turns and from a Refresh. */
  usageReadings(): UsageReadings {
    return Object.fromEntries([...this.readings].map(([agent, reading]) => [agent, { reading: structuredClone(reading) }]));
  }

  observeConversationUsage(agent: Agent, reading: PlanUsage): void {
    const before = this.readings.get(agent);
    if (!before || Date.parse(reading.at) >= Date.parse(before.at)) this.readings.set(agent, reading);
    for (const entry of this.entries.values()) {
      if (!entry.limited || entry.agent !== agent) continue;
      const records = this.facts(entry);
      const end = records.findLast(record => record.type === 'turn-end' && record.turn === entry.lastTurn);
      if (!end || Date.parse(reading.at) <= Date.parse(end.at)) continue;
      const turn = records.findLast(record => record.type === 'turn' && record.turn === entry.lastTurn);
      const model = (turn?.type === 'turn' ? turn.model : null) || (end.type === 'turn-end' ? end.effectiveModel : null) || (agent === 'antigravity' ? 'gemini' : null);
      const windows = reading.windows.filter(window => scopeMatches(window.scope, model));
      if (!windows.length || windows.some(window => window.used === null || window.used >= 100 || window.status === 'rejected')) continue;
      if (!records.some(record => record.seq > end.seq && record.type === 'message' && record.displayOnly && record.text === 'Usage limits reset')) {
        this.append(entry, { type: 'message', id: randomUUID(), turn: null, role: 'notice', agent, text: 'Usage limits reset', displayOnly: true });
      }
      entry.limited = false;
      this.touched(entry);
    }
  }
  private append(entry: ChatEntry, body: RecordBody): void {
    if (!this.holds(entry)) return;
    body = this.conversationMeta(entry, body);
    const record = { ...body, seq: entry.lastSeq + 1, at: new Date().toISOString() } as LogRecord;
    const index = this.pages.has(entry) ? this.chatIndex(entry, this.polledOnly.has(entry)) : null;
    entry.size = appendRecord(entry.file, record);
    index?.appended(entry, [record]);
    entry.lastSeq = record.seq;
    if (record.type !== 'meta') entry.updatedAt = record.at;
    if (record.type === 'chat') entry.createdAt = record.at;
    this.track(entry, record);
    entry.records?.push(keptRecord(record));
    // A Claude session a turn of the chat reports takes the name the person gave the chat or Poly set (`nameSessions`);
    // a side chat's "<parent> (side chat)" stands until its own first message names it (`sidePlaceholder`): no name.
    if (record.type === 'session' && record.agent === 'claude') {
      setImmediate(() => {
        const title = entry.meta.title;
        const placeholder = Boolean(entry.meta.sideParent && !entry.meta.sideParent.startsWith('session:') && title?.text.endsWith(' (side chat)'));
        if (title?.by === 'owner' && !placeholder && this.entries.has(entry.id)) void this.nameSessions(entry, title.text, 'claude');
      });
    }
    if (record.type === 'rewind' || record.type === 'rewind-undo') {
      this.named(entry, record.type === 'rewind' ? record.turn : null);
      entry.planProgress = planProgressOf(derive(this.facts(entry)).plan);
      // A record a note named holds no turn withdrawn since (`recordFile`).
      if (fs.existsSync(this.recordFile(entry))) this.writeRecord(entry);
      this.touchUnforkedChildren(entry, true);
    }
    this.touched(entry);
    // The chat's meta is written again at the end once it has fallen this far behind, so start-up finds it (`open`).
    if (record.type === 'meta') entry.metaAt = entry.size;
    else if (entry.metaAt !== null && entry.size - entry.metaAt > META_SPAN) this.append(entry, this.metaRecord(entry));
  }

  /**
   * `append` for many records at once (an imported session's): the same records, numbered and dated as `append` would,
   * a `meta` again each `META_SPAN`, written whole with one fsync (`log.ts` `appendLines`) before the chat takes them.
   */
  private appendMany(entry: ChatEntry, bodies: RecordBody[]): void {
    if (!this.holds(entry) || !bodies.length) return;
    const records: LogRecord[] = [];
    const lines: string[] = [];
    let seq = entry.lastSeq;
    let size = entry.size;
    let metaAt = entry.metaAt;
    const add = (body: RecordBody) => {
      const record = { ...this.conversationMeta(entry, body), seq: ++seq, at: new Date().toISOString() } as LogRecord;
      expandMentioned(entry.file, record);
      const line = `${JSON.stringify(record)}\n`;
      records.push(record);
      lines.push(line);
      size += Buffer.byteLength(line);
      if (record.type === 'meta') metaAt = size;
      else if (metaAt !== null && size - metaAt > META_SPAN) add(this.metaRecord(entry));
    };
    for (const body of bodies) add(body);
    const index = this.pages.has(entry) ? this.chatIndex(entry, this.polledOnly.has(entry)) : null;
    entry.size = appendLines(entry.file, lines);
    index?.appended(entry, records, lines);
    for (const record of records) {
      entry.lastSeq = record.seq;
      if (record.type !== 'meta') entry.updatedAt = record.at;
      if (record.type === 'chat') entry.createdAt = record.at;
      this.track(entry, record);
      entry.records?.push(keptRecord(record));
    }
    entry.metaAt = metaAt;
    this.touched(entry);
  }

  /** What a chat's summary keeps of each record, as each is appended, so no summary reads the log. */
  private track(entry: ChatEntry, record: LogRecord): void {
    if (record.type === 'turn') {
      entry.agent = record.agent;
      entry.lastTurn = record.turn;
      entry.end = null;
      entry.planProgress = null;
      // An automatic switch carries on the chain of the turn before it, and so does the Continue a provider's next key began
      // (`keyRefused`); any other turn starts a new chain, and resets the keys its fallbacks have tried.
      if (record.cause === 'limit') entry.chain = [...entry.chain, record.agent];
      else if (!entry.carry) {
        entry.chain = [record.agent];
        entry.tried = new Set();
      }
      entry.limited = false;
    }
    if (record.type === 'turn-end' && record.turn === entry.lastTurn) {
      entry.end = { status: record.status, category: record.error?.category ?? null };
      entry.limited = record.status === 'failed' && record.error?.category === 'limit';
      if (record.status === 'completed') entry.planProgress = null;
    }
    if (record.type === 'step' && record.kind === 'plan' && !record.sub) {
      const steps = (record.input as { steps?: Parameters<typeof planProgressOf>[0] } | null)?.steps ?? [];
      entry.planProgress = planProgressOf(steps);
    }
    if (record.type === 'message' && record.role === 'user' && entry.first === null) {
      entry.first = titleOf(record.from?.text ?? record.text);
      // Kept in the meta from a withdrawal on (`named`), the meta says it again.
      if (entry.meta.first !== undefined) queueMicrotask(() => { if (this.holds(entry) && entry.meta.first !== entry.first) this.setMeta(entry, { first: entry.first }); });
    }
    if (record.type === 'chat') entry.worktree = record.worktree ?? null;
    // From a hand-off on, the chat works where it went: its worktree, or its project's folder (null).
    if (record.type === 'checkout') {
      entry.worktree = record.worktree ?? null;
      entry.handed = true;
      // A chat moved with its project's folder works in the new one.
      if (record.moved && record.project) entry.project = record.project;
    }
    if (record.type === 'meta') {
      const followUpsPaused = record.followUpsPaused ?? entry.meta.followUpsPaused;
      const followUpsPausedReason = followUpsPaused
        ? (record.followUpsPausedReason ?? entry.meta.followUpsPausedReason ?? 'interrupted')
        : undefined;
      const sideParent = record.sideParent !== undefined ? (record.sideParent || undefined) : entry.meta.sideParent;
      const sideNumber = record.sideNumber !== undefined ? (record.sideNumber ?? undefined) : entry.meta.sideNumber;
      const sideSeq = record.sideSeq !== undefined ? record.sideSeq : entry.meta.sideSeq;
      const promotedFrom = record.promotedFrom ?? entry.meta.promotedFrom;
      entry.meta = {
        projectId: record.projectId !== undefined ? record.projectId : entry.meta.projectId,
        ...(sideParent ? { sideParent } : {}),
        ...(sideNumber !== undefined ? { sideNumber } : {}),
        ...(sideSeq !== undefined ? { sideSeq } : {}),
        ...(promotedFrom ? { promotedFrom } : {}),
        ...(record.subagent ?? entry.meta.subagent ? { subagent: record.subagent ?? entry.meta.subagent } : {}),
        ...(record.first !== undefined ? { first: record.first } : entry.meta.first !== undefined ? { first: entry.meta.first } : {}),
        title: record.title ?? entry.meta.title, pinned: record.pinned ?? entry.meta.pinned, archived: record.archived ?? entry.meta.archived,
        tags: record.tags ?? entry.meta.tags,
        followUps: record.followUps ? followUpsOf(record.followUps) : entry.meta.followUps,
        followUpsPaused, ...(followUpsPausedReason ? { followUpsPausedReason } : {}),
        ...(record.forkedFrom ?? entry.meta.forkedFrom ? { forkedFrom: record.forkedFrom ?? entry.meta.forkedFrom } : {}),
        resumeAt: record.resumeAt !== undefined ? record.resumeAt : entry.meta.resumeAt ?? null,
        heldSchedules: Array.isArray(record.heldSchedules) ? record.heldSchedules as import('./schedules.ts').ScheduledTask[] : entry.meta.heldSchedules,
        remote: record.remote !== undefined ? record.remote : entry.meta.remote,
        followed: record.followed !== undefined ? record.followed : entry.meta.followed,
        ...(record.compare !== undefined ? { compare: normalizeCompareMeta(record.compare) } : entry.meta.compare !== undefined ? { compare: entry.meta.compare } : {}),
      };
    }
    // A session a chat holds is not listed in History; the held set read from logs is maintained from here on, including
    // any fork opened by Remote Control (`remote-fork`).
    if (record.type === 'session' || record.type === 'remote-fork') {
      this.historyService.trackSession(record.id, entry.id, record.agent, typeof record.at === 'string' ? record.at : new Date().toISOString());
    }
    // The CLI has read the copy of the sub-agent's transcript and continues in a session of its own.
    if (record.type === 'session' && entry.meta.subagent && !isTranscript(record.id)) fs.rm(this.transcriptFile(entry), { force: true }, () => {});
    // A sub-agent has ended: any message the user typed for it while it ran goes to it now.
    if (record.type === 'step' && record.kind === 'agent') queueMicrotask(() => { const session = this.subagentSessionOf(entry.id, record.id); if (session) void this.followUpService.drain(session); });
  }

  /**
   * The chat's whole meta in one record so the last one is enough to read (`open`): includes its tags when present,
   * its setup script state when present, and its follow-up queue while non-empty.
   */
  private metaRecord(entry: ChatEntry, tags = entry.meta.tags.length > 0, queue = entry.meta.followUps.length > 0): Extract<RecordBody, { type: 'meta' }> {
    const { title, pinned, archived } = entry.meta;
    const setup = entry.setup;
    return {
      type: 'meta', ...(title ? { title } : {}), pinned, archived, ...(tags ? { tags: [...entry.meta.tags] } : {}),
      ...(entry.meta.projectId !== undefined ? { projectId: entry.meta.projectId } : {}),
      // Explicitly write `null` for `sideParent`/`sideNumber` once promoted so log replay and restarts never revert it.
      ...(entry.meta.sideParent ? { sideParent: entry.meta.sideParent } : entry.meta.promotedFrom ? { sideParent: null, sideNumber: null } : {}),
      ...(entry.meta.sideParent && entry.meta.sideNumber !== undefined ? { sideNumber: entry.meta.sideNumber } : {}),
      ...(entry.meta.sideSeq !== undefined ? { sideSeq: entry.meta.sideSeq } : {}),
      ...(entry.meta.promotedFrom ? { promotedFrom: entry.meta.promotedFrom } : {}),
      ...(entry.meta.first !== undefined ? { first: entry.meta.first } : {}),
      ...(entry.meta.subagent ? { subagent: entry.meta.subagent } : {}),
      ...(setup ? { setup: { code: setup.code, released: setup.released } } : {}),
      ...(queue ? {
        // Another chat's words once (`storedFollowUp`): this record is written again with each change of the queue.
        followUps: entry.meta.followUps.map(storedFollowUp) as unknown as FollowUp[], followUpsPaused: entry.meta.followUpsPaused,
        ...(entry.meta.followUpsPaused && entry.meta.followUpsPausedReason ? { followUpsPausedReason: entry.meta.followUpsPausedReason } : {}),
      } : {}),
      ...(entry.meta.forkedFrom ? { forkedFrom: entry.meta.forkedFrom } : {}),
      ...(entry.meta.heldSchedules ? { heldSchedules: entry.meta.heldSchedules } : {}),
      ...(entry.meta.remote !== undefined ? { remote: entry.meta.remote } : {}),
      // Written as null once cleared, so that the last meta reflects it.
      ...(entry.meta.resumeAt !== undefined ? { resumeAt: entry.meta.resumeAt } : {}),
      // Written as null once the session is back in the chat's own folder, so that the last meta says it.
      ...(entry.meta.followed !== undefined ? { followed: entry.meta.followed } : {}),
      ...(entry.meta.compare !== undefined ? { compare: entry.meta.compare } : {}),
      // Once handed off or moved, include its worktree and folder so the meta kept within `META_SPAN` of the end carries them to startup (`open`).
      ...(entry.handed ? { worktree: entry.worktree, folder: entry.project } : {}),
    };
  }

  private setMeta(entry: ChatEntry, patch: Partial<Meta>): void {
    entry.meta = { ...entry.meta, ...patch };
    // Removed tags are written as empty so the record reflects it; likewise for an emptied queue and its pause state.
    const queue = entry.meta.followUps.length > 0 || patch.followUps !== undefined || patch.followUpsPaused !== undefined;
    this.append(entry, this.metaRecord(entry, entry.meta.tags.length > 0 || patch.tags !== undefined, queue));
  }

  /**
   * The chat's name given to the CLI sessions it goes on in, as each CLI's own rename gives one, so that `claude --resume`
   * and `codex resume` list it by it: Claude Code's `rename_session` (`source: 'host'`) through its live process holding
   * the session (`claude.ts`), else the SDK's `renameSession` (`importer.ts`); Codex's `thread/name/set` through its live
   * process (`AdapterControls.setName`), else a one-shot app-server (`codex.ts` `nameThread`). Only sessions the chat
   * itself started or forked (`ownSession`): never one from History or a fork's source. On the person's rename
   * (`updateChat`), and, with `only`, for a Claude session a turn reports while the chat holds an owner name (`append`).
   * Each Claude name once a run; a refusal is said in the chat, which keeps its name. The one place a rename reaches CLIs.
   */
  private async nameSessions(entry: ChatEntry, name: string, only?: Agent): Promise<void> {
    const tasks: Promise<void>[] = [];
    if (only === undefined || only === 'claude') {
      const session = this.ownSession(entry, 'claude');
      const key = `${entry.id}\n${session}`;
      if (session && this.claudeNames.get(key) !== name) {
        this.claudeNames.set(key, name);
        tasks.push((async () => {
          try {
            // A process still starting takes no request yet, and one on another session answers `other`: the file then.
            const named = this.claudeProc(entry) !== undefined && await this.control(entry.id, 'rename', { arg: session, value: name }, 'claude')
              .then(answer => !(answer && typeof answer === 'object' && 'other' in answer), () => false);
            if (!named) await this.readerPool.readWithin(60_000, 'renameSession', session, name, this.cwd(entry));
          } catch (error) {
            if (this.claudeNames.get(key) === name) this.claudeNames.delete(key);
            if (this.holds(entry)) this.notice(entry, `Claude Code did not take the name: ${(error as Error).message}`);
          }
        })());
      }
    }
    if (only === undefined || only === 'codex') {
      const thread = this.ownSession(entry, 'codex');
      if (thread) {
        tasks.push((async () => {
          try {
            const live = [...this.procs].some(proc => proc.chat === entry.id && proc.agent === 'codex' && !proc.exiting && !proc.closing && proc.child.connected);
            // A process still starting takes no request yet; the thread is named from outside it then.
            const named = live && await this.control(entry.id, 'set-name', { arg: thread, value: name }, 'codex').then(() => true, () => false);
            if (!named) await nameThread(this.cwd(entry), thread, name);
          } catch (error) {
            if (this.holds(entry)) this.notice(entry, `Codex did not take the name: ${(error as Error).message}`);
          }
        })());
      }
    }
    await Promise.all(tasks);
  }

  /**
   * The agent's session the chat goes on in (`stateOf`) where the chat itself started or forked it: the first record of
   * it came from a turn of the chat's own, not from an import (History's Continue or Open, a fork's source, a sub-agent's
   * transcript), whose session is the user's own or another chat's; else null.
   */
  private ownSession(entry: ChatEntry, agent: Agent): string | null {
    const records = this.facts(entry);
    const session = stateOf(derive(records), agent).session;
    if (!session || isTranscript(session)) return null;
    const causes = new Map<string, string>();
    for (const record of records) {
      if (record.type === 'turn') causes.set(record.turn, record.cause);
      else if (record.type === 'session' && record.agent === agent && record.id === session) return causes.get(record.turn) === 'import' ? null : session;
    }
    return null;
  }

  /**
   * Claude Code's own file rewind (`Query.rewindFiles`) at `checkpoint` in `session`: by the chat's live Claude process
   * where it holds that session, else by a process of Claude Code's started on it with no prompt, which reaches no model,
   * runs none of the person's hooks or MCP servers, and ends with the answer (`importer.ts`, `claudeRewindFiles`). A dry
   * run of the latter is given up after 60 s; the restore itself is waited for, however long it takes.
   */
  private async claudeFiles(entry: ChatEntry, session: string, checkpoint: string, dryRun: boolean): Promise<ClaudeRewindFiles> {
    if (this.claudeProc(entry)) {
      const answer = await this.control(entry.id, 'rewind-files', { arg: checkpoint, value: JSON.stringify({ session, dryRun }) }, 'claude') as ClaudeRewindFiles | { other: true };
      if (!('other' in answer)) return answer;
    } else if (this.claudeWaits(entry)) {
      throw new PolyError('running', "Claude Code's process for this chat is still ending or starting. Rewind again in a moment.");
    }
    const bin = resolveBinary('claude');
    if (!bin) throw new PolyError('not-installed', "Claude Code's CLI was not found, and the code Claude changed is restored by its own rewind.");
    return dryRun ? this.readerPool.readWithin(60_000, 'claudeRewindFiles', bin, this.cwd(entry), session, checkpoint, true)
      : this.readerPool.read('claudeRewindFiles', bin, this.cwd(entry), session, checkpoint, false);
  }

  /**
   * A turn withdrawn (`withdrawn`: a send cancelled, a message edited, the conversation rewound) or brought back: the chat
   * is named only from what reached an agent. The CLI's title that came in the withdrawn turn goes, and the name from the
   * first message is read again from the messages that stand (a side chat's from its own, after its first `selection`),
   * kept in the meta, since `open` reads the first message from the log's head.
   */
  private named(entry: ChatEntry, withdrawn: string | null): void {
    if (withdrawn !== null && entry.meta.title?.by === 'agent' && entry.meta.title.turn === withdrawn) this.setMeta(entry, { title: null });
    const records = this.load(entry);
    const gone = withdrawnOf(records);
    const from = (entry.meta.sideParent && !ofSession(entry)) || entry.meta.promotedFrom ? records.findIndex(record => record.type === 'selection') : 0;
    const message = records.find((record, index): record is Of<'message'> => index >= from && from >= 0 && record.type === 'message' && record.role === 'user' && !hidden(record, gone));
    const first = message ? titleOf(message.from?.text ?? message.text) : null;
    if (first !== entry.first || entry.meta.first === undefined) {
      entry.first = first;
      this.setMeta(entry, { first });
    }
  }

  /**
   * The chat's index: kept, read on from where it was where its log has only grown (`ChatIndex.extend`), else read whole.
   * ChatEntry lives as long as the project, so not every chat ever opened keeps one: the six used last are kept whatever
   * their size (as before there was a budget), and more while all kept weigh under `INDEX_BUDGET`, oldest use going first.
   * `polled` (a parent reading its sides' sessions, `sessionList`; an append to such a side) is no use of the chat's: an
   * index only polled is never one of the six and, past the budget, goes before any used one at the next switch.
   */
  private chatIndex(entry: ChatEntry, polled = false): ChatIndex {
    const cached = this.pages.get(entry);
    const kept = cached?.current(entry) === true;
    const index = kept ? cached! : cached?.extend(entry) ? cached : new ChatIndex(entry, this.traced.has(entry));
    if (polled) {
      if (!cached) this.polledOnly.add(entry);
      this.pages.set(entry, index);
    } else {
      this.polledOnly.delete(entry);
      this.pages.delete(entry);
      this.pages.set(entry, index);
    }
    if (!kept) {
      let weight = 0;
      let used = 0;
      for (const [each, held] of this.pages) {
        weight += held.weight;
        if (!this.polledOnly.has(each)) used += 1;
      }
      // Oldest first: indexes only polled while over the budget, then used ones past the six used last.
      for (const onlyPolled of [true, false]) {
        for (const [oldest, held] of [...this.pages]) {
          if (weight <= INDEX_BUDGET || (!onlyPolled && used <= 6)) break;
          if (oldest === entry || this.polledOnly.has(oldest) !== onlyPolled) continue;
          this.pages.delete(oldest);
          this.polledOnly.delete(oldest);
          this.chatCache.delete(oldest);
          this.noteStates.delete(oldest);
          weight -= held.weight;
          if (!onlyPolled) used -= 1;
        }
      }
    }
    return index;
  }

  /** State reads only. Never pass these projections to agents, copies or rewind. */
  private facts(entry: ChatEntry): LogRecord[] {
    return this.chatIndex(entry).facts;
  }

  /** Share the complete conversation across an action's synchronous readers (including appends), never across
   * polling ticks, idle chats or the lifetime of a running agent. */
  private load(entry: ChatEntry): LogRecord[] {
    if (entry.records) return entry.records;
    const records = sideRecords(entry, readLog(entry.file, keptRecord));
    entry.records = records;
    queueMicrotask(() => { if (entry.records === records) entry.records = null; });
    return records;
  }

  /**
   * The conversation an agent of the chat is given and decided by (its session, its note, a Continue's
   * words): the chat's own records; a side chat's after its parent's up to its making (`sideBefore`), with any
   * `parent: true` pins referencing withdrawn, out-of-scope, or deleted parent records stripped.
   */
  private conversation(entry: ChatEntry, until?: number): LogRecord[] {
    const before = this.sideBefore(entry, until);
    const own = this.sideOwnRecords(entry, this.load(entry), before);
    return before ? [...before.records, ...own] : own;
  }

  /**
   * A side chat's parent, whose conversation its agents are given (`sideBefore`), or `gone` where its log holds no such
   * chat now (one left unreadable at start, or deleted while the side chat stayed). Null for a chat that is no side chat,
   * a History session's tab, a sub-agent's session, and a side chat whose log holds its parent's conversation already:
   * legacy side chats created on another agent that copied their parent's history before their first `selection` (a turn there
   * other than its import, or any message, since a parent whose turns were all imported from History copied import turns).
   */
  private sideOrigin(entry: ChatEntry): ChatEntry | 'gone' | null {
    const id = entry.meta.sideParent ?? entry.meta.promotedFrom;
    if (!id || ofSession(entry) || entry.meta.subagent) return null;
    const own = this.facts(entry);
    const from = own.findIndex(record => record.type === 'selection');
    if (own.slice(0, from < 0 ? own.length : from).some(record => (record.type === 'turn' && record.cause !== 'import') || record.type === 'message')) return null;
    return this.entries.get(id) ?? 'gone';
  }

  private sideParent(entry: ChatEntry): ChatEntry | null {
    const origin = this.sideOrigin(entry);
    return origin === 'gone' ? null : origin;
  }

  /**
   * Where a side chat branches off its parent (`Meta.sideSeq`): where its session took the parent's conversation, again
   * at each such start until one has made the side chat's session (`sideForked`), so that its note carries the
   * parent's conversation as its session holds it. A fork (Claude's `forkSession`, Codex's `thread/fork`) takes it when
   * its process starts (`spawn`, Remote Control's `startBare` too): the parent's last record then, or, where the fork
   * keeps the parent's session only to a finished turn (`keep`: the import turn's `forkAt`, where the parent had
   * withdrawn a later one), the end of that turn. A new session takes it in the note `begin` builds, from the parent as
   * it is then.
   */
  private markFork(entry: ChatEntry, keep?: string | null, at?: number): void {
    const parent = this.sideParent(entry);
    if (!parent || this.branchService.sideForked(entry)) return;
    const kept = keep ? this.facts(parent).findLast(record => record.type === 'turn-end' && record.anchor === keep) : undefined;
    // `at`: a note given the parent's conversation only to there (`sideCut`), or a fork's note given what it lacks to there.
    const seq = at ?? kept?.seq ?? parent.lastSeq;
    if (entry.meta.sideSeq !== seq) this.setMeta(entry, { sideSeq: seq });
  }

  /**
   * A side chat's parent's conversation up to where it branched off (`markFork`), read from the parent's own log whenever
   * the side chat's agent is given its note, never copied into the side chat: as it stood then, without the
   * turns it had withdrawn, and without what only the parent's own sessions hold (those sessions, their figures, its
   * selections, checkouts, rewinds and edits of the note), as `sideAnew` once copied it. Until the side chat's own
   * session exists, the parent's whole. Legacy side chats forked before `sideSeq` was recorded take the parent's
   * records written before the turn that made its session, by their times; records the parent wrote in the same
   * millisecond as that turn's are the gap that cut leaves. Each record keeps its time and its number in the parent's log
   * (`earlier`), by which the note names it; its `seq` is below the side chat's own, so the two never meet, and below
   * `lackedBy`'s start, so a resumed session of the side chat, which took the parent's conversation by its fork or its
   * first note, is never given it again.
   */
  private sideBefore(entry: ChatEntry, until?: number, indexed = false): {
    records: LogRecord[];
    parent: ChatEntry;
    scope: NonNullable<ReturnType<PolyEngine['sideScope']>>;
    upTo: LogRecord[];
    withdrawn: Set<string>;
  } | null {
    const scope = this.sideScope(entry, until);
    if (!scope) return null;
    const { parent, includes } = scope;
    const upTo = (indexed ? this.facts(parent) : this.load(parent)).filter(includes);
    const withdrawn = withdrawnOf(upTo);
    const records = shown(upTo, withdrawn).filter(record => !PARENT_ONLY.has(record.type));
    const shift = (records.at(-1)?.seq ?? 0) + 1;
    return {
      parent,
      scope,
      upTo,
      withdrawn,
      records: records.map(record => Object.assign(
        record.type === 'turn-end' ? { ...record, totals: null, context: null, cache: null, spend: null } : { ...record }, { seq: record.seq - shift, earlier: record.seq },
      )),
    };
  }

  /**
   * Ids of `parent: true` pins in a side chat's own log that no longer point to a standing in-scope parent record:
   * either the parent chat is gone (`sideOrigin === 'gone'`), or the parent record is outside `before.scope` or
   * belongs to a turn in `before.withdrawn`.
   */
  private droppedParentPins(
    entry: ChatEntry,
    own: LogRecord[],
    before: { parent: ChatEntry; scope: { includes: (record: LogRecord) => boolean }; upTo: LogRecord[]; withdrawn: Set<string> } | null,
    indexed = false,
  ): Set<string> {
    const dropped = new Set<string>();
    const parentPins = own.filter((record): record is Of<'brief-pin'> => record.type === 'brief-pin' && record.parent === true);
    if (!parentPins.length) return dropped;
    if (!before) {
      if (this.sideOrigin(entry) === 'gone') for (const pin of parentPins) dropped.add(pin.id);
      return dropped;
    }
    const { parent, scope, upTo, withdrawn } = before;
    let bySeq: Map<number, LogRecord> | undefined;
    const lookup = (seq: number): LogRecord | null => {
      if (seq < 1 || seq > parent.lastSeq) return null;
      bySeq ??= new Map(upTo.map(record => [record.seq, record]));
      const hit = bySeq.get(seq);
      if (hit) return hit;
      if (!indexed) return null;
      const target = this.chatIndex(parent).one(seq);
      return scope.includes(target) ? target : null;
    };
    for (const pin of parentPins) {
      const target = lookup(pin.recordSeq);
      if (!target || hidden(target, withdrawn)) dropped.add(pin.id);
    }
    return dropped;
  }

  private sideOwnRecords(
    entry: ChatEntry,
    own: LogRecord[],
    before: { parent: ChatEntry; scope: { includes: (record: LogRecord) => boolean }; upTo: LogRecord[]; withdrawn: Set<string> } | null,
    indexed = false,
  ): LogRecord[] {
    const dropped = this.droppedParentPins(entry, own, before, indexed);
    if (!dropped.size) return own;
    return own.filter(record => !((record.type === 'brief-pin' || record.type === 'brief-unpin') && dropped.has(record.id)));
  }

  /** Refreshes open unforked side or promoted chats whose inherited pins depend on `entry`'s live log. */
  private touchUnforkedChildren(entry: ChatEntry, rewriteRecord = false): void {
    for (const child of this.entries.values()) {
      if ((child.meta.sideParent === entry.id || child.meta.promotedFrom === entry.id) && !this.branchService.sideForked(child)) {
        if (rewriteRecord && fs.existsSync(this.recordFile(child))) this.writeRecord(child);
        this.touched(child);
      }
    }
  }

  private sideScope(entry: ChatEntry, until?: number) {
    const parent = this.sideParent(entry);
    if (!parent) return null;
    const own = this.facts(entry);
    const imported = new Set(own.flatMap(record => (record.type === 'turn' && record.cause === 'import' ? [record.turn] : [])));
    const made = own.find((record): record is Of<'session'> => record.type === 'session' && !imported.has(record.turn));
    // `sideSeq` holds once the side chat's own session exists. Before that, an attempt that kept it made no session (a
    // message refused as too long, a send cancelled before its CLI named its session, a CLI failing at its start, a fork
    // gone on as a new session), and the next turn gives or forks the parent as it is then (`markFork` keeps it again),
    // or, for a note that stops before the parent's running turn, to `until` (`sideCut`).
    const cut = made ? entry.meta.sideSeq : until;
    const forkedAt = made ? own.find(record => record.type === 'turn' && record.turn === made.turn)?.at : undefined;
    return { parent, includes: (record: LogRecord) => cut !== undefined ? record.seq <= cut : !forkedAt || Date.parse(record.at) < Date.parse(forkedAt) };
  }

  private entry(chatId: string): ChatEntry {
    const entry = typeof chatId === 'string' ? this.entries.get(chatId) : undefined;
    if (!entry) throw new PolyError('not-found', 'There is no such chat.');
    return entry;
  }

  /**
   * Where an ACP agent has no mode of its own for the permission choice its turn carries (Read only, plan, Ask, Auto or Full
   * access; none for the CLI's own settings), the words saying it runs as its own settings say instead (`acp.ts` `modeFor`);
   * else null. Full access is had where it is a mode that runs without asking or a launch setting (`AgentInfo.fullLaunch`),
   * never with the agent's own plan or read-only mode picked from its mode menu (`ownPlanPicked`), which these words say.
   */
  private modeMissing(info: AgentInfo, selection: Selection): string | null {
    const asked = selection.access === 'read' ? 'read' : selection.plan === true ? 'plan' : selection.approval;
    const barred = asked === 'full' ? ownPlanPicked(info.id, selection.options) : null;
    if (barred) return `${info.name} runs in its ${barred} mode, so Full access is off for it.`;
    if (asked === 'cli' || (asked === 'full' && (info.fullLaunch || info.fullModes?.length))) return null;
    if (modeFor(info.modes, { mode: selection.access, approvalPolicy: selection.approval, plan: selection.plan === true }) !== null) return null;
    const words: Record<string, string> = { read: 'Read only', plan: 'Plan', manual: 'Manual', edits: 'Accept edits', auto: 'Auto', full: 'Full access' };
    const named = words[profileOf(asked) ? 'manual' : asked] ?? asked;
    return `${info.name} has no mode for ${named}, so it runs as its own settings say.`;
  }

  private notice(entry: ChatEntry, text: string): void {
    this.append(entry, { type: 'message', id: randomUUID(), turn: null, role: 'notice', agent: null, text });
  }

  /**
   * The chat's folder: the working tree its CLI session moved to by itself while that is there (`following`), else its own
   * (`ownFolder`). Its agent, its terminals, Files and Review all work there, and a resumed session starts there too: Claude
   * Code refuses a resume started inside a session's worktree only where that tree is a repository of its own, is
   * no git tree, or is not registered with its parent repository, never a tree git registers with its repository (which
   * every tree `follow` keeps is).
   */
  private cwd(entry: ChatEntry): string {
    const followed = this.following(entry)?.folder;
    return followed && isDirectory(followed) ? followed : this.ownFolder(entry);
  }

  /**
   * The working tree the chat follows (`follow`): its own record of it, else, for a side chat whose agent has named no
   * folder yet, its main chat's, while both have the same folder of their own (a side chat is made in its main chat's,
   * `sideAnew`), so that its agent works where the main chat's session now does.
   */
  private following(entry: ChatEntry): Meta['followed'] {
    if (entry.meta.followed !== undefined) return entry.meta.followed;
    const parent = entry.meta.sideParent ? this.entries.get(entry.meta.sideParent) : undefined;
    return parent && this.ownFolder(parent) === this.ownFolder(entry) ? parent.meta.followed ?? null : null;
  }

  /** The chat's own folder: its worktree's, else its project's. */
  private ownFolder(entry: ChatEntry): string {
    return entry.worktree?.path ?? entry.project;
  }

  /**
   * Keeps the chat aligned with its CLI session's own checkout moves: when the session reports working in another working
   * tree of the chat's repository (such as Claude Code's EnterWorktree), the chat's checkout, Files, Changes, terminals and later
   * turns follow it (`cwd`); once back in the chat's own folder, or anywhere else, they revert to its own. Kept in the meta,
   * never as the chat's worktree: Poly never removes or moves a tree its agent made. Nothing goes to the agent.
   */
  private readonly follows = new Map<string, number>();
  private async follow(entry: ChatEntry, reported: string): Promise<void> {
    const at = ++this.followCount;
    this.follows.set(entry.id, at);
    const real = (folder: string): string | null => { try { return fs.realpathSync.native(folder); } catch { return null; } };
    const tree = async (folder: string): Promise<{ top: string; common: string } | null> => {
      const result = await gitIn(folder)(['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir']);
      if (result.status !== 0) return null;
      const [top, common] = result.stdout.toString('utf8').trim().split('\n');
      return top && common ? { top: real(top) ?? top, common: real(common) ?? common } : null;
    };
    const own = real(this.ownFolder(entry)), there = real(reported);
    // The chat's own folder gone (its worktree removed by cleanup or the person) says nothing of where the session works:
    // the follow stands, so the turns go on in the tree the session is in, and the missing folder shows once it ends.
    if (!own) { if (this.follows.get(entry.id) === at) this.follows.delete(entry.id); return; }
    let followed: Meta['followed'] = null;
    if (own && there && there !== own) {
      const [mine, theirs] = await Promise.all([tree(own), tree(there)]);
      if (mine && theirs && mine.common === theirs.common && mine.top !== theirs.top) followed = { folder: there };
    }
    // A later report, or a chat gone or moved by the person meanwhile, decides instead.
    if (this.follows.get(entry.id) !== at || !this.holds(entry) || real(this.ownFolder(entry)) !== own) return;
    this.follows.delete(entry.id);
    // A side chat's first report is written even where nothing changes: its own from then on, not its main chat's.
    if ((entry.meta.followed !== undefined || !entry.meta.sideParent) && (entry.meta.followed?.folder ?? null) === (followed?.folder ?? null)) return;
    this.setMeta(entry, { followed });
    this.worktreeService.clearCaches();
    this.touched(entry);
  }
  private followCount = 0;

  /**
   * A chat's name: the user's rename, else its CLI's title, else its first message. A side chat's is the user's rename, else its own
   * first message (`open`, `sideFirst`), else "Side chat N", where N is its place among its parent's side chats, oldest first, as
   * the Codex app numbers its side chats ("Side chat {index}", `localConversation.sideChat.numberedTitle`).
   */
  private title(entry: ChatEntry): string {
    const named = entry.meta.title?.text ?? entry.first;
    if (named !== null && named !== undefined) return named;
    if (!entry.meta.sideParent || ofSession(entry)) return '';
    if (entry.meta.sideNumber) return `Side chat ${entry.meta.sideNumber}`;
    // One made before numbers were kept: its place among its parent's side chats, oldest first.
    const place = this.branchService.sidesEntries(entry.meta.sideParent).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).indexOf(entry);
    return place < 0 ? 'Side chat' : `Side chat ${place + 1}`;
  }

  private name(agent: Agent): string {
    return this.settingsService.name(agent);
  }

  private known(agent: Agent): boolean {
    return this.settingsService.known(agent);
  }

  // ---- Schedules, Auto-review & Sub-agent Messaging -----------------------------------------------------------------

  private automaticReviews(records: LogRecord[]): NonNullable<ChatState['automaticReviews']> {
    const items = new Map<string, import('./contract.ts').AutoReview>();
    let revision = 0;
    let ended: string | null = null;
    for (const record of records) if (record.type === 'message') {
      if (record.autoReview) { items.set(record.autoReview.id, record.autoReview); revision = record.seq; }
      if (record.text.startsWith('Turn ended by Auto-review.')) { ended = record.text; revision = record.seq; }
    }
    return { items: [...items.values()], revision, ended };
  }
  private initSchedules(): void {
    this.scheduledTasks = new Schedules(path.join(this.root, 'schedules.json'), {
      validate: input => {
        const project = this.projectService.project(input.project);
        if (project.connection) throw invalid('Scheduled tasks use local projects.');
        if (!this.known(input.agent)) throw invalid('Choose an installed agent.');
        if (input.chatId && this.projectOf(this.entry(input.chatId)) !== input.project) throw invalid('Choose a chat in this project.');
        // Full access goes with a task only where it is the agent's launch setting (OpenCode's, Kilo's), as its mode control offers it.
        if (input.approval !== undefined && !harnessAcp(input.agent).fullEnv) throw invalid('Invalid scheduled task.');
      },
      launch: async (task, run, attach) => {
        if (this.closed) throw new Error('Poly is shutting down.');
        const chat = task.chatId ? this.summary(this.entry(task.chatId)) : await this.createChat(task.project, { worktree: task.worktree });
        attach(chat.id);
        if (chat.archived) throw invalid('Unarchive the scheduled chat before running it.');
        if (!task.chatId) this.updateChat(chat.id, { title: task.name });
        const sent = await this.deliver(chat.id, { text: await this.scheduledText(task), requestId: run.id, agent: task.agent, model: task.model, effort: task.effort,
          ...(task.options ? { options: { ...task.options } } : {}), ...(task.approval ? { approval: task.approval } : {}) }, { wait: true });
        const end = this.facts(this.entry(chat.id)).findLast(record => record.type === 'turn-end' && record.turn === sent.turn);
        if (end?.type === 'turn-end') this.scheduledTasks?.finish(run.id, end.status, end.error?.message ?? null, sent.turn, this.scheduleReply(this.entry(chat.id), sent.turn));
        return { chatId: chat.id, turn: sent.turn };
      },
      recover: run => {
        const entry = run.chatId ? this.entries.get(run.chatId) : undefined;
        const records = entry ? this.facts(entry) : [];
        const sent = records.find((record): record is Of<'turn'> => record.type === 'turn' && record.requestId === run.id);
        let turn = run.turn ?? sent?.turn ?? null;
        // Stable continuation ids recover the link even if the app stopped before saving its dispatch receipt.
        for (const record of records) if (record.type === 'turn' && record.requestId === `resume:${turn}`) turn = record.turn;
        const end = records.findLast(record => record.type === 'turn-end' && record.turn === turn);
        const ended = end?.type === 'turn-end' && end.status === 'completed';
        return { turn, status: end?.type === 'turn-end' ? end.status : 'interrupted', endedAt: end?.at ?? new Date().toISOString(),
          // An Important updates run's decision, read from its answer; one cut short triggers a notification.
          ...(run.notifications === 'important' ? (ended && entry && turn ? scheduledResult(this.scheduleReply(entry, turn)) : { important: true, notificationMessage: null }) : {}),
          error: end?.type === 'turn-end' ? end.error?.message ?? null : 'Poly stopped before this scheduled dispatch was confirmed.' };
      },
      changed: () => {
        for (const entry of this.entries.values()) if (this.scheduledTasks?.projection(entry.id)) this.pendingSummaries.add(entry);
        this.index();
      },
    });
  }
  schedules() { return this.scheduledTasks!.snapshot(); }
  saveSchedule(input: ScheduleInput, id?: string) { return this.scheduledTasks!.save(input, id); }
  pauseSchedule(id: string, paused: boolean) { this.scheduledTasks!.pause(id, paused); }
  deleteSchedule(id: string) { this.scheduledTasks!.remove(id); }
  runSchedule(id: string) { return this.scheduledTasks!.run(id); }
  /**
   * What a scheduled run sends: the task's prompt; with Important updates, followed by the user's
   * Scheduled task updates prompt (Settings › Prompts), as the user's own command where the task's agent has its skill
   * (`/poly-scheduled` leading the message for Claude Code, whose skill takes the task's prompt after it; `$poly-scheduled`
   * after the prompt for Codex, which reads a skill's mention anywhere), else its words, for an agent with no skills. Where
   * the user keeps that prompt off, the prompt goes alone and every run notifies, as All runs. The whole message is
   * the run's, shown in the chat as it was sent; nothing is added out of sight.
   */
  private async scheduledText(task: import('./schedules.ts').ScheduledTask): Promise<string> {
    if (task.notifications !== 'important') return task.prompt;
    const prompts = await import(new URL('./final-machines/prompts.ts', import.meta.url).href).catch(() => null) as { polyPrompts?: () => ({ id: string; on: boolean; text: string } & Partial<Record<'claude' | 'codex', boolean>>)[] } | null;
    let own: ({ id: string; on: boolean; text: string } & Partial<Record<'claude' | 'codex', boolean>>) | undefined;
    try { own = prompts?.polyPrompts?.().find(prompt => prompt.id === 'scheduled'); } catch { own = undefined; }
    if (!own?.on) return task.prompt;
    if (task.agent === 'claude' && own.claude) return `/poly-scheduled ${task.prompt}`;
    if (task.agent === 'codex' && own.codex) return `${task.prompt}\n\n$poly-scheduled`;
    return `${task.prompt}\n\n${own.text}`;
  }
  /** A scheduled run's answer, its last reply in its turn, for the decision an Important updates run ends with. */
  private scheduleReply(entry: ChatEntry, turn: string): string | null {
    const index = this.chatIndex(entry);
    const reply = index.facts.findLast(record => record.type === 'message' && record.role === 'assistant' && record.turn === turn);
    return reply ? (index.one(reply.seq) as Of<'message'>).text : null;
  }
  private scheduledEnd(entry: ChatEntry, turn: string, outcome: ReturnType<Turn['end']> | null): void {
    if (!outcome || !this.scheduledTasks) return;
    const record = this.facts(entry).find(record => record.type === 'turn' && record.turn === turn);
    const reply = this.scheduleReply(entry, turn);
    if (record?.type === 'turn' && record.requestId) this.scheduledTasks.finish(record.requestId, outcome.status, outcome.error?.message ?? null, turn, reply);
    this.scheduledTasks.completeTurn(entry.id, turn, outcome.status, outcome.error?.message ?? null, reply);
  }
  /** A Codex approval is user-wide, but reloadUserConfig reaches only the writing app-server's threads. */
  private async reloadHooks(keys: string[], warnings: string[], writer?: string): Promise<void> {
    const others = [...this.procs].filter(proc => proc.agent === 'codex' && proc.chat !== writer && !proc.closing && !proc.exiting && proc.child.connected);
    await Promise.all(others.map(async proc => {
      try {
        await this.control(proc.chat, 'reload-hooks', { ids: keys }, 'codex');
      } catch (error) {
        const chat = this.entries.get(proc.chat);
        if (chat && !proc.closing && !proc.exiting) warnings.push(`Approval saved, but Codex could not reload it in “${this.title(chat)}”. ${(error as Error).message}`);
      }
    }));
  }
  async reviewHooks(chatId: string, selected?: HookTrust[]): Promise<HookInventory> {
    const entry = this.entry(chatId);
    const action = async () => {
      const live = [...this.procs].some(proc => proc.chat === chatId && proc.agent === 'codex' && !proc.exiting && !proc.closing && proc.child.connected);
      const inventory = live ? await this.control(chatId, 'review-hooks', { ...(selected === undefined ? {} : { value: JSON.stringify(selected) }) }, 'codex') as HookInventory
        : await codexHookInventory(this.cwd(entry), selected);
      if (selected) await this.reloadHooks(selected.map(item => item.key), inventory.data[0].warnings, live ? chatId : undefined);
      return inventory;
    };
    return selected === undefined ? action() : this.writeIn(chatId, action);
  }
  /**
   * A user's message to a sub-agent, through its CLI's own means: Codex's sub-agent thread, as the Codex
   * app messages one (`turn/steer`, else `turn/start`, with its images as Codex's input takes them). Claude Code takes none
   * from a host such as Poly (`src/claude.ts`, `taskInfo`). Nothing of Poly's goes with it: the user's words and images
   * alone. It shows in the sub-agent's own conversation, read from its CLI's record, and so is not written into the
   * chat's log.
   */
  async messageSubagent(chatId: string, subId: string, text: string, images: string[] = []): Promise<void> {
    // No Poly-imposed length cap; the CLI's own input path enforces its own.
    const words = typeof text === 'string' ? text : '';
    const files = Array.isArray(images) ? images : [];
    if (!words.trim() && !files.length) throw invalid('Write a message.');
    await this.cuaStream.clearKilledForUserTurn();
    const entry = this.entry(chatId);
    const { agent, name, session } = this.subagentOf(entry, subId);
    if (agent === 'claude') throw invalid('A Claude Code sub-agent is messaged in its own session.');
    if (agent !== 'codex' && agent !== 'antigravity') throw invalid(`${this.name(agent)} takes no message for its sub-agents.`);
    const paths = files.map(file => this.imageFile(entry, file));
    if (agent === 'antigravity') {
      const key = `${chatId}\0${subId}`;
      const prev = this.offlineSubLocks.get(key) ?? Promise.resolve();
      let release!: () => void;
      const mine = new Promise<void>(resolve => { release = resolve; });
      const chain = prev.then(() => mine);
      this.offlineSubLocks.set(key, chain);
      await prev;
      try {
        await this.writeIn(chatId, async () => {
          let existing = this.offlineSubs.get(key);
          const sameSession = session !== null && stateOf(derive(this.facts(entry)), 'antigravity').session === session;
          const live = !existing && sameSession && [...this.procs].some(proc => proc.chat === chatId && proc.agent === 'antigravity' && !proc.exiting && !proc.closing && proc.child.connected);
          if (live) {
            await this.control(chatId, 'message-subagent', { arg: subId, value: words, ...(paths.length ? { images: paths } : {}) }, 'antigravity');
            return;
          }
          if (existing) {
            if (existing.handle.stopping) {
              await existing.handle.done;
              existing = undefined;
            } else {
              try {
                await existing.handle.prompt(words, paths);
                this.touched(entry);
                return;
              } catch (error) {
                if (!existing.handle.stopping && (error as Error).message !== 'The sub-agent process is closing; send again.') throw error;
                await existing.handle.done;
                existing = undefined;
              }
            }
          }
          if (this.closed || !this.holds(entry) || entry.meta.archived) return;
          const info = this.infos.find(item => item.id === 'antigravity');
          const bin = this.settingsService.program('antigravity') || info?.command;
          if (!bin) throw new PolyError('not-installed', 'Antigravity\'s command was not found on the login shell\'s PATH.');
          const selection = derive(this.facts(entry)).selection;
          const asked = new Set<string>();
          const subWorkspace = session ? antigravitySubagentInfo(session, subId)?.workspace : null;
          const subCwd = subWorkspace && isDirectory(subWorkspace) ? subWorkspace : this.cwd(entry);
          let handle: OfflineSubagentHandle;
          try {
            handle = await messageAntigravitySubagent(bin, info?.args ?? ['acp'], subCwd, subId, words, paths, {
              approvalPolicy: selection?.approval,
              mode: selection?.access,
              plan: selection?.plan === true,
              ask: request => this.offlineAsk(entry, request, asked),
            });
          } catch (error) {
            this.dropOfflineAsks(entry, asked);
            throw error;
          }
          if (this.closed || !this.holds(entry) || entry.meta.archived) {
            handle.close();
            this.dropOfflineAsks(entry, asked);
            return;
          }
          this.offlineSubs.set(key, { chatId, subId, title: name || subId.slice(0, 8), cwd: subCwd, startedAt: new Date().toISOString(), handle });
          this.touched(entry);
          void handle.done.finally(() => {
            if (this.offlineSubs.get(key)?.handle === handle) this.offlineSubs.delete(key);
            // What it asked and was not answered waits no more: its process has gone.
            this.dropOfflineAsks(entry, asked);
            if (!this.closed) this.touched(entry);
          });
        });
      } finally {
        release();
        if (this.offlineSubLocks.get(key) === chain) this.offlineSubLocks.delete(key);
      }
      return;
    }
    await this.writeIn(chatId, () => this.control(chatId, 'message-subagent', { arg: subId, value: words, ...(paths.length ? { images: paths } : {}) }, agent));
  }
  async approveDenied(chatId: string, reviewId: string): Promise<void> {
    const entry = this.entry(chatId);
    const record = this.facts(entry).findLast(record => record.type === 'message' && record.autoReview?.id === reviewId);
    const review = record?.type === 'message' ? record.autoReview : null;
    if (!review || review.status !== 'denied' || review.approved) throw invalid('This denial is no longer available for approval.');
    const session = stateOf(derive(this.facts(entry)), 'codex').session;
    const sub = this.openCodexSubagents(entry).has(review.threadId);
    if (session !== review.threadId && !sub) throw invalid('This denial belongs to an unavailable Codex session.');
    await this.writeIn(chatId, async () => {
      const live = [...this.procs].some(proc => proc.chat === chatId && proc.agent === 'codex' && !proc.exiting && !proc.closing);
      if (live) await this.control(chatId, 'approve-denied', { value: JSON.stringify(review.event), sub: review.threadId }, 'codex');
      else await approveCodexDenial(this.cwd(entry), review.threadId, review.event);
      this.append(entry, { type: 'message', id: randomUUID(), turn: record!.type === 'message' ? record!.turn : null,
        agent: 'codex', role: 'notice', text: 'Approval recorded for one retry. The retry still goes through Auto-review.', autoReview: { ...review, approved: true } });
    });
  }
  // ---- Projects (delegated to ProjectService) -----------------------------------------------------------------------

  projects(): Project[] { return this.projectService.projects(); }
  addProject(folder: string, name?: string, options: { folders?: string[]; connection?: string; source?: string } = {}): Project {
    return this.projectService.addProject(folder, name, options);
  }
  updateProject(id: string, patch: Partial<Pick<Project, 'name' | 'pinned' | 'order' | 'actions' | 'setup'>> & { folders?: string[]; primary?: string }): Project {
    return this.projectService.updateProject(id, patch);
  }
  removeProject(id: string, options: { stop?: boolean } = {}): void { return this.projectService.removeProject(id, options); }
  restoreProject(id: string): Project { return this.projectService.restoreProject(id); }
  keepRemoteStandalone(machine: string, project: Project): void { this.projectService.keepRemoteStandalone(machine, project); }
  projectAppearance(id: string, value: ProjectAppearance): Project { return this.projectService.projectAppearance(id, value); }
  moveChatProject(chatId: string, target: string | null, folders?: string[]): Promise<{ chat?: ChatSummary; folders?: string[] }> {
    return this.projectService.moveChatProject(chatId, target, folders);
  }
  createStandaloneChat(): ChatSummary { return this.projectService.createStandaloneChat(); }
  createProjectFolder(folder: string, options: { gitInit?: boolean } = {}): Promise<string | null> { return this.projectService.createProjectFolder(folder, options); }
  projectEnvironments(id: string, key?: string): Promise<ReturnType<typeof import('./final-projects/environments.ts').listEnvironments>> {
    return this.projectService.projectEnvironments(id, key);
  }
  projectEnvironment(id: string, value?: unknown): Promise<import('./final-projects/environments.ts').Environment> {
    return this.projectService.projectEnvironment(id, value);
  }
  projectPorts(id: string): Promise<ProjectPorts> { return this.projectService.projectPorts(id); }
  listFolders(given: string): Promise<FolderListing> { return this.projectService.listFolders(given); }
  storageUsage(): Promise<StorageReport> { return this.projectService.storageUsage(); }

  // ---- Import & History (delegated to ReaderPool & HistoryService) --------------------------------------------------

  importSources(from?: 'codex' | 'recent'): Promise<ImportSources> {
    return this.readerPool.read('importSources', from, this.root);
  }
  historyChats(): ChatSummary[] { return this.historyService.historyChats(); }
  historySessions(agent: HistoryAgent): Promise<HistorySession[]> {
    return this.historyService.historySessions(agent);
  }
  historyList(params: HistoryListParams): Promise<HistoryList> {
    return this.historyService.historyList(params);
  }
  deleteSession(session: { agent: HistoryAgent; id: string; folder: string }): Promise<void> {
    return this.historyService.deleteSession(session);
  }
  archiveSession(session: { agent: HistoryAgent; id: string; folder: string }, archived: boolean): Promise<void> {
    return this.historyService.archiveSession(session, archived);
  }
  revealSessionLog(session: { agent: HistoryAgent; id: string; folder: string }): Promise<void> {
    return this.historyService.revealSessionLog(session);
  }
  historyPreview(session: { agent: HistoryAgent; id: string; folder: string }): Promise<{ lastMessage: string | null; lastReply: string | null }> {
    return this.historyService.historyPreview(session);
  }
  continueSession(session: { agent: HistoryAgent; id: string; folder: string }): Promise<ChatSummary> {
    return this.historyService.continueSession(session);
  }
  openSession(session: { agent: HistoryAgent; id: string; folder: string }): Promise<ChatSummary> {
    return this.historyService.openSession(session);
  }
  historyResumeCommand(session: { agent: HistoryAgent; id: string; folder: string }): { command: string } {
    return this.historyService.historyResumeCommand(session);
  }
  historyResume(session: { agent: HistoryAgent; id: string; folder: string }): Promise<{ command: string }> {
    return this.historyService.historyResume(session);
  }

  // ---- Chat branching & forking (delegated to ChatBranchService) ----------------------------------------------------

  continueChat(chatId: string, input: BranchChatInput): Promise<ChatSummary & { draft: string; reference: string; agent: Agent }> {
    return this.branchService.continueChat(chatId, input);
  }
  branchPoints(chatId: string): BranchPoint[] { return this.branchService.branchPoints(chatId); }
  forkChat(chatId: string, input: BranchChatInput): Promise<ChatSummary> { return this.branchService.forkChat(chatId, input); }
  createCompare(input: CompareCreateInput): Promise<CompareCreateResult> { return this.compareService.create(input); }
  compareStatus(group: string): Promise<CompareGroupStatus> { return this.compareService.status(group); }
  sendCompare(group: string, input: CompareSendInput): Promise<CompareSendResult> { return this.compareService.send(group, input); }
  resolveCompare(group: string, input: CompareResolveInput): Promise<CompareResolveResult> { return this.compareService.resolve(group, input); }

  private async discardChat(id: string): Promise<void> {
    const last = this.lastDeleted;
    await this.deleteChat(id, { stop: true }).catch(failure => console.error(`Poly could not remove ${id}:`, (failure as Error).message));
    this.lastDeleted = last;
    closeLog(path.join(this.chatsDir, `${id}.jsonl`));
    closeLog(path.join(this.trashDir, `${id}.jsonl`));
    fs.rmSync(path.join(this.trashDir, `${id}.jsonl`), { force: true });
    fs.rmSync(path.join(this.trashDir, 'attachments', id), { recursive: true, force: true });
  }

  async resumeCommand(chatId: string): Promise<{ command: string }> {
    const entry = this.entry(chatId);
    const procs = [...this.procs].filter(proc => proc.chat === entry.id && !proc.exiting);
    const holding = this.holdingWords(entry);
    if (holding) throw new PolyError('running', holding);
    const agent = entry.agent;
    if (agent !== null && !this.historyService.canResumeInTerminal(agent)) throw invalid(`${this.name(agent)} has no command-line resume command.`);
    const session = this.facts(entry).findLast((record): record is Of<'session'> => record.type === 'session' && record.agent === agent);
    if (agent === null || !session) throw invalid('Nothing to resume yet');
    for (const proc of procs) this.retire(proc);
    await Promise.all(procs.map(proc => proc.done));
    const folder = this.cwd(entry);
    return { command: this.historyService.formatResumeCommand(agent, session.id, isDirectory(folder) ? folder : null) };
  }

  /**
   * Why the chat's session cannot be resumed in a terminal now, naming what holds it (of `agent`, where
   * given): its turn, its background work, its scheduled wake-ups, Remote Control; null where nothing does. One check
   * and one wording for the chat's own Copy resume command and History's.
   */
  private holdingWords(entry: ChatEntry, agent?: Agent): string | null {
    if (entry.run && (agent === undefined || entry.run.agent === agent)) return 'Stop the turn to resume it in a terminal.';
    const procs = [...this.procs].filter(proc => proc.chat === entry.id && !proc.exiting && (agent === undefined || proc.agent === agent));
    const work = procs.flatMap(proc => proc.tasks.filter(running));
    const offlineCount = agent === undefined || agent === 'antigravity'
      ? [...this.offlineSubs.values()].filter(item => item.chatId === entry.id && !work.some(task => task.id === item.subId)).length
      : 0;
    const count = (n: number, one: string, many: string) => (n ? `${n} ${n === 1 ? one : many}` : '');
    const left = [
      count(work.filter(task => task.kind === 'command').length, 'background command', 'background commands'),
      count(work.filter(task => task.kind === 'agent').length + offlineCount, 'sub-agent', 'sub-agents'),
      count(work.filter(task => task.kind === 'task').length, 'background task', 'background tasks'),
      procs.some(proc => proc.scheduled !== 0) ? 'its scheduled wake-ups' : '',
    ].filter(Boolean);
    if (left.length) return `Stop ${left.join(', ')} first: resuming it in a terminal would end that work.`;
    if ((agent === undefined || agent === 'claude') && this.remoteLive(entry)) return 'Turn off Remote Control first: resuming it in a terminal would end it.';
    return null;
  }

  // ---- A chat's MCP servers -----------------------------------------------------------------------------------------

  /** What a chat's agent's CLI reports of its MCP servers, whole, as it last reported them in this run. */
  private reported(entry: ChatEntry, agent: Agent, list: unknown): void {
    if (!Array.isArray(list)) return;
    entry.mcp.set(agent, list.filter(item => item && typeof item.name === 'string' && item.name)
      .map(item => ({ name: String(item.name), status: typeof item.status === 'string' ? item.status : '' })));
    this.touched(entry);
  }

  async mcpServers(chatId: string): Promise<McpServer[]> {
    const entry = this.entry(chatId);
    // Its live process is asked now, by its CLI's own call; without one, what it last reported in this run.
    const live = [...this.procs].find(proc => proc.chat === entry.id && !proc.closing && proc.child.connected);
    if (live) this.reported(entry, live.agent, await this.control(chatId, 'mcp-status', {}, live.agent));
    return this.extras(entry, this.facts(entry)).sources.servers;
  }

  async reconnectMcp(chatId: string, name: string): Promise<void> {
    if (typeof name !== 'string' || !name.trim() || name.length > 200) throw invalid('Name the MCP server to reconnect.');
    const entry = this.entry(chatId);
    if (![...this.procs].some(proc => proc.chat === entry.id && proc.agent === 'claude' && !proc.closing && proc.child.connected)) {
      throw new PolyError('idle', 'Claude is not running in this chat, so its MCP servers cannot be reconnected.');
    }
    await this.control(chatId, 'mcp-reconnect', { arg: name }, 'claude');
    // The servers' states as Claude Code's own /mcp shows them after; the reconnect itself has answered.
    try {
      await this.mcpServers(chatId);
    } catch (error) {
      console.error(`Poly could not read the MCP servers of chat ${chatId} after a reconnect:`, (error as Error).message);
    }
  }

  // ---- Connections (delegated to RemoteService) ---------------------------------------------------------------------

  addConnection(input: Parameters<Engine['addConnection']>[0]): ConnectionStatus { return this.remoteService.addConnection(input); }
  updateConnection(id: string, patch: { name?: string; on?: boolean; stop?: boolean; host?: string; port?: number | null; identityFile?: string | null }): Promise<ConnectionStatus> {
    return this.remoteService.updateConnection(id, patch);
  }
  removeConnection(id: string, options: { stop?: boolean } = {}): Promise<void> { return this.remoteService.removeConnection(id, options); }
  setConnectionColor(id: string, color: string | null): ConnectionStatus { return this.remoteService.setConnectionColor(id, color); }

  // ---- Chats --------------------------------------------------------------------------------------------------------

  private openCodexSubagents(entry: ChatEntry): Map<string, import('./worker-types.ts').TaskInfo> {
    const open = new Map<string, import('./worker-types.ts').TaskInfo>();
    for (const proc of this.procs) {
      if (proc.chat !== entry.id || proc.agent !== 'codex' || proc.exiting) continue;
      for (const task of proc.tasks) {
        if (task.kind === 'agent' && task.canMessage === true) open.set(task.id, task);
      }
    }
    return open;
  }

  private tasks(entry: ChatEntry): BackgroundTask[] {
    const live: BackgroundTask[] = [...this.procs]
      .filter(proc => proc.chat === entry.id && !proc.exiting)
      .flatMap(proc => proc.tasks.filter(running).map(task => {
        // A Claude sub-agent in the background outlives the turn that started it (`claude.ts`): the turn keeps its row.
        const turn = proc.agent === 'claude' && task.kind === 'agent' ? entry.subs.get(task.id)?.turn : undefined;
        return { ...task, agent: proc.agent, ...(turn && turn !== entry.run?.id ? { turn } : {}) };
      }));
    const liveIds = new Set(live.map(task => task.id));
    const waitingSubs = new Set(
      (this.offlineAsks.get(entry.id)?.turn.live.requests ?? [])
        .map(request => request.sub?.id)
        .filter((id): id is string => Boolean(id)),
    );
    for (const item of this.offlineSubs.values()) {
      if (item.chatId !== entry.id || liveIds.has(item.subId)) continue;
      live.push({
        id: item.subId,
        kind: 'agent',
        agent: 'antigravity',
        title: item.title,
        cwd: item.cwd,
        sub: null,
        state: waitingSubs.has(item.subId) ? 'waiting' : 'running',
        stoppable: true,
        output: false,
        startedAt: item.startedAt,
        endedAt: null,
        canMessage: true,
      });
    }
    return live;
  }

  /** What waits for the user: the running turn's approvals and questions, and a sub-agent's from between turns. */
  private requests(entry: ChatEntry): PendingRequest[] {
    return [...(entry.run?.turn.live.requests ?? []), ...(entry.idle?.turn.live.requests ?? []), ...(this.offlineAsks.get(entry.id)?.turn.live.requests ?? [])];
  }

  /**
   * Requests asked by an Antigravity sub-agent messaged while its chat has no process (`messageAntigravitySubagent`),
   * held like between-turn requests (`ChatState.pending`) and answered the same way (`answer`), with the answer
   * routed back to that sub-agent's own process. Poly never answers requests on the user's behalf.
   */
  private readonly offlineAsks = new Map<string, { turn: Turn; replies: Map<string, (answer: ApprovalAnswer) => void> }>();
  /**
   * An ACP agent's context reading sent while no turn of the chat ran (`usage_update` between turns, e.g. after it compacts),
   * by chat and agent, shown over the last turn's until its next turn begins; kept while Poly runs.
   */
  private readonly idleContext = new Map<string, Map<Agent, { context: ContextReading; spend: Spend | null }>>();
  /** Stops hearing ACP agents' `initialize` facts (`onAcpFacts`), at `close`. */
  private readonly unheard: () => void;
  private offlineAsk(entry: ChatEntry, request: ApprovalAsk, asked: Set<string>): Promise<ApprovalAnswer> {
    let held = this.offlineAsks.get(entry.id);
    if (!held) {
      const turn = new Turn({
        id: entry.lastTurn ?? randomUUID(), agent: 'antigravity', name: this.name('antigravity'), project: this.cwd(entry), baseline: null,
        subs: entry.subs, subSteps: entry.subSteps, ended: entry.ended, append: record => { this.append(entry, record); }, moved: () => this.touched(entry, true),
      });
      this.offlineAsks.set(entry.id, held = { turn, replies: new Map() });
    }
    const id = randomUUID();
    asked.add(id);
    return new Promise(resolve => {
      held.replies.set(id, resolve);
      held.turn.live.requests.push(this.pending('antigravity', 'approval', request, id));
      this.touched(entry);
      this.syncChildWaiting(entry);
    });
  }
  private dropOfflineAsks(entry: ChatEntry, asked: Set<string>): void {
    const held = this.offlineAsks.get(entry.id);
    if (!held) return;
    held.turn.live.requests = held.turn.live.requests.filter(request => !asked.has(request.id));
    for (const id of asked) held.replies.delete(id);
    if (!held.turn.live.requests.length) this.offlineAsks.delete(entry.id);
    this.syncChildWaiting(entry);
  }

  private projectNameOf(entry: ChatEntry): string | null {
    let raw = '';
    try {
      const project = this.projectService.project(this.projectOf(entry));
      if (project && !project.standalone) {
        const primary = primaryOf(project);
        raw = project.name || (primary ? path.basename(primary) : '');
      }
    } catch {
      raw = '';
    }
    const base = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
    const clean = base.replace(/[\\/]+/g, '').trim().slice(0, 32);
    return clean || null;
  }

  private waitingForOf(entry: ChatEntry): ChatSummary['waitingFor'] {
    const requests = this.requests(entry);
    if (requests.some(request => request.kind !== 'question')) return 'approval';
    if (requests.length > 0) return 'question';
    if (entry.setup?.held?.failed === true) return 'setup';
    if (!entry.run && entry.limited && !entry.keying && this.current.atLimit !== 'stop'
      && this.takeover(derive(this.facts(entry)), entry.chain) !== null) return 'limit';
    return null;
  }

  private waitingCount(): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.meta.archived || !this.projectService.listedEntry(entry)) continue;
      if (this.waitingForOf(entry) !== null) count += 1;
    }
    for (const id of this.remoteWaiting) {
      if (!this.entries.has(id)) count += 1;
    }
    return count;
  }

  private summary(entry: ChatEntry): ChatSummary {
    // A chat stopped at a limit waits for the user while its offer does.
    const offer = !entry.run && entry.limited && !entry.keying && this.current.atLimit !== 'stop' && this.takeover(derive(this.facts(entry)), entry.chain) !== null;
    const requests = this.requests(entry);
    const waitingFor: ChatSummary['waitingFor'] = requests.some(request => request.kind !== 'question')
      ? 'approval'
      : requests.length ? 'question' : entry.setup?.held?.failed === true ? 'setup' : offer ? 'limit' : null;
    const waitingPool = waitingFor === 'approval'
      ? requests.filter(request => request.kind !== 'question')
      : waitingFor === 'question'
        ? requests
        : [];
    const oldestRequest = waitingPool.length > 0
      ? [...waitingPool].sort((a, b) => {
        const ta = typeof a.at === 'string' && !Number.isNaN(Date.parse(a.at)) ? Date.parse(a.at) : Infinity;
        const tb = typeof b.at === 'string' && !Number.isNaN(Date.parse(b.at)) ? Date.parse(b.at) : Infinity;
        return ta - tb;
      })[0]
      : null;
    const waitingRequestId = oldestRequest?.id ?? null;
    const projectName = this.projectNameOf(entry);
    const waitingSince = requests.length > 0
      ? requests
        .map(request => request.at)
        .filter((at): at is string => typeof at === 'string' && at.length > 0 && !Number.isNaN(Date.parse(at)))
        .sort((a, b) => Date.parse(a) - Date.parse(b) || a.localeCompare(b))[0]
      : undefined;
    const work = this.tasks(entry).filter(running);
    // A turn held by its setup script waits for the user, as an approval does, once the script did not end with 0.
    const setup = entry.setup?.held?.failed === true;
    const shells = this.shellsOf(entry.id);
    const forkedFrom = this.forkedFromOf(entry);
    const sideParent = entry.meta.sideParent;
    const parentEntry = sideParent && !sideParent.startsWith('session:') ? this.entries.get(sideParent) : null;
    return {
      id: entry.id, project: this.projectOf(entry), title: this.title(entry), titleBy: entry.meta.title?.by ?? null,
      pinned: entry.meta.pinned, archived: entry.meta.archived, worktree: Boolean(entry.worktree),
      ...(sideParent ? { sideParent, ...(parentEntry ? { sideParentTitle: this.title(parentEntry) } : {}) } : {}),
      // The chat's log path, absolute, on this machine, which an `@` mention of the chat inserts.
      log: entry.file,
      background: work.length, subagents: work.filter(task => task.kind === 'agent').length,
      createdAt: entry.createdAt, updatedAt: entry.updatedAt, status: entry.run ? 'running' : 'idle', agent: entry.agent,
      waiting: requests.length + (setup ? 1 : 0) + (offer ? 1 : 0),
      waitingFor,
      ...(waitingRequestId ? { waitingRequestId } : {}),
      ...(projectName ? { projectName } : {}),
      ...(waitingSince ? { waitingSince } : {}),
      queued: entry.run?.queued.map(item => ({ ...item })) ?? [],
      last: entry.run ? null : lastOf(entry.end),
      empty: this.unsent(entry), tags: this.tagsOf(entry), checkout: this.worktreeService.checkout(entry),
      ...(this.scheduledTasks?.projection(entry.id) ? { schedule: this.scheduledTasks.projection(entry.id) } : {}),
      ...(this.scheduledTasks?.runForTurn(entry.id, entry.lastTurn) ? { scheduledRun: this.scheduledTasks.runForTurn(entry.id, entry.lastTurn) } : {}),
      // The single store of follow-ups queued for after the running turn, which the page keeps no copy of.
      followUps: entry.meta.followUps.map(copyFollowUp), followUpsPaused: entry.meta.followUpsPaused,
      ...(entry.meta.followUpsPaused && entry.meta.followUpsPausedReason ? { followUpsPausedReason: entry.meta.followUpsPausedReason } : {}),
      // The pull request of the chat's folder's branch as Checks last read it in this run (`prOf`: a lookup, no process).
      pr: prOf(this.cwd(entry), this.gitReviewService.prLink(entry.id)),
      // Optional summary fields (terminal count, turn start time, fork source, task progress, terminal wait): included only when non-empty.
      ...(shells ? { terminals: shells } : {}),
      ...(entry.run ? { since: entry.run.turn.live.startedAt } : {}),
      ...(forkedFrom ? { forkedFrom } : {}),
      ...(entry.meta.compare ? { compare: entry.meta.compare } : {}),
      ...(entry.meta.remote ? { remote: { on: entry.meta.remote.on, url: entry.meta.remote.url, state: entry.meta.remote.state } } : {}),
      ...(() => {
        const progress = entry.run ? planProgressOf(entry.run.turn.live.plan) : (entry.planProgress ?? null);
        return progress ? { planProgress: progress } : {};
      })(),
      ...(() => {
        const wait = this.terminals?.waitingFor(entry.id) ?? null;
        return wait ? { terminalWaiting: wait } : {};
      })(),
      // Single check for work still running, used by Archive and Delete confirmation prompts.
      ...(this.chatWork(entry) ? { holdsWork: true } : {}),
    };
  }

  /** The fork's source by its current title when it is still a chat, else as it was named at the fork. */
  private forkedFromOf(entry: ChatEntry): ChatSummary['forkedFrom'] {
    const from = entry.meta.forkedFrom;
    if (!from) return null;
    const source = this.entries.get(from.chat);
    return source ? { chat: from.chat, title: this.title(source), forked: Boolean(source.meta.forkedFrom) } : { ...from };
  }

  /**
   * True when the chat has no user message yet, is not in its own worktree (which keeps its row regardless),
   * has no turn (so a detached review's chat, whose turn carries no message, keeps its row too), and has no shell
   * (so a chat used only for terminals stays listed while it has one).
   */
  private unsent(entry: ChatEntry): boolean {
    return entry.first === null && entry.worktree === null && entry.lastTurn === null && !entry.meta.promotedFrom && !this.shellsOf(entry.id);
  }

  /** The chat's shells, plus any tabs kept from before a restart not opened again yet (`keptCount`). */
  private shellsOf(chatId: string): number {
    if (!this.terminals) return 0;
    const kept = (this.terminals as unknown as { keptCount?: (chat: string) => number }).keptCount;
    return this.terminals.list(chatId).length + (kept ? kept.call(this.terminals, chatId) : 0);
  }

  /** The chat's tags that the user's tag list still holds, in that list's order. */
  private tagsOf(entry: ChatEntry): string[] {
    const ids = new Set(entry.meta.tags);
    return this.current.tags.filter(tag => ids.has(tag.id)).map(tag => tag.id);
  }

  private sourceFiles(records: LogRecord[]): SourceFileActivity[] {
    const files = new Map<string, SourceFileActivity>();
    const add = (file: unknown, activity: SourceFileActivity['activity']) => {
      if (typeof file !== 'string' || !file || file.includes('\0')) return;
      files.set(`${activity}\0${file}`, { path: file, activity });
    };
    for (const record of records) {
      if (record.type !== 'step' || record.status !== 'ok') continue;
      for (const file of record.sourceReads || []) add(file, 'read');
      for (const file of record.files || []) add(file.to || file.path, file.kind === 'add' ? 'created' : file.kind === 'delete' ? 'deleted' : 'changed');
      const input = record.input as Record<string, unknown> | null;
      if (input && !input.shortened && record.agent === 'claude' && ['Read', 'NotebookRead'].includes(record.title)) {
        add(input.file_path || input.notebook_path, 'read');
      }
      if (record.kind === 'image' && input) add(input.path, 'read');
    }
    return [...files.values()];
  }

  chatLocations(chatId: string): { folder: string; conversation: string; link: string } {
    const entry = this.entry(chatId);
    expandLog(entry.file);
    return { folder: this.cwd(entry), conversation: entry.file, link: `poly://threads/${encodeURIComponent(entry.id)}` };
  }

  chats(id: string, options: { archived?: boolean; sides?: boolean } = {}): ChatSummary[] {
    this.projectService.project(id);
    const archived = options?.archived === true;
    // A side chat is kept with its chat and listed only where asked (`sides`, the project list's payload): the page
    // keeps it apart from the rows and draws it under its chat where the sidebar's option asks (`core.js`, `sidebar.js`).
    // One of a History session (`session:`) has no chat to stand under.
    const listed = (entry: ChatEntry) => !entry.meta.sideParent || (options.sides === true && this.entries.has(entry.meta.sideParent));
    return [...this.entries.values()].filter(entry => this.projectOf(entry) === id && entry.meta.archived === archived && listed(entry))
      .map(entry => this.summary(entry)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  private newChat(folder: string, worktree: Worktree | null, chat: string = randomUUID()): ChatEntry {
    const entry: ChatEntry = {
      id: chat, file: path.join(this.chatsDir, `${chat}.jsonl`), project: folder, worktree, createdAt: '', updatedAt: '', lastSeq: 0, size: 0,
      metaAt: null, first: null, meta: { title: null, pinned: false, archived: false, tags: [], followUps: [], followUpsPaused: false },
      lastTurn: null, end: null, agent: null, chain: [],
      limited: false, records: null, run: null, steers: new Map(), questions: new Map(), subs: new Map(), subSteps: new Map(), ended: new Set(), idle: null, outputs: new Map(),
      mcp: new Map(), commands: new Map(), setup: null, handed: false,
    };
    this.entries.set(chat, entry);
    try {
      this.append(entry, { type: 'chat', id: chat, project: folder, ...(worktree ? { worktree } : {}) });
    } catch (error) {
      this.entries.delete(chat);
      throw error;
    }
    this.index();
    return entry;
  }

  // ---- Worktrees & Git/PR Review (delegated to WorktreeService & GitReviewService) ----------------------------------

  worktreeStart(id: string): Promise<WorktreeStart> { return this.worktreeService.worktreeStart(id); }
  createChat(id: string, options: CreateChatOptions = {}): Promise<ChatSummary> { return this.worktreeService.createChat(id, options); }
  listProjectPrs(projectId: string, query?: string): Promise<PullRequestSummary[]> { return this.worktreeService.listProjectPrs(projectId, query); }
  createPrChat(projectId: string, prRef: string, options?: { setup?: string; noSetup?: boolean }): Promise<ChatSummary> { return this.worktreeService.createPrChat(projectId, prRef, options); }
  listGithubRepos(limit?: number): Promise<GithubRepository[]> { return listGithubRepos(limit); }
  async cloneProject(input: CloneRepoInput): Promise<Project> {
    const cloned = await cloneRepository(input);
    return this.projectService.addProject(cloned.path);
  }
  reviewWorktrees(): ReturnType<Engine['reviewWorktrees']> { return this.worktreeService.reviewWorktrees(); }
  createReviewWorktreeChat(id: string): Promise<ChatSummary> { return this.worktreeService.createReviewWorktreeChat(id); }
  deleteReviewWorktree(id: string, options?: { safeOnly?: boolean }): Promise<void> { return this.worktreeService.deleteReviewWorktree(id, options); }
  reviewIdle(folder: WorkFolder): void { this.worktreeService.reviewIdle(folder); }
  worktreeState(chatId: string): Promise<WorktreeState> { return this.worktreeService.worktreeState(chatId); }
  async restoreWorktree(chatId: string): Promise<ChatSummary> {
    const result = await this.worktreeService.restoreWorktree(chatId);
    this.dirCache.clear();
    return result;
  }
  async moveChatFolder(chatId: string, given: string, options?: { stop?: boolean }): Promise<ChatSummary> {
    const result = await this.worktreeService.moveChatFolder(chatId, given, options);
    this.dirCache.clear();
    return result;
  }
  writeIn<T>(chatId: string | null, write: () => Promise<T> | T): Promise<T> { return this.worktreeService.writeIn(chatId, write); }
  projectTrees(projectId: string): Promise<ProjectTree[]> { return this.worktreeService.projectTrees(projectId); }
  createChatIn(projectId: string, folder: string): Promise<ChatSummary> { return this.worktreeService.createChatIn(projectId, folder); }
  async handoff(chatId: string, input: HandoffInput): Promise<ChatSummary> {
    const result = await this.worktreeService.handoff(chatId, input);
    this.dirCache.clear();
    return result;
  }

  reviewDetail(folder: WorkFolder, url: string) { return this.gitReviewService.reviewDetail(folder, url); }
  writeReview(folder: WorkFolder, input: ReviewWrite) { return this.gitReviewService.writeReview(folder, input); }
  reviewInstructions(): string { return this.gitReviewService.reviewInstructions(); }
  saveReviewInstructions(text: string): void { this.gitReviewService.saveReviewInstructions(text); }
  attachPr(folder: WorkFolder, chatId: string, url: string | null): Promise<void> { return this.gitReviewService.attachPr(folder, chatId, url); }
  checksReading(folder: WorkFolder, chatId: string | null, refresh: boolean) { return this.gitReviewService.checksReading(folder, chatId, refresh); }
  linkedPrComments(folder: WorkFolder, chatId: string | null) { return this.gitReviewService.linkedPrComments(folder, chatId); }
  prContext(folder: WorkFolder, url: string) { return this.gitReviewService.prContext(folder, url); }
  actPr(folder: WorkFolder, input: PrAction & { deleteWorkspace?: boolean }, chatId: string | null): Promise<PrActionResult> {
    return this.gitReviewService.actPr(folder, input, chatId);
  }
  prBases(folder: WorkFolder) { return this.gitReviewService.prBases(folder); }
  createPr(folder: WorkFolder, input: PrInput & { includeLocal?: boolean; message?: string }) { return this.gitReviewService.createPr(folder, input); }
  gitReviewDisplay(folder: WorkFolder, query: Parameters<Engine['gitReviewDisplay']>[1]): ReturnType<Engine['gitReviewDisplay']> {
    return this.gitReviewService.gitReviewDisplay(folder, query);
  }
  gitApplyCommand(folder: WorkFolder, query: Parameters<Engine['gitApplyCommand']>[1]): ReturnType<Engine['gitApplyCommand']> {
    return this.gitReviewService.gitApplyCommand(folder, query);
  }
  gitReviewPdf(folder: WorkFolder, input: Parameters<Engine['gitReviewPdf']>[1]): ReturnType<Engine['gitReviewPdf']> {
    return this.gitReviewService.gitReviewPdf(folder, input);
  }
  gitReviewCommit(folder: WorkFolder, input: Parameters<Engine['gitReviewCommit']>[1]): ReturnType<Engine['gitReviewCommit']> {
    return this.gitReviewService.gitReviewCommit(folder, input);
  }
  gitReviewRemote(folder: WorkFolder, action: 'push' | 'sync'): Promise<void> { return this.gitReviewService.gitReviewRemote(folder, action); }
  gitInit(folder: WorkFolder): Promise<void> { return this.gitReviewService.gitInit(folder); }
  gitPatch(folder: WorkFolder, query: { source: GitPatchSource; ref?: string }): Promise<GitPatch> { return this.gitReviewService.gitPatch(folder, query); }
  gitContents(folder: WorkFolder, query: { path: string; oldPath?: string; source: GitPatchSource; ref?: string }): Promise<GitContents> {
    return this.gitReviewService.gitContents(folder, query);
  }
  gitHunk(folder: WorkFolder, input: HunkInput): Promise<void> { return this.gitReviewService.gitHunk(folder, input); }
  prComments(folder: WorkFolder): Promise<{ comments: PrComment[] }> { return this.gitReviewService.prComments(folder); }
  fileBlame(folder: WorkFolder, relative: string) { return this.gitReviewService.fileBlame(folder, relative); }
  fileTerminalEditor(folder: WorkFolder, relative: string, app: string): Promise<void> { return this.gitReviewService.fileTerminalEditor(folder, relative, app); }
  fileGithub(folder: WorkFolder, relative: string): Promise<string> { return this.gitReviewService.fileGithub(folder, relative); }
  fileRepositoryPath(folder: WorkFolder, relative: string): Promise<string> { return this.gitReviewService.fileRepositoryPath(folder, relative); }
  terminalShells(): string[] { return this.gitReviewService.terminalShells(); }

  // ---- A new worktree's setup script ---------------------------------------------------------------------------------

  /**
   * Runs the project's setup script in the chat's new worktree, in a terminal tab "Setup" placed like any terminal of the
   * chat, run by Bash as the Codex app runs one (`src/terminal.ts`, `open`), in the worktree's folder, with the
   * engine's environment and `CODEX_SOURCE_TREE_PATH` (the project folder the worktree was made from) and
   * `CODEX_WORKTREE_PATH` (the worktree folder). The chat's first turn waits for it (`gated`). A shell that cannot start
   * fails creation in node-pty's words, with the chat still created.
   */
  private runSetup(entry: ChatEntry, script: string): void {
    const cwd = this.cwd(entry);
    const terminal = this.terminals.open(entry.id, {
      cwd, cols: 100, rows: 30, script, title: 'Setup', env: { CODEX_SOURCE_TREE_PATH: entry.project, CODEX_WORKTREE_PATH: cwd },
    });
    entry.setup = { terminal: terminal.id, code: null, released: false, held: null };
    this.setupChanged(entry);
  }

  /**
   * The setup script's state, kept in the log with the chat's whole meta at each change (`metaRecord`), so that a
   * restart reads it (`open`). Not while Poly is stopping: a script its stopping ends did not finish, as one a crash ends.
   */
  private setupChanged(entry: ChatEntry): void {
    if (!this.closed) this.append(entry, this.metaRecord(entry));
  }

  /** The code the setup script's last run ended with, as its tab shows it now (a Restart runs it again); null while it runs. */
  private setupCode(setup: Setup): number | null {
    if (setup.terminal !== null) {
      try { return this.terminals.info(setup.terminal).exited; } catch { /* Its tab was closed: its end comes to `setupEnded`. */ }
    }
    return setup.code;
  }

  /**
   * A turn's agent starts once its chat's setup script has ended with 0, or at Continue anyway. Until then the turn
   * waits: its phase `setup` while the script runs ("Setting up environment"), and where the script ended otherwise, for
   * the user, as an approval does (`waitingFor: 'setup'`). Only the first turn after the worktree's creation waits: once
   * an agent has started, none waits again. After a restart the same holds, from the log (`open`): a script that never
   * ended runs in no tab, so its turn waits for the user at once; nothing runs the script again automatically.
   */
  private gated(entry: ChatEntry, run: Run, go: () => void): void {
    const setup = entry.setup;
    if (!setup || setup.released) {
      go();
      return;
    }
    const code = this.setupCode(setup);
    if (code === 0) {
      setup.released = true;
      this.setupChanged(entry);
      go();
      return;
    }
    setup.held = { run, go, failed: false };
    run.turn.live.phase = 'setup';
    if (code !== null || setup.terminal === null) this.setupFailed(entry, code);
    else this.touched(entry);
  }

  /**
   * A shell of the engine's ended, or a Restart runs it again (`code` null); where it is a chat's Setup tab, the log
   * keeps it until a turn's agent has started, and its end moves the turn its setup holds.
   */
  private setupEnded(id: string, chatId: string, code: number | null): void {
    const entry = this.entries.get(chatId);
    const setup = entry?.setup;
    if (!entry || !setup || setup.terminal !== id) return;
    setup.code = code;
    if (setup.released) return;
    const held = setup.held;
    // A Restart changes no turn, and a turn already waiting for the user waits on, whatever a Restart of the script does.
    const moves = code !== null && held !== null && !held.failed && !held.run.finished;
    if (moves && code === 0) {
      this.release(entry);
      return;
    }
    this.setupChanged(entry);
    if (moves) this.setupFailed(entry, code);
  }

  /**
   * The script ended otherwise than with 0, or, read at start, never ended (`code` null): the turn waits for the
   * user, with one line in the conversation, an error of Poly's own under that turn, as a turn's failure is written
   * (`src/turn.ts`, `reportError`): "Worktree setup failed" or, for a script Poly's stopping cut short,
   * "The setup script did not finish.". The agent of the turn never reads it: its prompt was made before (`begin`);
   * at a later switch the note holds it as "Poly, error", as it holds every line of the log's.
   */
  private setupFailed(entry: ChatEntry, code: number | null): void {
    const held = entry.setup?.held;
    if (!held) return;
    held.failed = true;
    const ended = code === null ? 'did not finish' : `exited with code ${code}`;
    this.append(entry, {
      type: 'message', id: randomUUID(), turn: held.run.id, role: 'error', agent: null, text: `Worktree setup failed. The setup script ${ended}.`,
    });
    this.syncChildWaiting(entry);
  }

  /** The turn the setup held starts its agent, and no turn of the chat waits for its setup again. */
  private release(entry: ChatEntry): void {
    const setup = entry.setup;
    const held = setup?.held;
    if (!setup || !held) return;
    setup.held = null;
    setup.released = true;
    this.setupChanged(entry);
    if (held.run.finished) return;
    held.run.turn.live.phase = 'starting';
    this.touched(entry);
    this.syncChildWaiting(entry);
    try {
      held.go();
    } catch (error) {
      this.fail(entry, held.run, error as Error);
    }
  }

  continueSetup(chatId: string): void {
    const entry = this.entry(chatId);
    if (!entry.setup?.held?.failed) throw new PolyError('not-found', 'No turn waits for the setup script.');
    this.release(entry);
  }

  /**
   * A rename by the user, a pin, the archived state, or the chat's tags. Archiving ends the
   * chat's process and shells and removes its worktree, asking nothing about its changes; while a turn runs it is
   * refused unless `stop` is set (the page asks first). The chat is archived whether or not the removal went through; one that
   * stopped keeps the worktree, and the engine's log says which chat and why.
   */
  async updateChat(
    chatId: string,
    patch: { title?: string; pinned?: boolean; archived?: boolean; tags?: string[]; stop?: boolean },
    onWorktreeRefused?: (reason: string) => void,
  ): Promise<ChatSummary> {
    const entry = this.entry(chatId);
    if (!patch || typeof patch !== 'object') throw invalid('Send an object.');
    const { title, pinned, archived, tags } = patch;
    if (pinned === true && this.worktreeService.isCheckoutGuarded(this.cwd(entry))) throw new PolyError('unavailable', CLEANUP);
    if (title !== undefined && (typeof title !== 'string' || !title.trim() || title.length > 200)) throw invalid('A title is 1 to 200 characters.');
    if (pinned !== undefined && typeof pinned !== 'boolean') throw invalid('A chat is pinned or not.');
    if (archived !== undefined && typeof archived !== 'boolean') throw invalid('A chat is archived or not.');
    if (tags !== undefined && (!Array.isArray(tags) || tags.length > 200 || !tags.every(tag => typeof tag === 'string' && tag.length <= 100))) {
      throw invalid('A chat\'s tags are the ids of the user\'s tags.');
    }
    const change: Partial<Meta> = {};
    if (title !== undefined) change.title = { text: title.trim(), by: 'owner' };
    if (pinned !== undefined) change.pinned = pinned;
    // The ids the user's list holds, once each; any number.
    if (tags !== undefined) change.tags = [...new Set(tags)].filter(tag => this.current.tags.some(item => item.id === tag));
    if (archived === true && !entry.meta.archived) {
      // Single test for work still running (`chatWork`); when `stop` is set, stops it before archiving.
      if (this.chatWork(entry) && patch.stop !== true) throw new PolyError('running', 'Archiving will stop any ongoing work.');
      if (entry.run) this.stopRun(entry, entry.run);
      await this.stopWork(entry);
      // Archive side chats along with their parent, ending their processes; hold scheduled tasks.
      for (const side of this.sidesEntries(entry.id)) {
        if (side.run) this.stopRun(side, side.run);
        // End its process too, including any running one.
        const procs = [...this.procs].filter(proc => proc.chat === side.id && !proc.exiting);
        for (const proc of procs) this.retire(proc);
        await this.stopWork(side);
        if (!side.meta.archived) this.setMeta(side, { archived: true });
        this.mailbox.forget(side.id);
      }
      this.mailbox.forget(entry.id);
      this.holdSchedules(entry);
      const stopped = await this.worktreeService.removeWorktree(entry.id, 'archive');
      if (stopped !== null) {
        this.worktreeService.worktreeNotice(entry.id, stopped);
        onWorktreeRefused?.(stopped);
      }
      change.archived = true;
    } else if (archived === false && entry.meta.archived) {
      change.archived = false;
      for (const side of this.sidesEntries(entry.id)) if (side.meta.archived) this.setMeta(side, { archived: false });
      this.releaseSchedules(entry);
    }
    if (Object.keys(change).length) {
      this.setMeta(entry, change);
    }
    // The person's rename reaches the CLI's own session too, as its own rename does (`nameSessions`); the chat answers at once.
    if (change.title) void this.nameSessions(entry, change.title.text);
    if (change.archived !== undefined) this.index();
    return this.summary(entry);
  }

  /**
   * Moves the chat's log to `trash/`, with its images, and ends its process and shells. Its worktree is removed
   * first, asking nothing about its changes; where the removal stops, the delete is refused in its words and the
   * chat stays as it was, its processes and shells ended. Its snapshot's ref stays in the repository.
   */
  async deleteChat(chatId: string, options: { stop?: boolean } = {}): Promise<{ failed: { agent: Agent; id: string; error: string }[] }> {
    const check = this.entry(chatId);
    // Single test for work still running (`chatWork`); when `stop` is set, the delete stops it.
    if (this.chatWork(check) && options.stop !== true) throw new PolyError('running', 'Deleting will stop any ongoing work.');
    if (check.run) this.stopRun(check, check.run);
    await this.stopWork(check);
    for (const side of this.sidesEntries(chatId)) if (side.run) this.stopRun(side, side.run);
    // Undo brings the chat back with the side chats deleted with it (`restoreDeletedChat`).
    const sides = [...this.entries.values()].filter(entry => entry.meta.sideParent === chatId).map(entry => entry.id);
    await this.branchService.closeSidesOf(chatId);
    const stopped = await this.worktreeService.removeWorktree(check.id, 'delete');
    if (stopped !== null) {
      this.worktreeService.worktreeNotice(check.id, stopped);
      throw Object.assign(new Error(stopped), { status: 409 });
    }
    // Decided again after the removal: the chat goes from every list at once, and takes no more turns.
    const entry = this.entry(chatId);
    if (entry.run) throw new PolyError('running', 'Stop the turn before deleting this chat.');
    // Only when the opt-in setting is on, delete the CLI sessions referenced in the chat's log through each CLI once no
    // other chat references them; record `sessions-deleted` so a restored chat starts fresh sessions with the handoff
    // note (`derive`), including any fork opened by Remote Control (`remote-fork`).
    // An ACP agent's where its last `initialize` offered `session/delete` (`AgentInfo.session`).
    const deletes = (agent: Agent) => agent === 'claude' || agent === 'codex' || agent === 'antigravity'
      || this.settingsService.agents().find(info => info.id === agent)?.session?.delete === true;
    const sessions = this.current.deleteAgentHistory === true
      ? [...new Map(this.facts(entry).flatMap(record => ((record.type === 'session' || record.type === 'remote-fork') && !isTranscript(record.id) && deletes(record.agent)
        ? [[record.id, { agent: record.agent as HistoryAgent, id: record.id }] as const] : []))).values()]
      : [];
    const folder = this.cwd(entry);
    // Hold scheduled tasks only once nothing can refuse the delete.
    this.holdSchedules(entry);
    if (sessions.length) this.append(entry, { type: 'sessions-deleted' });
    this.entries.delete(chatId);
    this.pages.delete(entry);
    this.polledOnly.delete(entry);
    this.chatCache.delete(entry);
    this.noteStates.delete(entry);
    for (const child of this.entries.values()) {
      if (child.meta.promotedFrom === entry.id) {
        if (fs.existsSync(this.recordFile(child))) this.writeRecord(child);
        this.touched(child);
      }
    }
    clearTimeout(entry.liveTimer);
    this.rewindService.forget(chatId);
    this.mailbox.forget(chatId);
    this.lastSummaries.delete(chatId);
    this.remoteWaiting.delete(chatId);
    this.unreadService?.forget(chatId);
    for (const [id, kept] of this.mailboxHops) if (kept.chat === chatId) this.mailboxHops.delete(id);
    // A deleted chat's sessions are held by no log: History reads the logs again when it is next entered.
    if (entry.lastTurn !== null) this.historyService.invalidateHeld();
    for (const proc of this.procs) if (proc.chat === entry.id) this.retire(proc);
    void this.terminals.endFor(entry.id);
    this.index();
    closeLog(entry.file);
    fs.mkdirSync(path.join(this.trashDir, 'attachments'), { recursive: true, mode: 0o700 });
    fs.renameSync(entry.file, path.join(this.trashDir, `${entry.id}.jsonl`));
    fs.rmSync(this.recordFile(entry), { force: true });
    try {
      fs.renameSync(this.attachments(entry), path.join(this.trashDir, 'attachments', entry.id));
    } catch (error) {
      // A chat that never had an image has no folder of them.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (!entry.meta.sideParent) this.lastDeleted = { id: entry.id, sides };
    else {
      // Drop it from the parent's Agents section immediately.
      const parent = this.entries.get(entry.meta.sideParent);
      if (parent) this.touched(parent);
    }
    const failed: { agent: Agent; id: string; error: string }[] = [];
    if (sessions.length) {
      const held = await this.historyService.heldSessions();
      for (const session of sessions) {
        if (held.has(session.id)) continue;
        const info = isNative(session.agent) || session.agent === 'antigravity' ? null : this.infos.find(item => item.id === session.agent);
        const acp = info?.command ? { bin: info.command, args: [...info.args] } : null;
        try { await this.readerPool.read('deleteSession', session.agent, session.id, folder, session.agent === 'antigravity' ? this.settingsService.program('antigravity') : undefined, acp); }
        catch (error) { failed.push({ ...session, error: (error as Error).message }); }
      }
      await this.historyService.forget(sessions.map(session => session.agent));
    }
    return { failed };
  }

  /**
   * Claude Code's Remote Control (`/remote-control`): on or off by the CLI's own request, in the chat's
   * live Claude process, where it lives and ends. With none, Poly starts one on the chat's Claude session with no prompt
   * (it reaches no model) and turns it on at once, as the CLI's `/rc` acts. Off is taken on any chat. Codex's remote use is
   * the Codex app's, through the managed daemon Poly never starts; an ACP agent has none. On waits first while the chat's
   * last Claude process is still ending, or a turn's new one is starting (`claudeWaits`), so that no second process is
   * started on the session.
   */
  async remoteControl(chatId: string, on: boolean): Promise<ChatSummary> {
    if (typeof on !== 'boolean') throw invalid('Remote Control is on or off.');
    let entry = on ? this.unarchivedEntry(chatId) : this.entry(chatId);
    let live = this.claudeProc(entry);
    if (!on) {
      // Where the CLI did not accept "off", its process is ended, and Remote Control with it; `exited` says so.
      if (live) {
        const answer = await this.control(chatId, 'remote-control', { value: 'off' }, 'claude').then(value => value as { on?: boolean; error?: string } | undefined, () => null);
        if (!answer || answer.error || answer.on !== false) {
          if (live.run) this.stopRun(entry, live.run);
          this.retire(live);
          await live.done;
        }
      }
      if (entry.meta.remote) this.setMeta(entry, { remote: { on: false, url: null, state: null } });
      this.touched(entry);
      return this.summary(entry);
    }
    const claude = (chat: ChatEntry): Derived => {
      const d = derive(this.facts(chat));
      const agent = chat.run?.agent ?? d.selection?.agent ?? chat.agent;
      if (agent !== 'claude') {
        throw new PolyError('unavailable', agent === 'codex'
          ? "Remote Control is Claude Code's. Codex's own remote use is the Codex app's \"Control this Mac\", for the whole Mac."
          : `${agent ? this.name(agent) : 'This agent'} has no Remote Control.`);
      }
      return d;
    };
    claude(entry);
    // Nothing resumes a session while its last process still runs (`give`): a process started here beside one still ending
    // would be a second on the session, and so would the process a turn waiting for that one then starts. So this waits,
    // as that turn does, and the chat is read again after it: it may be archived, deleted or on another agent, its turn
    // stopped, and a process started meanwhile, the turn's or another request's, is the one Remote Control goes on in.
    // The same while the chat's next note is read for a process started here (`nextNote`), or another request's is.
    for (const until = Date.now() + CONTROL_MS; ;) {
      // Where none lives, what is ending or starting is waited for whole: a turn's new process is the one Remote Control
      // goes on in once it can take a request (`claudeWaits`), not as it appears.
      while (!live) {
        const starting = this.bareStarts.get(chatId);
        // A Claude turn of the chat not yet given a process (`gated`, `launch`) is given one shortly, as one still starting;
        // not one its worktree's setup script holds, for as long as the script runs, which is said at once.
        const unstarted = Boolean(entry.run && entry.run.agent === 'claude' && !entry.run.finished && !entry.run.proc);
        if (unstarted && entry.setup?.held?.run === entry.run) {
          throw new PolyError('running', "This chat's first turn is waiting for its worktree's setup script. Turn Remote Control on once the script has finished.");
        }
        if (!this.claudeWaits(entry) && !starting && !unstarted) {
          live = this.claudeProc(entry);
          break;
        }
        if (!starting && Date.now() >= until) throw new PolyError('running', "Claude Code's process for this chat is still ending or starting. Turn Remote Control on again in a moment.");
        if (starting) await starting;
        else await new Promise(done => setTimeout(done, 50));
        if (this.closed) throw new Error('Poly is shutting down.');
        entry = this.unarchivedEntry(chatId);
        claude(entry);
      }
      if (live) {
        // One started for Remote Control that is still connecting turns it on by itself (`claude.ts`, `config.bare`), and may
        // not take a request yet: a second ask, such as one that waited beside the first, is answered with that.
        if (live.bare && !live.run && entry.meta.remote?.state === 'connecting') return this.summary(entry);
        await this.control(chatId, 'remote-control', { value: 'on' }, 'claude');
        return this.summary(entry);
      }
      // Start on the session the chat's next turn would open, with the note that
      // turn would carry where it would carry one (`nextNote`); the CLI's refusal, if it gives one, is the chat's notice
      // (`claude.ts`, `remoteControl`). Read again once that is known: what changed meanwhile is read anew.
      const reading = this.nextNote(chatId, 'claude');
      const held = reading.then(() => {}, () => {});
      this.bareStarts.set(chatId, held);
      let next: Awaited<typeof reading>;
      try {
        next = await reading;
      } finally {
        if (this.bareStarts.get(chatId) === held) this.bareStarts.delete(chatId);
      }
      if (this.closed) throw new Error('Poly is shutting down.');
      entry = this.unarchivedEntry(chatId);
      const d = claude(entry);
      // A process started meanwhile, or one ending or starting, is waited for and read as above.
      if (this.claudeProc(entry) || this.claudeWaits(entry) || next.running || entry.run) continue;
      const all = this.conversation(entry);
      if (JSON.stringify(this.pick(d, { agent: 'claude' })) !== JSON.stringify(next.selection) || noteBasis(all, derive(all), 'claude') !== next.basis) continue;
      this.startBare(entry, next);
      return this.summary(entry);
    }
  }
  /** The chat's live Claude process, if any. */
  private claudeProc(entry: ChatEntry): Proc | undefined {
    return [...this.procs].find(proc => proc.chat === entry.id && proc.agent === 'claude' && !proc.exiting && !proc.closing && proc.child.connected);
  }
  /**
   * What Remote Control waits for (`remoteControl`): a Claude process of the chat still ending (`retire`, `exited`, or
   * its worker gone and not yet closed), which a turn may be waiting for to start its own (`give`); or that turn's new
   * process, until it takes the CLI's requests, which its worker refuses until the adapter has started
   * (`provider-worker.ts`, `controls`), and which it takes by the time it takes the turn's input (`claude.ts` `begin`,
   * `steerable`). Bounded by `CONTROL_MS`, the wait for a CLI's answer to a request, which covers both in turn: a process
   * told to end is killed by 2 × `KILL_MS` and its group waited for `LEFT_MS` more at most (`escalate`, `exited`), 11 s,
   * only where its CLI ignores both its closed input and SIGTERM; the turn's new process typically takes input about 1 s
   * after start, leaving ~4 s of headroom. Past that nothing has started, and the user is told to ask again: a longer wait
   * would leave the request unanswered, with nothing on screen, for longer.
   */
  private claudeWaits(entry: ChatEntry): boolean {
    const run = entry.run;
    return [...this.procs].some(proc => proc.chat === entry.id && proc.agent === 'claude' && (proc.closing || proc.exiting || !proc.child.connected))
      || Boolean(run && run.agent === 'claude' && run.proc && !run.finished && !run.turn.live.steerable);
  }
  /** Remote Control counts as work only while the process it lives in does. */
  private remoteLive(entry: ChatEntry): boolean {
    return Boolean(entry.meta.remote?.on) && this.claudeProc(entry) !== undefined;
  }
  /**
   * Starts the chat's Claude process on the session its next turn would open, with no prompt (so it reaches no model),
   * idle from its start, turning Remote Control on (`WorkerConfig.bare`). The chat's next turn goes to it where that
   * turn's start would open the same session (`give`, `fresh`). Where that session lacks what the turn would give it
   * (a new one, the whole conversation; a resumed one, what its own record lacks), the process is given that turn's note
   * as it starts (`nextNote`), apart, as a user message that runs no turn (`claude.ts`), before Remote Control goes on,
   * so that a message from another device reaches a session that has the conversation (handoff note whenever a conversation
   * moves into a session that has not seen it). A resumed session is forked for it, under an id of Poly's which the log
   * names at once (`WorkerConfig.fork`, the `remote-fork` record), so that the session the chat's next turn resumes never
   * holds a note no turn of Poly's recorded, and History holds the fork as the chat's. The process holds the note
   * (`Proc.note`) until its first turn records it, from another device (`agentTurn`) or from Poly (`give`), which is given
   * only what its session lacks since the note (`lackedSince`); ended before any turn, the note goes with it, in a session
   * no turn resumes.
   */
  private startBare(entry: ChatEntry, next: { selection: Selection; choice: Choice; text: string; d: Derived; records: LogRecord[] }): void {
    const { selection, choice, text, d, records } = next;
    const session = choice.session === 'resume' ? choice.sessionId : null;
    const bin = resolveBinary('claude');
    if (!bin) throw new PolyError('not-installed', "Claude Code's CLI was not found.");
    const cwd = this.cwd(entry);
    if (!isDirectory(cwd)) throw new PolyError('unavailable', `The chat's folder is missing: ${cwd}`);
    // Written from the log as it stands now (`remoteControl` read it again just before): its last record is where what the
    // session lacks later is read from (`lackedSince`).
    const note: HeldNote | null = choice.brief === 'none' || !text ? null : {
      text, session: choice.session, why: choice.why, brief: choice.brief as 'full' | 'delta', upTo: entry.lastSeq, withdrawn: [...d.withdrawn].sort(), edit: d.edits.claude ?? null, pins: d.pins.map(pin => pin.id),
      // The pins its text carries, where it is the generated note (`noteText`), not the person's edited one.
      sent: d.edits.claude === undefined ? carriedPins(d.pins, choice.why) : [],
    };
    // A resumed session given the note is forked under an id of Poly's (`WorkerConfig.fork`), which the log names at once.
    const fork = note && session && !this.forksAtStart(entry, session) ? randomUUID() : null;
    // A side chat's fork given what it lacks of its parent's conversation takes it to there (`markFork`), as `begin`'s.
    const sideTo = note?.brief === 'delta' && session && this.forksAtStart(entry, session)
      ? (records.findLast(record => (record as { earlier?: number }).earlier !== undefined) as { earlier?: number } | undefined)?.earlier : undefined;
    const config: EngineWorkerConfig = {
      bin, args: [], workspace: cwd, prompt: '', mode: selection.access, approvalPolicy: selection.approval,
      model: selection.model, effort: selection.effort, logPath: this.recordFile(entry),
      ...(this.sideParent(entry) ? { parentLog: this.recordFile(this.sideParent(entry)!) } : {}),
      held: d.held.claude ?? null, own: d.own.claude ?? null, images: [], options: selection.options ?? {}, titleFor: null,
      speed: selection.speed ?? null, plan: selection.plan === true,
      bare: 'remote-control', ranOn: providerOf(selection),
      // The session, its rewind, the folders and Claude in Chrome as the chat's next turn would start with them
      // (`startFields`), which is what lets that turn be this process's (`bareTakes`). A side chat whose first turn has not
      // forked its main chat's session forks it here, and a sub-agent's tab its transcript, as that turn would (`begin`'s
      // `side`), never resuming the main chat's session or the transcript in place.
      ...this.startFields(entry, d, selection, choice, Boolean(session) && this.forksAtStart(entry, session)), ...(sideTo !== undefined ? { sideTo } : {}),
      // A sub-agent's session runs as the agent it is, as its turns start it (`begin`), a start's alone (`claude.ts`).
      ...(entry.meta.subagent?.type ? { agentType: entry.meta.subagent.type } : {}),
      ...(note ? { note: note.text, ...(fork ? { fork } : {}) } : {}),
    };
    const proc = this.spawn(entry, null, config, selection);
    proc.bare = true;
    proc.bareStart = startsOn(config);
    if (note) proc.note = note;
    // Held by the chat in History from its start (`heldSessions`), not listed as a session of no chat's while no turn runs in
    // it; no `session` record, which would move the chat onto it (`derive`).
    if (fork) this.append(entry, { type: 'remote-fork', agent: 'claude', id: fork });
    this.idle(proc);
    this.setMeta(entry, { remote: { on: false, url: null, state: 'connecting' } });
    // Said as the turn that would have started this session says it (`begin`), once, here, and for the person alone: the
    // note was written before them, and is the note of the turn this process takes (`give`), which they would change.
    const tell = (text: string) => this.append(entry, { type: 'message', id: randomUUID(), turn: null, role: 'notice', agent: null, text, displayOnly: true });
    if (note && choice.session === 'new' && this.sideOrigin(entry) === 'gone') {
      tell(entry.meta.sideParent
        ? "Poly cannot find this side chat's main chat, so Claude Code's new session for Remote Control was given only this side chat's own conversation, not the main chat's."
        : "Poly cannot find the chat this conversation branched from, so Claude Code's new session for Remote Control was given only this chat's own conversation.");
    }
    this.touched(entry);
  }

  /**
   * The sessions a side chat (or one promoted before its first turn) holds only for its first turn to fork: its main
   * chat's, named by its import (`createSideConversation`). Once a turn of another agent has made the side chat a session
   * of its own (`sideForked`), a fork of that session would take the main chat's turns since the side chat branched off,
   * and resuming it in place would write the side chat into the main chat's session; so that agent begins a session of
   * its own, given the side chat's conversation (`sessionFor`), as it did before a return resumed a session.
   */
  private borrowed(entry: ChatEntry): ReadonlySet<string> | undefined {
    if (!(entry.meta.sideParent || entry.meta.promotedFrom) || ofSession(entry) || !this.branchService.sideForked(entry)) return undefined;
    const own = this.facts(entry);
    const imported = new Set(own.flatMap(record => (record.type === 'turn' && record.cause === 'import' ? [record.turn] : [])));
    return new Set(own.flatMap(record => (record.type === 'session' && imported.has(record.turn) ? [record.id] : [])));
  }

  /**
   * What the choice of session for a turn of `selection` needs beyond the chat's log (`sessionFor`): its borrowed sessions
   * (`borrowed`), and whether that agent's live process of the chat takes the turn on its own session as `give` hands it
   * one (`keeps`): the only one that can go on in an ACP session its agent cannot open again (`unresumable`), so that
   * where `give` would end it (other folders, Message other chats switched, a mode it cannot change in place) the turn
   * begins a new session, given the whole note, and its agent is never asked to resume.
   */
  private reach(entry: ChatEntry, selection: Selection): Reach {
    // The process `give` looks at: the chat's first of that agent's that is not closing.
    const proc = [...this.procs].find(item => item.chat === entry.id && !item.closing && item.agent === selection.agent);
    const live = proc !== undefined && !proc.exiting && this.keeps(entry, proc, selection, this.projectService.otherFolders(entry), this.cwd(entry));
    return { borrowed: this.borrowed(entry), live: new Set(live ? [selection.agent] : []), ...(!ofSession(entry) && this.forksAtStart(entry, null) ? { fork: true } : {}) };
  }

  /**
   * What of a live process lets `give` hand it a turn of `selection` on its own session: the folders it was started with,
   * Message other chats as it started (or work it holds that an end would cut), the turn's settings taken in place, and
   * neither a key to pick again nor a lost connection. `give` and `reach` decide by this one test.
   */
  private keeps(entry: ChatEntry, live: Proc, selection: Selection, folders: readonly string[], workspace: string): boolean {
    return live.folders.join('\0') === folders.join('\0')
      && ((live.token !== undefined) === this.speaks(entry, live.agent, workspace) || this.holding(live) || live.bare === true)
      && !live.repick && inPlace(live.selection, selection) && live.child.connected;
  }

  /** Whether a start of the chat's agent's process on `session` forks it: a side chat's first (including one promoted before its first turn), or a sub-agent's transcript (`begin`'s `side`). */
  private forksAtStart(entry: ChatEntry, session: string | null): boolean {
    if (entry.meta.sideParent) return ofSession(entry) ? isTranscript(session) : !this.branchService.sideForked(entry);
    return Boolean(entry.meta.promotedFrom && !this.branchService.sideForked(entry));
  }

  /**
   * What of a turn's start decides the session its process opens and whether a live process takes it (`bareTakes`), as
   * `begin` starts it, except for a Codex model's maker (`codexModel`): the agent, the session resumed and where in it
   * (`rewind`: a resumed session that holds a withdrawn turn is taken back to before it; `derive`, `withdrawTurn`),
   * whether it is forked (`side`, `forksAtStart`), the project's other folders that exist (Claude's
   * `--add-dir`; Codex's runtime workspace roots) and Claude in Chrome. `begin` starts each turn with
   * it, `startBare` Remote Control's process, and the Brief tab reads the next send by it (`previewBrief`), so that what
   * the tab says of that process and what `give` does with it come from one place.
   */
  private startFields(entry: ChatEntry, d: Derived, selection: Selection, choice: Choice, side: boolean, forkBefore: WorkerConfig['rewind'] = null): StartFields {
    return {
      provider: selection.agent, sessionId: choice.sessionId, folders: this.projectService.otherFolders(entry),
      rewind: choice.session === 'resume' ? forkBefore ?? d.rewind[selection.agent] ?? null : null,
      ...(side ? { side } : {}),
      ...(selection.agent === 'claude' && this.settingsService.claudeChrome() ? { claudeChrome: true } : {}),
    };
  }

  /**
   * Whether a process started for Remote Control (`startBare`), before its first turn, takes a turn that starts
   * as `start` says, in `selection`: where its own start opened the session that turn's would (`startsOn`: the same
   * session, rewind and fork; a new one where it started on none), and nothing since asks for a process of the turn's own
   * (other folders, another provider, a permission picked, a mode it cannot change in place; as for every live process,
   * `give`). `give` hands it the turn by this, and the Brief tab says what the next send carries by the same
   * (`previewBrief`), so that what the tab shows is what goes.
   */
  private bareTakes(live: Proc, start: StartFields, selection: Selection): boolean {
    return live.bare === true && live.bareStart === startsOn(start) && !live.run && !live.repick && live.child.connected
      && live.folders.join('\0') === start.folders.join('\0') && live.provider === providerKey(start) && inPlace(live.selection, selection);
  }

  /** The chat logs that could not be read at start. */
  unreadableChats(): { file: string; error: string }[] {
    return this.unreadable.map(item => ({ ...item }));
  }

  /**
   * Undo delete (from the notice or ⌘Z): restores the last deleted chat from `trash/`, whole, with its images and its side
   * chats. Its worktree comes back as an archived chat's does (via Restore). Where its sessions were deleted with it, its
   * next turn on each agent begins a new one, given the note (`sessions-deleted`).
   */
  restoreDeletedChat(chatId?: string): ChatSummary {
    const last = this.lastDeleted;
    if (!last || (chatId !== undefined && chatId !== last.id)) throw new PolyError('not-found', 'Only the chat deleted last can be brought back.');
    if (!fs.existsSync(path.join(this.trashDir, `${last.id}.jsonl`))) throw new PolyError('not-found', 'This chat is no longer in Poly\'s trash.');
    for (const id of [last.id, ...last.sides]) {
      const name = `${id}.jsonl`;
      const from = path.join(this.trashDir, name);
      if (!fs.existsSync(from) || this.entries.has(id)) continue;
      fs.renameSync(from, path.join(this.chatsDir, name));
      const images = path.join(this.trashDir, 'attachments', id);
      if (fs.existsSync(images)) {
        fs.mkdirSync(this.attachmentsDir, { recursive: true, mode: 0o700 });
        fs.renameSync(images, path.join(this.attachmentsDir, id));
      }
      this.open(name);
    }
    this.lastDeleted = null;
    this.historyService.invalidateHeld();
    this.releaseSchedules(this.entry(last.id));
    for (const child of this.entries.values()) {
      if (child.meta.promotedFrom === last.id) {
        if (fs.existsSync(this.recordFile(child))) this.writeRecord(child);
        this.touched(child);
      }
    }
    this.index();
    return this.summary(this.entry(last.id));
  }

  /**
   * A chat made by opening a terminal before anything was sent is removed when the user closes its last terminal, as
   * `deleteChat` removes a chat, provided it still holds nothing. The page requests this only for a chat its own terminal
   * made whose box holds no draft (`public/terminals.js`, `closeTab`; `Terminals.close`'s `removeChat`); here, nothing
   * else: no message or turn, no pull request attached (`prLink`), nothing the user set on it (a `meta` record: title,
   * pin, tags). One made in its own worktree keeps its row.
   */
  private lastTerminalClosed(chatId: string): void {
    const entry = this.entries.get(chatId);
    if (!entry || this.closed || entry.run || !this.unsent(entry) || entry.lastTurn !== null) return;
    if (entry.metaAt !== null || this.gitReviewService.prLink(chatId) !== undefined) return;
    // Not a user-initiated delete: keep the last user-deleted chat available for Undo.
    const last = this.lastDeleted;
    this.deleteChat(chatId).then(() => { this.lastDeleted = last; }, error => console.error(`Poly could not remove the empty chat ${chatId}:`, (error as Error).message));
  }

  async search(query: string, options: { projectId?: string; limit?: number } = {}): Promise<SearchHit[]> {
    if (typeof query !== 'string' || !query.trim() || query.length > 200) throw invalid('Search for 1 to 200 characters.');
    const limit = options?.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw invalid('A limit is a whole number from 1 to 200.');
    // The chats of the listed projects (by the project each belongs to), most recently active first; read from the
    // index of their logs, never the logs themselves (`chat-logs.ts`).
    const chats = [...this.entries.values()]
      .filter(entry => this.projectService.listedEntry(entry) && !ofSession(entry) && (options?.projectId === undefined || this.projectOf(entry) === options.projectId))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const byFile = new Map(chats.map(entry => [entry.file, entry]));
    const hits = await this.historyService.searchChats(chats.map(entry => ({ file: entry.file, side: Boolean(entry.meta.sideParent) })), query.trim(), limit);
    return hits.flatMap(hit => {
      const entry = byFile.get(hit.file);
      return entry ? [{
        chat: entry.id, project: this.projectOf(entry), title: this.title(entry), seq: hit.seq, role: hit.role, snippet: hit.snippet, at: hit.at,
        archived: entry.meta.archived, ...(hit.agent ? { agent: hit.agent as Agent } : {}),
      }] : [];
    });
  }


  /**
   * What the chat's Sources panel shows, counted from its log as it is read: its sub-agents that ended,
   * from their `agent` steps; the images attached to its messages, by the names they had; each MCP server its agent
   * called (Claude's `mcp__{server}__{tool}` tools, Codex's calls by the server the step keeps, or by the tool's name in
   * a step written before it kept one) and each its CLI reported in this run, with its state; and each web search's query.
   * The CLIs' built-in tools are not sources.
   */
  /** Pure log-derived portion of `extras`, safe to cache by `(records, lastSeq)` and overlaid with live state per call. */
  private extrasBaseOf(records: LogRecord[]): ExtrasBase {
    const subagents = new Map<string, EndedSubagent>();
    const files: ChatSources['files'] = [];
    const searches: string[] = [];
    const servers = new Map<string, McpServer>();
    const key = (agent: Agent, name: string) => `${agent}\0${agent === 'claude' ? claudeServerName(name) : name}`;
    const server = (agent: Agent, name: string) => {
      const found = servers.get(key(agent, name)) ?? { name, agent, status: null, calls: 0 };
      servers.set(key(agent, name), found);
      return found;
    };
    const query = (input: unknown) => {
      const text = (input as { query?: unknown } | null)?.query;
      if (typeof text === 'string' && text.trim()) searches.push(text.trim());
    };
    const agySessions = new Set<string>();
    for (const record of records) {
      if (record.type === 'session' && record.agent === 'antigravity' && record.id) {
        agySessions.add(record.id);
      }
      if (record.type === 'message' && record.role === 'user' && record.images?.length) {
        record.images.forEach((file, index) => files.push({ file, name: record.imageNames?.[index] || file }));
      }
      if (record.type !== 'step') continue;
      if (record.kind === 'agent') {
        subagents.delete(record.id);
        // Its kind, task, counts and time as its CLI reported them (`src/turn.ts`, `subRecord`).
        const input = record.input && typeof record.input === 'object' ? record.input as Record<string, unknown> : {};
        const text = (value: unknown) => (typeof value === 'string' && value ? value : null);
        const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
        const ms = count((record as { ms?: unknown }).ms);
        subagents.set(record.id, {
          id: record.id, agent: record.agent, name: record.title,
          state: record.status === 'ok' ? 'done' : record.status === 'failed' ? 'failed' : 'stopped',
          startedAt: ms === null ? null : new Date(Date.parse(record.at) - ms).toISOString(), endedAt: record.at,
          type: text(input.type) ?? text(input.path), task: text(input.task),
          tokens: count(record.tokens) ?? count(input.tokens),
          tools: count(record.tools) ?? count(input.tools),
          latest: null, canMessage: record.agent === 'antigravity',
        });
      } else if (record.kind === 'search' && record.agent === 'codex') {
        query(record.input);
      } else if (record.kind === 'tool' && record.agent === 'claude') {
        if (record.title === 'WebSearch') query(record.input);
        // Claude Code's own reading of its tools' names: `mcp`, the server, then the tool.
        const [prefix, name] = record.title.split('__');
        if (prefix === 'mcp' && name) server('claude', name).calls++;
      } else if (record.kind === 'tool' && record.agent === 'codex') {
        server('codex', record.server ?? record.title).calls++;
      } else if (record.kind === 'search' && !isNative(record.agent)) {
        // An ACP agent's `search` call (`turn.ts` `ACP_KINDS`): its query, or the pattern of a search of the files.
        const input = record.input as { query?: unknown; pattern?: unknown } | null;
        query({ query: typeof input?.query === 'string' ? input.query : input?.pattern });
      } else if (record.kind === 'tool' && !isNative(record.agent)) {
        // An ACP agent's `fetch` keeps its address in its input (`url`), listed as Claude's searches are.
        const url = (record.input as { url?: unknown } | null)?.url;
        if (typeof url === 'string' && url.trim()) searches.push(url.trim());
      }
    }
    return { agySessions: [...agySessions], subagents, files, searches, servers, activity: this.sourceFiles(records) };
  }

  private extras(entry: ChatEntry, log: LogRecord[], cachedBase?: ExtrasBase): { subagents: EndedSubagent[]; sources: ChatSources } {
    // A withdrawn turn's images, sub-agents, searches and calls are excluded alongside its conversation.
    const base = cachedBase ?? this.extrasBaseOf(shown(log, withdrawnOf(log)));
    const ended = new Map<string, EndedSubagent>();
    const openCodex = this.openCodexSubagents(entry);
    for (const [id, item] of base.subagents) {
      if (item.agent === 'codex') {
        const liveCodex = openCodex.get(id);
        const codexState: EndedSubagent['state'] | null = liveCodex && !running(liveCodex)
          ? (liveCodex.state === 'done' || liveCodex.state === 'failed' || liveCodex.state === 'stopped' ? liveCodex.state : null)
          : null;
        ended.set(id, {
          ...item,
          state: codexState ?? item.state,
          tokens: liveCodex?.tokens ?? item.tokens,
          tools: liveCodex?.tools ?? item.tools,
          canMessage: Boolean(liveCodex),
        });
      } else {
        ended.set(id, { ...item });
      }
    }
    for (const sessionId of base.agySessions) {
      for (const sub of antigravitySubagentsFor(sessionId)) {
        const prev = ended.get(sub.id);
        if (!prev) ended.set(sub.id, sub);
        else if (sub.endedAt && (!prev.endedAt || Date.parse(sub.endedAt) >= Date.parse(prev.endedAt))) {
          ended.set(sub.id, {
            ...prev,
            state: sub.state,
            endedAt: sub.endedAt,
            tokens: sub.tokens ?? prev.tokens,
            tools: sub.tools ?? prev.tools,
            canMessage: true,
          });
        }
      }
    }
    const servers = new Map<string, McpServer>();
    for (const [k, item] of base.servers) servers.set(k, { ...item });
    const key = (agent: Agent, name: string) => `${agent}\0${agent === 'claude' ? claudeServerName(name) : name}`;
    const server = (agent: Agent, name: string) => {
      const found = servers.get(key(agent, name)) ?? { name, agent, status: null, calls: 0 };
      servers.set(key(agent, name), found);
      return found;
    };
    for (const [agent, list] of entry.mcp) {
      for (const item of list) Object.assign(server(agent, item.name), { name: item.name, status: item.status || null });
    }
    // The agents whose process runs for the chat now, as `reconnectMcp` tests it: This chat offers a failed server's
    // Reconnect only for these (a process's start reports its servers and its end touches the chat, so this stays true).
    const live = [...new Set([...this.procs].filter(proc => proc.chat === entry.id && !proc.closing && proc.child.connected).map(proc => proc.agent))];
    return {
      subagents: [...ended.values()],
      sources: { files: [...base.files], servers: [...servers.values()], searches: [...base.searches], activity: [...base.activity], live },
    };
  }

  /** Snapshot cached per index and sequence so 120 ms streaming ticks avoid O(N) re-derivation. */
  private chatDerived(entry: ChatEntry, records: LogRecord[]): ChatDerivedCache {
    const cached = this.chatCache.get(entry);
    if (cached && cached.records === records && cached.seq === entry.lastSeq && cached.length === records.length) {
      return cached;
    }
    const derived = derive(records);
    const visible = shown(records, derived.withdrawn);
    const ended = derived.turns.findLast(info => info.end);
    const reviewedMsg = visible.findLast((record): record is Of<'message'> => record.type === 'message' && Array.isArray(record.findings));
    const reviewed = reviewedMsg?.turn && reviewedMsg.findings ? { turn: reviewedMsg.turn, findings: reviewedMsg.findings } : null;
    const automaticReviews = this.automaticReviews(visible);
    const extrasBase = this.extrasBaseOf(visible);
    const next: ChatDerivedCache = { records, seq: entry.lastSeq, length: records.length, derived, ended, reviewed, automaticReviews, extrasBase };
    this.chatCache.set(entry, next);
    return next;
  }

  /**
   * The chat's state over the conversation its note is written from (`conversation`), by the index's facts (state reads
   * only, as `facts`): a side chat's own after its parent's records to where it branched off (`sideBefore`), whose pins
   * its note carries, the parent's first; any other chat's, and a side chat's while neither log in that scope holds a
   * pin, its own (`own`, of `facts`).
   */
  private noteState(entry: ChatEntry, own: Derived, facts: LogRecord[]): Derived {
    const origin = this.sideOrigin(entry);
    if (origin === null) return own;
    if (origin === 'gone') {
      if (!facts.some(record => record.type === 'brief-pin' && record.parent === true)) return own;
      const key: unknown[] = [facts, facts.length, 'gone'];
      const held = this.noteStates.get(entry);
      if (held && held.key.length === key.length && key.every((item, index) => item === held.key[index])) return held.derived;
      const derived = derive(this.sideOwnRecords(entry, facts, null, true));
      this.noteStates.set(entry, { key, derived });
      return derived;
    }
    const scope = this.sideScope(entry);
    if (!scope) return own;
    const parentFacts = this.facts(scope.parent);
    if (!facts.some(record => record.type === 'brief-pin') && !parentFacts.some(record => record.type === 'brief-pin' && scope.includes(record))) return own;
    const key: unknown[] = [facts, facts.length, parentFacts, parentFacts.length, entry.meta.sideSeq];
    const held = this.noteStates.get(entry);
    if (held && held.key.length === key.length && key.every((item, index) => item === held.key[index])) return held.derived;
    const before = this.sideBefore(entry, undefined, true);
    const ownFacts = this.sideOwnRecords(entry, facts, before, true);
    const derived = before ? derive([...before.records, ...ownFacts]) : own;
    this.noteStates.set(entry, { key, derived });
    return derived;
  }

  /** The pins the chat's next note carries, in its order (`noteState`). */
  private notePins(entry: ChatEntry): BriefPin[] {
    const facts = this.facts(entry);
    return this.noteState(entry, this.chatDerived(entry, facts).derived, facts).pins;
  }

  /**
   * What the chat's state says of the pins its next note carries, only where it has any (`ChatState.briefPins`,
   * `pinState`, `pinsSent`): in memory, from the facts, with no read of Git or of a CLI's record.
   */
  private pinFacts(entry: ChatEntry, d: Derived, records: LogRecord[]): Pick<ChatState, 'briefPins' | 'pinState' | 'pinsSent'> {
    const note = this.noteState(entry, d, records);
    if (!note.pins.length) return {};
    // The saved selection's next send: none of its own note while a turn of that agent runs or Remote Control's process
    // holds the note that covers the chat and can still take the next turn (`bareTakes`, `lackedSince`), nor on a
    // same-agent resume; else its note, the person's edited one where they edited it.
    const selection = this.pick(d, {});
    const holder = selection.agent === 'claude' ? this.noteHolder(entry) : undefined;
    let pinState: NonNullable<ChatState['pinState']> = 'quiet';
    if (entry.run?.agent !== selection.agent) {
      const next = sessionFor(note, selection, this.reach(entry, selection));
      const held = Boolean(
        holder?.note
        && this.bareTakes(holder, this.startFields(entry, note, selection, next, this.forksAtStart(entry, stateOf(note, selection.agent).session)), selection)
        && this.lackedSince(holder.note, note, []) !== null,
      );
      if (!held && next.why !== 'same-agent' && next.brief !== 'none') pinState = note.edits[selection.agent] !== undefined ? 'edited' : 'going';
    }
    // The chat's last note: its turn's own (first) `brief`, not what a session lacked since, written after it.
    const last = records.findLast((record): record is Of<'brief'> => record.type === 'brief' && !d.withdrawn.has(record.turn));
    const sent = last && records.find((record): record is Of<'brief'> => record.type === 'brief' && record.turn === last.turn);
    const agent = sent?.pins?.length ? d.turns.find(info => info.rec.turn === sent.turn)?.rec.agent : undefined;
    return { briefPins: fitted(note.pins), pinState, ...(sent?.pins?.length && agent ? { pinsSent: { agent, at: sent.at, count: sent.pins.length } } : {}) };
  }

  /** Cached `isDirectory(folder)` with a short TTL so `chat(id)` polling does not call `statSync` 8x/sec on the main thread. */
  private isDirectoryCached(folder: string): boolean {
    const now = Date.now();
    const hit = this.dirCache.get(folder);
    if (hit && now - hit.at < DIR_CACHE_TTL_MS) return hit.ok;
    const ok = isDirectory(folder);
    if (this.dirCache.size > 512) this.dirCache.clear();
    this.dirCache.set(folder, { ok, at: now });
    return ok;
  }

  // ---- State --------------------------------------------------------------------------------------------------------

  /** The selectors an agent's live session in this chat reports; none while it has no live process. */
  private selectors(entry: ChatEntry, agent: Agent): AgentSelector[] {
    return [...this.procs].find(proc => proc.chat === entry.id && proc.agent === agent && !proc.exiting)?.selectors ?? [];
  }

  /**
   * The permissions the running turn keeps against the chat's choice made while it ran (`select`), which its
   * agent takes with its next turn: shown as in force now until the turn ends. None where the turn runs with the choice.
   */
  private kept(entry: ChatEntry, agent: Agent, chosen: Selection | null): Pick<AgentState, 'kept'> {
    const proc = entry.run?.proc;
    if (!proc || proc.agent !== agent || chosen?.agent !== agent) return {};
    const { access, approval, plan } = proc.selection;
    return access !== chosen.access || approval !== chosen.approval || Boolean(plan) !== Boolean(chosen.plan) ? { kept: { access, approval, ...(plan ? { plan } : {}) } } : {};
  }

  /**
   * The mode the agent's live session reports, where it is not the one the chat chose, or its own: one it was
   * put in on approval, or the one a running turn keeps where its live process could not take a choice
   * made since, which its next turn takes (`select`).
   */
  private shownMode(entry: ChatEntry, agent: Agent, chosen: Selection | null): string | null {
    const proc = [...this.procs].find(item => item.chat === entry.id && item.agent === agent && !item.closing);
    if (!proc?.mode) return null;
    const given = chosen?.agent === agent ? givenMode(chosen) : givenMode(proc.selection);
    return proc.mode !== (given ?? proc.own) ? proc.mode : null;
  }

  chatFolder(chatId: string): Pick<ChatState, 'id' | 'project' | 'cwd' | 'worktree'> {
    const entry = this.entry(chatId);
    return { id: entry.id, project: this.projectOf(entry), cwd: this.cwd(entry), worktree: entry.worktree };
  }

  chat(chatId: string, window = false): ChatState {
    const entry = this.entry(chatId);
    const index = this.chatIndex(entry);
    const records = index.facts;
    const cached = this.chatDerived(entry, records);
    const d = cached.derived;
    const ended = cached.ended;
    const live = entry.run?.turn.live;
    const maker = claudeProvider().named;
    // An agent's session shows as null when a send to it now would start a new one (contract `AgentState.session`).
    const agents = Object.fromEntries(Object.keys(d.agents).map(agent => {
      const pick = this.pick(d, { agent });
      const next = sessionFor(d, pick, this.reach(entry, pick));
      const idle = this.idleContext.get(entry.id)?.get(agent);
      const spend = idle?.spend ?? d.agents[agent].spend;
      // A plan's session shows the plan, never the agent's estimate at list price (`Spend.plan`): Claude Code's on a
      // maker's plan (its settings, `claudeProvider`), an ACP agent's on a plan provider's model.
      // Codex's on a maker's plan by its model (`planOn`, `makerPlan`).
      const plan = agent === 'claude' ? (maker ? makerPlan(maker.maker, maker.option) : null)
        : agent === 'codex' ? this.planOn(agent, providerOf({ agent, model: d.agents[agent].model }), d.agents[agent].model)
        : isNative(agent) ? null : planOf(agent, d.agents[agent].model, this.settingsService.rememberedOf(agent));
      return [agent, {
        ...d.agents[agent], ...(idle ? { context: idle.context } : {}),
        spend: plan ? { ...(spend ?? { unpriced: null, tokens: null }), cost: null, plan } : spend,
        session: next.session === 'resume' ? d.agents[agent].session : null, mode: this.shownMode(entry, agent, d.selection),
        ...this.kept(entry, agent, d.selection), ...(d.options[agent] ? { options: { ...d.options[agent] } } : {}),
      }];
    })) as Record<Agent, AgentState>;
    const { subagents, sources } = this.extras(entry, records, cached.extrasBase);
    const cwd = this.cwd(entry);
    // While the chat has no turn, it is not the selected agent, or the one new chats start with (contract `ChatState.takeover`).
    const takeover = this.takeover(d, entry.chain.length ? entry.chain : [d.selection?.agent ?? this.current.start.agent]);
    return {
      id: entry.id, project: this.projectOf(entry), title: this.title(entry), titleBy: entry.meta.title?.by ?? null,
      pinned: entry.meta.pinned, archived: entry.meta.archived, worktree: entry.worktree, cwd,
      ...(this.isDirectoryCached(cwd) ? {} : { folderMissing: true }),
      createdAt: entry.createdAt, updatedAt: entry.updatedAt, lastSeq: entry.lastSeq, status: entry.run ? 'running' : 'idle',
      selection: d.selection, agents, plan: d.plan,
      turn: live ? { ...live, text: live.text ? { ...live.text } : null, steps: live.steps.map(step => ({ ...step })), requests: [...live.requests] } : null,
      // A sub-agent's request that came while no turn ran waits here, and is answered as any other.
      pending: [...(entry.idle?.turn.live.requests ?? []), ...(this.offlineAsks.get(entry.id)?.turn.live.requests ?? [])],
      last: ended?.end ? {
        turn: ended.rec.turn, agent: ended.rec.agent, cause: ended.rec.cause, status: ended.end.status, error: ended.end.error,
        startedAt: ended.rec.at, endedAt: ended.end.at,
      } : null,
      takeover,
      // What the offer's "Continue with {agent}" would run (`pick`, as the send it makes): a maker's model is named on it.
      takeoverModel: takeover ? this.pick(d, { agent: takeover }).model : null,
      // A Claude Code maker's, which a model does not carry, for the same buttons ("Continue with Claude on Z.ai").
      claudeMaker: maker?.makerName ?? null,
      // What the live session of the chat's agent reports, and nothing of a session that has ended.
      background: this.tasks(entry), selectors: this.selectors(entry, d.selection?.agent ?? this.current.start.agent),
      tags: this.tagsOf(entry), subagents, sources,
      automaticReviews: { items: [...cached.automaticReviews.items], revision: cached.automaticReviews.revision, ended: cached.automaticReviews.ended },
      review: window && cached.reviewed ? { ...cached.reviewed, target: d.turns.find(info => info.rec.turn === cached.reviewed?.turn)?.rec.review } : cached.reviewed,
      ...(window ? index.windowState(entry, d.withdrawn) : {}),
      sides: this.branchService.sidesOf(entry),
      // Include the sessions with the state so a side chat's new session shows at its parent's next `chat` event.
      sessions: this.chatSessions(entry.id),
      rewound: d.restore && !entry.run ? { rewind: d.restore.rewind, turn: d.restore.turn, code: d.restore.code, conversation: d.restore.conversation, at: d.restore.at } : null,
      withdrawn: [...d.withdrawn],
      resumeAt: entry.meta.resumeAt ?? null,
      ...(entry.meta.compare ? { compare: entry.meta.compare } : {}),
      limit: this.limitOf(entry, records, d),
      // Pins, only where the chat has any: a chat without pins is sent as before Trace View.
      ...this.pinFacts(entry, d, records),
      // An agent session's queue, whose summary no project's list holds.
      ...(entry.meta.sideParent ? {
        followUps: entry.meta.followUps.map(copyFollowUp),
        followUpsPaused: entry.meta.followUpsPaused,
        ...(entry.meta.followUpsPaused && entry.meta.followUpsPausedReason ? { followUpsPausedReason: entry.meta.followUpsPausedReason } : {}),
      } : {}),
    };
  }

  /**
   * Where the last turn stopped at a usage limit and none runs: the agent and the model that are out (the CLI's
   * `error.model`, else the turn's), when the window resets (the error's, else the agent's latest reading's refusing or
   * full window), and the agent's other models that the limit leaves free: only where every full window is one model's
   * (Claude's weekly Opus or Sonnet window); for another ACP agent, one model of each other provider it has connected,
   * past the providers this chat's last limits were on, plans first, then free, then paid by the token, each the model last
   * used there (`otherProviders`, `spentModels`, `usedModels`).
   */
  private limitOf(entry: ChatEntry, records: LogRecord[], d: Derived = derive(records)): LimitState | null {
    if (entry.run || !entry.limited || !entry.lastTurn || entry.keying) return null;
    const turn = records.findLast((record): record is Of<'turn'> => record.type === 'turn' && record.turn === entry.lastTurn);
    const end = records.findLast((record): record is Of<'turn-end'> => record.type === 'turn-end' && record.turn === entry.lastTurn);
    if (!turn || !end) return null;
    const model = end.error?.model ?? end.effectiveModel ?? turn.model ?? null;
    // A turn of Claude Code or Codex on another provider than the CLI's own account (`ranOn`: Codex on a maker's model, Claude
    // Code set to a maker or gateway) is limited by that provider, never by the account's windows: its reset is the one its
    // own limit message gives, else none.
    const reading = isNative(turn.agent) && turn.ranOn ? undefined : this.readings.get(turn.agent);
    const full = (reading?.windows ?? []).filter(window => window.status === 'rejected' || (window.used !== null && window.used >= 100));
    const resetsAt = end.error?.resetsAt ?? full.map(window => window.resetsAt).filter((at): at is string => Boolean(at)).sort().at(-1) ?? null;
    const scoped = full.length > 0 && full.every(window => window.scope);
    const out = (name: string) => full.some(window => Boolean(window.scope) && scopeMatches(window.scope, name));
    // Past every maker or plan another agent's limit in this run spent (`onSpent`), as its own are (`spentModels`); on each
    // provider, the model this chat last ran the agent on there, else its Settings default where that is on it.
    const elsewhere = this.spentOn(d, turn.agent);
    const models = !isNative(turn.agent) && turn.agent !== 'antigravity'
      ? otherProviders(turn.agent, this.spentModels(d, turn.agent), this.usedModels(d, turn.agent), this.settingsService.rememberedOf(turn.agent))
        .filter(name => !elsewhere(name))
      : scoped ? knownModels(turn.agent).filter(name => name !== model && !out(name)) : [];
    // Every other installed agent that may go on, with the model it would (`takesOverWith`), for the limit row's ▾ menu:
    // none whose only way on is a maker or plan this run spent (`onSpent`: Claude Code set to that maker).
    const ways = Object.fromEntries(this.infos.filter(info => info.installed && info.id !== turn.agent).flatMap(info => {
      const own = this.takesOverWith(d, info.id).model;
      return this.onSpent(d, info.id)(own) ? [] : [[info.id, own]];
    }));
    // What it ran on, by one name across agents: its plan's (`planOn`), and its provider's (`ranOn`, `modelProvider`).
    const ranOn = turn.ranOn ?? null;
    const plan = this.planOn(turn.agent, ranOn, model);
    const provider = isNative(turn.agent) ? providerName(turn.agent, ranOn)
      : turn.agent === 'antigravity' ? null : modelProvider(turn.agent, model, this.settingsService.rememberedOf(turn.agent))?.name ?? null;
    return { agent: turn.agent, model, resetsAt, models, ways, plan, provider };
  }
  /** The models of `agent` that the chat's current run of limit-ended turns ran (`limitRun`; null: the one it starts with), the last first. */
  private spentModels(d: Derived, agent: Agent): (string | null)[] {
    return limitRun(d.turns).filter(turn => turn.rec.agent === agent).map(turn => turn.end?.error?.model ?? turn.end?.effectiveModel ?? turn.rec.model ?? null);
  }
  /**
   * The models `agent` ran on in this chat, the last first (what its session said it ran, else what was picked; null, the one
   * it starts with), then its Settings default (`agentDefaults`): the order a provider's model is picked in after a limit
   * (`otherProviders`).
   */
  private usedModels(d: Derived, agent: Agent): (string | null)[] {
    const ran = d.turns.filter(turn => turn.rec.agent === agent).reverse().map(turn => turn.end?.effectiveModel ?? turn.rec.model ?? null);
    return [...ran, this.current.agentDefaults[agent]?.model ?? null];
  }

  /** An agent whose latest reading has a window it may use that is exhausted. */
  private spent(agent: Agent): boolean {
    const windows = this.readings.get(agent)?.windows ?? [];
    if (!windows.length) return false;
    const isOut = (window: import('./contract.ts').PlanUsage['windows'][number]) => window.status === 'rejected' || (window.used !== null && window.used >= 100);
    const global = windows.filter(window => !window.scope);
    if (global.length) return global.some(isOut);
    // For agents whose quota is split into disjoint model pools (Antigravity's Gemini vs Claude/GPT pools), spent only when every pool is out.
    const scopes = [...new Set(windows.map(window => window.scope).filter((scope): scope is string => Boolean(scope)))];
    return scopes.length > 0 && scopes.every(scope => windows.filter(window => window.scope === scope).some(isOut));
  }

  /**
   * Toggle automatic Continue on the same agent when the usage window resets. Kept in the chat's meta (`resumeAt`),
   * so that a restart arms it again (`armResume`); any send, choice, or Stop clears it.
   */
  continueAtReset(chatId: string, on: boolean): ChatState {
    if (typeof on !== 'boolean') throw invalid('Continue at the reset is on or off.');
    const entry = this.unarchivedEntry(chatId);
    if (!on) {
      this.clearResume(entry);
      return this.chat(chatId);
    }
    const limit = this.limitOf(entry, this.facts(entry));
    if (!limit) throw new PolyError('unavailable', 'This chat is not stopped at a usage limit.');
    if (!limit.resetsAt) throw new PolyError('unavailable', `${this.name(limit.agent)} did not say when its limit resets.`);
    this.setMeta(entry, { resumeAt: limit.resetsAt });
    this.armResume(entry);
    this.touched(entry);
    return this.chat(chatId);
  }
  private armResume(entry: ChatEntry): void {
    clearTimeout(this.resumeTimers.get(entry.id));
    this.resumeTimers.delete(entry.id);
    const at = entry.meta.resumeAt ? Date.parse(entry.meta.resumeAt) : NaN;
    if (!Number.isFinite(at) || this.closed) return;
    // A timer holds at most about 24.8 days; a later reset is armed again from there.
    const wait = Math.min(Math.max(0, at - Date.now()) + 5_000, 2 ** 31 - 1);
    this.resumeTimers.set(entry.id, setTimeout(() => {
      this.resumeTimers.delete(entry.id);
      if (!this.holds(entry) || !entry.meta.resumeAt || Date.parse(entry.meta.resumeAt) !== at) return;
      if (Date.now() < at) return this.armResume(entry);
      this.clearResume(entry);
      if (entry.run || entry.meta.archived) return;
      // A timer must leave Computer Use stopped until the user resumes it or sends a message.
      this.deliver(entry.id, { continue: true }, {}).catch(error => this.notice(entry, `Poly could not continue at the reset: ${(error as Error).message}`));
    }, wait).unref());
  }
  private clearResume(entry: ChatEntry): void {
    clearTimeout(this.resumeTimers.get(entry.id));
    this.resumeTimers.delete(entry.id);
    if (entry.meta.resumeAt) {
      this.setMeta(entry, { resumeAt: null });
      this.touched(entry);
    }
  }

  records(chatId: string, range: RecordRange = {}): RecordPage {
    const entry = this.entry(chatId);
    return this.chatIndex(entry).page(entry, range ?? {});
  }

  /**
   * A step's whole output, read from its line of the chat's log, which is its `seq`-th (`readLog`), when
   * the user opens it (`keptRecord`): only that line is parsed, and nothing of it stays in memory after the answer.
   */
  stepOutput(chatId: string, seq: number): { output: string | null } {
    const entry = this.entry(chatId);
    const missing = () => new PolyError('not-found', 'There is no such step in this chat.');
    if (!Number.isSafeInteger(seq) || seq < 1 || seq > entry.lastSeq) throw missing();
    const found = this.chatIndex(entry).one(seq);
    if (found?.type !== 'step' || found.seq !== seq) throw missing();
    return { output: found.output };
  }

  /** A chat's records as its log holds them, outputs whole, for copying into another chat (`keptRecord`). */
  private wholeRecords(entry: ChatEntry): LogRecord[] {
    return readLog(entry.file);
  }

  /**
   * The selection a send or select would use: left-out fields keep the chat's; another agent brings its own model and
   * effort (`takesOverWith`), as the offer's "Continue with {agent}" names the agent alone.
   */
  private pick(d: Derived, input: Partial<Selection>): Selection {
    // A new chat starts on what Settings › Agents names, as the user's CLI would otherwise: no permission settings
    // are given until the user picks one.
    const { start } = this.current;
    let base: Selection = d.selection ?? { agent: start.agent, model: start.model, effort: start.effort, access: 'edit', approval: 'cli', ...(start.options ? { options: { ...start.options } } : {}) };
    const from = base;
    if (input.agent !== undefined && input.agent !== base.agent) {
      // A speed is one agent's own (Codex's service tiers, Claude's fast mode), as T3 keeps it among each provider's
      // options (`ComposerModelEffort.tsx`, `splitSpeed`): another agent begins at its CLI's own. Plan mode stays chosen.
      // An ACP agent's own picks in this chat come back with it. Where it has none, its Settings default's come with the
      // agent named alone, as the offer's "Continue with {agent}" and "Always switch automatically" name it and as the
      // takeover takes them (`takeover`); a switch that names its model and effort is the page's, its options with it,
      // as its "When switching agents" says (`composer.js` `selectModel`).
      const { options: _options, speed: _speed, ...rest } = base;
      const own = this.takesOverWith(d, input.agent);
      const alone = input.model === undefined && input.effort === undefined && input.options === undefined;
      const options = d.options[input.agent] ?? (alone ? own.options : undefined);
      base = { ...rest, agent: input.agent, model: own.model, effort: own.effort, ...(options ? { options } : {}) };
    }
    // What the user picked among an agent's selectors stays that agent's in this chat, across its sessions: a pick is
    // laid over the earlier ones, and none is taken back by a request that names fewer; one given as null is taken back,
    // so that the agent runs its own again ("Default").
    const laid = input.options !== undefined ? { ...base.options, ...input.options } : base.options;
    const options = laid && Object.values(laid).includes(null as unknown as string)
      ? Object.fromEntries(Object.entries(laid).filter(([, value]) => value !== null)) : laid;
    const speed = input.speed !== undefined ? input.speed : base.speed;
    const plan = input.plan !== undefined ? input.plan : base.plan;
    const picked: Selection = {
      agent: base.agent,
      model: input.model !== undefined ? input.model : base.model,
      effort: input.effort !== undefined ? input.effort : base.effort,
      access: input.access ?? base.access,
      approval: input.approval ?? base.approval,
      ...(options ? { options } : {}),
      // Speed and plan are kept only where chosen, so that a record without them reads as before (`chosen`); anything else given
      // is kept for `checkSelection` to refuse.
      ...(speed !== undefined && speed !== null ? { speed } : {}),
      ...(plan !== undefined && plan !== false ? { plan } : {}),
    };
    // Plan mode and the choice under it carried by a switch, as the new agent's closest that is never more permissive
    // (`carried`): a choice named with the switch, other than the one carried, is the caller's own. Leaving an agent's
    // own plan/read-only mode (`ownPlanPicked`, whose `options` drop on switch) carries Plan over Manual/Read Only.
    const keepApproval = input.approval === undefined || input.approval === from.approval;
    const fromOwnPlan = from.agent !== picked.agent && Boolean(ownPlanPicked(from.agent, from.options));
    if (fromOwnPlan && keepApproval && input.plan !== false) return carried(from.agent, picked, true);
    return from.plan === true && keepApproval ? carried(from.agent, picked) : picked;
  }

  /**
   * The model and effort an agent takes over the chat with: those last used with it in this chat, else its
   * own default (Settings › Agents, `agentDefaults`), else none (its CLI's own). A Codex model of a maker that
   * Codex's configuration no longer defines (`codexProviderGone`: removed since) is passed over, as for a chat that never
   * used Codex, and a default of one such gives Codex's own; so what the limit row offers (`takeoverModel`), what its click
   * and "Always switch automatically" start, and the switch at a limit never go to a provider that is gone.
   */
  private takesOverWith(d: Derived, agent: Agent): StartWithModel {
    // After a limit, another agent goes on with its own account rather than the provider or plan that limit spent
    // (`onSpent`), and an agent that would still run there is no takeover at all (`takeover`).
    const spent = this.onSpent(d, agent);
    const removed = (model: string | null): boolean => (agent === 'codex' && codexProviderGone(model)) || spent(model);
    if (d.used.has(agent)) {
      const state = stateOf({ agents: { ...d.agents } }, agent);
      if (!removed(state.model)) return { model: state.model, effort: state.effort };
    }
    const own = this.current.agentDefaults[agent];
    if (removed(own?.model ?? null)) return { model: null, effort: null };
    return { model: own?.model ?? null, effort: own?.effort ?? null, ...(own?.options ? { options: { ...own.options } } : {}) };
  }

  /**
   * Where the chat's last turn ended at a limit, whether an agent on a model would run on a maker or plan that a turn of
   * the chat's current run of limit-ended turns spent (`limitRun`: back to the last turn that completed), whichever agent
   * reached it: the same maker by name (`providerName`: Codex on glm-5.4@ZAI after Claude Code on Z.ai) or the same plan
   * by one name across agents (`planOn`: Claude Code on Z.ai's Coding Plan after OpenCode on its `zai-coding-plan`, and
   * back, though Codex reached its own limit since), one key and one plan. Never for the agent that reached the last
   * limit, whose own other models its limit row offers (`limitOf`).
   */
  private onSpent(d: Derived, agent: Agent): (model: string | null) => boolean {
    return d.turns.at(-1)?.rec.agent === agent ? () => false : this.spentOn(d, agent);
  }
  /** Whether `agent` on a model would run on a maker or plan the chat's current run of limit-ended turns spent (`onSpent`). */
  private spentOn(d: Derived, agent: Agent): (model: string | null) => boolean {
    const spent = limitRun(d.turns).map(turn => {
      const ranOn = turn.rec.ranOn ?? null;
      return { provider: providerName(turn.rec.agent, ranOn), plan: this.planOn(turn.rec.agent, ranOn, turn.end?.error?.model ?? turn.end?.effectiveModel ?? turn.rec.model ?? null) };
    }).filter(item => item.provider !== null || item.plan !== null);
    if (!spent.length) return () => false;
    return model => {
      const on = providerOf({ agent, model });
      const name = providerName(agent, on);
      const plan = this.planOn(agent, on, model);
      return spent.some(item => (item.provider !== null && name === item.provider) || (item.plan !== null && plan === item.plan));
    };
  }

  /** The plan a turn of `agent` on `model` runs on (`ranOn`: `providerOf`), by its models.dev name: Claude Code's and
   *  Codex's catalogue maker option's (`makerPlan`), another ACP agent's provider's (`planOf`); null for none. */
  private planOn(agent: Agent, ranOn: string | null, model: string | null): string | null {
    if (isNative(agent)) {
      const at = makerOptionOf(agent, ranOn);
      return at ? makerPlan(at.maker, at.option) : null;
    }
    return agent === 'antigravity' ? null : planOf(agent, model, this.settingsService.rememberedOf(agent));
  }

  private resolve(entry: ChatEntry, input: Partial<Selection>): Selection {
    if (!input || typeof input !== 'object') throw invalid('Send an object.');
    // An older Read only or `ask` given by a caller (Compare's shared folder asks Read only) is read as the log's is (`settled`).
    const selection = settled(this.pick(derive(this.facts(entry)), input));
    checkSelection(selection, agent => this.known(agent));
    return selection;
  }

  async select(chatId: string, input: Partial<Selection>): Promise<ChatState> {
    const entry = this.entry(chatId);
    this.clearResume(entry);
    const selection = this.resolve(entry, input);
    if (entry.run && selection.agent !== entry.run.agent) throw new PolyError('running', 'Stop the turn before choosing another agent.');
    const current = derive(this.facts(entry)).selection;
    // The user picked a permission choice (an access, an approval or plan mode that differs from the chat's own) while the
    // session reports another mode it was put in on approval: the next turn starts a new process on the same session, with
    // the choice. The page sends all three with every save, so their presence alone is no pick.
    const picked = (input.access !== undefined && input.access !== current?.access) || (input.approval !== undefined && input.approval !== current?.approval)
      || (input.plan !== undefined && (input.plan === true) !== (current?.plan === true));
    // A live process taking no turn takes the choice with its next one (`inPlace`, else a new process): what its session
    // last reported is no longer shown as in force (`shownMode`), as Claude Code shows the mode just chosen.
    if (picked) {
      for (const proc of this.procs) {
        if (proc.chat !== entry.id || proc.agent !== selection.agent || proc.closing) continue;
        if (this.shownMode(entry, proc.agent, current)) {
          proc.repick = true;
          proc.mode = null;
        } else if (proc !== entry.run?.proc) proc.mode = null;
      }
    }
    if (!current || !sameSelection(current, selection)) this.append(entry, { type: 'selection', ...selection });
    else this.touched(entry);
    // A permission choice made while a turn runs reaches the running agent by its own means (`AdapterControls.setMode`):
    // Claude's `setPermissionMode`, which the Agent SDK takes during a query (`sdk.d.ts` `Query.setPermissionMode`),
    // as Claude Code's ⇧Tab; Codex's `thread/settings/update` (for later turns) and `turn/settings/update` (for its
    // reviewer in the running turn), as its `/permissions` during a task. What decides is what those calls can do, not
    // the rule for handing a later turn to the same process (`inPlace`): a mode chosen from CLI settings reaches Claude;
    // the CLI's own mode cannot be given back by it, and the CLI's own refusals stand (Full access in a process not
    // started allowing it, `sdk.d.ts` `allowDangerouslySkipPermissions`). Where the running turn does not take it, it
    // keeps the permissions it runs with, which the chat shows as in force now (`AgentState.kept`) until it ends, and
    // the next turn takes the choice. The process runs with the choice from the moment it is asked, so that what its
    // session reports of it is read against the choice (`mode`, `own`); one the running turn does not take puts back what it runs with.
    const proc = entry.run?.proc;
    const mode = (item: Selection) => [item.access, item.approval, item.plan === true];
    if (proc && !proc.closing && proc.agent === selection.agent && JSON.stringify(mode(proc.selection)) !== JSON.stringify(mode(selection))) {
      const before = proc.selection;
      proc.selection = { ...before, access: selection.access, approval: selection.approval, plan: selection.plan };
      const taken = await this.control(chatId, 'set-mode', {
        value: JSON.stringify({ mode: selection.access, approvalPolicy: selection.approval, plan: selection.plan === true }),
      }, selection.agent).then(value => value !== false, error => {
        console.error(`${this.name(selection.agent)} did not take the permission choice of chat ${entry.id} at once:`, (error as Error).message);
        return false;
      });
      if (!taken) proc.selection = before;
      else proc.mode = null;
      this.touched(entry);
    }
    // An ACP agent's model, effort or other picks made while it works reach its session at once by its own
    // `session/set_config_option` (`acp.ts` `setSelection`), which the protocol lets a client send mid-turn
    // (`session-config-options.mdx`); Antigravity's controls are its own.
    const picks = (item: Selection) => [item.model, item.effort, item.options ?? {}];
    const live = entry.run?.proc;
    if (live && !live.closing && live.agent === selection.agent && !isNative(selection.agent) && selection.agent !== 'antigravity'
      && JSON.stringify(picks(live.selection)) !== JSON.stringify(picks(selection))) {
      const before = live.selection;
      live.selection = { ...before, model: selection.model, effort: selection.effort, ...(selection.options ? { options: { ...selection.options } } : {}) };
      const taken = await this.control(chatId, 'set-selection', {
        value: JSON.stringify({ model: selection.model, effort: selection.effort, options: selection.options ?? {} }),
      }, selection.agent).then(() => true, error => {
        console.error(`${this.name(selection.agent)} did not take the picks of chat ${entry.id} at once:`, (error as Error).message);
        return false;
      });
      if (!taken) live.selection = before;
      this.touched(entry);
    }
    return this.chat(chatId);
  }

  /**
   * What a send to this agent would carry now. Git is read when it is asked, off the engine's thread, and only
   * where a brief would go; what is decided after the read is decided on the log as it is then.
   */
  async previewBrief(chatId: string, agent?: Agent): Promise<BriefPreview> {
    const next = await this.nextNote(chatId, agent);
    const { entry, selection, d, records, choice, text } = next;
    // While a turn of this agent runs, the next message goes into it, with no note.
    if (next.running) return { session: 'resume', why: 'same-agent', brief: 'none', text: '', bytes: 0, edited: false, notes: d.notes, ...previewPins(d) };
    // The next send to a process started for Remote Control that holds the chat's note (`startBare`) carries only what
    // its session lacks since that note, normally nothing (`lackedSince`), where that process takes it: where the send's
    // start, by the session it chooses (`choice`), is one that process takes (`bareTakes`, as `give` asks). Else that
    // process ends, its note with it, and the send carries its own note, below.
    const holder = selection.agent === 'claude' ? this.noteHolder(entry) : undefined;
    const since = holder?.note && this.bareTakes(holder, this.startFields(entry, d, selection, choice, this.forksAtStart(entry, stateOf(d, selection.agent).session)), selection)
      ? this.lackedSince(holder.note, d, records) : null;
    if (holder?.note && since !== null) {
      const read = since.size ? next.read ?? await readWorkspace(this.cwd(entry)) : null;
      const lacks = read ? this.noteText(entry, d, records, selection, { brief: 'delta', why: 'same-agent', lacked: since }, read, '', false, false) : '';
      return { session: holder.note.session, why: 'same-agent', brief: lacks ? 'delta' : 'none', text: lacks, bytes: Buffer.byteLength(lacks), edited: false, notes: d.notes, ...previewPins(d) };
    }
    const edit = choice.brief === 'none' ? undefined : d.edits[selection.agent];
    // An edit stands until the switch that sends it or Reset; `editTurns` counts turns begun since it was saved (omitted when 0).
    const editedAt = edit === undefined ? Infinity : records.findLast(record => record.type === 'note-edit' && record.agent === selection.agent)?.seq ?? Infinity;
    const editTurns = records.filter(record => record.type === 'turn' && record.seq > editedAt).length;
    return { session: choice.session, why: choice.why, brief: choice.brief, text, bytes: Buffer.byteLength(text), edited: edit !== undefined, ...(editTurns ? { editTurns } : {}), notes: d.notes, ...previewPins(d) };
  }

  /**
   * The note the chat's next send to `agent` would carry now, as `begin` builds it for a message with no words of its own
   * (the Brief tab's, `previewBrief`; and Remote Control's process's, `startBare`), with the choice of session it goes with
   * and what it is built from (`noteBasis`); `running` where a turn of that agent runs, which a send joins with no note.
   * Git is read when it is asked, off the engine's thread, and only where a note would go; what is decided
   * after a read is decided on the log as it is then.
   */
  private async nextNote(chatId: string, agent?: Agent): Promise<{
    entry: ChatEntry; selection: Selection; d: Derived; records: LogRecord[]; running: boolean; choice: Choice; text: string; basis: string; read: Workspace | null;
  }> {
    let read: Workspace | null = null;
    let own = null as { session: string; record: OwnRead } | null;
    for (;;) {
      const entry = this.entry(chatId);
      const selection = this.resolve(entry, agent === undefined ? {} : { agent });
      const all = this.conversation(entry);
      const d = derive(all);
      const records = shown(all, d.withdrawn);
      const basis = noteBasis(all, d, selection.agent);
      if (entry.run && entry.run.agent === selection.agent) {
        return { entry, selection, d, records, running: true, choice: { session: 'resume', why: 'same-agent', brief: 'none', sessionId: null }, text: '', basis, read };
      }
      // What a resumed session lacks, by its CLI's own record of it (`decide`), read only where Poly cannot know
      // (`sessionFor`): a chat opened or a turn ended after one that completed reads nothing.
      const reach = this.reach(entry, selection);
      const found = sessionFor(d, selection, reach);
      if (found.brief === 'delta' && found.sessionId && own?.session !== found.sessionId) {
        own = { session: found.sessionId, record: await this.sessionRecord(entry, selection.agent, found.sessionId) };
        continue;
      }
      const choice = decide(d, records, selection, own?.record, reach);
      if (choice.brief !== 'none' && read === null) {
        read = await readWorkspace(this.cwd(entry));
        continue;
      }
      const text = choice.brief === 'none' || read === null ? '' : this.noteText(entry, d, records, selection, choice, read, '', false);
      return { entry, selection, d, records, running: false, choice, text, basis, read };
    }
  }

  /** The chat's process started for Remote Control that holds the chat's note (`startBare`), if any. */
  private noteHolder(entry: ChatEntry): Proc | undefined {
    return [...this.procs].find(proc => proc.chat === entry.id && proc.agent === 'claude' && proc.note && !proc.closing && !proc.exiting);
  }

  /**
   * What the session of a process started for Remote Control lacks for the chat's next turn, given the chat's note as
   * it started (`startBare`, `HeldNote`): that session has the conversation through that note (the handoff note sent when
   * a conversation moves into a session that has not seen it), so it lacks only the records carried since the note was
   * written, which a turn in it is given as any resumed session is given what it lacks (`decide`), and nothing of the
   * switch again. Null where it holds what the chat no longer says: a turn withdrawn or put back since, pinned excerpts
   * changed since, or the next note edited since, whose words go with a turn that carries a note (`give` then ends that process).
   */
  private lackedSince(note: HeldNote, d: Derived, records: LogRecord[]): Set<number> | null {
    const pins = d.pins.map(pin => pin.id);
    if (
      JSON.stringify([...d.withdrawn].sort()) !== JSON.stringify(note.withdrawn)
      || (d.edits.claude ?? null) !== note.edit
      || pins.length !== note.pins.length
      || pins.some((id, index) => id !== note.pins[index])
    ) return null;
    return new Set(records.filter(record => record.seq > note.upTo && carriedRecord(record) && (record as { earlier?: number }).earlier === undefined).map(record => record.seq));
  }

  /**
   * What deciding needs of the CLI's own record of an agent's session, read as History's reader reads it
   * (Claude's transcript by the Agent SDK's `getSessionMessages`, Codex's thread by `thread/read`) and nothing more: its
   * messages' roles and words, and its latest compaction's time (`ownRecord`, via the reading child). A read
   * that fails is tried once more, as a passing failure (a child or an app-server that did not start, a timeout) should
   * not cost the session. A read that fails twice, or gives no message (the SDK's reader gives none for a transcript it
   * does not find, `getSessionMessages`), is `unreadable`, in words, and written to the engine's log: it shows nothing of
   * what the session holds, so the turn still resumes it (`decide`, `unheldSince`). Only the CLI's own words that the
   * session is gone let it go (`session-gone`).
   */
  private async sessionRecord(entry: ChatEntry, agent: Agent, session: string): Promise<OwnRead> {
    if (agent !== 'claude' && agent !== 'codex') return { unreadable: `Poly reads no record of ${this.name(agent)}'s sessions` };
    // Cached for the chat's last turn so reopening a chat or requesting a preview again avoids re-reading unless another
    // turn runs or the record's own file changes (its size and mtime, captured before the read via `ownRecord`); a record
    // with no file to compare is read each time, and failures are not cached so they will be retried.
    const key = `${agent} ${session} ${entry.lastTurn ?? ''}`;
    const held = entry.ownRead;
    if (held?.key === key && held.read.file && held.read.stamp && await recordStamp(held.read.file) === held.read.stamp) return held.read;
    let failure = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        // A send waits on it: bounded (`READ_MS`).
        const read = await this.readerPool.readWithin(READ_MS, 'ownRecord', agent, session, this.cwd(entry)) as { messages?: unknown; compactedAt?: unknown } | null;
        if (!Array.isArray(read?.messages)) throw new Error('its reader gave no record');
        const messages = (read.messages as { role?: unknown; text?: unknown; images?: unknown }[]).filter((item): item is OwnRecord['messages'][number] =>
          (item?.role === 'user' || item?.role === 'assistant') && typeof item.text === 'string' && (item.images === undefined || Number.isSafeInteger(item.images)));
        if (!messages.length) {
          failure = 'its reader gave no message';
          break;
        }
        const { file, stamp } = read as { file?: unknown; stamp?: unknown };
        const record: OwnRecord = { messages, compactedAt: typeof read.compactedAt === 'string' ? read.compactedAt : null,
          file: typeof file === 'string' ? file : null, stamp: typeof stamp === 'string' ? stamp : null };
        entry.ownRead = { key, read: record };
        return record;
      } catch (error) {
        failure = (error as Error).message;
      }
    }
    console.error(`Poly could not read ${this.name(agent)}'s own record of session ${session}, so the turn resumes it given what the chat's log says it may lack:`, failure);
    return { unreadable: failure };
  }

  /**
   * The note a turn carries: built from the chat's records, a `delta` of those the session lacks; or the
   * user's edited note, followed by what happened since it was saved (of that, for a resumed session, what
   * it lacks), so that the next agent misses nothing. `edits` false: built ignoring any edit, for a session given the
   * edited note already (`lackedSince`).
   */
  private noteText(entry: ChatEntry, d: Derived, records: LogRecord[], selection: Selection,
    choice: Pick<Choice, 'brief' | 'why' | 'lacked' | 'unread'>, read: Workspace, message: string, continuing: boolean, edits = true): string {
    const { brief: kind, lacked, unread } = choice;
    const parent = this.parentLog(entry, records);
    // The note names the chat's record as its agents read it, written now (`writeRecord`).
    this.writeRecord(entry, d.withdrawn);
    if (parent) this.writeRecord(parent);
    const input = {
      records, continuing, agent: selection.agent, names: (agent: Agent) => this.name(agent), workspace: read, attachments: this.attachments(entry),
      logPath: this.recordFile(entry), ...(parent ? { parent: { logPath: this.recordFile(parent), attachments: this.attachments(parent), upTo: lastEarlier(records) } } : {}), message, notes: d.notes,
      // Recovering missing messages in this same session, including a Remote Control supplement, is no switch.
      pins: choice.why === 'same-agent' ? [] : d.pins,
    };
    const edited = edits ? d.edits[selection.agent] : undefined;
    if (edited === undefined) return brief({ ...input, kind: kind as 'full' | 'delta', lacked, unread });
    const editedAt = records.findLast(record => record.type === 'note-edit' && record.agent === selection.agent)?.seq ?? Infinity;
    const since = new Set(records.filter(record => record.seq > editedAt && carriedRecord(record) && (kind === 'full' || lacked?.has(record.seq))).map(record => record.seq));
    return since.size ? `${edited}\n\n${brief({ ...input, kind: 'delta', lacked: since, afterEdit: true })}` : edited;
  }

  /**
   * The chat's record as its agents may read it, which the switch note names (`brief.ts` `full-record`) and Claude reads
   * without asking (`launchOptions`): its log without the records of the turns the user withdrew (an edit, a rewind), so
   * that no withdrawn words reach an agent, as Claude Code's own rewind leaves none in its session. Each line as the log
   * holds it, so a record's number in a note is its own.
   */
  private recordFile(entry: ChatEntry): string {
    return path.join(this.root, 'records', `${entry.id}.jsonl`);
  }

  /** Writes the chat's record as its agents read it (`recordFile`): when a note names it, and as a turn is withdrawn or given back. */
  private writeRecord(entry: ChatEntry, withdrawnSet?: ReadonlySet<string>): void {
    const file = this.recordFile(entry);
    const temporary = `${file}.${process.pid}.tmp`;
    try {
      expandLog(entry.file);
      const records = this.load(entry);
      const withdrawn = withdrawnSet ? new Set(withdrawnSet) : withdrawnOf(records);
      const droppedPins = records.some(record => record.type === 'brief-pin' && record.parent === true)
        ? this.droppedParentPins(entry, records, this.sideBefore(entry)) : new Set<string>();
      const hasFollowUps = records.some(record => record.type === 'meta' && record.followUps !== undefined);
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      if (!withdrawn.size && !droppedPins.size && !hasFollowUps) fs.copyFileSync(entry.file, temporary);
      else {
        const filter = agentRecordFilter(entry, records, withdrawn);
        const fd = fs.openSync(temporary, 'w', 0o600);
        try {
          let index = 0;
          scanLog(entry.file, 'all', line => {
            const record = records[index++];
            if ((record.type === 'brief-pin' || record.type === 'brief-unpin') && droppedPins.has(record.id)) return true;
            const kept = filter(record);
            if (!kept) return true;
            // The in-memory step may be shortened. Copy its original bytes, re-encoding only changed metadata.
            fs.writeFileSync(fd, kept === record ? line : JSON.stringify(kept));
            fs.writeFileSync(fd, '\n');
            return true;
          });
        } finally { fs.closeSync(fd); }
      }
      fs.renameSync(temporary, file);
    } catch (error) {
      // None rather than one that may hold a withdrawn turn.
      fs.rmSync(temporary, { force: true });
      fs.rmSync(file, { force: true });
      console.error(`Poly could not write the record of chat ${entry.id} its agents read:`, (error as Error).message);
    }
  }

  /** A side chat's parent (including after promotion), where the records an agent of it is given begin with the parent's (`sideBefore`). */
  private parentLog(entry: ChatEntry, records: LogRecord[]): ChatEntry | undefined {
    const id = entry.meta.sideParent ?? entry.meta.promotedFrom;
    return id && records.some(record => (record as { earlier?: number }).earlier !== undefined) ? this.entries.get(id) : undefined;
  }

  // ---- Chat notes, sessions, sub-agent resume, rewind, SITREP, and working trees ------------------------------------

  /** The user's own notes on the chat, whole; with `text`, written (the last `notes` record stands). */
  chatNotes(chatId: string, text?: string): { text: string } {
    const entry = this.entry(chatId);
    let index = this.chatIndex(entry);
    let last = index.facts.findLast(record => record.type === 'notes')?.seq;
    const scope = !last && this.sideScope(entry);
    if (scope) {
      index = this.chatIndex(scope.parent);
      last = index.facts.findLast(record => record.type === 'notes' && scope.includes(record))?.seq;
    }
    const current = last ? (index.one(last) as Of<'notes'>).text : '';
    if (text === undefined) return { text: current };
    if (typeof text !== 'string' || Buffer.byteLength(text) > 64_000) throw invalid('Notes are text of at most 64 KB.');
    if (current !== text) this.append(entry, { type: 'notes', text });
    this.touched(entry);
    return { text };
  }

  /** The pins the chat's next note carries, in its order (a side chat's parent's first), steps outside the current page too, each with `fits`. */
  briefPins(chatId: string): BriefPin[] {
    return fitted(this.notePins(this.entry(chatId)));
  }

  /**
   * Pins a selected text excerpt from `recordSeq` for the next agent switch's `<pinned-context>`. `parent`: a side chat's
   * pin of its parent's record within what its note carries of the parent (`sideScope`), written into the side chat's own
   * log (the page's Undo of a parent's pin unpinned in the side chat).
   */
  pinBrief(chatId: string, input: { recordSeq: number; quote: string; role?: 'user' | 'assistant' | 'step'; parent?: boolean }): BriefPin {
    const entry = this.unarchivedEntry(chatId);
    const rawSeq = input?.recordSeq as unknown;
    const recordSeq = typeof rawSeq === 'number' ? rawSeq : typeof rawSeq === 'string' && /^\d+$/.test(rawSeq.trim()) ? Number(rawSeq) : NaN;
    const quote = typeof input?.quote === 'string' ? input.quote.trim() : '';
    const parent = input?.parent === true;
    if (!Number.isSafeInteger(recordSeq) || recordSeq < 1) throw invalid('Choose a message or step in this chat to pin.');
    if (!quote) throw invalid('Select text to pin for agent switch.');
    if (Buffer.byteLength(quote) > 2_000) throw invalid('Over 2 KB: shorten selection');
    const scope = parent ? this.sideScope(entry) : null;
    if (parent && !scope) throw invalid('This chat has no parent chat to pin from.');
    const source = scope ? scope.parent : entry;
    if (recordSeq > source.lastSeq) throw new PolyError('not-found', 'That message is not in this chat.');
    const index = this.chatIndex(source);
    const target = index.one(recordSeq);
    if (scope && !scope.includes(target)) throw new PolyError('not-found', 'That message is not in this chat.');
    const pinnable = (target.type === 'message' && !target.displayOnly && (!target.autoReview || target.autoReview.approved === true))
      || (target.type === 'step' && target.kind !== 'plan')
      || (target.type === 'turn' && typeof target.words === 'string');
    if (!pinnable) throw invalid('Choose a message or step in this chat to pin.');
    // A parent's turn withdrawn by then is not in what the side chat's note carries of it (`sideBefore`).
    const withdrawn = scope ? withdrawnOf(index.facts.filter(scope.includes)) : this.chatDerived(entry, index.facts).derived.withdrawn;
    if ('turn' in target && typeof target.turn === 'string' && withdrawn.has(target.turn)) {
      throw invalid('Cannot pin text from a rewound turn.');
    }
    const pins = this.briefPins(chatId);
    const existing = pins.find(pin => pin.recordSeq === recordSeq && pin.quote === quote && (pin.parent === true) === parent);
    if (existing) return existing;
    if (pins.length >= 24) throw invalid('24 pinned: unpin one to pin more');
    const role: 'user' | 'assistant' | 'step' = target.type === 'step' ? 'step'
      : (target.type === 'turn' || (target.type === 'message' && target.role === 'user')) ? 'user' : 'assistant';
    // Who wrote the pinned record and when, for the page's rows: its agent (a step's own), its time, a peer message's sender.
    const from = target.type === 'message' ? target.from?.name : undefined;
    const id = randomUUID();
    this.append(entry, {
      type: 'brief-pin', id, recordSeq, quote, role, sourceAgent: (target as { agent?: Agent | null }).agent ?? null, sourceAt: target.at,
      ...(typeof from === 'string' ? { sourceFrom: from } : {}), ...(parent ? { parent: true as const } : {}),
    });
    this.touchUnforkedChildren(entry);
    const added = this.briefPins(chatId).find(pin => pin.id === id);
    if (!added) throw new PolyError('unavailable', 'The pinned excerpt is missing from the chat.');
    return added;
  }

  /** Unpins a pinned excerpt by id; a side chat's of its parent's pins, for the side chat alone. */
  unpinBrief(chatId: string, id: string): void {
    const entry = this.unarchivedEntry(chatId);
    if (typeof id !== 'string' || !id.trim()) throw invalid('Name the pinned excerpt to remove.');
    if (!this.notePins(entry).some(pin => pin.id === id)) return;
    this.append(entry, { type: 'brief-unpin', id });
    this.touchUnforkedChildren(entry);
  }

  /** Sets or clears the user's edited next note to `agent`, sent in place of the generated one on the next turn carrying a note to it; null drops the edit. */
  async editBrief(chatId: string, agent: Agent, text: string | null): Promise<BriefPreview> {
    const entry = this.entry(chatId);
    if (typeof agent !== 'string' || !this.known(agent)) throw invalid('Choose one of the agents Poly can run.');
    if (text !== null && (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > PROMPT_LIMIT)) throw invalid('A note is text, at most the size a prompt may be.');
    const d = derive(this.load(entry));
    if ((d.edits[agent] ?? null) !== text) this.append(entry, { type: 'note-edit', agent, text });
    return this.previewBrief(chatId, agent);
  }

  /** Every CLI session the chat and its side chats named, oldest first; `current`, the one the agent's next turn resumes. */
  chatSessions(chatId: string): ChatSession[] {
    const entry = this.entry(chatId);
    const found = new Map<string, ChatSession>();
    for (const [chat, kind] of [[entry, 'chat'] as const, ...[...this.entries.values()].filter(side => side.meta.sideParent === entry.id).map(side => [side, 'side'] as const)]) {
      for (const session of this.sessionList(chat).sessions) if (!found.has(session.id)) found.set(session.id, { ...session, kind });
    }
    return [...found.values()].sort((a, b) => a.at.localeCompare(b.at));
  }
  /** A parent polls all its sides. Keep each side's session list and agent by its log's version, so an unchanged side is
   * not read at all; a changed one is read through its kept index (`chatIndex`: kept up by its appends, or read on from
   * where it was), never whole again. The derived state of a side never opened is not kept (`chatDerived`). */
  private sessionList(chat: ChatEntry) {
    const version = logVersion(chat.file);
    const kept = this.sessionLists.get(chat);
    if (kept?.version === version) return kept;
    const opened = this.chatCache.has(chat);
    const records = this.chatIndex(chat, true).facts;
    const d = opened ? this.chatDerived(chat, records).derived : derive(records);
    const sessions: Omit<ChatSession, 'kind'>[] = [];
    for (const record of records) {
      if (record.type !== 'session' || sessions.some(item => item.id === record.id)) continue;
      sessions.push({ agent: record.agent, id: record.id, folder: this.cwd(chat), at: record.at, chat: chat.id, current: stateOf(d, record.agent).session === record.id });
    }
    const next = { version, agent: d.selection?.agent ?? null, sessions };
    this.sessionLists.set(chat, next);
    return next;
  }

  /** Returns the CLI's own command to resume a sub-agent's own session in a terminal: a Codex thread, Antigravity conversation, or OpenCode/Kilo child session. */
  async subagentResumeCommand(chatId: string, subId: string): Promise<{ command: string; cwd: string }> {
    const entry = this.entry(chatId);
    const { agent } = this.subagentOf(entry, subId);
    if (agent !== 'codex' && agent !== 'antigravity' && agent !== 'opencode' && agent !== 'kilo') {
      throw new PolyError('unavailable', `A ${this.name(agent)} sub-agent has no session of its own to resume.`);
    }
    if ((agent === 'opencode' || agent === 'kilo') && !isRealOcSubagentId(subId)) {
      throw new PolyError('unavailable', `This ${this.name(agent)} sub-agent has no session of its own to resume.`);
    }
    const cwd = this.cwd(entry);
    return { command: this.historyService.formatResumeCommand(agent, subId, null), cwd };
  }

  // ---- Rewind & SITREP (delegated to RewindService & SettingsService) -----------------------------------------------

  checkpoints(chatId: string): Checkpoint[] { return this.rewindService.checkpoints(chatId); }
  rewind(chatId: string, input: { turn: string; code: boolean; conversation: boolean; preview?: boolean }): Promise<RewindPreview | RewindAnswer> {
    return this.rewindService.rewind(chatId, input);
  }
  undoRewind(chatId: string, rewind: string): Promise<void> { return this.rewindService.undoRewind(chatId, rewind); }
  sitrep(): Promise<SitrepStatus> { return this.settingsService.sitrep(); }
  chatSitrep(chatId: string): Promise<ChatSitrep> { return this.settingsService.chatSitrep(chatId); }

  // ---- Images -------------------------------------------------------------------------------------------------------

  private attachments(entry: ChatEntry): string {
    return path.join(this.attachmentsDir, entry.id);
  }

  /** The image's file under the chat's folder of images, only for a name `saveImage` gave this chat. */
  private imageFile(entry: ChatEntry, file: unknown): string {
    if (typeof file !== 'string' || !IMAGE_NAME.test(file)) throw new PolyError('not-found', 'There is no such image in this chat.');
    const full = path.join(this.attachments(entry), file);
    if (!fs.existsSync(full)) throw new PolyError('not-found', 'There is no such image in this chat.');
    return full;
  }

  /**
   * Keeps an image under the chat's folder of images: pasted, by its bytes; chosen with + or dropped, by its
   * absolute path, which the engine reads itself, refused for a protected path or unreadable file, or where
   * its first bytes are not a valid image (no Poly-imposed size limit; pasted images arrive as bytes).
   */
  async saveImage(chatId: string, image: { name: string; type: string; data: string } | { path: string }): Promise<string> {
    let entry = this.entry(chatId);
    if (!image || typeof image !== 'object') throw invalid('Send an image.');
    let extension: string | undefined;
    let bytes: Buffer;
    if ('path' in image) {
      // A chosen or dropped image is copied as it is, its type read from its first bytes, with no
      // Poly-imposed size limit: each CLI's own image path decides what it takes (Codex's encoded budget; Claude's API).
      const { real, extension: kind } = await imageAt(image.path);
      entry = this.entry(chatId);
      const folder = this.attachments(entry);
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      const file = `${randomUUID()}.${kind}`;
      await fs.promises.copyFile(real, path.join(folder, file));
      await fs.promises.chmod(path.join(folder, file), 0o600);
      return file;
    } else {
      extension = Object.entries(IMAGE_TYPES).find(([, type]) => type === image.type)?.[0];
      if (!extension) throw invalid('An image is a PNG, JPEG, GIF or WebP.');
      bytes = typeof image.data === 'string' ? Buffer.from(image.data, 'base64') : Buffer.alloc(0);
    }
    if (!bytes.length) throw invalid('The image is empty.');
    const folder = this.attachments(entry);
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const file = `${randomUUID()}.${extension}`;
    fs.writeFileSync(path.join(folder, file), bytes, { mode: 0o600 });
    return file;
  }

  image(chatId: string, file: string): { type: string; data: Buffer } {
    const full = this.imageFile(this.entry(chatId), file);
    return { type: IMAGE_TYPES[path.extname(full).slice(1)], data: fs.readFileSync(full) };
  }

  // ---- Turns --------------------------------------------------------------------------------------------------------

  async send(chatId: string, input: SendInput): Promise<SendAnswer> {
    // A send clears any Continue scheduled for the window's reset.
    const entry = this.entries.get(chatId);
    if (entry) this.clearResume(entry);
    this.mailbox.heard(chatId);
    await this.cuaStream.clearKilledForUserTurn();
    return this.deliver(chatId, input, {});
  }

  /**
   * Continue's words where the request carries none (`polyPrompts`): the user's own skill command
   * (`/poly-continue`) while their Continue prompt is on, else the engine's own (`continueText`).
   */
  private async continueWords(agent: Agent): Promise<string | undefined> {
    if (agent !== 'claude' && agent !== 'codex') return undefined;
    // `src/final-machines/prompts.ts`: `claude` and `codex` say which CLI has the skill written.
    const prompts = await import(new URL('./final-machines/prompts.ts', import.meta.url).href).catch(() => null) as { polyPrompts?: () => ({ id: string; on: boolean } & Partial<Record<'claude' | 'codex', boolean>>)[] } | null;
    try {
      const own = prompts?.polyPrompts?.().find(prompt => prompt.id === 'continue');
      return own && (own[agent] ?? own.on) ? '/poly-continue' : undefined;
    } catch { return undefined; }
  }

  /**
   * Delivers a send, edit, or queued follow-up: `rewind` is the turn an edit withdraws; for a follow-up, `wait` refuses
   * while a turn runs so it waits for that turn's end, `taken` runs in the step its message reaches a turn or the
   * running agent (or is found there already by its request id), and `shell` (Codex's `QueuedInputAction::RunShell`
   * / `Plain`) carries whether a queued item was marked as a shell command when queued so its text is never re-parsed.
   */
  private async deliver(chatId: string, input: SendInput, how: { rewind?: string; wait?: true; taken?: () => void; shell?: boolean; from?: FollowUp['from'] }): Promise<SendAnswer> {
    if (this.closed) throw new Error('Poly is shutting down.');
    if (!input || typeof input !== 'object') throw invalid('Send an object.');
    if (how.rewind !== undefined && input.continue !== undefined) throw invalid('An edited message is a message, not a Continue.');
    const requestId = input.requestId ?? null;
    if (requestId !== null && (typeof requestId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(requestId))) throw invalid('A request id is 1 to 128 letters, digits or _ . : -');
    // Until it reaches the agent (`begin`, `steer`), a send can be cancelled by its request id (`cancelSend`).
    const mark = requestId === null ? null : this.sendMark(chatId, requestId);
    if (mark?.withdrawn) {
      this.sending.delete(`${chatId}\n${requestId}`);
      throw new PolyError('cancelled', 'Cancelled before it reached the agent.');
    }
    if (mark) mark.holders += 1;
    try {
      return await this.deliverOnce(chatId, input, how, requestId, mark);
    } finally {
      if (mark && --mark.holders === 0 && this.sending.get(`${chatId}\n${requestId}`) === mark) this.sending.delete(`${chatId}\n${requestId}`);
    }
  }

  /**
   * Sends currently in flight that have not reached their agent, keyed by chat and request id: `withdrawn` once
   * Cancel arrives for one, so that it never does. Cancel may arrive before its send has reached the engine (two requests on
   * their way at once): it leaves its mark, which that send then finds; a mark no send has taken expires after a minute.
   */
  private readonly sending = new Map<string, { withdrawn: boolean; holders: number; at: number }>();
  private sendMark(chatId: string, requestId: string): { withdrawn: boolean; holders: number; at: number } {
    const now = Date.now();
    for (const [key, mark] of this.sending) if (mark.holders === 0 && now - mark.at > 60_000) this.sending.delete(key);
    const key = `${chatId}\n${requestId}`;
    let mark = this.sending.get(key);
    if (!mark) this.sending.set(key, mark = { withdrawn: false, holders: 0, at: now });
    return mark;
  }

  async cancelSend(chatId: string, requestId: string): Promise<{ outcome: 'withdrawn' | 'given' | 'ended' }> {
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(requestId)) throw invalid('Name the send by its request id.');
    const entry = this.entry(chatId);
    // A message given to a running turn (`steer`): that message alone, never the turn. Claude Code takes back one it has
    // not taken yet (`cancel_async_message`, as its own ↑ does, `takeBack`); one taken, or given to Codex or an ACP agent,
    // which take none back, stays the turn's, and the turn goes on.
    const steered = entry.steers.get(requestId);
    if (steered) {
      const run = entry.run;
      if (run?.id !== steered.turn) return { outcome: 'ended' };
      // Its hand-off settles when the CLI answers it, or the turn ends (`steer`); until then it is neither queued nor refused.
      while (run.steers.has(steered.message) && !run.finished) await new Promise(done => setTimeout(done, 50));
      if (run.agent !== 'claude' || !run.queued.some(item => item.id === steered.message)) return { outcome: 'given' };
      const dropped = await this.control(chatId, 'take-back', { ids: [steered.message] }, 'claude');
      if (!Array.isArray(dropped) || !dropped.includes(steered.message) || !run.queued.some(item => item.id === steered.message)) return { outcome: 'given' };
      run.queued = run.queued.filter(item => item.id !== steered.message);
      // As Take back after Send now (`takeBack`): where Claude Code cut the turn for it, the turn ends as Stop ends one.
      const cut = (run.turn.sendingNow.get(steered.message) ?? 'delivering') !== 'delivering';
      run.turn.sendingNow.delete(steered.message);
      entry.steers.delete(requestId);
      if (cut && entry.run === run && !run.ending) this.stopRun(entry, run);
      this.touched(entry);
      return { outcome: 'withdrawn' };
    }
    const turn = derive(this.facts(entry)).turns.find(info => info.rec.requestId === requestId)?.rec.turn;
    if (turn === undefined) {
      this.sendMark(chatId, requestId).withdrawn = true;
      return { outcome: 'withdrawn' };
    }
    // A turn the send began, still running: stopped as Stop stops it, and withdrawn once it has ended, as an edit withdraws
    // one (`finish`), so that its message reaches no agent later, in no note and no Brief (`shown`), and a session that
    // took it is taken back to before it on its next turn (`derive`, `rewind`).
    const run = entry.run;
    if (run?.id !== turn) return { outcome: 'ended' };
    run.withdrawn = true;
    this.stop(chatId);
    return { outcome: 'withdrawn' };
  }

  private async deliverOnce(chatId: string, input: SendInput, how: { rewind?: string; wait?: true; taken?: () => void; shell?: boolean; from?: FollowUp['from'] }, requestId: string | null, mark: { withdrawn: boolean } | null): Promise<SendAnswer> {
    const withdrawn = () => new PolyError('cancelled', 'Cancelled before it reached the agent.');
    if (input.continue !== undefined && input.continue !== true) throw invalid('continue is true or left out.');
    const continuing = input.continue === true;
    if (input.clearContext !== undefined && typeof input.clearContext !== 'boolean') throw invalid('clearContext is true or false.');
    const clearContext = input.clearContext === true;
    if (clearContext && (continuing || how.rewind !== undefined)) throw invalid('Clear context applies only to a new message.');
    if (input.text !== undefined && input.text !== null && typeof input.text !== 'string') throw invalid('A message is text.');
    // A Continue's `text` is its words (the user's own prompt), sent on the same agent.
    const words = continuing && typeof input.text === 'string' && input.text.trim() ? input.text : undefined;
    // No Poly-imposed length or image count cap; each CLI's own input path enforces its own (Codex's
    // 1,048,576 characters, `protocol/src/user_input.rs` `MAX_USER_INPUT_TEXT_CHARS`; its images by an encoded budget,
    // `tui/src/chatwidget/image_submission.rs`), and refuses in its own words.
    const images = input.images ?? [];
    if (!Array.isArray(images)) throw invalid('Images are a list.');
    if (continuing && images.length) throw invalid('A Continue carries no images.');
    // The original file name of each image the user chose, dropped, or pasted, in order.
    const imageNames = input.imageNames;
    if (imageNames !== undefined && (!Array.isArray(imageNames) || imageNames.length !== images.length
      || !imageNames.every(name => typeof name === 'string' && name.length <= 1000))) {
      throw invalid('Give each image\'s name, in the images\' order.');
    }
    // A message is text, images, or both; a send that is not a Continue needs one of them. A message of
    // images alone is recorded with empty text.
    const text = continuing ? null : input.text?.trim() || images.length ? input.text ?? '' : clearContext ? 'Implement the plan.' : '';
    if (!continuing && !text?.trim() && !images.length) throw invalid('Write a message, or add an image.');
    // A sub-agent's own session takes its first message once the sub-agent has ended.
    if (this.entry(chatId).meta.subagent) await this.bringSubagent(this.entry(chatId));

    // Everything below is decided in one step. A new turn whose brief shows the workspace reads Git first, off the
    // engine's thread, and then decides again, since another send may have started a turn meanwhile.
    let workspace: Workspace | null = null;
    let own = null as { session: string; record: OwnRead } | null;
    for (;;) {
      const entry = this.unarchivedEntry(chatId);
      // No message reaches a missing folder or a worktree being removed or restored.
      const cwd = this.cwd(entry);
      this.worktreeService.checkCheckout(entry.id, cwd, false);
      if (this.worktreeService.reviewRestoring(entry) || !isDirectory(cwd)) {
        const state = this.worktreeService.reviewRestoring(entry) ? { kind: 'restorable' as const } : await this.worktreeState(chatId);
        if (state.kind !== 'available' && state.kind !== 'none') {
          this.touched(entry);
          throw new PolyError('unavailable', state.kind === 'restorable'
            ? 'Restore the worktree or choose another folder to continue.'
            : `The chat’s folder is missing: ${cwd}`);
        }
        continue;
      }
      for (const image of images) this.imageFile(entry, image);
      const selection = this.resolve(entry, clearContext ? { ...input, plan: false } : input);
      if (clearContext && selection.agent !== 'codex') throw invalid('Clear context is only available for Codex.');
      const target = entry.run?.agent ?? selection.agent;
      let shell: string | null;
      if (continuing) shell = null;
      else if (how.shell === true) {
        if (target !== 'codex' && target !== 'claude') {
          throw new PolyError('invalid', `Shell commands (!) run in Claude Code and Codex, not ${this.name(target)}. Switch back to one of them to retry, or edit it.`);
        }
        shell = text?.startsWith('!') ? text.slice(1) : text ?? '';
      } else if (how.shell === false) {
        shell = null;
      } else {
        shell = shellOf(target, text);
      }
      if (shell !== null && !shell.trim()) throw invalid('Write a command after the !.');
      // Codex's `/goal`, as its own screen takes it ("Usage: /goal [<objective>|clear|edit|pause|resume]", Codex 0.173): its
      // goal, by its app-server's `thread/goal/*`, never a message, which `turn/start` would give the model as text. An
      // objective, or `resume`, with no turn running, is a turn Codex runs itself once the goal is active (`nativeGoal`,
      // `src/codex.ts` `startNativeGoal`); the rest are answered at once in the chat (`codexGoal`).
      const goal = !continuing && shell === null && target === 'codex' && !images.length ? /^\s*\/goal(?:\s+([\s\S]*))?$/.exec(text ?? '') : null;
      const goalArg = goal ? goal[1]?.trim() ?? '' : null;
      // Codex's `/memories` is its screen's picker, never a message, which `turn/start` would give the model as text: typed
      // in a chat's box or a side chat's, it opens Poly's (`composer.js` `showMemories`, `setCodexMemories`). What reaches the
      // engine as text came another way (another chat's message, a scheduled task, a queued message edited to it).
      if (!continuing && shell === null && target === 'codex' && /^\s*\/memories(?:\s[\s\S]*)?$/.test(text ?? '')) {
        throw invalid('Codex’s /memories opens its memory settings, not a message: type it in the chat’s box.');
      }
      const goalTurn = goalArg !== null && !entry.run && !['', 'clear', 'edit', 'pause'].includes(goalArg);
      if (goalArg !== null && !goalTurn) {
        if (mark?.withdrawn) throw withdrawn();
        await this.codexGoal(entry, goalArg);
        how.taken?.();
        return { turn: entry.run?.id ?? '', duplicate: false, steered: false };
      }
      const index = this.chatIndex(entry);
      const state = derive(index.facts);
      if (requestId !== null) {
        const repeat = entry.steers.get(requestId);
        if (repeat) {
          if (repeat.text !== text) throw new PolyError('reused-id', 'This request id was used for another message.');
          how.taken?.();
          return { turn: repeat.turn, duplicate: true, steered: true, message: repeat.message };
        }
        const earlier = state.turns.find(info => info.rec.requestId === requestId);
        if (earlier) {
          const prompt = continuing ? null : index.prompt(earlier.rec.turn);
          const same = (continuing ? earlier.rec.cause === 'continue'
            : earlier.rec.cause === 'send' && prompt?.text === text && JSON.stringify(prompt.images ?? []) === JSON.stringify(images)
              && Boolean(earlier.rec.clearContext) === clearContext)
            && SELECTION_FIELDS.every(field => input[field] === undefined || chosen(input, field) === chosen(earlier.rec, field));
          if (!same) throw new PolyError('reused-id', 'This request id was used for another message.');
          how.taken?.();
          return { turn: earlier.rec.turn, duplicate: true, steered: false };
        }
      }
      const run = entry.run;
      if (run && how.wait) throw new PolyError('running', `${this.name(run.agent)} is working.`);
      if (run && clearContext) throw new PolyError('running', 'Wait for the turn to finish before clearing context.');
      if (run && how.rewind !== undefined) throw new PolyError('running', 'Stop the turn before you edit your message.');
      // Another chat's message waits for the turn's end, as a queued message does: it is not added to a running turn.
      if (run && how.from) throw new PolyError('running', `${this.name(run.agent)} is working: the message waits for its turn to end.`);
      if (run) {
        const wait = run.ending ? `${this.name(run.agent)} is stopping. Try again in a moment.` : null;
        if (continuing) throw new PolyError('running', wait ?? 'A turn is running. Stop it before you continue.');
        if (input.agent !== undefined && input.agent !== run.agent) throw new PolyError('running', wait ?? `${this.name(run.agent)} is working. Stop it before you choose another agent.`);
        // A queued plain message starting with "!" must never be re-parsed as a shell command by Codex's mid-turn steer.
        if (how.shell === false && run.agent === 'codex' && shellOf('codex', text) !== null) {
          throw new PolyError('not-steerable', 'Plain messages starting with "!" wait for the Codex turn to finish.');
        }
        // A `!` command typed while Claude works waits for its turn's end (the page queues it, `public/composer.js`): Poly
        // runs it as a turn of its own (`claude.ts`, `shellTurn`), never given to the running turn as words.
        if (shell !== null && run.agent === 'claude') throw new PolyError('not-steerable', wait ?? 'Claude is working: the command waits for its turn to end.');
        // Images go with a message added to a running turn, as each CLI takes them (Claude Code's queued message with
        // its image blocks; Codex's `turn/steer` with its `localImage` items).
        if (mark?.withdrawn) throw withdrawn();
        const steered = await this.steer(entry, run, text as string, requestId, shell === null ? images : [], imageNames, shell === null ? undefined : true);
        how.taken?.();
        return steered;
      }
      // When the same message is sent again after its CLI refused it before taking anything (e.g. Unarchive and resume),
      // treat it as that turn's retry: withdraw the refused turn as an edit does, so the message shows once and its thread
      // is given no note of it.
      const last = state.turns.at(-1);
      const refused = how.rewind === undefined && !continuing ? last : undefined;
      if (refused?.end?.status === 'failed' && (refused.end.error?.category === 'session-archived' || refused.end.error?.category === 'session-busy')
        && refused.rec.agent === selection.agent && refused.rec.cause === 'send' && index.prompt(refused.rec.turn)?.text === text
        && JSON.stringify(refused.images ?? []) === JSON.stringify(images)) {
        how = { ...how, rewind: refused.rec.turn };
      }
      if (how.rewind !== undefined) {
        // Another chat's message is that chat's: sent or deleted, never edited (`mailboxDeliver`).
        const first = this.load(entry).find(record => record.type === 'message' && record.role === 'user' && record.turn === how.rewind);
        if (last?.rec.turn !== how.rewind || last.rec.cause !== 'send' || (first?.type === 'message' && first.from)) throw new PolyError('not-found', 'Only your last message can be edited.');
      }
      const reach = this.reach(entry, selection);
      // A plain send back to a settled session carries only the person's new message. Pass that decision straight
      // through to begin (no await in between). Anything that might use prior words takes the full conversation.
      const plain = !continuing && !clearContext && how.rewind === undefined && !how.from && !goalTurn && shell === null
        && !entry.meta.sideParent && !entry.meta.subagent && !reach.fork && !this.noteHolder(entry)
        && last && settledTurn(last) && last.rec.cause !== 'import' && last.rec.agent === selection.agent;
      // A promoted chat that already owns its session still inherits its parent's state and Claude read path.
      const prior = plain && entry.meta.promotedFrom ? this.sideBefore(entry, undefined, true) : null;
      const direct = prior ? derive([...prior.records, ...this.sideOwnRecords(entry, index.facts, prior, true)]) : state;
      const choice = plain && !direct.rewind[selection.agent] ? sessionFor(direct, selection, reach) : null;
      const resume = choice?.session === 'resume' && choice.why === 'same-agent' && choice.brief === 'none'
        ? { state: direct, choice, prior } : undefined;
      if (!clearContext && !resume) {
        const whole = this.conversation(entry);
        const d = derive(whole, how.rewind ?? null);
        const found = sessionFor(d, selection, reach);
        if (found.brief === 'delta' && found.sessionId && own?.session !== found.sessionId) {
          own = { session: found.sessionId, record: await this.sessionRecord(entry, selection.agent, found.sessionId) };
          continue;
        }
        if (workspace === null && decide(d, shown(whole, d.withdrawn), selection, own?.record, reach).brief !== 'none') {
          workspace = await readWorkspace(this.cwd(entry));
          continue;
        }
      }
      const said = continuing ? words ?? await this.continueWords(selection.agent) : undefined;
      if (mark?.withdrawn) throw withdrawn();
      const turn = this.begin(entry, selection, {
        cause: continuing ? 'continue' : 'send', text, requestId, images, imageNames, rewind: how.rewind,
        ...(continuing ? { words: said } : {}),
        ...(how.from && !continuing ? { from: how.from } : {}),
        ...(shell !== null ? { shell } : {}),
        ...(goalTurn ? { nativeGoal: goalArg === 'resume' ? {} : { objective: goalArg as string } } : {}),
        ...(clearContext ? { clearContext: true } : {}),
      }, workspace, own?.record, resume);
      // The chain this turn's messages to other chats carry on (`MailboxService`, `CHAIN_LIMIT`): another chat's message's
      // place in its chain; none for the person's own, a queued one of theirs, a schedule's, or a Continue.
      this.mailbox.began(chatId, how.from && !continuing ? this.mailboxHop(requestId) : 0);
      how.taken?.();
      return { turn, duplicate: false, steered: false };
    }
  }

  /**
   * Codex's `/goal` answered at once, in its screen's words, by the chat's live Codex (`compose-goal`), else by an
   * app-server of its own on the chat's stored thread (`storedGoal`): shown, cleared, paused, or, while a turn runs,
   * set or resumed. `edit` shows the goal as `/goal` does: Codex's screen opens it in its editor.
   */
  private async codexGoal(entry: ChatEntry, arg: string): Promise<void> {
    const input: ComposeGoalInput = arg === '' || arg === 'edit' ? { action: 'get' }
      : arg === 'clear' ? { action: 'clear' }
        : arg === 'pause' ? { action: 'set', status: 'paused' }
          : arg === 'resume' ? { action: 'set', status: 'active' } : { action: 'set', objective: arg, status: 'active' };
    const thread = stateOf(derive(this.facts(entry)), 'codex').session;
    const live = [...this.procs].some(proc => proc.chat === entry.id && proc.agent === 'codex' && !proc.exiting && proc.child.connected);
    if (!thread) {
      this.notice(entry, input.action === 'get' ? 'No goal is currently set.'
        : input.action === 'clear' ? 'This thread does not currently have a goal.' : 'The session must start before you can change a goal.');
      return;
    }
    const result = (live
      ? await this.control(entry.id, 'compose-goal', { arg: JSON.stringify(input) }, 'codex')
      : await storedGoal(this.cwd(entry), thread, input)) as { goal?: ComposeGoal | null; cleared?: boolean } | undefined;
    this.notice(entry, goalWords(input, result ?? {}));
  }

  /**
   * A message given to the running agent, as each CLI does itself. It waits in `queued` until the agent
   * takes it (`taken`), and only then is its record written, with the id the send answers (`message`), which is the id
   * it is given to the agent with (`steer`); one not taken by the turn's end is given to no agent and never written
   * (`finish`), matching Claude Code's queued-message lifecycle.
   */
  private async steer(entry: ChatEntry, run: Run, text: string, requestId: string | null, images: string[] = [], imageNames?: string[], shell?: true): Promise<{ turn: string; duplicate: boolean; steered: boolean; message: string }> {
    const refused = () => new PolyError('not-steerable', `${this.name(run.agent)} cannot take a message now.`);
    if (!run.turn.live.steerable || run.ending || !run.proc?.child.connected) throw refused();
    // A UUID, which the CLI takes as the message's own (Claude's `uuid`, Codex's `clientUserMessageId`; `src/worker-types.ts`).
    const id = randomUUID();
    if (requestId !== null) entry.steers.set(requestId, { turn: run.id, text, message: id });
    // Return the worker's own message when it refuses the steer (e.g. Codex refusing "/compact" during a task).
    const said = { words: '' };
    // It waits as long as the CLI takes to answer, as its own client waits (Codex's TUI sets `turn/steer` no limit,
    // `tui/src/app_server_session.rs`): a limit of Poly's would refuse a message the CLI then takes. The turn's end
    // answers it no (`finish`), and so does its process's (`exited`).
    const ok = await new Promise<boolean>(resolve => {
      // It waits from its `steer-result`, in the same step, so that a `taken` read with that answer finds it.
      run.steers.set(id, (value, error) => {
        if (value && !run.finished) run.queued.push({ id, text, ...(shell ? { shell } : {}), ...(images.length ? { images, ...(imageNames ? { imageNames } : {}) } : {}) });
        if (!value && typeof error === 'string' && error.trim()) said.words = error;
        resolve(value);
      });
      if (!this.tell(run.proc, { type: 'steer', id, text, ...(images.length ? { images: images.map(image => path.join(this.attachments(entry), image)) } : {}) })) {
        run.steers.delete(id);
        resolve(false);
      }
    });
    if (!ok) {
      if (requestId !== null) entry.steers.delete(requestId);
      throw said.words ? new PolyError('not-steerable', said.words) : refused();
    }
    this.touched(entry);
    return { turn: run.id, duplicate: false, steered: true, message: id };
  }

  /**
   * Take back, in a Claude chat: each message still waiting, dropped from Claude Code's queue by the uuid it was
   * given with (`cancel_async_message`, SDK `sdk.d.ts:4022-4028`, through the worker's `take-back`), matching Claude Code's ↑
   * behavior (removing queued messages back into the input box). Those it dropped leave `queued` and are never written;
   * one it had already passed to Claude stays, and is written when taken.
   */
  async takeBack(chatId: string): Promise<{ taken: { id: string; text: string }[] }> {
    const entry = this.entry(chatId);
    const run = entry.run;
    const agent = run?.agent ?? entry.agent;
    // In a Codex chat a message sent into the turn is not taken back, as in Codex's own screen; an ACP agent takes none.
    if (agent !== null && agent !== 'claude') throw new PolyError('unavailable', `${this.name(agent)} takes no waiting message back.`);
    const waiting = [...(run?.queued ?? [])];
    if (!run || !waiting.length) return { taken: [] };
    // To the running turn's process, the ids in the order sent; it answers those Claude Code dropped.
    const value = await this.control(chatId, 'take-back', { ids: waiting.map(item => item.id) }, 'claude');
    const dropped = new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []);
    // One taken meanwhile has its record, and is not given back.
    const taken = waiting.filter(item => dropped.has(item.id) && run.queued.includes(item));
    run.queued = run.queued.filter(item => !taken.includes(item));
    // One asked to be sent now and taken back is no longer being sent (`Turn.sendingNow`). Where Claude Code cut the turn
    // for it (`stopped`), or may have (no answer yet), nothing is left to run: the person's two acts stopped the turn, and
    // it ends as Stop ends one, the cut's result no failure and no stop from another device.
    const cut = taken.some(item => (run.turn.sendingNow.get(item.id) ?? 'delivering') !== 'delivering');
    for (const item of taken) run.turn.sendingNow.delete(item.id);
    if (cut && entry.run === run && !run.ending) this.stopRun(entry, run);
    if (taken.length) this.touched(entry);
    return { taken: taken.map(({ id, text }) => ({ id, text })) };
  }

  /**
   * Send now: a waiting message (an id of `ChatSummary.queued`) sent at once by its CLI's own Send now (through the
   * worker's `send-now`), in the same session and the same turn of Poly's, whose `taken` writes its record as for any
   * waiting message. Nothing is stopped, withdrawn or paused here. Claude: Claude Code's interrupt with `send_now` and the
   * message's uuid, which cuts the running tool or request and runs that message next; the cut is drawn interrupted and its
   * result is no error (`Turn.sendingNow`). Codex: its screen's Esc while messages wait, its `turn/interrupt`, then every
   * message still waiting sent again as one, in a turn of the thread's own (`codex.ts` `joinNotes`), which this turn
   * goes on in. Not offered for Antigravity: a message Antigravity waits to take is its own steer, already given to it and
   * kept in its conversation through a cancel, so sending it again would duplicate the words; a queued follow-up not yet
   * sent to Antigravity is sent now by `sendFollowUpNow`.
   */
  async sendNow(chatId: string, id: string): Promise<{ outcome: SendNowOutcome }> {
    if (typeof id !== 'string' || !id) throw invalid('Name the waiting message.');
    await this.cuaStream.clearKilledForUserTurn();
    const entry = this.entry(chatId);
    const run = entry.run;
    if (!run) throw new PolyError('idle', 'No turn is running in this chat.');
    if (run.ending) throw new PolyError('running', `${this.name(run.agent)} is stopping.`);
    if (run.agent !== 'claude' && run.agent !== 'codex') throw new PolyError('unavailable', `${this.name(run.agent)} has no Send now for a message it is waiting to take: it takes it at its next step.`);
    if (!run.queued.some(item => item.id === id)) return { outcome: 'nothing_waiting' };
    // From before the request, so that what the cut reports, which can come before the answer, is read as the cut.
    run.turn.sendingNow.set(id, 'asked');
    let outcome: SendNowOutcome;
    try {
      const value = await this.control(chatId, 'send-now', { ids: [id] }, run.agent);
      outcome = value === 'delivering' || value === 'nothing_waiting' ? value : 'stopped';
    } catch (error) {
      run.turn.sendingNow.delete(id);
      throw error;
    }
    if (outcome === 'nothing_waiting') run.turn.sendingNow.delete(id);
    else if (run.turn.sendingNow.has(id)) run.turn.sendingNow.set(id, outcome);
    return { outcome };
  }

  /**
   * What the `/` menu lists for an agent in the chat (the composer's selected agent, passed as `agent` on every request;
   * if omitted, the chat's selected agent or the project's default). Claude's and an ACP agent's: the last list its
   * process reported in this chat in this run (`commands`), kept after the process ends for idleness; if none read yet,
   * the note says so. Codex's: `codexCommands` of `src/providers.ts` for the chat's folder, "/compact" once the chat has
   * a Codex thread and then its enabled skills, read when the list first opens in the chat and again after each Codex
   * turn's end (`codexRead`); "/compact" is disabled while a Codex turn runs in the chat, matching Codex's own
   * `available_during_task` rule. Each list omits `/model`, `/config`, and `/autocompact` (`offered`, `src/providers.ts`).
   * On a turn that hands the chat to another agent, every row is disabled with a note explaining that a command cannot
   * precede the handoff brief. The engine decides each row's `disabled` state and note.
   */
  async commands(chatId: string, agent?: Agent): Promise<CommandsAnswer> {
    const entry = this.entry(chatId);
    if (agent !== undefined && (typeof agent !== 'string' || !this.known(agent))) throw invalid('Choose one of the agents Poly can run.');
    if (!isDirectory(this.cwd(entry))) return { commands: [], note: 'This chat’s folder is missing.' };
    const d = derive(this.facts(entry));
    const shown = agent ?? this.pick(d, {}).agent;
    if (shown === 'codex' && !entry.commands.has('codex')) entry.commands.set('codex', await this.codexRead(entry, d));
    // Claude Code's own list before its first turn in the chat, read as its models are (`claudeCommandsIn`).
    // An ACP agent's, as its last session on this machine listed them, until this chat's own session lists its own.
    const list = entry.commands.get(shown) ?? (shown === 'claude' ? await claudeCommandsIn(this.cwd(entry)).catch(() => null)
      : isNative(shown) ? null : this.settingsService.rememberedCommands(shown));
    const busy = shown === 'codex' && entry.run?.agent === 'codex';
    const commands = (list ?? []).map(item => ({
      ...item, aliases: [...item.aliases], ...(busy && item.name === CODEX_COMPACT.name ? { disabled: true as const } : {}),
    }));
    // A command to Claude Code or Codex can start the turn that hands the chat over: its note goes separately (`begin`).
    if (entry.agent !== null && shown !== entry.agent && shown !== 'claude' && shown !== 'codex') {
      return {
        commands: commands.map(item => ({ ...item, disabled: true as const })),
        note: `A command can't start the turn that hands this chat to ${this.name(shown)}. Send a message first.`,
      };
    }
    return { commands, note: list === null ? `${this.name(shown)}'s commands show once it is running in this chat.` : null };
  }

  /** Codex's list for the chat's folder, from the readings Codex (`codexCommands`); `thread`, the chat has a Codex thread. */
  private codexRead(entry: ChatEntry, d: Pick<Derived, 'agents'>): Promise<AgentCommand[]> {
    return codexCommands({ workspace: this.cwd(entry), thread: Boolean(stateOf(d, 'codex').session) });
  }

  /**
   * What the `/` menu lists for `agent` in a new chat of the project not yet created:
   * Codex's enabled skills of the project's primary folder (`createChat`), from the
   * readings Codex (`codexCommands`), with no "/compact", since no thread exists yet; for Claude and an ACP agent, whose
   * lists come from a chat's own process, none, with the note. Read on demand since there is no chat to cache it on.
   */
  async projectCommands(id: string, agent: Agent): Promise<CommandsAnswer> {
    const project = this.projectService.project(id);
    // Another machine's project is answered there: this engine has none of its folders.
    if (project.connection) throw new PolyError('unavailable', 'This project is on another machine.');
    if (typeof agent !== 'string' || !this.known(agent)) throw invalid('Choose one of the agents Poly can run.');
    if (agent === 'claude') return { commands: await claudeCommandsIn(primaryOf(project)), note: null };
    if (agent !== 'codex') {
      const remembered = this.settingsService.rememberedCommands(agent);
      return remembered ? { commands: remembered, note: null } : { commands: [], note: `${this.name(agent)}'s commands show once it is running in this chat.` };
    }
    return { commands: await codexCommands({ workspace: primaryOf(project), thread: false }), note: null };
  }

  /**
   * Starts a turn: chooses the session and brief, writes `turn`, `brief`, and the user's `message`, then sends the
   * prompt to the chat's agent process. Synchronous up to the process, so an automatic switch starts in the same step as
   * the limit's `turn-end`: its brief, which waits for Git (`workspace` null), is written once Git is read, and
   * a new process may wait for this agent's last one to go (`launch`). A send's brief is built before the turn is
   * accepted, so a send that cannot fit is refused. `rewind` names the turn an edit withdraws: everything here
   * is decided with it withdrawn, and its `rewind` record is written just before the turn's own, once nothing has refused.
   */
  private begin(
    entry: ChatEntry, selection: Selection,
    how: { cause: TurnCause; text: string | null; requestId: string | null; images?: string[]; imageNames?: string[]; rewind?: string; review?: ReviewInput['target']; words?: string; shell?: string; nativeGoal?: { objective?: string }; from?: FollowUp['from']; clearContext?: boolean },
    workspace: Workspace | null,
    own?: OwnRead,
    resume?: { state: Derived; choice: Choice; prior: { records: LogRecord[]; parent: ChatEntry } | null },
  ): string {
    const cwd = this.cwd(entry);
    // Nothing starts in a worktree being removed, including an automatic switch's turn.
    if (this.rewindService.isPatchWriting(cwd)) throw new PolyError('unavailable', 'A turn patch is being applied in this checkout.');
    this.worktreeService.checkCheckout(entry.id, cwd, false);
    if (!isDirectory(cwd)) throw new PolyError('unavailable', `The chat's folder is missing: ${cwd}`);
    const info = isNative(selection.agent) ? null : this.infos.find(item => item.id === selection.agent);
    const bin = info ? info.command : resolveBinary(selection.agent);
    if (!bin) {
      throw new PolyError('not-installed', isNative(selection.agent)
        ? `${this.name(selection.agent)}'s CLI was not found. Install it, or set POLY_${selection.agent.toUpperCase()}_BIN to its path.`
        : `${this.name(selection.agent)}'s command was not found on the login shell's PATH.`);
    }
    const all = resume ? [] : this.conversation(entry).slice();
    const d = resume?.state ?? derive(all, how.rewind ?? null);
    // A side chat's first turn forks the main chat's session; a later one resumes the side chat's own session.
    // An opened CLI session resumes that session itself, as its CLI's own resume does.
    // A sub-agent's first turn in a session of its own forks its transcript.
    const side = this.forksAtStart(entry, stateOf(d, selection.agent).session);
    // A side chat's first turn that another chat's message starts while its chat's turn runs, as when its chat sent the
    // message, forks its chat's session at that chat's last finished turn (`forkBeforeRun`).
    const forkBefore = side && how.from ? this.forkBeforeRun(entry, selection.agent, stateOf(d, selection.agent).session) : null;
    // The note and a Continue's words are written from the conversation without its withdrawn turns.
    const records = shown(all, d.withdrawn);
    const parentLog = resume?.prior?.records.length ? resume.prior.parent : this.parentLog(entry, all);
    // Codex's `review/start` takes no text (`turn_processor.rs`, `review_start`): a review carries no note and no
    // words, its prompt empty, in a new session too. A resumed session's note carries what its own record lacks
    // (`decide`), read before the turn by every caller, a send and an automatic turn alike (`sessionRecord`).
    const reach = this.reach(entry, selection);
    // A side chat's new session takes its parent's conversation in the note built here, from the parent as it is now; a
    // fork takes it when its process starts (`spawn`), and its note what of it the fork lacks (`Reach.fork`: the parent's
    // turns its session does not hold, of another agent, cut, or after the point it is forked at). One that another chat's
    // message starts while the parent runs takes it only to before the parent's running turn (`sideCut`), on either path:
    // forked at the parent's last finished turn of the session it holds (`forkBeforeRun`), given what it lacks to there;
    // else a session of its own, given the conversation to there in its note. A fork with no finished turn of that session
    // to stop at would carry the parent's half-done request.
    const cut = side && how.from ? this.sideCut(entry) : undefined;
    const upTo = cut === undefined ? null : this.conversation(entry, cut);
    const noteD = upTo ? derive(upTo, how.rewind ?? null) : d;
    const noteRecords = upTo ? shown(upTo, noteD.withdrawn) : records;
    const forkD: Derived = forkBefore ? { ...noteD, rewind: { ...noteD.rewind, [selection.agent]: forkBefore } } : noteD;
    const decided: Choice = resume?.choice ?? (how.clearContext
      ? { session: 'new', why: 'clear-context', brief: 'none', sessionId: null }
      : how.review ? { ...sessionFor(forkD, selection, reach), brief: 'none' } : decide(forkD, noteRecords, selection, own, reach));
    if (decided.brief === 'delta' && !decided.lacked) throw new Error('Poly began a turn on a resumed session without reading its record.');
    const choice: Choice = cut !== undefined && decided.session === 'resume' && decided.sessionId && !forkBefore
      ? { session: 'new', why: 'no-session', brief: 'full', sessionId: null } : decided;
    const forked = !how.clearContext && side && choice.session === 'resume' && Boolean(choice.sessionId);
    const approvedPlan = how.clearContext
      ? records.findLast((record): record is Of<'message'> => record.type === 'message' && record.role === 'assistant' && record.plan === true && Boolean(record.text.trim()))?.text
      : undefined;
    if (how.clearContext && !approvedPlan) throw invalid('There is no approved plan to implement.');
    // The parent's last record the fork and its note take together (`markFork`), where the note gives it more.
    const sideTo = forked && choice.brief === 'delta' ? (noteRecords.findLast(record => (record as { earlier?: number }).earlier !== undefined) as { earlier?: number } | undefined)?.earlier : undefined;
    if (!forked) this.markFork(entry, undefined, cut);
    const state = stateOf(d, selection.agent);
    const same = choice.why === 'same-agent';
    // Codex's `!` takes no images (`thread/shellCommand` has none; its screen leaves them out).
    const images = how.shell !== undefined ? [] : how.images ?? [];
    // A Continue on the same agent sends the user's own words where the request carries them (their skill's command).
    // A goal's turn sends no message: Codex starts it itself once the goal is set (`src/codex.ts`, `startNativeGoal`).
    const message = how.review || how.shell !== undefined || how.nativeGoal ? '' : how.text ?? (same && how.words ? how.words : continueText(records, same, choice.brief, choice.lacked));
    // A message that opens with a slash command is the CLI's command, which a
    // note before it would hide: Claude Code and Codex are given the note apart, first (`WorkerConfig.note`), and the
    // message alone as the turn.
    // A `!` command's turn has no message: its note, where it needs one, is given apart too.
    const apart = (selection.agent === 'claude' || selection.agent === 'codex') && (how.shell !== undefined || how.nativeGoal !== undefined || /^\s*\/[^\s/]+(?:\s|$)/.test(message));
    // The note's budget binds a turn that carries a note (`brief`), never an ordinary
    // message on its own session, whose CLI enforces its own input limit.
    const prompt = (text: string, words = message) => {
      const whole = (apart ? [words] : [text, words]).filter(Boolean).join('\n\n');
      if (text && (Buffer.byteLength(whole) > PROMPT_LIMIT || Buffer.byteLength(text) > PROMPT_LIMIT)) throw invalid('This message is too long to send with the note this chat needs. Shorten it.');
      return whole;
    };
    // The note as the user edited it, else built, with their notes (`noteText`).
    const write = (read: Workspace) => this.noteText(entry, noteD, noteRecords, selection, choice, read, message, how.cause !== 'send');
    // A process started for Remote Control holds the chat's note (`startBare`): whether it takes this turn is known only
    // when the turn is given (`give`). Its session has the conversation through that note, so in it the turn is given what
    // that session lacks since (`lackedSince`), as any resumed session is given what it lacks, never the switch's note again;
    // a Continue, whose note says what is unfinished, is not one it takes. The turn's own note, its record and its notices
    // wait for `give`, which goes on with them where that process does not take it (`DeferredNote`).
    const holder = selection.agent === 'claude' ? this.noteHolder(entry) : undefined;
    const since = holder?.note && how.cause === 'send' ? this.lackedSince(holder.note, noteD, noteRecords) : null;
    const notes = (read: Workspace | null) => ({
      brief: choice.brief === 'none' ? '' : write(read!),
      since: since === null ? null : since.size ? this.noteText(entry, noteD, noteRecords, selection, { brief: 'delta', why: 'same-agent', lacked: since }, read!, message, false, false) : '',
    });
    const ready = choice.brief === 'none' && !since?.size ? notes(null) : workspace ? notes(workspace) : null;
    // The pins the turn's note carries where it is the generated one (`noteText`), for its record: none on an edited note.
    const sent = choice.brief !== 'none' && noteD.edits[selection.agent] === undefined ? carriedPins(noteD.pins, choice.why) : [];
    if (ready !== null) {
      prompt(ready.brief);
      if (ready.since) prompt(ready.since);
    }

    // The withdrawn turn leaves the conversation in the same step as the edit's turn begins, so no reader of the log
    // finds the one without the other. The log loses nothing: the turn's records stay, and each reader leaves them out.
    if (how.rewind !== undefined) this.append(entry, { type: 'rewind', turn: how.rewind });
    // The provider the turn runs on, kept on every turn's record (null for the CLI's own account or default provider) for
    // the next turn's choice of session (`sessionFor`) and the switch's line; a Codex model of a maker's, the model and its
    // provider apart for the thread (`codexModel`), with that maker's model list where Poly wrote one (`makerListFile`).
    const ranOn = providerOf(selection);
    // Claude's prompt goes under a uuid of Poly's, kept on the turn, which names Claude Code's own file checkpoint at it
    // (`rewind-service.ts`); a `!` command sends no prompt.
    const checkpoint = selection.agent === 'claude' && how.shell === undefined ? randomUUID() : undefined;
    const onMaker = selection.agent === 'codex' ? codexModel(selection.model) : null;
    const makerList = onMaker?.provider && fs.existsSync(makerListFile(onMaker.provider)) ? makerListFile(onMaker.provider) : null;
    // A new session counts from nothing; a resumed one from its last counters, unknown where they were not reported.
    const run = this.accept(entry, {
      cause: how.cause, session: choice.session, why: choice.why, brief: choice.brief, requestId: how.requestId, ...selection,
      ranOn,
      ...(how.review ? { review: how.review } : {}),
      // A Continue on the same agent, in its own session: the words it sends, exactly, which the chat shows as the
      // user's message. Kept on the `turn` record, which no note and no choice of session reads (`brief`, `sessionFor`,
      // `derive`), so that what every later turn is given stays as it was. Onto another agent it is the switch, as before.
      ...(how.cause === 'continue' && same ? { words: message } : {}),
      ...(checkpoint ? { checkpoint } : {}),
      ...(how.clearContext ? { clearContext: true as const } : {}),
    }, choice.session === 'new' ? null : state.totals ?? unknownUsage());
    const notices: string[] = [];
    // A side chat whose main chat is gone (left unreadable at start, or deleted while it stayed): a new session of it cannot
    // be given that chat's conversation (`sideBefore`), which is said, not left out unsaid. A resumed one holds it already.
    if (choice.session === 'new' && this.sideOrigin(entry) === 'gone') {
      notices.push(entry.meta.sideParent
        ? `Poly cannot find this side chat's main chat, so ${this.name(selection.agent)}'s new session was given only this side chat's own conversation, not the main chat's.`
        : `Poly cannot find the chat this conversation branched from, so ${this.name(selection.agent)}'s new session was given only this chat's own conversation.`);
    }
    // The turn's own reading replaces one the agent sent between turns.
    this.idleContext.get(entry.id)?.delete(selection.agent);
    const without = info ? this.modeMissing(info, selection) : null;
    // Said once in the chat: the same words already in its log are not said again.
    if (without) {
      const seen = resume ? this.chatIndex(entry).hasNotice(without, d.withdrawn)
        || (parentLog && resume.prior && this.chatIndex(parentLog).hasNotice(without, d.withdrawn, resume.prior.records))
        : records.some(record => record.type === 'message' && record.role === 'notice' && record.text === without);
      if (!seen) notices.push(without);
    }
    if (!holder) for (const words of notices) this.notice(entry, words);
    const start = ({ brief, since: lacks }: { brief: string; since: string | null }): void => {
      if (brief && !holder) this.append(entry, { type: 'brief', turn: run.id, text: brief, ...(sent.length ? { pins: sent } : {}) });
      if (how.text !== null) {
        this.append(entry, {
          type: 'message', id: randomUUID(), turn: run.id, role: 'user', agent: selection.agent, text: how.text, ...(how.shell !== undefined ? { shell: true } : {}),
          ...(images.length ? { images, ...(how.imageNames ? { imageNames: how.imageNames } : {}) } : {}),
          ...(how.from ? { from: { name: how.from.name, text: how.from.text, ...(how.from.chat ? { chat: how.from.chat } : {}) } } : {}),
        });
      }
      const config: EngineWorkerConfig = {
        bin, args: info?.args ?? [], workspace: cwd, prompt: prompt(brief), mode: selection.access,
        approvalPolicy: selection.approval, model: onMaker ? onMaker.model : selection.model, effort: selection.effort, logPath: this.recordFile(entry),
        // The agent, the session and where in it, its fork, the other folders and Claude in Chrome (`startFields`).
        ...this.startFields(entry, d, selection, choice, !how.clearContext && side, forkBefore), ...(sideTo !== undefined ? { sideTo } : {}),
        ...(onMaker?.provider ? { modelProvider: onMaker.provider, modelCatalog: makerList } : {}), ranOn,
        ...(parentLog ? { parentLog: this.recordFile(parentLog) } : {}),
        held: choice.session === 'resume' ? d.held[selection.agent] ?? null : null,
        own: choice.session === 'resume' ? d.own[selection.agent] ?? null : null,
        images: images.map(image => path.join(this.attachments(entry), image)), options: selection.options ?? {}, name: this.name(selection.agent),
        // A Codex chat's first message titles it as Codex's own TUI does.
        titleFor: selection.agent === 'codex' && !d.turns.length && how.text?.trim() && !entry.meta.title && how.shell === undefined && !how.nativeGoal ? how.text : null,
        ...(apart && brief ? { note: brief } : {}),
        // The speed and plan mode chosen, given on every turn, null and false where none is chosen.
        speed: selection.speed ?? null, plan: selection.plan === true,
        // The turn is Codex's `review/start` of this target, its prompt empty.
        ...(how.review ? { review: how.review } : {}),
        ...(how.shell !== undefined ? { shell: how.shell } : {}),
        ...(checkpoint ? { checkpoint } : {}),
        ...(approvedPlan ? { approvedPlan } : {}),
        ...(how.nativeGoal ? { nativeGoal: how.nativeGoal } : {}),
        ...(entry.meta.subagent?.type ? { agentType: entry.meta.subagent.type } : {}),
        // Another chat's message to Claude Code goes as its own kind for a message from another session, not the person's.
        ...(how.from && selection.agent === 'claude' ? {
          peer: { from: `poly:${how.from.chat ?? 'chat'}`, name: how.from.name, ...(how.from.mode ? { fromMode: how.from.mode } : {}) },
        } : {}),
        ...(holder ? {
          deferred: {
            brief, notices, taken: lacks === null ? null : { prompt: prompt(lacks), ...(apart && lacks ? { note: lacks } : {}), since: lacks },
            ...(brief && sent.length ? { pins: sent } : {}),
          },
        } : {}),
      };
      // The chat's first turn after its worktree's creation waits for its setup script.
      this.gated(entry, run, () => this.launch(entry, run, config, selection, same));
    };
    try {
      if (ready !== null) start(ready);
      else {
        void (async () => {
          const read = await readWorkspace(cwd);
          if (run.finished) return;
          start(notes(read));
        })().catch(error => {
          if (!run.finished) this.fail(entry, run, error as Error);
        });
      }
    } catch (error) {
      this.fail(entry, run, error as Error);
      throw error;
    }
    return run.id;
  }

  /** Appends a turn's `turn` record and makes it the chat's running turn. */
  private accept(entry: ChatEntry, body: Omit<Of<'turn'>, 'type' | 'turn' | 'seq' | 'at'>, baseline: Usage | null): Run {
    const id = randomUUID();
    // The record read for the last turn is let go: the next is read for this one, where its end leaves anything to know.
    entry.ownRead = undefined;
    this.append(entry, { type: 'turn', turn: id, ...body });
    // A turn's start ends the last rewind's Redo (`derive`, `restore`): the files kept for it go.
    this.rewindService.forget(entry.id);
    const turn = new Turn({
      id, agent: body.agent, name: this.name(body.agent), project: this.cwd(entry), baseline, subs: entry.subs, subSteps: entry.subSteps, ended: entry.ended,
      append: record => { this.append(entry, record); },
      moved: () => this.touched(entry, true),
    });
    // A turn its agent began itself runs already: its start is now. Any other's is taken in `launch`, before its CLI is given it.
    const run: Run = {
      id, agent: body.agent, self: body.cause === 'agent', turn, proc: null, ending: false, finished: false, steers: new Map(), queued: [],
      trees: body.cause === 'agent' ? this.turnStart(entry) : Promise.resolve([]),
    };
    entry.run = run;
    this.awake();
    return run;
  }

  /**
   * A turn the agent started by itself in this process: with what the process runs with, in the agent's own
   * session, its usage counted from the agent's last counters as for any resumed turn. Its record keeps the provider
   * the process started on (`Proc.ranOn`): Poly cannot see which one a running process of Claude Code's is on once its
   * settings change (it applies a provider added or changed and keeps one taken out), and the chat's next send starts
   * a new session on the provider chosen either way.
   */
  private agentTurn(entry: ChatEntry, proc: Proc): void {
    // The first turn of a process started for Remote Control that was given the chat's note as it started
    // (`startBare`): a message from another device, the first its session takes after that note, so the turn is the note's,
    // as a turn of Poly's that carried it would be: on the session the note opened, with its record.
    const held = proc.note;
    const run = this.accept(entry, {
      cause: 'agent', session: held?.session ?? 'resume', why: held?.why ?? 'same-agent', brief: held?.brief ?? 'none', requestId: null, ...proc.selection, ranOn: proc.ranOn,
    }, held?.session === 'new' ? null : stateOf(derive(this.facts(entry)), proc.agent).totals ?? unknownUsage());
    if (held) {
      proc.note = undefined;
      this.append(entry, { type: 'brief', turn: run.id, text: held.text, ...(held.sent.length ? { pins: held.sent } : {}) });
    }
    clearTimeout(proc.idleTimer);
    proc.run = run;
    // A process started for Remote Control has had its first turn (a message from another device), as when it takes
    // one of Poly's (`give`): a later turn goes to it as to any process of the chat's, by its session (`own`).
    proc.bare = false;
    proc.stderr = '';
    run.proc = proc;
  }

  /** Each of the chat's folders' tree now, a turn's start for Changes › Last turn (`src/git.ts`, `turnTrees`). */
  private turnStart(entry: ChatEntry): Run['trees'] {
    return turnTrees([this.cwd(entry), ...this.projectService.otherFolders(entry)]);
  }

  /**
   * The turn's start is taken once its setup script has let it go (`gated`) and waited for before its CLI is given it,
   * as T3 Code captures a run's baseline right before it starts the provider (`orchestration-v2/RunExecutionService.ts`,
   * `captureRunBaseline`); a folder Git cannot read has none, and the turn goes on (`turnTrees`), as T3's starts the
   * provider without one.
   */
  private launch(entry: ChatEntry, run: Run, config: EngineWorkerConfig, selection: Selection, own: boolean): void {
    run.trees = this.turnStart(entry);
    void run.trees.then(() => {
      // A turn stopped while it waited has ended already (`cancel`).
      if (run.finished) return;
      try {
        this.give(entry, run, config, selection, own);
      } catch (error) {
        this.fail(entry, run, error as Error);
      }
    });
  }

  /** The key a process of `agent` holds now, as its CLI's own setting names it among the keys Poly keeps (`keys.ts`
   *  `forProcess`); null where Poly keeps none for it, its file cannot be read (said once a run) or another fault. */
  private processKey(entry: ChatEntry, agent: 'claude' | 'codex' | KeyAgent, provider: string | null): TurnKey | null {
    try { return this.settingsService.keys.forProcess(agent, provider); } catch (error) {
      if (!(error instanceof KeysUnreadable)) console.error(`Poly could not read the provider's keys for chat ${entry.id}:`, (error as Error).message);
      return null;
    }
  }

  /**
   * The key an OpenCode, Kilo or Pi turn ran on: the one Poly gave the agent for the provider of the model its session ran
   * (`<provider>/<model>`, the session's model as it last reported it, else the turn's pick), where its process started
   * with the keys Poly holds for it now (`Proc.keyRevision`); null where none is known.
   */
  private acpTurnKey(entry: ChatEntry, run: Run): TurnKey | null {
    const proc = run.proc;
    if (!proc || !isKeyAgent(proc.agent) || proc.keyRevision !== this.settingsService.keys.revision(proc.agent)) return null;
    const model = proc.selectors.find(selector => selector.category === 'model')?.current || proc.selection.model || '';
    const slash = model.indexOf('/');
    return slash > 0 ? this.processKey(entry, proc.agent, model.slice(0, slash)) : null;
  }

  /**
   * Fallback among multiple API keys of the same provider (never changes agent routing): a user turn (a send, a
   * Continue, or a switch at a limit) refused for the key it ran on (`Run.key`, its process's), a limit, an empty balance or
   * a spent budget, or the key itself (a 401, or a 403 its provider says is an authentication failure), as `keys.ts`
   * `keyFault` reads the turn's end (a 403 for a blocked or flagged prompt moves nothing), and its provider has another
   * key its chain of turns has not tried (`keys.ts` `refused`): that key goes where the CLI holds its key, one quiet line
   * says so, and the same turn goes on by Continue, on the same agent, provider, model and session, nothing asked, whatever
   * "Always switch automatically" says; the Continue carries on the chain (`track`), so a key is tried once in it and the
   * takeovers after it are the base's. A provider's server fault (5xx) moves nothing. True where it goes on so, or may yet;
   * false where nothing moved, and everything is as before (the limit's row and the takeover). Where the chat's process holds
   * work a new one would end (`chatWork`), or the user pressed Stop meanwhile, the key is put in place and nothing carries on
   * automatically: the line says the key is next (for a Codex process holding work, that it takes over when that work ends),
   * and the limit is handled as before (`unkeyed`).
   */
  private keyRefused(entry: ChatEntry, run: Run, outcome: ReturnType<Turn['end']>): boolean {
    const http = outcome.http ?? (isKeyAgent(run.agent) ? acpStatus(outcome.error?.message ?? '') : null);
    const why = keyFault({ http, error: outcome.error });
    if (!why || !run.key || run.userStopped || (http !== null && http >= 500) || this.closed || !this.holds(entry) || entry.run) return false;
    const d = derive(this.facts(entry));
    const last = d.turns.at(-1)?.rec;
    if (!last || last.turn !== run.id || !['send', 'continue', 'limit'].includes(last.cause)) return false;
    const key = run.key;
    let found: ReturnType<ProviderKeys['refused']>;
    try {
      found = this.settingsService.keys.refused(key, why, entry.tried ??= new Set());
    } catch (error) {
      // A keys file Poly cannot read is said once a run (`keys.ts` `unreadable`).
      if (!(error instanceof KeysUnreadable)) console.error(`Poly could not write the provider's keys for chat ${entry.id}:`, (error as Error).message);
      return false;
    }
    if (!found) return false;
    const move = found;
    const { agent, model, effort, access, approval, options, speed, plan } = last;
    const selection: Selection = { agent, model, effort, access, approval, ...(options ? { options } : {}), ...(speed ? { speed } : {}), ...(plan === true ? { plan } : {}) };
    const provider = (isKeyAgent(agent) && key.provider ? providerTitle(agent, key.provider) : providerName(agent, last.ranOn ?? null)) ?? 'The provider';
    // When not continuing automatically, reflect CLI behavior: Claude Code picks up a changed setting on its own within
    // seconds; Codex reads its table once, at its start, so where its process holds work it goes on with the key it started
    // with, and the next key takes over once that work has ended (`give`).
    const after = (): boolean => agent === 'codex' && !keying.stopped && [...this.procs].some(proc => proc.chat === entry.id && proc.agent === 'codex' && !proc.closing && this.holding(proc));
    const line = (to: string, on: boolean) => `${provider}: ${move.from.name} ${why === 'limit' ? 'ran out' : 'was refused'}. ${on ? `Continued on ${to}.`
      : after() ? `${to} takes over when the work running in this chat ends.` : `${to} is next.`}`;
    const keying = { stopped: false };
    entry.switching = true;
    entry.keying = keying;
    const said = (words: string, continued = false) => this.append(entry, {
      type: 'message', id: randomUUID(), turn: null, role: 'notice', agent: null, displayOnly: true, keys: true, ...(continued ? { continued: true as const } : {}), text: words,
    });
    const carry = async (): Promise<boolean> => {
      const to = move.move ? await this.settingsService.keys.move(key, move.to) : move.to;
      if (this.closed || entry.run || !this.holds(entry)) return false;
      if (keying.stopped || this.chatWork(entry, false)) { said(line(to.name, false)); return false; }
      // As the switch at a limit reads a session it resumes first (`atLimit`), and Continue's own words (`begin`).
      const session = sessionFor(derive(this.conversation(entry)), selection, this.reach(entry, selection));
      const own = session.brief === 'delta' && session.sessionId ? await this.sessionRecord(entry, agent, session.sessionId) : undefined;
      if (this.closed || entry.run || !this.holds(entry)) return false;
      if (keying.stopped || this.chatWork(entry, false)) { said(line(to.name, false)); return false; }
      said(line(to.name, true), true);
      entry.carry = true;
      let next: string;
      try { next = this.begin(entry, selection, { cause: 'continue', text: null, requestId: null }, null, own); } finally { entry.carry = false; }
      // A scheduled run that carried on belongs to the Continue turn and ends when that turn does.
      this.scheduledTasks?.follow(entry.id, run.id, next);
      return true;
    };
    const done = () => {
      if (entry.keying === keying) entry.keying = undefined;
      entry.switching = false;
    };
    void carry().then(begun => {
      done();
      if (!begun) this.unkeyed(entry, run, outcome, keying.stopped);
    }, error => {
      done();
      if (error instanceof PolyError && this.holds(entry)) this.notice(entry, `Poly could not continue on ${move.to.name}: ${error.message}`);
      else console.error(`Poly could not continue chat ${entry.id} on the provider's next key:`, (error as Error).message);
      this.unkeyed(entry, run, outcome, keying.stopped);
    });
    return true;
  }

  /**
   * Claude Code retrying a request its provider refused for the key (its `api_retry`, HTTP 401: up to its own 10 retries,
   * about three minutes on OpenRouter, which sends no `x-should-retry: false` as Anthropic does), where Poly keeps another
   * of that provider's keys the turn's chain has not tried (`keys.ts` `hasNext`) and the turn is one `keyRefused` carries
   * on: the turn is stopped at that first retry by the CLI's own interrupt, as Stop stops it, and ends failed for its key
   * (`Turn.keyCut`), so the next key takes over at once. Claude Code's retry count (`CLAUDE_CODE_MAX_RETRIES`) is left as
   * the user has it: it caps every retry, overloads and dropped connections too. With no other key the retries go on as in
   * the CLI's own terminal. The message names no sub-agent (`sdk.d.ts` `SDKAPIRetryMessage`); Claude Code reports a
   * sub-agent's retries in its tool progress instead (`subagent_retry`), which this does not read.
   */
  private keyRetry(entry: ChatEntry, run: Run, event: import('./worker-types.ts').ProviderEvent): void {
    if (run.agent !== 'claude' || !run.key || run.ending || event.type !== 'system' || event.subtype !== 'api_retry') return;
    if ((event as { error_status?: unknown }).error_status !== 401) return;
    try {
      if (!this.settingsService.keys.hasNext(run.key, entry.tried ?? new Set())) return;
    } catch {
      return; // A keys file Poly cannot read is said once a run (`keys.ts` `unreadable`); the CLI's retries go on.
    }
    const last = derive(this.facts(entry)).turns.at(-1)?.rec;
    if (!last || last.turn !== run.id || !['send', 'continue', 'limit'].includes(last.cause)) return;
    run.turn.keyCut(401);
    this.cancel(entry, run);
  }

  /**
   * A refused turn that no provider's next key carried on after all (`keyRefused`): its scheduled run ends with it, the limit
   * is acted on as before (except when the user pressed Stop), and the queue is paused or sent as at any limit.
   */
  private unkeyed(entry: ChatEntry, run: Run, outcome: ReturnType<Turn['end']>, stopped: boolean): void {
    this.touched(entry);
    if (this.closed || !this.holds(entry)) return;
    this.scheduledEnd(entry, run.id, outcome);
    if (!stopped && outcome.error?.category === 'limit') {
      try { this.atLimit(entry); } catch (error) { console.error(`Poly could not act on the limit in chat ${entry.id}:`, (error as Error).message); }
    }
    try {
      this.followUpService.afterTurn(entry, run, outcome);
    } catch (error) {
      console.error(`Poly could not go on with the queue of chat ${entry.id}:`, (error as Error).message);
    }
  }

  /**
   * Gives the turn to the chat's live process of its agent when it can take it: the same agent going on in its own session,
   * alive and idle, and its CLI can take in place what changed since its last turn (`inPlace`), which the
   * turn carries to it. Otherwise that process is told to end, after a notice of what ends with it, and a new one starts
   * once every earlier process of this agent in the chat has gone, so nothing resumes a session while its last process
   * still runs. Another agent's live process ends for the turn in the same way, and is not waited for: it is on another
   * session. Beside the turn's agent's own there is one where Remote Control started a Claude process (`startBare`) while
   * the agent the chat was on still had its idle one.
   */
  private give(entry: ChatEntry, run: Run, config: EngineWorkerConfig, selection: Selection, own: boolean): void {
    const procs = [...this.procs].filter(proc => proc.chat === entry.id);
    const live = procs.find(proc => !proc.closing && proc.agent === run.agent);
    // A live process cannot be given other folders (Claude's live request takes only a folder inside one it has,
    // `sdk.d.ts:5180`; an ACP agent's are its session's), so a change of them starts a new process on the same session
    // (`keeps`).
    // A session taken back to before a withdrawn turn is a start's (Claude's `resumeSessionAt`, Codex's resume then
    // `thread/revert`; `WorkerConfig.rewind`, which no turn of a live process carries), so it is a new process, except for one
    // started for Remote Control with that same rewind (`fresh`), which took the session back as it started.
    // A process started for Remote Control, before its first turn, takes the turn whose start would open the
    // session its own start opened (`bareTakes`, `startsOn`: the same session, rewind and fork; a new one where it started
    // on none), so that Remote Control stays on, given what that turn carries (its note too), and only that turn, its own
    // session's too (`own`) where that has changed since it started (a rewind undone, a sub-agent's transcript to fork): the
    // process ends, as at any change it cannot take, and the turn's own starts. One that forked a side chat's session as it
    // started is that fork: a turn that would fork the same, from the same point, is its; one for a new session of the side
    // chat's own (`begin`, `sideCut`) is not.
    // One that holds the chat's note (`startBare`) has its session given the conversation through that note: it takes the
    // turn as above where the turn waited to learn this (`deferred`) and its session holds nothing the chat no longer says
    // (`taken`, `lackedSince`): the turn is given only what that session lacks since the note, normally nothing, never the
    // switch's note again, and the note held is the turn's record. Else (a turn withdrawn or put back since, the next note
    // edited since, a Continue) it ends, and its note with it, in a session no turn resumes (a new one, or a fork), and the
    // turn's own process is given the turn's own note.
    const held = live?.note;
    const fresh = live !== undefined && this.bareTakes(live, config, selection) && (!held || Boolean(config.deferred?.taken));
    // Message other chats switched on or off for its CLI since the process started (its `token`, `spawn`): the CLI loads
    // its MCP servers, and the process has the server's names, only as it starts, so the turn goes to a new process on the
    // same session, as after an idle reap. Checked here, not at the switch, so that every way the CLI's own settings change
    // (Settings, the CLI itself, a folder's `.mcp.json`) reaches the next turn, and a process that held work when it changed
    // still gives its first turn after that work to a new one. One holding what a retire would end (`holding`; a process
    // started for Remote Control, `bare`, before its first turn) is never ended for this: it keeps its state and the turn
    // (`keeps`).
    // What ends with a process is reported: its commands, its sub-agents, its other tasks and its scheduled ones.
    const end = (proc: Proc): void => {
      const work = proc.tasks.filter(running);
      const count = (n: number, one: string, many: string) => (n ? `${n} ${n === 1 ? one : many}` : '');
      const left = [
        count(work.filter(task => task.kind === 'command').length, 'command', 'commands'),
        count(work.filter(task => task.kind === 'agent').length, 'sub-agent', 'sub-agents'),
        count(work.filter(task => task.kind === 'task').length, 'other task', 'other tasks'),
      ].filter(Boolean);
      const ended = [
        left.length ? `${left.join(', ')} it had running` : '',
        proc.scheduled !== 0 ? `${proc.scheduled === null ? 'any task' : `${proc.scheduled} ${proc.scheduled === 1 ? 'task' : 'tasks'}`} it had scheduled` : '',
        // Remote Control lives in its process and ends with it.
        proc.agent === 'claude' && entry.meta.remote?.on ? 'Remote Control' : '',
        // So does what the person allowed for this session (`Proc.granted`).
        proc.granted ? 'what you allowed for this session' : '',
      ].filter(Boolean);
      if (ended.length) this.append(entry, {
        type: 'message', id: randomUUID(), turn: run.id, role: 'notice', agent: null,
        text: `${this.name(proc.agent)}'s process was ended for this turn. With it ended: ${ended.join(' and ')}.`,
      });
      if (ended.length) proc.said = true;
      this.retire(proc);
    };
    for (const proc of procs) if (!proc.closing && proc.agent !== run.agent) end(proc);
    // A change of the key in use among its provider's kept keys (a fallback's move, Use now, Remove, Claude Code's Save) since
    // the process started uses one rule for both CLIs, as for Message other chats above: a process holding work
    // a new process would end (`holding`) is never ended for it: it keeps what it started on, its turns named by no key, so
    // that such a turn runs as with no list, the limit's row as before, and no line or state is said of a key the provider
    // did not refuse; its first turn after that work goes to a new process on its session, which takes the key then in use.
    // One holding none is started again on its session at once, so that the turn runs on, and is named by, the key in use.
    // Claude Code applies a settings change to a running process asynchronously (there is a brief window where it may still
    // send the previous key before picking up the new one), so which key a kept process actually uses cannot be known.
    // Codex reads its provider's table once, at its start (`providerKey`): only a table whose key alone changed, to one Poly
    // keeps for it, by no Save, is a key's move; any other change (its address, its list, a Save in Codex's dialog that
    // changed the table, counted by `log-derive.ts` `codexSaved`) ends the process, holding work or not.
    let keptForWork = false;
    if (live && (live.agent === 'claude' || (live.agent === 'codex' && config.modelProvider)) && !live.run && this.settingsService.keys.listing()) {
      const now = this.processKey(entry, live.agent, config.modelProvider ?? null);
      const moved = (now?.id ?? null) !== (live.key?.id ?? null) && (live.agent === 'claude' || (now !== null && live.keyless === providerKeys(config)[1]));
      keptForWork = moved && this.holding(live);
      if (keptForWork) live.key = null;
      else if (moved) live.repick = true;
    }
    // OpenCode, Kilo and Pi read their keys only as they start: after a key Poly gave
    // one changed (its key window, a fallback's move, Use now, Remove), a process holding no work starts again on its
    // session; one holding work keeps it, its turns named by no key, and its first turn after that work starts anew.
    if (live && isKeyAgent(live.agent) && !live.run && live.keyRevision !== this.settingsService.keys.revision(live.agent)) {
      if (this.holding(live)) live.keyRevision = -1;
      else live.repick = true;
    }
    // A provider chosen since the process started applies from the chat's next turn, via a new process. (Claude Code
    // itself applies one added or changed in its settings to its running process and keeps one taken out: `agentTurn`.)
    const sameProvider = live !== undefined && (live.provider === providerKey(config) || (live.agent === 'codex' && keptForWork));
    const { deferred, ...given } = config;
    if (live && (live.bare ? fresh : own) && !live.run && sameProvider && (!config.rewind || fresh) && this.keeps(entry, live, selection, config.folders, config.workspace)) {
      clearTimeout(live.idleTimer);
      live.run = run;
      live.bare = false;
      live.stderr = '';
      live.selection = selection;
      run.proc = live;
      if (live.key) run.key = live.key;
      if (held) {
        const taken = deferred!.taken!;
        live.note = undefined;
        this.append(entry, { type: 'brief', turn: run.id, text: held.text, ...(held.sent.length ? { pins: held.sent } : {}) });
        // What its session lacked since the note, given with the turn as a resumed session's note is, kept beside it.
        if (taken.since) this.append(entry, { type: 'brief', turn: run.id, text: taken.since });
        this.tell(live, { type: 'turn', turn: { ...given, prompt: taken.prompt, note: taken.note } });
        return;
      }
      this.said(entry, run, deferred);
      this.tell(live, { type: 'turn', turn: given });
      return;
    }
    if (live) end(live);
    this.said(entry, run, deferred);
    const earlier = procs.filter(proc => proc.agent === run.agent);
    if (!earlier.length) {
      this.spawn(entry, run, given, selection);
      return;
    }
    void Promise.all(earlier.map(proc => proc.done)).then(() => {
      // A turn stopped while it waited has ended already (`cancel`).
      if (run.finished) return;
      try {
        this.spawn(entry, run, given, selection);
      } catch (error) {
        this.fail(entry, run, error as Error);
      }
    });
  }

  /** A turn whose note waited (`begin`, `DeferredNote`) and goes with it after all: its record and its notices, as `begin` writes them. */
  private said(entry: ChatEntry, run: Run, deferred: DeferredNote | undefined): void {
    if (!deferred) return;
    if (deferred.brief) this.append(entry, { type: 'brief', turn: run.id, text: deferred.brief, ...(deferred.pins?.length ? { pins: deferred.pins } : {}) });
    for (const words of deferred.notices) this.notice(entry, words);
  }

  /**
   * A new process for the turn. The agents inherit the server's environment unchanged, as a CLI started in a terminal does,
   * but for OpenCode's and Kilo's password for their own local server (`src/agent-server.ts`).
   * Where the user switched Message other chats on for the CLI it runs (`chatsOn`, read from the CLI's own
   * settings now), and the chat is one other chats can reach by kind (not a History session's or a sub-agent's tab), two
   * names beside it, read by no CLI, which the Poly chats MCP server reads (`src/final-machines/chats-mcp.ts`): the data
   * folder's mailbox, and the chat it speaks for with a token made for this process alone, by which the engine knows its
   * requests (`mailboxSpeaker`). Off, the environment is the server's own, as it was before the switch existed.
   */
  private spawn(entry: ChatEntry, run: Run | null, config: EngineWorkerConfig, selection: Selection): Proc {
    const agent = run?.agent ?? selection.agent;
    const token = this.speaks(entry, agent, config.workspace) ? randomBytes(32).toString('base64url') : null;
    // Names of another Poly's, inherited by an engine started from a chat's own shell, never pass on.
    const inherited = process.env.POLY_CHAT !== undefined || process.env.POLY_MAILBOX !== undefined;
    const env = token ? { ...process.env, POLY_CHAT: `${entry.id}.${token}`, POLY_MAILBOX: this.mailbox.dir }
      : inherited ? Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'POLY_CHAT' && name !== 'POLY_MAILBOX')) : process.env;
    // An ACP agent (Antigravity aside, which reads its own `mcp_config.json`) is given Poly's servers switched on for it in
    // its sessions' `mcpServers` (`acp-mcp.ts`): Message other chats, speaking with this process's names, and computer use.
    const servers = isNative(agent) || agent === 'antigravity' ? [] : [
      ...(token ? [chatsServer(`${entry.id}.${token}`, this.mailbox.dir)] : []),
      ...(harnessAcp(agent).clientMcp !== false && acpMcpOn('cua', agent) ? [cuaServer()] : []),
    ];
    const started: EngineWorkerConfig = servers.length ? { ...config, mcpServers: servers } : config;
    const child = fork(WORKER, [], {
      cwd: config.workspace, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], detached: process.platform !== 'win32', execArgv: [], env,
    });
    let resolve!: () => void;
    const [provider, keyless] = providerKeys(config);
    const proc: Proc = {
      chat: entry.id, agent, selection, folders: [...config.folders], provider, keyless, ranOn: config.ranOn ?? null, child, run, tasks: [], selectors: [], scheduled: 0, mode: null, own: null, repick: false,
      closing: false, exiting: false, stderr: '', done: new Promise<void>(done => { resolve = done; }), resolve: () => resolve(), ...(token ? { token } : {}),
    };
    // The provider's key it starts with, where Poly keeps that provider's keys: its turns are named by it.
    if (agent === 'claude' || agent === 'codex') proc.key = this.processKey(entry, agent, config.modelProvider ?? null);
    // OpenCode, Kilo and Pi read their keys as they start: the keys Poly had given it then (`give`, `acpTurnKey`).
    if (isKeyAgent(agent)) proc.keyRevision = this.settingsService.keys.revision(agent);
    this.procs.add(proc);
    if (run) run.proc = proc;
    if (run && proc.key) run.key = proc.key;
    // A side chat's fork of its parent's session is made as this process starts (`markFork`).
    if (config.side && config.sessionId) this.markFork(entry, config.rewind?.keep, config.sideTo);
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => { proc.stderr = (proc.stderr + chunk).slice(-16_000); });
    child.on('message', (message: ChildMessage) => this.worker(entry, proc, message));
    child.on('error', error => {
      proc.stderr = `${proc.stderr}\n${error.message}`.slice(-16_000);
      if (!child.pid) this.exited(entry, proc, null, null);
    });
    child.on('close', (code, signal) => this.exited(entry, proc, code, signal));
    // 'close' waits for the IPC channel; keeping it referenced lets the worker's last messages be read first.
    (child.channel as { ref?: () => void } | undefined)?.ref?.();
    this.tell(proc, { type: 'start', config: started });
    return proc;
  }

  /** Whether a process of the chat's started now for `agent` in `workspace` is given the Poly chats names (`spawn`, `give`). */
  private speaks(entry: ChatEntry, agent: Agent, workspace: string): boolean {
    return !ofSession(entry) && !entry.meta.subagent && chatsOn(agent, workspace);
  }

  /** A turn whose process could not be given it ends failed, with the reason. */
  private fail(entry: ChatEntry, run: Run, error: Error): void {
    run.turn.fail(error.message, classifyError(error));
    this.finish(entry, run, { over: false, exit: null, signal: null });
  }

  private tell(proc: Proc | null, message: ParentMessage): boolean {
    if (!proc?.child.connected) return false;
    proc.child.send(message as never, () => {});
    return true;
  }

  /**
   * What a sub-agent reports and asks while no turn runs is held for the chat, under the turn that started it
   * (contract `ChildMessage`): its steps are written, and its requests wait in `ChatState.pending`.
   */
  private idleTurn(entry: ChatEntry, proc: Proc): Turn {
    if (entry.idle?.proc === proc) return entry.idle.turn;
    const turn = new Turn({
      id: entry.lastTurn ?? randomUUID(), agent: proc.agent, name: this.name(proc.agent), project: this.cwd(entry), baseline: null, subs: entry.subs, subSteps: entry.subSteps, ended: entry.ended,
      append: record => { this.append(entry, record); },
      moved: () => this.touched(entry, true),
    });
    // What waited from an earlier process is answered no more: that process has gone.
    entry.idle = { turn, proc };
    return turn;
  }

  /** A request put to the user, as the CLI asked it. */
  private pending(agent: Agent, kind: PendingRequest['kind'], request: ApprovalAsk | QuestionAsk, id: string): PendingRequest {
    const ask = request as ApprovalAsk;
    const choices: ApprovalChoice[] = kind === 'question' ? [] : ask.choices?.length ? ask.choices
      : [{ id: 'once', kind: 'once', label: 'Approve' }, { id: 'deny', kind: 'deny', label: 'Deny' }];
    return {
      id, kind, agent, ask: { ...request, id }, title: ask.title ?? null, description: ask.description ?? null, choices,
      defaultDeny: ask.defaultDeny === true, note: ask.note === true, sub: request.sub ?? null,
      // Timestamp when the CLI asked, as it reached the engine, so that the wait's seconds count across a reload.
      at: new Date().toISOString(),
    };
  }

  /**
   * Claude Code withdrew a request it had put to the person (`relay.request-closed`; its `control_cancel_request` says
   * nothing of why): its questions go, its card closes in whichever turn holds it, and that turn records why as far as
   * can be told (`reason`): another device can have answered it only while the chat's Remote Control is on; otherwise
   * Claude Code withdrew it (an MCP server took its form back, or its call ended or timed out).
   */
  private requestClosed(entry: ChatEntry, proc: Proc, event: ProviderEvent): void {
    const id = String(event.id ?? '');
    entry.questions.delete(id);
    const run = proc.run && !proc.run.finished ? proc.run : null;
    const turn = [run?.turn, entry.idle?.proc === proc ? entry.idle.turn : null].find(held => held?.live.requests.some(request => request.id === id));
    if (!turn) return;
    turn.event({ ...event, reason: entry.meta.remote?.on ? 'elsewhere' : 'withdrawn' });
    this.syncChildWaiting(entry);
  }

  /** Where a request goes: the running turn of this process, else, for a sub-agent's, the chat's held requests. */
  private holder(entry: ChatEntry, proc: Proc, sub: boolean): Turn | null {
    const run = proc.run;
    if (run && !run.finished && !run.ending) return run.turn;
    return sub ? this.idleTurn(entry, proc) : null;
  }

  /**
   * What the worker reports. A turn the agent starts by itself becomes the running turn first. What a sub-agent
   * reports or asks between turns is held for the chat (`idleTurn`); what the agent reports of its session (its background
   * work, its mode, its selectors, its plan usage, its title) is taken whenever it comes. A deleted chat's process, which
   * is ending, is heard no more, but for the answer to a request that waits on it.
   */
  private worker(entry: ChatEntry, proc: Proc, message: ChildMessage): void {
    if (!this.holds(entry) && message.type !== 'control-result') return;
    try {
      switch (message.type) {
        case 'commands':
          // The agent's commands for this chat, whole, replacing the last, kept while Poly runs, its process ended or not;
          // an ACP agent's also kept on this machine, for its `/` menu before its next session lists them (`commands`).
          entry.commands.set(proc.agent, Array.isArray(message.list) ? message.list : []);
          if (!isNative(proc.agent)) this.settingsService.sawCommands(proc.agent, entry.commands.get(proc.agent)!);
          return;
        case 'facts':
          // What an ACP agent's `initialize` said of it: its version, session methods, prompt content and sign-in.
          this.settingsService.sawFacts(message.agent, message.facts);
          return;
        case 'context': {
          const kept = this.idleContext.get(entry.id) ?? new Map<Agent, { context: ContextReading; spend: Spend | null }>();
          kept.set(proc.agent, { context: message.context, spend: message.spend });
          this.idleContext.set(entry.id, kept);
          this.touched(entry);
          return;
        }
        case 'tasks':
          proc.tasks = Array.isArray(message.list) ? message.list : [];
          this.subsLeft(entry, proc);
          this.awake();
          // Every list is a `chat` event, the same as before or not: the page reads an open command's output again on it.
          this.touched(entry);
          return;
        case 'compose-goal':
          return;
        case 'scheduled':
          proc.scheduled = message.count;
          return;
        case 'mode':
          if (proc.mode === null && givenMode(proc.selection) === null) proc.own ??= message.mode;
          // A process started in plan mode reports no mode until it leaves it.
          if ((proc.mode ?? givenMode(proc.selection)) === 'plan' && message.mode !== 'plan') this.leftPlan(entry, proc);
          proc.mode = message.mode;
          this.touched(entry);
          return;
        case 'selectors':
          proc.selectors = Array.isArray(message.list) ? message.list : [];
          // Kept as the agent's settings on this machine, for its settings list once this process has ended and before
          // its next chat (`acpModels`). Antigravity's controls are its own.
          if (proc.agent !== 'antigravity') this.settingsService.sawSelectors(proc.agent, proc.selectors, message.opened === true);
          this.touched(entry);
          return;
        case 'usage':
          this.observeConversationUsage(proc.agent, message.reading);
          this.emit({ type: 'usage', agent: proc.agent, reading: message.reading });
          return;
        case 'folder':
          void this.follow(entry, message.folder).catch(error => console.error(`Poly could not follow ${this.name(proc.agent)}'s session of ${entry.id} to ${message.folder}:`, (error as Error).message));
          return;
        case 'mcp':
          // The MCP servers its CLI reports for the chat, whole (Claude's `init` each turn; Codex's startup statuses).
          this.reported(entry, proc.agent, message.list);
          return;
        case 'remote': {
          // Remote Control as the CLI now reports it; a failure in the CLI's own words, as a notice.
          // A partial report changes only what it names; the address stays the turn-on answer's.
          const report = message.remote;
          if (report.error) this.notice(entry, report.error);
          if (report.notice) this.notice(entry, report.notice);
          const was = entry.meta.remote ?? { on: false, url: null, state: null };
          if (report.on !== undefined || report.url !== undefined || report.state !== undefined) {
            const on = report.on ?? was.on;
            this.setMeta(entry, { remote: { on, url: on ? (report.url !== undefined ? report.url : was.url) : null, state: report.state !== undefined ? report.state : was.state } });
          }
          this.touched(entry);
          return;
        }
        case 'server':
          // What the process said it is: Settings › Agents says where it is an OpenCode or Kilo too old to protect its keys.
          this.settingsService.sawServer(proc.agent, message.report);
          return;
        case 'folders':
          // An agent that did not take the project's other folders works in the chat's alone, and the chat says so.
          if (!message.taken && proc.folders.length) {
            this.notice(entry, `${this.name(proc.agent)} sees only ${path.basename(this.cwd(entry)) || this.cwd(entry)}`);
          }
          return;
        case 'title':
          // The CLI's title is the chat's only where the user has not renamed it and no agent's title is there. A side
          // chat takes none, its name being its own first message (`title`): its session is its parent's forked, which keeps
          // the parent's title (Claude Code's fork copies its `ai-title`), or a new one whose first prompt begins with the
          // parent's conversation, the switch's note.
          // It names the chat from the turn it came in (often just after that turn's end), and not where that turn was
          // withdrawn: a message that reached no agent names nothing (`named`).
          if (!entry.meta.title && !(entry.meta.sideParent && !ofSession(entry)) && typeof message.text === 'string' && message.text.trim()) {
            const turn = entry.run?.id ?? entry.lastTurn;
            if (turn && withdrawnOf(this.facts(entry)).has(turn)) return;
            this.setMeta(entry, { title: { text: message.text.trim().slice(0, 200), by: 'agent', ...(turn ? { turn } : {}) } });
          }
          return;
        case 'control-result': {
          const waiting = this.controls.get(message.id);
          this.controls.delete(message.id);
          waiting?.settle(message.ok ? null : new Error(message.error || `${this.name(proc.agent)} refused this.`), message.value);
          return;
        }
        case 'adapter-complete':
          return;
        case 'turn-start':
          // Taken in an idle process that is not being ended. A process with a turn has `entry.run`; a chat's other processes
          // are being ended (`launch`), and so is every idle one once Poly is closing (`close`). Work not taken is in the turn
          // just handed to this process, which its worker joins it to, or in a process being ended, which interrupts it.
          if (proc.closing || entry.run) return;
          this.agentTurn(entry, proc);
          return;
        case 'event':
          if (message.event?.type === 'relay.request-closed') {
            this.requestClosed(entry, proc, message.event);
            return;
          }
          if (message.idle && !proc.run) {
            this.idleTurn(entry, proc).event(message.event);
            return;
          }
          break;
        case 'approval':
        case 'question': {
          const id = String(message.request?.id ?? '');
          const sub = Boolean(message.request?.sub);
          const turn = id ? this.holder(entry, proc, sub) : null;
          const decline = () => this.tell(proc, message.type === 'approval'
            ? { type: 'approval-result', id, answer: { allow: false } } : { type: 'question-result', id, answers: null });
          // Poly never answers for the user; a turn being stopped declines what still arrives.
          if (!turn) {
            decline();
            return;
          }
          if (message.type === 'question') {
            // The questions as the GUI reads them.
            const questions = cleanQuestions(message.request?.questions);
            if (!questions.length || entry.questions.has(id)) {
              decline();
              return;
            }
            entry.questions.set(id, questions);
            turn.live.requests.push(this.pending(proc.agent, 'question', { ...message.request, questions }, id));
          } else {
            // Claude asking to leave plan mode with its plan, or an ACP agent asking to switch modes (`switch_mode`), is the
            // plan's card: its choices are the agent's, in its order (`final-tasks/cards.js`).
            const plan = ['ExitPlanMode', 'switch_mode'].includes(message.request.kind) && typeof message.request.plan === 'string';
            turn.live.requests.push(this.pending(proc.agent, plan ? 'plan' : 'approval', message.request, id));
          }
          // A scheduled run with Important updates that waits for the user triggers a notification.
          this.scheduledTasks?.attention(entry.id);
          this.touched(entry);
          this.syncChildWaiting(entry);
          return;
        }
      }
      const run = proc.run;
      if (!run || run.finished) return;
      switch (message.type) {
        case 'event':
          if (this.keepConversationImage(entry, run.id, message.event)) return;
          run.turn.event(message.event);
          this.keyRetry(entry, run, message.event);
          return;
        case 'metadata':
          run.turn.metadata(message.metadata);
          return;
        case 'steerable':
          run.turn.live.steerable = message.value && !run.ending;
          this.touched(entry);
          return;
        case 'steer-result':
          run.steers.get(message.id)?.(message.ok, message.error);
          run.steers.delete(message.id);
          return;
        case 'taken':
          // The agent took these waiting messages: each record is written now, under the id the send answered with.
          // An id the turn does not hold is the worker's own (a prompt that joined a turn the agent started by itself).
          for (const id of Array.isArray(message.ids) ? message.ids : []) {
            const at = run.queued.findIndex(item => item.id === id);
            if (at < 0) continue;
            const [taken] = run.queued.splice(at, 1);
            run.turn.sendingNow.delete(id);
            // Taken while the agent writes a reply (Antigravity, which reads it once that reply ends): written now all the
            // same, naming that reply, which is not cut and is told before it (`during`, `brief.ts` `drawnOrder`).
            const during = run.turn.replyInFlight();
            this.append(entry, {
              type: 'message', id: taken.id, turn: run.id, role: 'user', agent: run.agent, text: taken.text, steer: true, ...(during ? { during } : {}), ...(taken.shell ? { shell: true } : {}),
              ...(taken.images?.length ? { images: taken.images, ...(taken.imageNames ? { imageNames: taken.imageNames } : {}) } : {}),
            });
          }
          return;
        case 'turn-end':
          // A turn the agent started and ended by itself just before the worker was handed this turn: what it reported
          // is this turn's, and this turn ends on its own end.
          if (message.self && !run.self) return;
          if (message.failure) run.turn.fail(message.failure.message, message.failure.category);
          this.finish(entry, run, { over: true, exit: null, signal: null });
          return;
        case 'failure':
          run.turn.fail(message.message, message.category);
          return;
      }
    } catch (error) {
      // A record that could not be written ends the turn: the log must not miss what the agent did. Work the agent started
      // by itself whose `turn` record could not be written must not run unrecorded, so its process is ended.
      console.error(`Poly could not record what chat ${entry.id}'s agent reported:`, (error as Error).message);
      const run = proc.run;
      if (run && !run.finished) {
        run.turn.fail((error as Error).message, classifyError(error));
        this.cancel(entry, run);
        if (run.proc) this.retire(run.proc);
      } else if (message.type === 'turn-start') {
        this.retire(proc);
      }
    }
  }

  /**
   * A sub-agent's end is written from its CLI's own end event, which the adapter passes on before any list without it
   * (`src/worker-types.ts`, `tasks`). A list writes an end only for a sub-agent that was in a list and is now absent from
   * it with no end event: an end the CLI did not report. One listed, with any state, is not written from the list.
   */
  private subsLeft(entry: ChatEntry, proc: Proc): void {
    const listed = new Set(proc.tasks.map(task => task.id));
    for (const [id, sub] of [...entry.subs]) {
      if (sub.agent !== proc.agent) continue;
      if (listed.has(id)) sub.listed = true;
      else if (sub.listed) endSub(entry, id, 'done', null, body => this.append(entry, body));
    }
  }

  nativeConfig(cwd = os.homedir(), action?: NativeConfigAction): Promise<NativeConfigResult> {
    return this.settingsService.nativeConfig(cwd, action);
  }

  /** Each provider's several keys by id, name and state, for its dialog (`final-machines/keys.ts`); never a key. */
  providerKeys(): KeyGroupRows[] { return this.settingsService.keys.rows(); }
  agentKeys(agent: string): Promise<AgentKeysView> { return this.settingsService.agentKeys(agent); }
  agentKeysAct(input: { agent?: unknown; action?: unknown; provider?: unknown; key?: unknown }): Promise<AgentKeysView> { return this.settingsService.agentKeysAct(input); }
  agentModels(input: { agent?: unknown; action?: unknown; model?: unknown; changes?: unknown }): ReturnType<Engine['agentModels']> { return this.settingsService.agentModels(input); }
  /** The person's act on a provider's list (Rename, Move, Use now, Remove), and the lists after it. */
  providerKeysAct(input: KeyAction): Promise<KeyGroupRows[]> {
    if (!input || typeof input !== 'object') throw invalid('Choose a key.');
    return this.settingsService.keys.act(input);
  }

  answer(chatId: string, requestId: string, answer: Answer): void {
    const entry = this.entry(chatId);
    const offline = this.offlineAsks.get(entry.id);
    const holders = [
      ...(entry.run ? [{ turn: entry.run.turn, proc: entry.run.proc, id: entry.run.id }] : []),
      ...(entry.idle ? [{ turn: entry.idle.turn, proc: entry.idle.proc, id: entry.lastTurn ?? entry.idle.turn.live.id }] : []),
      // An offline Antigravity sub-agent's request, answered to its own process (`offlineAsk`).
      ...(offline ? [{ turn: offline.turn, proc: null, id: entry.lastTurn ?? offline.turn.live.id }] : []),
    ];
    const holder = holders.find(item => item.turn.live.requests.some(request => request.id === requestId));
    const index = holder ? holder.turn.live.requests.findIndex(request => request.id === requestId) : -1;
    const reply = holder && !holder.proc ? offline?.replies.get(requestId) : undefined;
    if (!holder || index < 0 || !(holder.proc?.child.connected || reply)) throw new PolyError('not-found', 'This request is no longer waiting for an answer.');
    const request = holder.turn.live.requests[index];
    // A sub-agent's answer belongs to the turn that started the sub-agent, as its steps do.
    const turn = (request.sub && entry.subs.get(request.sub.id)?.turn) || holder.id;
    const sub = request.sub ? { sub: request.sub.id } : {};
    if (!answer || typeof answer !== 'object') throw invalid('Send an answer.');
    if (request.kind === 'question') {
      if (!('answers' in answer)) throw invalid('Answer the questions, or skip them.');
      const questions = entry.questions.get(requestId) ?? [];
      const answers = checkAnswers(questions, answer.answers);
      holder.turn.live.requests.splice(index, 1);
      entry.questions.delete(requestId);
      this.tell(holder.proc, { type: 'question-result', id: requestId, answers });
      this.append(entry, {
        type: 'answer', turn, agent: request.agent, kind: 'question', asked: questions.map(question => question.question).join(' / '),
        answered: answers ? answers.map((chosen, item) => (questions[item].secret ? '(hidden)' : chosen.length ? chosen.join(', ') : 'No answer')).join(' / ') : 'Skipped', ...sub,
      });
      this.syncChildWaiting(entry);
      return;
    }
    const { allow, choice, note } = answer as { allow?: unknown; choice?: unknown; note?: unknown };
    if (typeof allow !== 'boolean') throw invalid('Allow or deny this request.');
    // The choice the user took among those the CLI offers; without one, the plain approve or deny.
    const chosen = choice === undefined ? null : request.choices.find(item => item.id === choice);
    if (chosen === undefined || (chosen && (chosen.kind === 'deny') === allow)) throw invalid('Choose one of the choices this request offers.');
    // The note is the user's, whole; the CLI takes it as its own refusal's words.
    if (note !== undefined && typeof note !== 'string') throw invalid('A note is text.');
    const taken = chosen ?? request.choices.find(item => item.kind === (allow ? 'once' : 'deny')) ?? null;
    const offered = Array.isArray((request.ask as ApprovalAsk).choices) && Boolean((request.ask as ApprovalAsk).choices?.length);
    const said = !allow && typeof note === 'string' && note.trim() ? note.trim() : null;
    const given: ApprovalAnswer = { allow, ...(chosen && offered ? { choice: chosen.id } : {}), ...(said ? { note: said } : {}) };
    holder.turn.live.requests.splice(index, 1);
    if (!allow) holder.turn.decline(requestId);
    // A choice for this session lives in the process that took it alone (`Proc.granted`, `idle`).
    if (allow && taken?.kind === 'session' && holder.proc) holder.proc.granted = true;
    if (reply) {
      offline?.replies.delete(requestId);
      if (offline && !offline.turn.live.requests.length) this.offlineAsks.delete(entry.id);
      reply(given);
    } else this.tell(holder.proc, { type: 'approval-result', id: requestId, answer: given });
    const words = taken?.label ?? (request.kind === 'plan' ? (allow ? 'Approved' : 'Kept planning') : allow ? 'Allowed' : 'Denied');
    this.append(entry, {
      type: 'answer', turn, agent: request.agent, kind: request.kind, asked: request.kind === 'plan' ? 'Leave plan mode with this plan' : asked(request.ask),
      answered: said ? `${words}: ${said}` : words, ...sub, ...(taken ? { choice: taken.kind } : {}),
    });
    // At Claude's plan's approval the chat leaves Read only, and the approval stays the chat's choice: the session goes
    // on in the mode the person took on the card (`src/claude.ts`, `claudePlanChoices`), for the session, as Claude Code's own.
    // Claude's plan mode chosen as the selection's `plan` is left the same way, or the next turn would put it back. An
    // ACP agent's mode is its own selector's, as it reports it.
    if (request.kind === 'plan' && request.agent === 'claude' && allow) {
      const current = derive(this.facts(entry)).selection;
      if (current && (current.access === 'read' || current.plan === true)) {
        const { plan: _plan, ...rest } = current;
        this.append(entry, { type: 'selection', ...rest, access: 'edit' });
      }
      const proc = holder.proc;
      if (proc) {
        const { plan: _was, ...ran } = proc.selection;
        // The approval stays the chat's; the session's mode is the one taken on the card (`src/claude.ts`, ExitPlanMode).
        proc.selection = { ...ran, access: 'edit' };
      }
    }
    this.syncChildWaiting(entry);
  }

  /**
   * Claude Code left plan mode, as its session reports (`system/status`, `permissionMode`, the `mode` it
   * names on each change), whoever made it leave: a plan approved in SITREP or on the phone through Remote Control, or
   * ⇧Tab there. The chat follows the session, as it does at a plan approved here (`answer`): where its choice still holds
   * Read only or plan mode for this agent, it leaves them, and the live process's own selection with it, or the chat's
   * next turn would put the session back in plan mode. A plan approved here has already changed the choice, so this
   * finds nothing to do then.
   */
  private leftPlan(entry: ChatEntry, proc: Proc): void {
    if (proc.agent !== 'claude') return;
    const current = derive(this.facts(entry)).selection;
    if (current && current.agent === proc.agent && (current.access === 'read' || current.plan === true)) {
      const { plan: _plan, ...rest } = current;
      this.append(entry, { type: 'selection', ...rest, access: 'edit' });
    }
    if (proc.selection.access === 'read' || proc.selection.plan === true) {
      const { plan: _was, ...ran } = proc.selection;
      proc.selection = { ...ran, access: 'edit' };
    }
  }

  stop(chatId: string): void {
    const entry = this.entry(chatId);
    this.clearResume(entry);
    const run = entry.run;
    // Stop pressed between a refused turn and the Continue its provider's next key would begin
    // (`keyRefused`) cancels that Continue.
    if (!run && entry.keying) {
      entry.keying.stopped = true;
      this.touched(entry);
      return;
    }
    if (!run) throw new PolyError('idle', 'No turn is running in this chat.');
    this.stopRun(entry, run);
  }

  // The user's Stop. A turn already ending keeps the reason it ended for, while `userStopped` blocks any pending key failover.
  private stopRun(entry: ChatEntry, run: Run): void {
    run.userStopped = true;
    if (!run.ending) run.turn.stopped = true;
    this.cancel(entry, run);
  }

  /**
   * A sub-agent's request outlives the turn that was running when it came, in the worker and here: it waits for the
   * user among the chat's held requests. The turn's own are answered by the worker as denied and skipped.
   */
  private keepSubRequests(entry: ChatEntry, run: Run): void {
    const keep = Boolean(run.proc && !run.proc.exiting);
    const kept = keep ? run.turn.live.requests.filter(request => request.sub) : [];
    for (const request of run.turn.live.requests) if (!kept.includes(request)) entry.questions.delete(request.id);
    run.turn.live.requests = [];
    if (kept.length && run.proc) this.idleTurn(entry, run.proc).live.requests.push(...kept);
  }

  /**
   * Cancels the turn by the CLI's own interrupt, and only that: its process stays, with every command, sub-agent, monitor,
   * session grant and Remote Control it holds, as after Esc in either CLI (Claude Code: "Claude keeps the work done so
   * far"; Codex's `Op::Interrupt`, "Abort current task without terminating background terminal processes"). A turn that
   * has not ended `STUCK_MS` later is marked so (`LiveTurn.stopping`), and the chat offers Force quit agent (`forceQuit`).
   */
  private cancel(entry: ChatEntry, run: Run): void {
    if (run.ending) return;
    run.ending = true;
    run.turn.live.steerable = false;
    this.keepSubRequests(entry, run);
    if (!run.proc) {
      // It still waits for this agent's last process to go: nothing has started, so the turn ends here.
      this.finish(entry, run, { over: false, exit: null, signal: null });
      return;
    }
    this.tell(run.proc, { type: 'cancel' });
    const stopping = { since: new Date().toISOString(), stuck: false };
    run.turn.live.stopping = stopping;
    run.stuck = setTimeout(() => {
      if (run.finished) return;
      stopping.stuck = true;
      this.touched(entry);
    }, STUCK_MS).unref();
    this.touched(entry);
  }

  /**
   * Force quit agent, the person's own act when Stop has not ended the turn (`LiveTurn.stopping.stuck`): the turn's
   * process is told to close and its group gets SIGTERM at once, then SIGKILL after `KILL_MS`, as T3 Code's Force stop
   * ends an agent that no longer answers Stop. What it held ends with it, as at any end of a process (`exited`). Named by
   * its turn, so that a request left open cannot end a newer turn's process.
   */
  forceQuit(chatId: string, turnId: string): void {
    if (typeof turnId !== 'string' || !turnId) throw invalid('Name the turn whose agent to quit.');
    const entry = this.entry(chatId);
    const run = entry.run;
    if (!run || run.id !== turnId) throw new PolyError('idle', 'That turn has ended.');
    if (!run.ending) throw new PolyError('running', `Stop ${this.name(run.agent)} first.`);
    const proc = run.proc;
    if (!proc || proc.exiting) return;
    proc.closing = true;
    clearTimeout(proc.idleTimer);
    this.tell(proc, { type: 'close' });
    clearTimeout(proc.killTimer);
    this.signal(proc, 'SIGTERM');
    proc.killTimer = setTimeout(() => this.signal(proc, 'SIGKILL'), KILL_MS).unref();
  }

  // ---- Background work and sub-agents -------------------------------------------------------------------------------

  /**
   * Asks the chat's live adapter for something about its background work, and waits for its answer; with `via`, only a
   * process of that agent.
   */
  private control(chatId: string, op: Extract<ParentMessage, { type: 'control' }>['op'], options: { arg?: string; value?: string; sub?: string; agents?: boolean; ids?: string[]; images?: string[] } = {}, via?: Agent): Promise<unknown> {
    const entry = this.entry(chatId);
    const procs = [...this.procs].filter(proc => proc.chat === entry.id && !proc.exiting && proc.child.connected && (via === undefined || proc.agent === via));
    const proc = procs.find(item => item.tasks.some(task => task.id === options.arg || task.id === options.sub)) ?? procs.find(item => !item.closing) ?? procs[0];
    if (!proc) throw new PolyError('not-found', 'This chat\'s agent is not running, so what it left running has ended with it.');
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      // A read no turn waits for is given up after `CONTROL_MS`; a request that acts (including Claude Code's `rewind-files`,
      // `rewind-service.ts` `restoreCode`) waits for the CLI's answer, as the CLI's own client waits, so that the chat never
      // says no to what the CLI then does. Its process's end answers it (`exited`).
      const timer = PROBES.has(op) ? setTimeout(() => {
        this.controls.delete(id);
        reject(new Error(`${this.name(proc.agent)} did not answer.`));
      }, CONTROL_MS).unref() : undefined;
      this.controls.set(id, { proc, settle: (error, value) => { clearTimeout(timer); if (error) reject(error); else resolve(value); } });
      if (!this.tell(proc, { type: 'control', id, op, ...options })) {
        this.controls.get(id)?.settle(new PolyError('not-found', 'This chat\'s agent is not running.'));
        this.controls.delete(id);
      }
    });
  }

  async stopTask(chatId: string, taskId: string): Promise<void> {
    if (typeof taskId !== 'string' || !taskId) throw invalid('Name the work to stop.');
    const entry = this.entry(chatId);
    const offline = this.offlineSubs.get(`${chatId}\0${taskId}`);
    if (offline) {
      offline.handle.stop();
      this.touched(entry);
      return;
    }
    await this.control(chatId, 'stop-task', { arg: taskId });
  }

  async stopAllTasks(chatId: string, options: { sub?: string; agents?: boolean; agent?: Agent } = {}): Promise<void> {
    const entry = this.entry(chatId);
    const via = typeof options?.agent === 'string' && options.agent ? options.agent : undefined;
    let stoppedOffline = false;
    for (const item of this.offlineSubs.values()) {
      if (item.chatId !== chatId) continue;
      const matches = typeof options?.sub === 'string' ? options.sub === item.subId : options?.agents === true && (!via || via === 'antigravity');
      if (!matches) continue;
      item.handle.stop();
      stoppedOffline = true;
    }
    if (stoppedOffline) this.touched(entry);
    const hasLiveSub = typeof options?.sub === 'string'
      && [...this.procs].some(proc => proc.chat === entry.id && !proc.exiting && proc.child.connected && (via === undefined || proc.agent === via) && proc.tasks.some(task => task.id === options.sub));
    const hasProc = typeof options?.sub === 'string'
      ? hasLiveSub
      : [...this.procs].some(proc => proc.chat === entry.id && !proc.exiting && proc.child.connected && (via === undefined || proc.agent === via));
    if (stoppedOffline && !hasProc) return;
    await this.control(chatId, 'stop-all', { ...(typeof options?.sub === 'string' ? { sub: options.sub } : {}), ...(options?.agents === true ? { agents: true } : {}) }, via);
  }

  /**
   * The latest output of a command or a monitor. While the task is running (in the live process's list of
   * its work), a failure to read it is that failure, as it came: the CLI's or the engine's own words and code, never an
   * earlier output and never `not-found`. Once it has ended or been stopped, the CLI may no longer give its output: the
   * last output it gave is given again, while the chat's process lives; where none was kept, the task is refused as
   * `not-found`, in the CLI's words.
   */
  async taskOutput(chatId: string, taskId: string): Promise<{ text: string }> {
    if (typeof taskId !== 'string' || !taskId) throw invalid('Name the work to read.');
    const entry = this.entry(chatId);
    try {
      const value = await this.control(chatId, 'task-output', { arg: taskId });
      const text = typeof value === 'string' ? value : '';
      entry.outputs.set(taskId, text);
      return { text };
    } catch (error) {
      if (this.tasks(entry).some(task => task.id === taskId && running(task))) throw error;
      const last = entry.outputs.get(taskId);
      if (last !== undefined) return { text: last };
      throw error instanceof PolyError && error.code === 'not-found' ? error : new PolyError('not-found', (error as Error).message);
    }
  }

  /**
   * A sub-agent's conversation, read when its tab opens and while it runs, as its CLI keeps it
   * and History reads a session (`SubagentRecord`). Its agent, and that agent's session when the sub-agent ran, come from
   * the chat's log. A live process of that agent on that session is asked; where none is, the CLI's own read needs none:
   * `getSubagentMessages` for Claude, its thread's items for Codex. A sub-agent is never asked of another agent.
   */
  async subagent(chatId: string, subId: string): Promise<{ records: SubagentRecord[]; session: string | null }> {
    if (typeof subId !== 'string' || !subId) throw invalid('Name the sub-agent to read.');
    const entry = this.entry(chatId);
    const { agent, session } = this.subagentOf(entry, subId);
    const own = this.subagentSessionOf(chatId, subId)?.id ?? null;
    const live = [...this.procs].some(proc => proc.chat === entry.id && proc.agent === agent && !proc.exiting && proc.child.connected);
    if (live && session !== null && stateOf(derive(this.facts(entry)), agent).session === session) {
      const value = await this.control(chatId, 'subagent', { arg: subId }, agent);
      return { records: Array.isArray(value) ? value as SubagentRecord[] : [], session: own };
    }
    if (agent === 'claude') {
      if (session === null) throw new PolyError('not-found', 'Claude\'s session for this sub-agent is not in the chat\'s record.');
      return { records: await readClaudeSubagent(session, subId, this.cwd(entry)), session: own };
    }
    if (agent === 'codex') return { records: await readCodexSubagent(subId, this.cwd(entry)), session: own };
    if (agent === 'antigravity') return { records: await readAntigravitySubagent(subId, this.cwd(entry)), session: own };
    if (agent === 'opencode' || agent === 'kilo') {
      const index = this.chatIndex(entry);
      const fact = index.facts.findLast(record => record.type === 'step' && record.kind === 'agent' && record.id === subId);
      const step = fact ? keptRecord(index.one(fact.seq)) as Of<'step'> : undefined;
      const fallback: SubagentRecord[] = [];
      const input = step?.input && typeof step.input === 'object' ? step.input as Record<string, unknown> : null;
      if (typeof input?.task === 'string' && input.task.trim()) fallback.push({ type: 'message', role: 'user', text: input.task, at: step?.at ?? null });
      if (typeof step?.output === 'string' && step.output.trim()) fallback.push({ type: 'message', role: 'assistant', text: step.output, at: step?.at ?? null });
      if (!isRealOcSubagentId(subId)) {
        if (fallback.length) return { records: fallback, session: own };
        throw new PolyError('not-found', `This ${this.name(agent)} sub-agent has no saved session to read.`);
      }
      const info = this.infos.find(item => item.id === agent);
      const bin = this.settingsService.program(agent) || info?.command;
      if (!bin) throw new PolyError('not-installed', `${this.name(agent)}'s command was not found on the login shell's PATH.`);
      try {
        const loaded = await readAcpSession(agent, bin, info ? [...info.args] : [], subId, this.cwd(entry));
        return { records: loaded.records.length ? loaded.records : fallback, session: own };
      } catch (error) {
        if (fallback.length) return { records: fallback, session: own };
        throw error;
      }
    }
    throw new PolyError('not-found', `${this.name(agent)}'s sub-agents can be read only while its process runs.`);
  }

  /** The sub-agent's agent, name and turn, from the chat's log, and that agent's session as it was when that turn ran: a new session starts from none. */
  private subagentOf(entry: ChatEntry, subId: string): { agent: Agent; turn: string; name: string; session: string | null } {
    const records = this.facts(entry);
    const open = entry.subs.get(subId);
    const step = open ? undefined : records.findLast((record): record is Of<'step'> => record.type === 'step' && record.kind === 'agent' && record.id === subId);
    const agent = open?.agent ?? step?.agent;
    const turn = open?.turn ?? step?.turn;
    if (agent === undefined || turn === undefined || turn === null) {
      // Fall back to live adapter task lists so pending and just-promoted OpenCode/Kilo sub-agents (`id` or `pendingId`)
      // reach the live worker's `subagent` control instead of 404ing before their step record is persisted.
      for (const proc of this.procs) {
        if (proc.chat !== entry.id || proc.exiting) continue;
        const liveTask = proc.tasks.find(task => task.kind === 'agent' && (task.id === subId || task.pendingId === subId));
        if (liveTask) {
          const openForTask = entry.subs.get(liveTask.id);
          return {
            agent: proc.agent,
            turn: openForTask?.turn ?? (entry.run?.agent === proc.agent ? entry.run.id : entry.lastTurn ?? ''),
            name: liveTask.title,
            session: stateOf(derive(records), proc.agent).session,
          };
        }
      }
      // Fallback for Antigravity sub-agents referenced by `conversation://<id>` in chats recorded before native tracking.
      const agySessions = [...new Set(records.filter((r): r is Of<'session'> => r.type === 'session' && r.agent === 'antigravity').map(r => r.id))].reverse();
      for (const sessionId of agySessions) {
        const meta = antigravitySubagentInfo(sessionId, subId);
        if (meta) return { agent: 'antigravity', turn: '', name: meta.role || meta.typeName || subId, session: sessionId };
      }
      throw new PolyError('not-found', 'There is no such sub-agent in this chat.');
    }
    let session: string | null = null;
    for (const record of records) {
      if (record.type === 'turn' && record.agent === agent && record.session === 'new') session = null;
      if (record.type === 'session' && record.agent === agent) session = record.id;
      if (record.type === 'turn-end' && record.turn === turn) break;
    }
    const name = this.tasks(entry).find(task => task.id === subId || task.pendingId === subId)?.title ?? step?.title ?? '';
    return { agent, turn, name, session };
  }

  // ---- A Claude Code sub-agent's own session ------------------------------------------------------------------------

  /** The session of its own a Claude Code sub-agent continues in, where a person has written to it. */
  private subagentSessionOf(chatId: string, subId: string): ChatEntry | undefined {
    return [...this.entries.values()].find(entry => entry.meta.sideParent === subagentSide(chatId, subId));
  }
  private transcriptFile(entry: ChatEntry): string {
    return path.join(this.attachments(entry), 'subagent.jsonl');
  }

  /**
   * The standalone session a Claude Code sub-agent continues in, created on the user's first message to it and reused
   * from then on: an agent session of the kind History opens (`openSession`), with no parent chat, in the sub-agent's
   * own folder. It holds nothing until its first turn, which is given the sub-agent's transcript (`bringSubagent`) and
   * forks it by the CLI's own fork (`begin`, `WorkerConfig.side`), as the agent the sub-agent is (`agentType`), with the
   * user's words alone. A message written while the sub-agent runs waits in its queue (`addFollowUp`) and goes when it
   * has ended (`track`, `drain`).
   */
  async subagentSession(chatId: string, subId: string): Promise<ChatSummary> {
    if (typeof subId !== 'string' || !subId) throw invalid('Name the sub-agent.');
    const parent = this.entry(chatId);
    const { agent, name, session } = this.subagentOf(parent, subId);
    if (agent !== 'claude') throw invalid(`${this.name(agent)} takes a message for its sub-agent in the sub-agent itself.`);
    if (session === null) throw new PolyError('not-found', 'Claude\'s session for this sub-agent is not in the chat\'s record.');
    const found = this.subagentSessionOf(chatId, subId);
    if (found) return this.summary(found);
    // While the sub-agent is still running its transcript file may not have been written yet: fall back to the live task's facts so a message can still queue for when it finishes.
    const liveTask = parent.subs.has(subId) ? this.tasks(parent).find(task => task.id === subId) ?? null : null;
    const facts = await this.readerPool.read('subagentTranscript', session, subId, this.cwd(parent)).catch(error => {
      if (!liveTask) throw error;
      return { type: liveTask.type ?? null, task: liveTask.task ?? null, model: null, effort: null, folder: null };
    });
    const again = this.subagentSessionOf(chatId, subId);
    if (again) return this.summary(again);
    // Its worktree where Claude Code gave it one that is still there, else its chat's folder, as Claude Code's own resume of a sub-agent falls back.
    const entry = this.newChat(facts.folder ?? this.cwd(parent), null);
    this.setMeta(entry, {
      sideParent: subagentSide(chatId, subId), subagent: { chat: chatId, id: subId, type: facts.type },
      title: { text: ([facts.type, facts.task].filter(Boolean).join(': ') || name.trim() || 'Sub-agent').slice(0, 200), by: 'agent' },
    });
    this.touched(parent);
    return this.summary(entry);
  }

  /**
   * Before a message starts its turn (`deliver`): the sub-agent's conversation brought into its own session, once it has
   * ended: its messages and steps as History's import writes a session's (`writeImported`), the copy of its transcript its
   * first turn forks as its session, then its choice: its own model and effort, and the access and approval of its chat.
   * While it runs the message waits.
   */
  private bringSubagent(entry: ChatEntry): Promise<void> {
    const sub = entry.meta.subagent!;
    if (this.facts(entry).some(record => record.type === 'session')) return Promise.resolve();
    const parent = this.entries.get(sub.chat);
    if (parent?.subs.has(sub.id)) return Promise.reject(new PolyError('running', 'The sub-agent is still working. Your message goes when it has finished.'));
    const under = this.bringing.get(entry.id) ?? (async () => {
      if (!parent) throw new PolyError('not-found', 'The chat this sub-agent belongs to was deleted.');
      const { agent, turn: started, session } = this.subagentOf(parent, sub.id);
      if (session === null) throw new PolyError('not-found', 'Claude\'s session for this sub-agent is not in the chat\'s record.');
      const file = this.transcriptFile(entry);
      const folder = this.cwd(parent);
      const facts = await this.readerPool.readWithin(READ_MS, 'subagentTranscript', session, sub.id, folder, file);
      const records = await readClaudeSubagent(session, sub.id, folder);
      if (!this.holds(entry) || this.facts(entry).some(record => record.type === 'session')) return;
      if (facts.type && entry.meta.subagent && entry.meta.subagent.type !== facts.type) {
        this.setMeta(entry, { subagent: { ...entry.meta.subagent, type: facts.type } });
      }
      // Claude Code runs a sub-agent in its session's permission mode: the chat's choice for Claude now, else the turn's that started it.
      const now = derive(this.facts(parent)).selection;
      const by = now?.agent === agent ? now : this.facts(parent).find((record): record is Of<'turn'> => record.type === 'turn' && record.turn === started);
      const selection: Selection = {
        agent, model: facts.model, effort: facts.effort, access: by?.access ?? 'edit', approval: by?.approval ?? 'cli',
        ...(by?.plan ? { plan: true } : {}), ...(by?.speed ? { speed: by.speed } : {}),
      };
      const turn = randomUUID();
      // The sub-agent's session is taken to run on the provider Claude Code runs on now (`ranOn`, as History's, `history-service.ts`).
      this.append(entry, { type: 'turn', turn, cause: 'import', session: 'resume', why: 'import', brief: 'none', requestId: null, ...selection, ranOn: providerOf(selection) });
      this.branchService.writeImported(entry, turn, agent, { messages: [], records: records.filter(record => record.type === 'step' || record.role !== 'notice') } as { messages: [] });
      this.append(entry, { type: 'session', turn, agent, id: file });
      this.append(entry, { type: 'turn-end', turn, status: 'completed', error: null, usage: null, totals: null, context: null, cache: null, effectiveModel: null, effectiveEffort: null });
      this.append(entry, { type: 'selection', ...selection });
    })().finally(() => { this.bringing.delete(entry.id); });
    this.bringing.set(entry.id, under);
    return under;
  }

  // ---- Processes ----------------------------------------------------------------------------------------------------

  /**
   * A process that has had no turn for `IDLE_MS` is ended when it holds nothing. One that still holds work the agent
   * started (a command, a sub-agent, a command under a sub-agent's thread, another task), or a task Claude scheduled, or
   * whose count of those tasks is in doubt, gets the time again; so does one holding what the person allowed for this
   * session (`Proc.granted`), which lives in that process alone and a new one would not have: Claude Code's
   * `destination: 'session'` updates (`sdk.d.ts`, `PermissionUpdate`), Codex's `acceptForSession`. A turn given to it, or
   * one the agent starts by itself, stops the clock.
   */
  private idle(proc: Proc): void {
    // A process with Remote Control on is not ended for idleness: the other device reaches the chat through it.
    proc.idleTimer = setTimeout(() => (this.holding(proc) || proc.granted ? this.idle(proc) : this.retire(proc)), IDLE_MS[proc.agent] ?? IDLE_MS.codex).unref();
  }

  /** What a retire would end with the process: work the agent started or scheduled (`holdsWork`), or Remote Control. */
  private holding(proc: Proc): boolean {
    return holdsWork(proc) || (proc.agent === 'claude' && Boolean(this.entries.get(proc.chat)?.meta.remote?.on));
  }

  async integrations(input: IntegrationInput, projectId?: string, options?: { fresh?: boolean }): Promise<unknown> {
    // Computer use's helper follows the `poly-cua` preset as each reading or switch of it finds it, in the order the
    // readings began (`CuaStreamService.reading`); the person's turning it on answers once the helper has started or
    // failed to, and every answer says why it could not start, where it could not (`withStartFailure`).
    const helper = this.cuaStream.helper;
    const seq = helper && input?.kind === 'cua' ? this.cuaStream.reading() : 0;
    const result = await this.settingsService.integrations(input, projectId, options);
    if (input.kind === 'customize' && input.action === 'trust' && input.item?.key) {
      await this.reloadHooks([input.item.key], (result as { warnings: string[] }).warnings);
    }
    if (helper && input?.kind === 'cua') {
      const act = input.action === 'toggle-preset' && (input.preset ?? input.name) === 'poly-cua'
        ? (input.enabled === true ? 'on' : 'off') : null;
      const following = this.cuaStream.follow(result, act, seq);
      if (act === 'on') await following;
      return this.cuaStream.withStartFailure(result);
    }
    // `poly-cua` turned on, off or removed in Settings › Extensions › MCP servers: computer use read again, and the helper
    // starts or quits as Computer & Browser Use's own switch would have it, the person's act included: turned on (Enable
    // or Save), it asks macOS for what it lacks then, never in the middle of a task (`cua-stream.ts` `follow`). Disable or
    // Remove is a reading, not the switch's off: it quits only once every CLI's settings were read (`allRead`), so never
    // under an agent whose settings could not be read and still has it on.
    if (helper && input?.kind === 'mcp' && !['list', 'read', 'reveal'].includes(input.action) && input.name === 'poly-cua') {
      const act = (input.action === 'toggle' && input.enabled === true) || input.action === 'save' ? 'on' : null;
      const seq = this.cuaStream.reading();
      this.settingsService.integrations({ kind: 'cua', action: 'list' }, projectId, { fresh: true })
        .then(state => this.cuaStream.follow(state, act, seq))
        .catch(error => { console.error('Poly could not read whether computer use is on:', (error as Error).message); });
    }
    return result;
  }
  discoverHosts(): Promise<{ hosts: string[]; warnings: string[] }> { return this.settingsService.discoverHosts(); }
  hostAgents(): Promise<HostAgent[]> { return this.settingsService.hostAgents(); }

  /**
   * Ends a process (idle end, a switch, archive, delete, Quit and the like): its input is closed, so the CLI exits by
   * itself, with the escalation of `escalate` behind it. Stop never comes here (`cancel`).
   */
  private retire(proc: Proc): void {
    if (proc.closing) return;
    proc.closing = true;
    clearTimeout(proc.idleTimer);
    this.tell(proc, { type: 'close' });
    this.escalate(proc);
  }

  // A process group still there 3 s after it was told to end gets SIGTERM, and SIGKILL 3 s later.
  private escalate(proc: Proc): void {
    clearTimeout(proc.killTimer);
    proc.killTimer = setTimeout(() => {
      this.signal(proc, 'SIGTERM');
      proc.killTimer = setTimeout(() => this.signal(proc, 'SIGKILL'), KILL_MS).unref();
    }, KILL_MS).unref();
  }

  private signal(proc: Proc, signal: NodeJS.Signals): void {
    const pid = proc.child.pid;
    if (!pid) return;
    try {
      if (process.platform === 'win32') proc.child.kill(signal);
      else process.kill(-pid, signal);
    } catch (error) {
      if (!gone(error)) console.error(`Poly could not signal the agent's processes (group ${pid}):`, (error as Error).message);
    }
  }

  // Whether any process of the group is still there.
  private left(proc: Proc): boolean {
    const pid = proc.child.pid;
    if (!pid || process.platform === 'win32') return false;
    try {
      process.kill(-pid, 0);
      return true;
    } catch (error) {
      return !gone(error);
    }
  }

  /**
   * The worker has gone, by itself or not. The process has gone when the rest of its group has too: the CLI stops the
   * commands it started as it shuts down (they run in groups of their own, and a CLI killed at once left them running),
   * and nothing may resume a session while its last process still runs. What is left is asked to end and, after 5 s,
   * killed. A turn that was running in it is over then; its sub-agents ended with it, and what they asked waits no more;
   * an idle process leaves nothing else to record.
   */
  private exited(entry: ChatEntry, proc: Proc, code: number | null, signal: NodeJS.Signals | null): void {
    if (proc.exiting) return;
    // Remote Control ends with the Claude process it lived in, whatever ended it; the notice says so where none
    // has (`give`'s "With it ended").
    if (proc.agent === 'claude' && entry.meta.remote && (entry.meta.remote.on || entry.meta.remote.state) && this.holds(entry) && !this.closed) {
      const was = entry.meta.remote;
      this.setMeta(entry, { remote: { on: false, url: null, state: null } });
      // One still connecting ends too, reported accordingly.
      if (!proc.said) this.notice(entry, was.on ? "Remote Control ended with Claude's process." : "Remote Control did not connect: Claude's process ended first.");
    }
    proc.exiting = true;
    proc.closing = true;
    clearTimeout(proc.killTimer);
    clearTimeout(proc.idleTimer);
    // A turn already ending keeps the reason it ended for, and takes no more messages.
    if (proc.run) proc.run.ending = true;
    for (const [id, waiting] of [...this.controls]) {
      if (waiting.proc !== proc) continue;
      this.controls.delete(id);
      waiting.settle(new PolyError('not-found', `${this.name(proc.agent)}'s process has ended.`));
    }
    this.signal(proc, 'SIGTERM');
    const deadline = performance.now() + LEFT_MS;
    const wait = (): void => {
      if (this.left(proc) && performance.now() < deadline) {
        proc.killTimer = setTimeout(wait, 100);
        return;
      }
      this.signal(proc, 'SIGKILL');
      if (proc.run) this.finish(entry, proc.run, { over: false, exit: code, signal });
      const live = this.holds(entry);
      if (live && ![...this.procs].some(other => other !== proc && other.chat === proc.chat && other.agent === proc.agent && !other.exiting)) {
        try {
          for (const [id, sub] of [...entry.subs]) if (sub.agent === proc.agent) endSub(entry, id, 'stopped', null, body => this.append(entry, body));
          closeSubSteps(entry.subSteps, proc.agent, body => this.append(entry, body));
        } catch (error) {
          console.error(`Poly could not record the end of a sub-agent of chat ${entry.id}:`, (error as Error).message);
        }
      }
      // The outputs kept for its work go with the chat's last process.
      if (![...this.procs].some(other => other !== proc && other.chat === proc.chat)) entry.outputs.clear();
      if (entry.idle?.proc === proc) {
        for (const request of entry.idle.turn.live.requests) entry.questions.delete(request.id);
        entry.idle = null;
      }
      this.procs.delete(proc);
      proc.resolve();
      this.awake();
      if (live) {
        this.touched(entry);
        this.syncChildWaiting(entry);
      }
    };
    wait();
  }

  /**
   * The turn is over: because the agent said so (`over`, and its process stays), because its process has gone, or
   * because it never reached one. Writes its end, and makes the chat idle.
   */
  private finish(entry: ChatEntry, run: Run, how: { over: boolean; exit: number | null; signal: NodeJS.Signals | null }): void {
    if (run.finished) return;
    run.finished = true;
    clearTimeout(run.stuck);
    for (const resolve of run.steers.values()) resolve(false);
    run.steers.clear();
    // A message not taken by now is given to no agent and never written; the page puts it back into the box.
    run.queued = [];
    // A turn its setup held lets it go; its Stop ends a script still running, the Setup tab kept.
    const setup = entry.setup;
    if (setup?.held?.run === run) {
      setup.held = null;
      if (setup.terminal !== null && this.setupCode(setup) === null) {
        try { this.terminals.kill(setup.terminal); } catch { /* Its tab was closed: the script ended with it. */ }
      }
    }
    this.keepSubRequests(entry, run);
    const proc = run.proc;
    let outcome: ReturnType<Turn['end']> | null = null;
    try {
      outcome = run.turn.end({ ...how, diagnostic: proc?.stderr ?? '' });
    } catch (error) {
      console.error(`Poly could not write the end of turn ${run.id} of chat ${entry.id}:`, (error as Error).message);
    }
    if (entry.run === run) entry.run = null;
    // A turn whose send the person cancelled (`cancelSend`): withdrawn after its end, whose anchor its session's taking back
    // needs (`derive`, `withdrawTurn`).
    if (run.withdrawn) this.append(entry, { type: 'rewind', turn: run.id });
    // Every file the turn changed in the chat's folders, however it was changed, for Changes › Last turn: each folder's
    // tree now against its tree at the start (`src/git.ts`, `turnFiles`), written once Git has read them.
    void turnFiles(run.trees).then(({ files, trees }) => {
      if (files.length) this.append(entry, { ...this.metaRecord(entry), turnFiles: { turn: run.id, files, trees } });
    }).catch(error => console.error(`Poly could not read the files turn ${run.id} of chat ${entry.id} changed:`, (error as Error).message));
    // A provider's key refused, where Poly keeps a key its chain has not tried: the same turn goes on with it (`keyRefused`),
    // and nothing else is done for the limit meanwhile; its scheduled run follows the Continue. The last key refused is
    // as before.
    // OpenCode's, Kilo's and Pi's turn: the key Poly gave it for the provider of the model it ran, where Poly keeps one.
    if (!run.key && isKeyAgent(run.agent) && (outcome?.status === 'failed' || outcome?.status === 'completed')) run.key = this.acpTurnKey(entry, run) ?? undefined;
    const keyed = outcome?.status === 'failed' && run.key ? this.keyRefused(entry, run, outcome) : false;
    if (!keyed) this.scheduledEnd(entry, run.id, outcome);
    // Codex's list, where the menu has read it in this chat, is read again after each Codex turn's end.
    if (run.agent === 'codex' && this.holds(entry) && entry.commands.has('codex') && !this.closed) {
      Promise.resolve().then(() => this.codexRead(entry, derive(this.facts(entry))))
        .then(list => { if (this.holds(entry)) entry.commands.set('codex', list); })
        .catch(error => console.error(`Poly could not read Codex's commands for chat ${entry.id}:`, (error as Error).message));
    }
    if (proc?.run === run) {
      proc.run = null;
      // The process stays, idle, for the chat's next turn; with no turn for long (`idle`), or when Poly is closing, it ends.
      if (!proc.closing) {
        clearTimeout(proc.killTimer);
        if (this.closed) this.retire(proc);
        else this.idle(proc);
      }
    }
    // The move its agent asked for during the turn (`move_chat`), now that its process is idle and before any next turn.
    if (!this.closed && this.holds(entry)) this.worktreeService.afterTurn(entry, run.turn.stopped);
    // The turn's last assistant reply, for spawned child completion callbacks.
    const reply = !this.closed && this.holds(entry) ? this.scheduleReply(entry, run.id) : null;
    this.awake();
    this.touched(entry);
    // A turn's end reads the folder's branch's pull request again where the branch has an upstream (`readAfterTurn`,
    // the user's own `git` and `gh` reading, no model request), so that pushed work shows on the chat's row (`onReading`).
    if (!this.closed && this.holds(entry)) {
      const folder = this.cwd(entry);
      void readAfterTurn(folder).catch(error => console.error(`Poly could not read the pull request of ${folder}:`, (error as Error).message));
    }
    // When the CLI no longer has the session, replay the same message in a new session with the handoff note and say so,
    // so that nobody sends it again (T3 Code's recovery). `derive` has let the session go. A switch at a limit resumes the
    // other agent's session too (`sessionFor`), and goes on the same way.
    if (outcome?.status === 'failed' && outcome.error?.category === 'session-gone' && !this.closed && this.holds(entry)
      && ['send', 'continue', 'limit'].includes(derive(this.facts(entry)).turns.at(-1)?.rec.cause ?? '')) {
      try {
        this.sessionGone(entry);
      } catch (error) {
        this.notice(entry, `Poly could not go on in a new session: ${(error as Error).message}`);
      }
    }
    // A turn that went through on a key marked out clears it.
    if (outcome?.status === 'completed' && run.key) {
      try { this.settingsService.keys.succeeded(run.key); } catch (error) {
        if (!(error instanceof KeysUnreadable)) console.error(`Poly could not write the provider's keys:`, (error as Error).message);
      }
    }
    if (!keyed && outcome?.status === 'failed' && outcome.error?.category === 'limit') {
      try {
        this.atLimit(entry);
      } catch (error) {
        console.error(`Poly could not act on the limit in chat ${entry.id}:`, (error as Error).message);
      }
    }
    // Run follow-ups last, once an automatic switch has begun its turn, if one has.
    try {
      this.followUpService.afterTurn(entry, run, outcome);
    } catch (error) {
      console.error(`Poly could not go on with the queue of chat ${entry.id}:`, (error as Error).message);
    }
    if (!this.closed && this.holds(entry) && !entry.run && !entry.switching && !keyed && !run.withdrawn) {
      this.notifySpawnedTurnEnd(entry, run, outcome, reply);
    } else if (!this.closed && this.holds(entry)) {
      this.syncChildWaiting(entry);
    }
  }

  /**
   * The agent a switch at a limit would go to now (contract `ChatState.takeover`): the first agent in `order` that is not
   * one of `tried`, the agents of the last turn's chain of automatic switches (`ChatEntry.chain`), installed, and shown in
   * the model menu. An ACP agent reports no usage of its own; its limit is detected from its error message.
   * Logins are outside Poly: no account or sign-in state is read.
   */
  /** Replays the last turn's own message (or its Continue) in a new session of the same agent, once. */
  private sessionGone(entry: ChatEntry): void {
    if (entry.run) return;
    const records = this.facts(entry);
    const d = derive(records);
    const last = d.turns.at(-1);
    if (!last || !d.selection) return;
    // Only a resumed session can be gone; a new one that failed so stops here.
    if (last.rec.session !== 'resume') return;
    const { agent, model, effort, access, approval, options, speed, plan } = last.rec;
    const selection: Selection = { agent, model, effort, access, approval, ...(options ? { options } : {}), ...(speed ? { speed } : {}), ...(plan === true ? { plan } : {}) };
    // As a Continue of the failed turn, which stays (the page draws its "went on in a new session" line from its
    // `session-gone` error): the new session is given the whole conversation, that turn's message with it, and the
    // words that finish the request (`continueText`), so the message is neither written twice nor sent again by anyone.
    this.begin(entry, selection, { cause: 'continue', text: null, requestId: null }, null);
  }

  private takeover(d: Derived, tried: Agent[]): Agent | null {
    // Takeover follows the user's priority order for any agent whose limit is recognized, including ACP agents
    // (detected from error text via `providers.ts` `classifyError`), Claude, Codex, and Antigravity: picks the next
    // agent in `order` that is installed and not at its limit (for native agents and Antigravity, whose quota Poly reads)
    // or installed (for other ACP agents). An agent is in `order` only if the user added it (default: Claude and Codex).
    // One that would still go on with the provider or plan the limit spent is passed over (`onSpent`): Claude Code whose
    // settings are on that maker, an ACP agent whose default model is on that plan.
    // Claude Code or Codex going on with another provider than its own account (Codex on a maker's model, Claude Code set to a
    // maker) is not held back by the account's windows, which are not that provider's.
    const ready = (agent: Agent) => (isNative(agent) ? resolveBinary(agent) !== null && (providerOf({ agent, model: this.takesOverWith(d, agent).model }) !== null || !this.spent(agent))
      : this.infos.some(info => info.id === agent && info.installed) && (agent !== 'antigravity' || !this.spent(agent)));
    return this.current.order.find(agent => !tried.includes(agent) && !this.current.hidden.includes(agent) && ready(agent)
      && !this.onSpent(d, agent)(this.takesOverWith(d, agent).model)) ?? null;
  }

  /**
   * Handles a usage limit. `ask` and `stop` do nothing more (the GUI offers `takeover`). `switch` continues with the takeover
   * agent; with no agent left the chat stops with a notice.
   */
  private atLimit(entry: ChatEntry): void {
    if (this.closed || entry.run) return;
    const records = this.facts(entry);
    const d = derive(records);
    const limited = d.turns.at(-1)?.rec;
    // A review is Codex's own (Claude's CLI has none) and not a general user prompt: at its limit no agent
    // takes it over, and none is offered (`ChatSummary.waitingFor` `limit`); the review failed, in Codex's words.
    if (limited?.cause === 'review') {
      entry.limited = false;
      this.touched(entry);
      return;
    }
    if (this.current.atLimit !== 'switch') return;
    // An automatic switch carries on the user's unfinished request from whichever agent reached a limit (native or ACP);
    // a turn the agent started by itself has none.
    if (!limited || limited.cause === 'agent' || !d.selection) return;
    // The same agent's other provider first (`limitOf` `models`: an ACP agent's other connected providers), as the limit row
    // offers it, then the next agent.
    const sibling = d.selection.agent === limited.agent ? this.limitOf(entry, records)?.models[0] : undefined;
    if (sibling && !isNative(limited.agent)) {
      const selection: Selection = { ...d.selection, model: sibling };
      const memory = this.settingsService.rememberedOf(limited.agent);
      const from = modelProvider(limited.agent, limited.model ?? null, memory);
      const to = modelProvider(limited.agent, sibling, memory);
      this.notice(entry, `${this.name(limited.agent)} reached its ${from?.name ?? 'usage'} limit, so Poly continues on ${to ? `${to.name} · ` : ''}${modelLabel(limited.agent, sibling, memory)}.`);
      this.begin(entry, selection, { cause: 'limit', text: null, requestId: null }, null);
      return;
    }
    const to = this.takeover(d, entry.chain);
    if (!to) {
      this.notice(entry, `${this.name(limited.agent)} reached its usage limit, and no other agent can take over, so the chat stops here.`);
      return;
    }
    // The user's plan mode carries over with the request; speed is specific to the limited agent (`pick`). It goes on
    // with what this chat last used for that agent, a maker's model included (`takesOverWith`): the person's pick in this
    // chat, under their own "Always switch automatically". The notice names where it goes on, where that is not the CLI's
    // own account or default provider: "Claude reached its usage limit, so Poly continues with Codex on Z.ai."
    // An ACP agent's own picks in this chat, else its Settings default's (`takesOverWith`).
    const own = this.takesOverWith(d, to);
    const picks = d.options[to] ?? own.options;
    const fromOwnPlan = Boolean(ownPlanPicked(d.selection.agent, d.selection.options));
    const selection: Selection = carried(d.selection.agent, {
      agent: to, model: own.model, effort: own.effort, access: d.selection.access, approval: d.selection.approval,
      ...(picks ? { options: { ...picks } } : {}), ...(d.selection.plan === true ? { plan: true } : {}),
    }, fromOwnPlan);
    const on = providerName(to, providerOf(selection));
    this.notice(entry, `${this.name(limited.agent)} reached its usage limit, so Poly continues with ${this.name(to)}${on ? ` on ${on}` : ''}.`);
    // A session of the takeover agent being resumed is read first, as a send reads it (`sessionRecord`, `decide`).
    // Meanwhile the chat is switching, so the limited turn's end does not pause the queue (`afterTurn`); where the
    // switch begins no turn, the queue waits paused, as it would have with no switch.
    entry.switching = true;
    void (async () => {
      try {
        const found = sessionFor(derive(this.conversation(entry)), selection, this.reach(entry, selection));
        const own = found.brief === 'delta' && found.sessionId ? await this.sessionRecord(entry, to, found.sessionId) : undefined;
        if (this.closed || entry.run) return;
        this.begin(entry, selection, { cause: 'limit', text: null, requestId: null }, null, own);
      } finally {
        entry.switching = false;
      }
    })().catch(error => {
      if (!(error instanceof PolyError)) console.error(`Poly could not continue ${entry.id} with ${this.name(to)}:`, error);
      else this.notice(entry, `Poly could not continue with ${this.name(to)}: ${error.message}`);
      if (!this.closed && this.holds(entry) && !entry.run && entry.meta.followUps.length && !entry.meta.followUpsPaused) this.setMeta(entry, { followUpsPaused: true, followUpsPausedReason: 'interrupted' });
    });
  }

  /**
   * "Keep the machine awake while an agent works": holds an OS sleep-prevention guard (`caffeinate -i -w` on macOS,
   * `systemd-inhibit` on Linux, `SetThreadExecutionState` on Windows) while any local or connected remote turn runs, or a
   * local sub-agent at work after its turn (`atWork`), and the setting is on, releasing it when none does.
   */
  private awake(): void {
    const turnRunning = [...this.entries.values()].some(entry => this.atWork(entry)) || this.remotes.turns() > 0;
    const remoteAwake = Boolean(this.remoteAccess?.wantsAwake());
    const want = !this.closed && ((this.current.keepAwake && turnRunning) || remoteAwake);
    if (want && (!this.awakeGuard || !this.awakeGuard.active)) {
      const guard = keepAwake(remoteAwake && !turnRunning ? 'Poly Remote Access active' : 'Poly agent turn running');
      this.awakeGuard = guard.supported ? guard : null;
    } else if (!want && this.awakeGuard) {
      this.awakeGuard.stop();
      this.awakeGuard = null;
    }
  }

  // ---- Settings & CUA (delegated to SettingsService & CuaStreamService) ---------------------------------------------

  private syncRemoteSettings(): Promise<string[]> {
    const current = this.settingsService.current;
    const shared: SettingsPatch = { _sharedSync: true };
    for (const key of SHARED_SETTINGS_KEYS) {
      if (current[key] !== undefined) {
        (shared as Record<string, unknown>)[key] = structuredClone(current[key]);
      }
    }
    return this.remotes.settings(shared);
  }

  settings(): SettingsAnswer { return this.settingsService.settings(); }
  async setSettings(patch: SettingsPatch): Promise<SettingsAnswer> {
    const changesGlobalHarness = GLOBAL_HARNESS_SETTINGS_KEYS.some(key => patch[key] !== undefined);
    if (this.remote !== null && patch._sharedSync !== true && changesGlobalHarness) {
      throw invalid('Harness defaults apply to every machine. Change them from Poly on the primary Mac.');
    }
    await this.settingsService.setSettings(patch);
    if (this.remote === null && (changesGlobalHarness || patch._localOnly !== true && (
      patch._sharedSync === true || patch._clearOverride !== undefined || patch.localOverrides !== undefined
      || SHARED_SETTINGS_KEYS.some(key => patch[key] !== undefined)
    ))) {
      const syncWarnings = await this.syncRemoteSettings();
      const current = this.settingsService.settings();
      if (syncWarnings.length) return { ...current, syncWarnings };
      return current;
    }
    return this.settingsService.settings();
  }
  agents(): AgentInfo[] { return this.settingsService.agents(); }
  acpModels(agent: Agent, options: { refresh?: boolean; wait?: boolean; workspace?: string; force?: boolean } = {}): Promise<Record<string, unknown>> { return this.settingsService.acpModels(agent, options); }
  refreshAgents(agent?: Agent): Promise<{ refreshed: Agent[] }> {
    if (agent !== undefined && (typeof agent !== 'string' || !this.known(agent))) throw invalid('Choose one of the agents Poly can run.');
    return this.settingsService.refreshAgents(agent, (which, reading) => {
      this.observeConversationUsage(which, reading);
      this.emit({ type: 'usage', agent: which, reading });
    });
  }

  cuaStatus(): Promise<CuaLiveStatus> { return this.cuaStream.status(); }
  /**
   * The chat whose agent's worker is among `pids`, a process and its parents as computer use's helper saw it act
   * (`CuaHost.ancestry`): each CLI runs under its chat's worker, and its MCP servers, the `poly-cua` bridge among them,
   * under the CLI. Null where none is: an agent Poly did not start.
   */
  private chatOfProcesses(pids: number[]): string | null {
    for (const pid of pids) {
      for (const proc of this.procs) if (proc.child.pid === pid) return proc.chat;
    }
    return null;
  }
  cuaFrame(): Promise<CuaFrame> { return this.cuaStream.frame(); }
  cuaControl(input: CuaControlInput): Promise<CuaLiveStatus> {
    if (!input || typeof input !== 'object') throw invalid('Send an object.');
    return this.cuaStream.control(input.action, { kind: input.kind, reason: input.reason });
  }

  /** What Quit asks about, in the listed projects: chats running a turn, others with work left running, and busy shells. */
  running(): { chats: number; background: number; terminals: number } {
    // A CLI session opened as an agent session (`openSession`) counts wherever its folder is, though no
    // project lists it, so that Quit asks before it stops that tab's turn.
    const chats = [...this.entries.values()].filter(entry => this.projectService.listedEntry(entry) || ofSession(entry));
    return {
      chats: chats.filter(entry => entry.run).length,
      // All work `chatWork` counts besides a turn and a shell (counted separately): background work, Claude's scheduled
      // wake-ups and loops, a side chat's turn, Remote Control on.
      background: chats.filter(entry => !entry.run && this.chatWork(entry, false)).length,
      terminals: this.terminals.busy(),
    };
  }

  /** Stops every running turn, ends every process, shell, Git and `gh`, and waits until each one has gone. */
  async close(): Promise<void> {
    this.closed = true;
    this.unheard();
    this.settingsService.close();
    this.cuaStream.close();
    this.remoteMailboxBridge = null;
    this.remotes.setMailboxHandler(null);
    this.mailbox.close();
    const offline = [...this.offlineSubs.values()];
    for (const sub of offline) sub.handle.close();
    this.scheduledTasks?.close();
    const readers = this.readerPool.close();
    this.unhear();
    const machines = this.remoteService.close().catch(error => console.error('Poly could not end its other machines:', (error as Error).message));
    const remoteAccessClose = this.remoteAccess
      ? this.remoteAccess.close().catch(error => console.error('Poly could not stop Remote Access:', (error as Error).message))
      : Promise.resolve();
    for (const entry of this.entries.values()) {
      const run = entry.run;
      if (!run) continue;
      if (!run.ending) {
        if (!run.turn.stopped) run.turn.closing = true;
        run.turn.stopped = true;
      }
      this.cancel(entry, run);
    }
    // Every process ends, a running turn's too: Stop's interrupt alone never ends one (`cancel`).
    for (const proc of this.procs) this.retire(proc);
    this.awake();
    await Promise.all([
      ...[...this.procs].map(proc => proc.done),
      ...offline.map(sub => sub.handle.done),
      ...readers,
      this.terminals.endAll(),
      endGit(),
      machines,
      remoteAccessClose,
    ]);
    flushAllLogs();
    this.unlock();
  }

  // ---- Mobile Remote Access, Web Push & Cross-Device Unread ---------------------------------------------------------

  private requireRemoteAccess(): RemoteAccessService {
    if (!this.remoteAccess) throw new PolyError('unavailable', 'Remote Access is managed on your primary Mac.');
    return this.remoteAccess;
  }

  remoteAccessSession(deviceId?: string | null): RemoteAccessSession {
    if (!this.remoteAccess) {
      return {
        remote: false,
        deviceId: null,
        deviceName: null,
        hostName: os.hostname().replace(/\.local$/i, '').trim() || 'Mac',
        waitingCount: this.waitingCount(),
        pushEnabled: false,
        vapidPublicKey: null,
        subscribed: false,
      };
    }
    return this.remoteAccess.sessionInfo(deviceId);
  }

  remoteAccessStatus(): Promise<RemoteAccessStatus> {
    return this.requireRemoteAccess().status();
  }

  updateRemoteAccessSettings(patch: Partial<RemoteAccessSettings>): Promise<RemoteAccessStatus> {
    return this.requireRemoteAccess().updateSettings(patch);
  }

  setRemoteAccessTailscale(on: boolean): Promise<RemoteAccessStatus> {
    return this.requireRemoteAccess().setTailscale(on);
  }

  createRemoteAccessPairing(baseUrl?: string): Promise<{ pairing: RemoteAccessPairing; status: RemoteAccessStatus }> {
    return this.requireRemoteAccess().createPairing(baseUrl);
  }

  cancelRemoteAccessPairing(): Promise<RemoteAccessStatus> {
    return this.requireRemoteAccess().cancelPairing();
  }

  approveRemoteAccessPairing(claimId: string): Promise<RemoteAccessStatus> {
    return this.requireRemoteAccess().approvePairing(claimId);
  }

  denyRemoteAccessPairing(claimId: string): Promise<RemoteAccessStatus> {
    return this.requireRemoteAccess().denyPairing(claimId);
  }

  revokeRemoteAccessDevice(id: string): Promise<RemoteAccessStatus> {
    return this.requireRemoteAccess().revokeDevice(id);
  }

  revokeAllRemoteAccessDevices(): Promise<RemoteAccessStatus> {
    return this.requireRemoteAccess().revokeAllDevices();
  }

  pushVapidKey(): { enabled: boolean; publicKey: string | null } {
    if (!this.remoteAccess) return { enabled: false, publicKey: null };
    return this.remoteAccess.pushVapidKey();
  }

  pushSubscribe(input: { endpoint: string; keys: { p256dh: string; auth: string } }, deviceId?: string | null): { ok: true; subscribed: boolean } {
    return this.requireRemoteAccess().pushSubscribe(input, deviceId ?? null);
  }

  pushUnsubscribe(endpoint?: string | null, deviceId?: string | null): { ok: true; subscribed: boolean } {
    return this.requireRemoteAccess().pushUnsubscribe(endpoint, deviceId ?? null);
  }

  pushTest(): Promise<PushTestResult> {
    return this.requireRemoteAccess().pushTest();
  }

  unreadIds(): string[] {
    return this.unreadService ? this.unreadService.list() : [];
  }

  markUnreadRead(chatId: string): string[] {
    return this.unreadService ? this.unreadService.markRead(chatId) : [];
  }

  setUnread(chatId: string, unread: boolean): string[] {
    return this.unreadService ? this.unreadService.setUnread(chatId, unread) : [];
  }

  clearUnread(): string[] {
    return this.unreadService ? this.unreadService.clearAll() : [];
  }

  setPresence(clientId: string, chatId: string | null, visible: boolean, chatIds?: string[], deviceId?: string): void {
    this.unreadService?.setPresence(clientId, chatId, visible, chatIds, deviceId);
  }

  // ---- Follow-ups (delegated to FollowUpService) --------------------------------------------------------------------

  addFollowUp(chatId: string, input: FollowUpInput): Promise<FollowUp> { this.mailbox.heard(chatId); return this.followUpService.addFollowUp(chatId, input); }
  updateFollowUp(chatId: string, id: string, input: FollowUpInput): FollowUp { return this.followUpService.updateFollowUp(chatId, id, input); }
  deleteFollowUp(chatId: string, id: string): void { this.followUpService.deleteFollowUp(chatId, id); }
  async sendFollowUp(chatId: string, id: string): Promise<SendAnswer> {
    await this.cuaStream.clearKilledForUserTurn();
    return this.followUpService.sendFollowUp(chatId, id);
  }
  async sendFollowUpNow(chatId: string, id: string): Promise<SendAnswer | { next: true }> {
    await this.cuaStream.clearKilledForUserTurn();
    return this.followUpService.sendFollowUpNow(chatId, id);
  }
  resumeFollowUps(chatId: string): Promise<void> { return this.followUpService.resumeFollowUps(chatId); }

  // ---- Chat-to-chat messages (`src/services/mailbox-service.ts`) ----------------------------------------------------

  /**
   * Whether another chat can reach this one (`list_chats`, `read_chat`, `send_to_chat`): a chat the sidebar lists, or a
   * side chat of one, not archived; never a sub-agent's session or a History session's tab (`ofSession`).
   */
  private reachable(entry: ChatEntry): boolean {
    if (entry.meta.archived || entry.meta.subagent || ofSession(entry)) return false;
    const parent = entry.meta.sideParent ? this.entries.get(entry.meta.sideParent) : entry;
    return Boolean(parent && !parent.meta.archived && this.projectService.listedEntry(parent));
  }

  private reachableEntry(chatId: string): ChatEntry {
    const entry = typeof chatId === 'string' ? this.entries.get(chatId) : undefined;
    if (!entry || !this.reachable(entry)) throw new PolyError('not-found', `There is no chat ${chatId}. list_chats names them.`);
    return entry;
  }

  private agentOf(entry: ChatEntry): string {
    return this.name(entry.run?.agent ?? entry.agent ?? this.resolve(entry, {}).agent);
  }

  setRemoteMailboxBridge(bridge: RemoteMailboxBridge | null): void {
    this.remoteMailboxBridge = bridge;
  }

  private localMachineLabel(): string {
    return process.platform === 'darwin' ? 'This Mac' : (os.hostname() || 'This machine');
  }

  private connectedRemotes(exclude?: string): ConnectionStatus[] {
    if (this.remote !== null) return [];
    return this.remotes.list().filter(conn => conn.state === 'connected' && conn.id !== exclude);
  }

  private async remoteMailboxRequest<T>(
    connectionId: string,
    request: { method: 'GET' | 'POST'; path: string; body?: string },
    timeoutMs: number,
  ): Promise<T> {
    let timer: NodeJS.Timeout | null = null;
    const timed = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PolyError('unavailable', 'Remote machine did not answer in time.')), timeoutMs);
      timer.unref();
    });
    let reply: RelayReply;
    try {
      reply = await Promise.race([this.remotes.request(connectionId, request), timed]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    const raw = typeof reply.body === 'string' ? reply.body : Buffer.isBuffer(reply.body) ? reply.body.toString('utf8') : '';
    let parsed: unknown = null;
    try { parsed = raw ? JSON.parse(raw) : null; } catch { /* handled below */ }
    if (reply.status >= 300) {
      const err = (parsed && typeof parsed === 'object' ? parsed : {}) as { error?: unknown; code?: unknown };
      const message = typeof err.error === 'string' ? err.error : `Remote machine answered ${reply.status}.`;
      if (typeof err.code === 'string') throw new PolyError(err.code as ErrorCode, message);
      throw new Error(message);
    }
    return parsed as T;
  }

  private async fetchRemoteMailboxChats(conn: ConnectionStatus): Promise<MailboxChat[]> {
    try {
      const listed = await this.remoteMailboxRequest<MailboxChat[]>(
        conn.id,
        { method: 'GET', path: '/api/mailbox/chats' },
        REMOTE_MAILBOX_LIST_MS,
      );
      if (!Array.isArray(listed)) return [];
      const seen = new Set<string>();
      const tagged = listed.map(chat => {
        seen.add(chat.id);
        this.remoteChatOwners.set(chat.id, conn.id);
        return { ...chat, machine: conn.name };
      });
      for (const [chatId, owner] of this.remoteChatOwners) {
        if (owner === conn.id && !seen.has(chatId)) this.remoteChatOwners.delete(chatId);
      }
      return tagged;
    } catch {
      return [];
    }
  }

  private async findRemoteForChat(chatId: string, exclude?: string): Promise<ConnectionStatus | null> {
    if (this.remote !== null) return null;
    const hinted = this.remotes.machineOf({ chat: chatId }) ?? this.remoteChatOwners.get(chatId) ?? null;
    if (hinted && hinted !== exclude) {
      const conn = this.remotes.list().find(item => item.id === hinted);
      if (conn) {
        if (conn.state !== 'connected') throw new PolyError('unavailable', `${conn.name} is not connected.`);
        return conn;
      }
      this.remoteChatOwners.delete(chatId);
    }
    const others = this.connectedRemotes(exclude);
    if (!others.length) return null;
    await Promise.all(others.map(conn => this.fetchRemoteMailboxChats(conn)));
    const found = this.remoteChatOwners.get(chatId);
    if (!found || found === exclude) return null;
    return others.find(conn => conn.id === found) ?? null;
  }

  /** Local-only reachable chats, without querying remotes (`GET /api/mailbox/chats`). */
  localMailboxChats(): MailboxChat[] {
    return [...this.entries.values()]
      .filter(entry => this.reachable(entry))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(entry => {
        let project: string | null = null;
        try { project = this.projectService.project(this.projectOf(entry)).name || null; } catch { project = null; }
        return {
          id: entry.id, title: this.title(entry) || 'New chat', agent: this.agentOf(entry), project,
          working: Boolean(entry.run), sideOf: entry.meta.sideParent ?? null,
        };
      });
  }

  /** The chats another chat can reach across this machine and connected remote machines, most recently active first. */
  private async mailboxChats(): Promise<MailboxChat[]> {
    const local = this.localMailboxChats();
    if (this.remote === null) {
      const remotes = this.connectedRemotes();
      if (!remotes.length) return local;
      const remoteLists = await Promise.all(remotes.map(conn => this.fetchRemoteMailboxChats(conn)));
      return [...local, ...remoteLists.flat()];
    }
    if (!this.remoteMailboxBridge) return local;
    try {
      const peers = await this.remoteMailboxBridge.call<MailboxChat[]>({ op: 'list' });
      return [...local, ...(Array.isArray(peers) ? peers : [])];
    } catch {
      return local;
    }
  }

  /** Local-only chat messages (`GET /api/mailbox/messages`). */
  localMailboxMessages(chatId: string): { title: string; messages: MailboxMessage[] } {
    const entry = this.reachableEntry(chatId);
    const records = this.load(entry);
    const messages = drawnOrder(shown(records, withdrawnOf(records))).flatMap((record): MailboxMessage[] => (
      record.type === 'message' && (record.role === 'user' || record.role === 'assistant') && !record.displayOnly
        ? [{ role: record.role, from: record.from?.name ?? null, agent: record.agent ? this.name(record.agent) : null, text: record.from?.text ?? record.text }]
        : []));
    return { title: this.title(entry) || 'New chat', messages };
  }

  /** A chat's messages as its page shows them, locally or on a connected remote machine, without withdrawn turns (`shown`). */
  private async mailboxMessages(chatId: string): Promise<{ title: string; messages: MailboxMessage[] }> {
    if (typeof chatId === 'string' && this.entries.has(chatId)) return this.localMailboxMessages(chatId);
    if (this.remote === null) {
      const conn = await this.findRemoteForChat(chatId);
      if (!conn) throw new PolyError('not-found', `There is no chat ${chatId}. list_chats names them.`);
      return this.remoteMailboxRequest<{ title: string; messages: MailboxMessage[] }>(
        conn.id,
        { method: 'GET', path: `/api/mailbox/messages?chat=${encodeURIComponent(chatId)}` },
        REMOTE_MAILBOX_OP_MS,
      );
    }
    if (!this.remoteMailboxBridge) throw new PolyError('not-found', `There is no chat ${chatId}. list_chats names them.`);
    return this.remoteMailboxBridge.call<{ title: string; messages: MailboxMessage[] }>({ op: 'read', target: chatId });
  }

  private async mailboxTitle(chatId: string): Promise<string> {
    const entry = this.entries.get(chatId);
    if (entry) return this.title(entry);
    try {
      if (this.remote === null) {
        const conn = await this.findRemoteForChat(chatId);
        if (!conn) return '';
        const listed = await this.fetchRemoteMailboxChats(conn);
        return listed.find(chat => chat.id === chatId)?.title ?? '';
      }
      if (!this.remoteMailboxBridge) return '';
      const title = await this.remoteMailboxBridge.call<string>({ op: 'title', target: chatId });
      return typeof title === 'string' ? title : '';
    } catch {
      return '';
    }
  }

  /**
   * What a chat's agent may do by itself, for chat-to-chat messages, by the mode the chat's choice gives its agent
   * (`permission-modes.ts`): 0 reads only (Claude's and Antigravity's Plan, Codex's Read Only); 1 asks; 2 acts by itself
   * within limits (Accept edits, Auto, Approve for me); 3 acts without asking (Bypass permissions, Full Access). On the
   * CLI's own settings (`cli`), the CLI's starting mode as Settings and the composer read it (`final-machines/permissions.ts`);
   * Claude Code's with none set is its own `default`, which asks. Another ACP agent's, where its own mode table has the
   * choice (`AgentInfo.modes`) or Full access is its launch setting or a mode of its own (`fullLaunch`, `fullModes`). Null
   * where it is not known: an ACP agent with no mode for the choice, which then runs as its own settings say, a person's
   * own Codex profile, a custom or unset Codex or Antigravity setting, or one that could not be read. `key`: two chats with
   * the same key have the same access.
   */
  private async mailboxAccess(entry: ChatEntry): Promise<{ level: number | null; key: string }> {
    const selection = this.resolve(entry, {});
    const barred = ownPlanPicked(selection.agent, selection.options);
    // Include this engine's machine scope so two unknown-access chats on different machines never share `from.key === to.key`.
    const machineScope = this.remote !== null ? `remote:${this.remote}` : 'local';
    const key = JSON.stringify([machineScope, selection.agent, selection.access, selection.plan === true, selection.approval,
      selection.approval === 'cli' ? this.projectOf(entry) : null, barred]);
    // On the ladder the CLI's own settings are read on below: Claude's and Antigravity's Manual 1 and Accept edits 2; Codex's
    // Read Only 0 and Ask for approval 1; a Codex profile of the person's not known (Manual 1 for other agents).
    const chosenLevel: Record<string, number> = selection.agent === 'codex' ? { manual: 0, edits: 1, auto: 2, full: 3 } : { manual: 1, edits: 2, auto: 2, full: 3 };
    if (!isNative(selection.agent) && selection.agent !== 'antigravity') {
      const info = this.settingsService.agents().find(item => item.id === selection.agent);
      const mapped = info ? modeFor(info.modes, { mode: selection.access, approvalPolicy: selection.approval, plan: selection.plan === true }) : null;
      if (selection.access === 'read' || selection.plan) return { level: mapped ? 0 : null, key };
      // Its own plan or read-only mode, which Full access never lifts (`ownPlanPicked`): reading only.
      if (selection.approval === 'full' && barred) return { level: 0, key };
      if (selection.approval === 'full' && (info?.fullLaunch || mapped)) return { level: 3, key };
      const levelKey = profileOf(selection.approval) ? 'manual' : selection.approval;
      return { level: mapped ? chosenLevel[levelKey] ?? null : null, key };
    }
    // Codex's Plan is a collaboration mode, its permission profile in force under it (`permission-modes.ts`).
    if (selection.access === 'read' || (selection.plan && selection.agent !== 'codex')) return { level: 0, key };
    if (selection.approval !== 'cli') return { level: chosenLevel[selection.approval] ?? null, key };
    const ladder: Record<string, number> = { ask: 1, auto: 2, full: 3 };
    let mode: string | null;
    try {
      const read = await this.settingsService.integrations({ kind: 'permissions', agent: selection.agent, action: 'list' } as IntegrationInput, this.projectOf(entry)) as { mode?: string | null };
      mode = read?.mode ?? null;
    } catch {
      return { level: null, key };
    }
    const levels: Record<string, number> = selection.agent === 'claude'
      ? { default: 1, dontAsk: 1, acceptEdits: 2, auto: 2, plan: 0, bypassPermissions: 3 }
      : { 'read-only': 0, ...ladder };
    const level = selection.agent === 'claude' ? levels[mode ?? 'default'] : mode === null ? undefined : levels[mode];
    return { level: level ?? null, key };
  }

  /**
   * Where a side chat's first turn forks its chat's session when another chat's message starts it while its chat's turn
   * runs: at its chat's last finished turn in that session, the session as it is now and only its own turns (its end's
   * `anchor`, which Claude resumes at, `resumeSessionAt`, and Codex forks up to, `lastTurnId`; `claude.ts`, `codex.ts`
   * `sideFork`, which take `keep` alone). The turn under way holds its chat's half-done request to message the side chat:
   * forked with it, the side chat can mistake itself for its parent chat even with a first line naming
   * it. A turn of an earlier session is no point in this one (Claude returns "No message found with message.uuid").
   * Null where its chat is idle, the fork as before; where its chat runs and that session has no finished
   * turn, or the side chat would fork another session, no fork at all: a session of its own, given its chat's
   * conversation to before the running turn in its note (`begin`, `sideCut`).
   */
  private forkBeforeRun(side: ChatEntry, agent: Agent, session: string | null): { keep: string; drop: string } | null {
    const id = side.meta.sideParent ?? side.meta.promotedFrom;
    const parent = id && !ofSession(side) ? this.entries.get(id) : undefined;
    if (!parent?.run || !session) return null;
    const d = derive(this.facts(parent));
    if (stateOf(d, agent).session !== session) return null;
    // Back from the newest turn of the agent to the one that began the session now held (`session: 'new'`).
    for (let at = d.turns.length - 1; at >= 0; at -= 1) {
      const info = d.turns[at];
      if (info.rec.agent !== agent) continue;
      if (info.rec.turn !== parent.run.id && info.end?.anchor) return { keep: info.end.anchor, drop: '' };
      if (info.rec.session === 'new') break;
    }
    return null;
  }

  /**
   * Where a side chat's note takes its chat's conversation to, when another chat's message starts its first turn while
   * its chat's turn runs and the side chat's agent is given a note, not a fork: the record before that running turn, so
   * the note holds none of its chat's half-done request (`forkBeforeRun`'s reason). Undefined otherwise.
   */
  private sideCut(side: ChatEntry): number | undefined {
    const parent = this.sideParent(side);
    if (!parent?.run || this.branchService.sideForked(side)) return undefined;
    const running = this.facts(parent).findLast(record => record.type === 'turn' && record.turn === parent.run?.id);
    return running ? running.seq - 1 : undefined;
  }

  /**
   * Whether a request speaks for the chat it names: the token one of that chat's live processes was given at its start
   * (`spawn`, compared in constant time; any process of this user can write the mailbox, so its chat id proves nothing);
   * that process's CLI with the server switched on now, read from its own settings as at its start (`chatsOn`), so that
   * switching it off ends its use at once; and a chat other chats can reach, by the rule for targets (`reachable`).
   */
  private mailboxSpeaker(chatId: string, token: string): 'ok' | 'unknown' | { off: string } | 'unreachable' {
    const entry = typeof chatId === 'string' ? this.entries.get(chatId) : undefined;
    const given = Buffer.from(String(token));
    const proc = entry ? [...this.procs].find(each => each.chat === chatId && each.token !== undefined
      && Buffer.byteLength(each.token) === given.length && timingSafeEqual(Buffer.from(each.token), given)) : undefined;
    if (!entry || !proc) return 'unknown';
    if (!chatsOn(proc.agent, this.cwd(entry))) return { off: this.name(proc.agent) };
    return this.reachable(entry) ? 'ok' : 'unreachable';
  }

  /** A queued message of another chat's place in its chain, taken as its turn begins (`mailboxDeliver`); none after a restart. */
  private mailboxHop(requestId: string | null): number {
    const id = requestId?.startsWith('follow-up:') ? requestId.slice('follow-up:'.length) : null;
    const kept = id ? this.mailboxHops.get(id) : undefined;
    if (id) this.mailboxHops.delete(id);
    return kept?.hop ?? 0;
  }

  /**
   * Queues an incoming chat-to-chat message on a local reachable target (for both same-machine and cross-machine sends),
   * enforcing queue bounds (`MAILBOX_WAITING`, `MAILBOX_BYTES`), chain limit (`CHAIN_LIMIT`), access escalation gating
   * (`FollowUp.held`), and hop tracking (`mailboxHops`). Returns `{ answer, targetTitle }` so the sending machine can
   * append its `To …` notice.
   */
  async mailboxDeliverIncoming(sender: MailboxSenderMeta, targetId: string, text: string, hop: number): Promise<MailboxDeliverResult> {
    if (
      !sender || typeof sender !== 'object'
      || typeof sender.id !== 'string' || !sender.id.trim()
      || typeof sender.title !== 'string'
      || typeof sender.agent !== 'string' || !sender.agent.trim()
      || typeof targetId !== 'string' || !targetId.trim()
    ) {
      throw new PolyError('invalid', 'Malformed mailbox delivery request.');
    }
    if (typeof text !== 'string' || !text.trim()) throw new PolyError('invalid', 'Write the message.');
    if (typeof hop !== 'number' || !Number.isInteger(hop) || hop < 1) {
      throw new PolyError('invalid', 'Malformed mailbox delivery request.');
    }
    if (sender.id === targetId) throw new Error('That is this chat.');
    if (text.length > MAILBOX_TEXT_LIMIT) {
      throw new Error(`The message is over the ${MAILBOX_TEXT_LIMIT.toLocaleString('en-US')} characters a message may hold. Put the bulk in a file the other chat can read, and send its path.`);
    }
    if (hop > CHAIN_LIMIT) {
      throw new Error(`Not sent: this would be message ${hop} in a chain of chats messaging each other with no person writing in between, past the ${CHAIN_LIMIT} a chain may hold. Tell the person the chain reached its limit and what is left, and stop.`);
    }
    // Fail fast on nonexistent or unreachable targets before computing target access.
    const initialTarget = this.reachableEntry(targetId);
    const rawFrom = sender.access;
    const validFromLevel = rawFrom && (rawFrom.level === null
      || (typeof rawFrom.level === 'number' && Number.isInteger(rawFrom.level) && rawFrom.level >= 0 && rawFrom.level <= 3));
    const from = validFromLevel && typeof rawFrom.key === 'string'
      ? { level: rawFrom.level, key: rawFrom.key }
      : { level: null, key: '' };
    const to = await this.mailboxAccess(initialTarget);
    // Re-verify target reachability and queue bounds synchronously after the async access lookup so concurrent
    // cross-machine deliveries cannot bypass `MAILBOX_WAITING` or enqueue into an archived/deleted chat.
    const target = this.reachableEntry(targetId);
    const title = this.title(target) || 'New chat';
    const waiting = target.meta.followUps.filter(each => each.from).length;
    if (waiting >= MAILBOX_WAITING) {
      throw new Error(`Not sent: "${title}" has ${waiting} messages from other chats waiting, so its queue is full. Tell the person.`);
    }
    const held = from.key !== to.key && (from.level === null || to.level === null || from.level < to.level);
    // Claude Code's class of the sender (`SDKMessageOrigin.fromMode`): 'bypass' runs tools without asking, Full access.
    const mode = from.level === null ? undefined : from.level >= 3 ? 'bypass' as const : 'prompting' as const;
    const senderTitle = sender.title || 'New chat';
    const fromWhere = sender.machine ? `${sender.agent} on ${sender.machine}` : sender.agent;
    const words = `[Message to this chat "${title}" (id ${targetId}) from the chat "${senderTitle}" (${fromWhere}), id ${sender.id}]\n\n${text}`;
    const sent = { name: `${senderTitle} (${fromWhere})`, text, chat: sender.id, ...(mode ? { mode } : {}) };
    // What each message from another chat adds to the queue as the log keeps it: its record and the comma after it.
    const stored = (each: FollowUp) => Buffer.byteLength(JSON.stringify(storedFollowUp(each))) + 1;
    const own = stored({ id: randomUUID(), text: words, from: sent, ...(held ? { held: true as const } : {}), state: 'queued' });
    // One message that alone passes what a chat may hold (wide characters, or control characters JSON escapes, under the
    // character cap) is said to be too large itself, whatever waits.
    if (own > MAILBOX_BYTES) {
      throw new Error(`Not sent: this message is too large to send whole: as stored it takes ${own.toLocaleString('en-US')} bytes, more than the ${MAILBOX_BYTES.toLocaleString('en-US')} a chat may hold. Put the bulk of it in a file and send that file's path.`);
    }
    const bytes = target.meta.followUps.reduce((sum, each) => sum + (each.from ? stored(each) : 0), 0) + own;
    if (bytes > MAILBOX_BYTES) {
      throw new Error(`Not sent: with this one, the messages from other chats waiting in "${title}" would pass the ${MAILBOX_BYTES.toLocaleString('en-US')} bytes they may hold, so its queue is full. Tell the person.`);
    }
    for (const [id, kept] of this.mailboxHops) if (kept.chat === targetId && !target.meta.followUps.some(each => each.id === id)) this.mailboxHops.delete(id);
    const item = await this.followUpService.addFollowUp(targetId, { text: words }, sent, {
      held, later: true, made: id => { this.mailboxHops.set(id, { chat: targetId, hop }); },
    });
    const now = this.entries.get(targetId);
    const queued = now?.meta.followUps.find(each => each.id === item.id);
    let answer: string;
    if (!now || !queued) answer = `Sent to "${title}": its agent has it now.`;
    else if (item.held) answer = `Queued in "${title}" for its person to send: that chat has more access than this one, or its access is not known.`;
    else if (queued.state === 'failed') answer = `Queued in "${title}", but it could not start there: ${queued.error ?? 'no reason given'}. Its person can send it again.`;
    else if (now.run) answer = `Queued in "${title}": its agent is working, and gets it when its turn ends.`;
    else if (now.meta.followUpsPaused) answer = `Queued in "${title}": its queue is paused, so it waits for its person.`;
    else {
      answer = now.meta.followUps.find(each => !each.held)?.id === item.id
        ? `Sent to "${title}": its agent gets it now.`
        : `Queued in "${title}": its agent gets it after the messages queued before it.`;
    }
    return { answer, targetTitle: title };
  }

  /** Handles a reverse mailbox RPC sent by a connected `--remote` engine over its existing SSH stdio pipe. */
  private async handleRemoteMailbox(connectionId: string, request: RemoteMailboxRequest): Promise<unknown> {
    const source = this.remotes.list().find(conn => conn.id === connectionId);
    const sourceName = source?.name ?? connectionId;
    if (request.op === 'list') {
      const localLabel = this.localMachineLabel();
      const local = this.localMailboxChats().map(chat => ({ ...chat, machine: localLabel }));
      const others = this.connectedRemotes(connectionId);
      if (!others.length) return local;
      const peerLists = await Promise.all(others.map(conn => this.fetchRemoteMailboxChats(conn)));
      return [...local, ...peerLists.flat()];
    }
    if (request.op === 'read') {
      if (this.entries.has(request.target)) return this.localMailboxMessages(request.target);
      const conn = await this.findRemoteForChat(request.target, connectionId);
      if (!conn) throw new PolyError('not-found', `There is no chat ${request.target}. list_chats names them.`);
      return this.remoteMailboxRequest<{ title: string; messages: MailboxMessage[] }>(
        conn.id,
        { method: 'GET', path: `/api/mailbox/messages?chat=${encodeURIComponent(request.target)}` },
        REMOTE_MAILBOX_OP_MS,
      );
    }
    if (request.op === 'title') {
      const entry = this.entries.get(request.target);
      if (entry) return this.title(entry);
      const conn = await this.findRemoteForChat(request.target, connectionId);
      if (!conn) return '';
      const listed = await this.fetchRemoteMailboxChats(conn);
      return listed.find(chat => chat.id === request.target)?.title ?? '';
    }
    if (request.op === 'send') {
      const rawSender = request.sender;
      const rawAccess = rawSender?.access;
      const validLevel = rawAccess && (rawAccess.level === null
        || (typeof rawAccess.level === 'number' && Number.isInteger(rawAccess.level) && rawAccess.level >= 0 && rawAccess.level <= 3));
      if (
        !rawSender || typeof rawSender !== 'object'
        || typeof rawSender.id !== 'string' || !rawSender.id.trim()
        || typeof rawSender.title !== 'string'
        || typeof rawSender.agent !== 'string' || !rawSender.agent.trim()
        || !rawAccess || typeof rawAccess !== 'object' || !validLevel || typeof rawAccess.key !== 'string'
        || typeof request.target !== 'string' || !request.target.trim()
        || typeof request.text !== 'string' || !request.text.trim()
        || typeof request.hop !== 'number' || !Number.isInteger(request.hop) || request.hop < 1 || request.hop > CHAIN_LIMIT
      ) {
        throw new PolyError('invalid', 'Malformed mailbox request.');
      }
      const level = rawAccess.level;
      const rawKey = rawAccess.key;
      // Authoritatively scope machine name & access key by `connectionId` so cross-machine unknown-access chats never match.
      const sender: MailboxSenderMeta = {
        id: rawSender.id,
        title: rawSender.title || 'New chat',
        agent: rawSender.agent,
        machine: sourceName,
        access: { level, key: JSON.stringify([`remote:${connectionId}`, rawKey]) },
      };
      if (this.entries.has(request.target)) {
        const delivered = await this.mailboxDeliverIncoming(sender, request.target, request.text, request.hop);
        return { ...delivered, targetMachine: this.localMachineLabel() };
      }
      const conn = await this.findRemoteForChat(request.target, connectionId);
      if (!conn) throw new PolyError('not-found', `There is no chat ${request.target}. list_chats names them.`);
      const delivered = await this.remoteMailboxRequest<MailboxDeliverResult>(
        conn.id,
        {
          method: 'POST',
          path: '/api/mailbox/deliver',
          body: JSON.stringify({ sender, target: request.target, text: request.text, hop: request.hop }),
        },
        REMOTE_MAILBOX_OP_MS,
      );
      return { ...delivered, targetMachine: conn.name };
    }
    throw new Error('Malformed mailbox request.');
  }

  /**
   * Another chat's message, queued in the target as the person's own are (`addFollowUp`), locally or across Poly's
   * existing SSH stdio link: it starts the target's turn where the target is idle and its queue goes on, else waits for
   * the running turn's end or the user's Resume, and never steers a running turn. From a chat with less access than the
   * target, or where either's is not known, it is held for the user's Send (`FollowUp.held`). The sender's page gets
   * a line of its own, "To <target>: <words>" (or "To <target> (<machine>): <words>" across machines).
   */
  private async mailboxDeliver(senderId: string, targetId: string, text: string, hop: number): Promise<string> {
    const sender = this.entry(senderId);
    const senderTitle = this.title(sender) || 'New chat';
    const senderAgent = this.agentOf(sender);
    const access = await this.mailboxAccess(sender);

    let delivered: MailboxDeliverResult;
    if (this.entries.has(targetId)) {
      delivered = await this.mailboxDeliverIncoming(
        { id: senderId, title: senderTitle, agent: senderAgent, access },
        targetId,
        text,
        hop,
      );
    } else if (this.remote === null) {
      const conn = await this.findRemoteForChat(targetId);
      if (!conn) throw new PolyError('not-found', `There is no chat ${targetId}. list_chats names them.`);
      const result = await this.remoteMailboxRequest<MailboxDeliverResult>(
        conn.id,
        {
          method: 'POST',
          path: '/api/mailbox/deliver',
          body: JSON.stringify({
            sender: { id: senderId, title: senderTitle, agent: senderAgent, machine: this.localMachineLabel(), access },
            target: targetId,
            text,
            hop,
          }),
        },
        REMOTE_MAILBOX_OP_MS,
      );
      delivered = { ...result, targetMachine: conn.name };
    } else {
      if (!this.remoteMailboxBridge) throw new PolyError('not-found', `There is no chat ${targetId}. list_chats names them.`);
      delivered = await this.remoteMailboxBridge.call<MailboxDeliverResult>({
        op: 'send',
        sender: { id: senderId, title: senderTitle, agent: senderAgent, access },
        target: targetId,
        text,
        hop,
      });
    }

    if (this.holds(sender)) {
      const label = delivered.targetMachine ? `${delivered.targetTitle} (${delivered.targetMachine})` : delivered.targetTitle;
      this.append(sender, {
        type: 'message', id: randomUUID(), turn: sender.run?.id ?? null, role: 'notice', agent: null,
        text: `To ${label}: ${text}`, to: { chat: targetId, name: label, text },
      });
    }
    return delivered.answer;
  }

  private waitingKind(entry: ChatEntry): MailboxWaitKind | null {
    const requests = this.requests(entry);
    if (requests.some(request => request.kind !== 'question')) return 'approval';
    if (requests.length) return 'question';
    if (entry.setup?.held?.failed === true) return 'setup';
    return null;
  }

  private syncChildWaiting(entry: ChatEntry): void {
    if (this.closed || !this.holds(entry)) return;
    void this.mailbox.onWaitingChanged(entry.id, this.waitingKind(entry), entry.run?.id ?? entry.lastTurn ?? null);
  }

  private notifySpawnedTurnEnd(entry: ChatEntry, run: Run, outcome: ReturnType<Turn['end']> | null, reply: string | null): void {
    let status: MailboxTurnOutcome | null = null;
    if (outcome?.status === 'completed') status = 'completed';
    else if (outcome?.status === 'failed') status = outcome.error?.category === 'limit' ? 'limit' : 'failed';
    else if (outcome?.status === 'interrupted' && (!run.turn.stopped || outcome.error?.category === 'restart')) status = 'cut';
    if (!status) {
      this.syncChildWaiting(entry);
      return;
    }
    void this.mailbox.onTurnFinished(entry.id, run.id, status, reply, outcome?.error?.message ?? null);
  }

  private mailboxActive(chatId: string): boolean {
    const entry = this.entries.get(chatId);
    if (!entry || entry.meta.archived) return false;
    if (entry.run) return true;
    if (entry.meta.followUps.some(each => each.state === 'queued')) return true;
    return this.waitingKind(entry) !== null;
  }

  /**
   * Starts a new worker chat requested by `start_chat`, nested under the calling chat's main chat in the same project.
   * Always starts with the CLI's normal default permissions (`access: 'edit'`, `approval: 'cli'`, never inheriting Full
   * Access or bypass permissions), validates any requested `agent` against installed agents and any `folder` against
   * the project's folders or working trees (matching `move_chat`), and delivers the initial task via `mailboxDeliver`.
   */
  private async mailboxStart(
    senderId: string,
    input: MailboxStartInput,
    hop: number,
    onCreated?: (childId: string) => void,
  ): Promise<MailboxStartResult> {
    const caller = this.reachableEntry(senderId);
    const available = this.settingsService.agents();
    const installedIds = available.filter(info => info.installed).map(info => info.id);
    const callerAgent = caller.run?.agent ?? caller.agent ?? this.resolve(caller, {}).agent;
    const agentId = (input.agent ?? callerAgent) as Agent;
    const info = available.find(item => item.id === agentId);
    if (!info) {
      throw new Error(`Unknown agent "${agentId}". Installed agents: ${installedIds.join(', ') || 'none'}.`);
    }
    if (!info.installed) {
      throw new Error(`Agent "${info.name}" (${info.id}) is not installed on this machine. Installed agents: ${installedIds.join(', ') || 'none'}.`);
    }
    const project = this.projectService.project(this.projectOf(caller));
    const callerCwd = this.cwd(caller);
    let targetFolder = callerCwd;
    let customFolder = false;
    if (input.folder !== undefined) {
      const raw = input.folder.trim();
      const expanded = raw === '~' ? os.homedir() : raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
      if (!path.isAbsolute(expanded)) throw invalid('Give the folder as an absolute path.');
      let real: string;
      try { real = fs.realpathSync(expanded); } catch { throw new PolyError('unavailable', `There is no folder at ${raw}.`); }
      if (!isDirectory(real)) throw new PolyError('unavailable', `${raw} is not a folder.`);
      if (refusedPaths([expanded, real]).length) throw invalid(`${raw} is in a CLI’s own session store, which Poly leaves to its CLI.`);
      if (this.projectService.holderFor(real) !== project && !foldersOf(project).includes(real) && !(project.standalone && real === callerCwd)) {
        throw invalid("That folder is not one of this project's folders or working trees.");
      }
      targetFolder = real;
      customFolder = real !== callerCwd;
    }
    const selection = settled(this.pick(derive([]), { agent: info.id, access: 'edit', approval: 'cli' }));
    checkSelection(selection, agent => this.known(agent));

    const uiParent = caller.meta.sideParent && !ofSession(caller) && this.entries.has(caller.meta.sideParent)
      ? this.entries.get(caller.meta.sideParent)!
      : caller;
    const sides = this.sidesEntries(uiParent.id);
    const sideNumber = Math.max(sides.length, ...sides.map(side => side.meta.sideNumber ?? 0)) + 1;
    const callerProjectId = caller.meta.projectId !== undefined
      ? caller.meta.projectId
      : project.standalone ? null : this.projectService.idOf(project);
    const inheritWorktree = !customFolder && caller.worktree && callerCwd === caller.worktree.path
      ? { ...caller.worktree, owner: caller.worktree.owner ?? caller.id }
      : null;
    const child = this.newChat(inheritWorktree ? caller.project : targetFolder, inheritWorktree);
    try {
      const callerTitle = this.title(caller) || 'New chat';
      const callerAgentName = this.agentOf(caller);
      // Placed before `selection` so `sideOrigin` treats this worker as a fresh conversation rather than carrying the
      // parent chat's transcript as a switch brief (`sideOrigin`, `sideFirst`), while `displayOnly` keeps it out of
      // `read_chat` and future switch notes.
      this.append(child, {
        type: 'message', id: randomUUID(), turn: null, role: 'notice', agent: null, displayOnly: true,
        text: `Started by "${callerTitle}" (${callerAgentName}).`,
      });
      this.append(child, { type: 'selection', ...selection });
      const cleanTitle = input.title ? input.title.trim().slice(0, 200) : '';
      this.setMeta(child, {
        projectId: callerProjectId,
        sideParent: uiParent.id,
        sideNumber,
        ...(cleanTitle ? { title: { text: cleanTitle, by: 'agent' } } : {}),
        ...(customFolder || (!inheritWorktree && targetFolder !== this.ownFolder(caller)) ? { followed: null } : {}),
      });
      this.touched(uiParent);
      this.touched(child);
      this.index();
      onCreated?.(child.id);
      const delivered = await this.mailboxDeliver(senderId, child.id, input.text, hop);
      const childTitle = this.title(child) || 'New chat';
      const notifyNote = input.notify ? ' You will be notified when it finishes or waits on the user.' : '';
      return {
        chatId: child.id,
        reply: `Started chat ${child.id} ("${childTitle}", ${info.name})${customFolder ? ` in ${targetFolder}` : ''}. ${delivered}${notifyNote}`,
      };
    } catch (error) {
      await this.discardChat(child.id);
      throw error;
    }
  }

  /**
   * The user's last message edited and sent again: as a send, and in the same step as its turn begins, `rewind`
   * for the turn whose message it replaces (`begin`), which must be the chat's last turn and the user's own send, with none running.
   */
  async editLast(chatId: string, input: EditInput): Promise<SendAnswer> {
    if (!input || typeof input !== 'object') throw invalid('Send an object.');
    const { turn, ...message } = input;
    if (typeof turn !== 'string' || !turn) throw invalid('Name the turn whose message you edit.');
    this.mailbox.heard(chatId);
    await this.cuaStream.clearKilledForUserTurn();
    return this.deliver(chatId, message, { rewind: turn });
  }

  /**
   * Codex's own `review/start` (`inline` in this chat, or `detached` in a new chat of the chat's folder).
   */
  async review(chatId: string, input: ReviewInput): Promise<{ chat: string; turn: string }> {
    if (this.closed) throw new Error('Poly is shutting down.');
    if (!input || typeof input !== 'object') throw invalid('Send an object.');
    const { target, delivery, ...asked } = input;
    const review = this.reviewTarget(target);
    if (delivery !== 'inline' && delivery !== 'detached') throw invalid('A review is delivered in this chat (inline) or in a new chat (detached).');
    const entry = this.entry(chatId);
    const selection = this.resolve(entry, asked);
    if (selection.agent !== 'codex') throw invalid(`Code review is Codex's own: ${this.name(selection.agent)} has none. Choose Codex to review.`);
    if (delivery === 'inline') {
      if (entry.run) throw new PolyError('running', `${this.name(entry.run.agent)} is working.`);
      if (this.worktreeService.reviewRestoring(entry)) throw new PolyError('unavailable', CLEANUP);
    }
    const into = delivery === 'inline' ? entry : await this.worktreeService.createDetachedReviewChat(entry);
    const turn = this.begin(into, selection, { cause: 'review', text: null, requestId: null, review }, null);
    return { chat: into.id, turn };
  }

  async folderTrust(chatId: string): Promise<FolderTrust> {
    return this.readerPool.read('trust', this.cwd(this.entry(chatId)));
  }

  async trustFolder(chatId: string): Promise<FolderTrust> {
    return this.readerPool.read('trustFolder', this.cwd(this.entry(chatId)));
  }

  async codexMemories(chatId: string): Promise<CodexMemories> {
    return this.readerPool.read('memories', this.cwd(this.entry(chatId)));
  }

  /**
   * A choice of Codex's `/memories`, made as its screen makes it (Codex 0.173, `tui/src/app/config_persistence.rs`,
   * `update_memory_settings_with_app_server`, `reset_memories_with_app_server`; `experimental_features.rs`): its config
   * written by its own `config/batchWrite`, its memories reset by its `memory/reset` (`src/importer.ts`, `writeMemories`).
   * Where a save changes whether memories are generated, the chat's thread's memory mode follows (`thread/memoryMode/set`),
   * by the chat's live Codex where one holds the thread, as Codex's screen asks the app-server that holds it. Refused while
   * a turn runs, as Codex's screen refuses it. What its screen writes in its transcript, the chat shows, in its words.
   */
  async setCodexMemories(chatId: string, input: CodexMemoriesInput): Promise<CodexMemories> {
    const entry = this.entry(chatId);
    const action = input?.action;
    const save = action === 'save' && typeof input.use === 'boolean' && typeof input.generate === 'boolean';
    if (action !== 'enable' && action !== 'reset' && !save) throw invalid('Turn memories on, save their two settings, or reset them.');
    if (entry.run) throw new PolyError('running', "'/memories' is disabled while a task is in progress.");
    const cwd = this.cwd(entry);
    const given: CodexMemoriesInput = input.action === 'save' ? { action: 'save', use: input.use, generate: input.generate } : { action: input.action };
    let made: { before: CodexMemories; after: CodexMemories; overridden: string | null };
    try {
      made = await this.readerPool.read('memoriesWrite', cwd, given);
    } catch (error) {
      const words = (error as Error).message;
      throw new PolyError('unavailable', action === 'reset' ? `Failed to reset memories: ${words}`
        : action === 'enable' ? `Failed to save Memories setting: ${words}` : `Failed to save memory settings: ${words}`);
    }
    const { before, after, overridden } = made;
    if (action === 'reset') this.notice(entry, 'Reset local memories.');
    else if (action === 'enable') {
      this.notice(entry, overridden ? `Memories setting was saved but is overridden: ${overridden}`
        : 'Memories setting saved on the server for new threads. This thread is unchanged. Project or task settings may override it.');
    } else {
      if (overridden) this.notice(entry, `Memory setting changes were saved but not applied: ${overridden}`);
      const thread = stateOf(derive(this.facts(entry)), 'codex').session;
      if (before.generate !== after.generate && thread && !isTranscript(thread)) {
        const mode = after.generate ? 'enabled' : 'disabled';
        const live = [...this.procs].some(proc => proc.chat === entry.id && proc.agent === 'codex' && !proc.exiting && proc.child.connected);
        try {
          if (live) await this.control(entry.id, 'memory-mode', { value: mode }, 'codex');
          else await this.readerPool.read('memoryMode', thread, mode);
        } catch (error) {
          this.notice(entry, `Saved memory settings, but failed to update the current thread: ${(error as Error).message}`);
        }
      }
    }
    return after;
  }

  async plugins(chatId: string): Promise<Plugin[]> {
    return this.readerPool.read('plugins', this.cwd(this.entry(chatId)));
  }

  /**
   * A message's audio clip from legacy logs: read only to copy it with its message when a chat is
   * continued (`copyHistoryAttachments`), as the switch's note still names it by its path (`brief.ts`).
   */
  private audio(chatId: string, file: string): { type: string; data: Buffer } {
    const entry = this.entry(chatId);
    if (typeof file !== 'string' || !/^[0-9a-f-]{36}\.(wav|webm|ogg|m4a)$/.test(file)) throw new PolyError('not-found', 'There is no such recording in this chat.');
    const full = path.join(this.attachments(entry), file);
    if (!fs.existsSync(full)) throw new PolyError('not-found', 'There is no such recording in this chat.');
    const types: Record<string, string> = { wav: 'audio/wav', webm: 'audio/webm', ogg: 'audio/ogg', m4a: 'audio/mp4' };
    return { type: types[path.extname(file).slice(1)], data: fs.readFileSync(full) };
  }
}

/** With `remote`, the engine runs on another machine for that connection, and connects to none itself. */
export const openEngine: OpenEngine = ({ dataDir, remote, holder }) => new PolyEngine(dataDir, remote ?? null, holder);

/** The chat's current run of turns ended at a usage limit: back to the last turn that completed, the last first. */
function limitRun(turns: TurnInfo[]): TurnInfo[] {
  const run: TurnInfo[] = [];
  for (let at = turns.length - 1; at >= 0 && turns[at].end?.status !== 'completed'; at--) {
    if (turns[at].end?.status === 'failed' && turns[at].end?.error?.category === 'limit') run.push(turns[at]);
  }
  return run;
}

/**
 * What Codex's screen says of a goal after `/goal` ("Objective:", "Time used:", "Tokens used:", "Token budget:", and its
 * "Commands:" line for the goal's state; "Goal cleared"; "No goal is currently set."; Codex 0.173's strings). How the
 * time and counts are written is Poly's.
 */
function goalWords(input: ComposeGoalInput, result: { goal?: ComposeGoal | null; cleared?: boolean }): string {
  if (input.action === 'clear') return result.cleared === false ? 'This thread does not currently have a goal.' : 'Goal cleared';
  const goal = result.goal;
  if (!goal) return 'No goal is currently set.';
  const seconds = Math.max(0, Math.round(goal.timeUsedSeconds));
  const [hours, minutes] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60];
  const time = hours ? `${hours}h ${minutes}m` : minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
  const commands = goal.status === 'active' ? '/goal edit, /goal pause, /goal clear'
    : ['paused', 'blocked', 'usageLimited'].includes(goal.status) ? '/goal edit, /goal resume, /goal clear' : '/goal edit, /goal clear';
  return [
    `Objective: ${goal.objective}`, `Time used: ${time}`, `Tokens used: ${goal.tokensUsed.toLocaleString('en-US')}`,
    ...(goal.tokenBudget === null ? [] : [`Token budget: ${goal.tokenBudget.toLocaleString('en-US')}`]), `Commands: ${commands}`,
  ].join('\n');
}

/**
 * Legacy side chats were given "<parent's title> (side chat)" as if the user had named them
 * (`ChatBranchService` then wrote `by: 'owner'`). That placeholder is read as no name, so the side chat is named by its
 * own first message (`sideFirst`); a user's own rename is kept. The parent's title then is not known now (it may have
 * been renamed or titled by its CLI since), so the placeholder is recognized by its suffix.
 */
function sidePlaceholder(meta: Of<'meta'> | undefined): boolean {
  return Boolean(meta?.sideParent && !meta.sideParent.startsWith('session:') && meta.title?.by === 'owner' && meta.title.text.endsWith(' (side chat)'));
}

/**
 * The session a Claude process started with `config` opens, as `claude.ts` takes it at the start alone: the one resumed
 * (`resumed`), where in it (`resumeSessionAt`, from `rewind`), and whether it is forked (`forkSession`, a side chat's).
 */
function startsOn(config: Pick<WorkerConfig, 'sessionId' | 'rewind' | 'side'>): string {
  return JSON.stringify([config.sessionId ?? null, config.rewind?.keep ?? null, config.rewind?.drop ?? null, Boolean(config.side && config.sessionId)]);
}

/** What of a turn's start decides the session it opens and whether a live process takes it (`startFields`, `bareTakes`). */
type StartFields = Pick<EngineWorkerConfig, 'provider' | 'sessionId' | 'rewind' | 'side' | 'folders' | 'claudeChrome' | 'modelProvider'>;

/**
 * What the note a turn to `agent` would carry is built from (`noteText`, `brief`), but for Git and the turn's own words:
 * the records a note reads (those it carries, and each turn and its end, which its opening names), the turns withdrawn,
 * the person's notes and edit of the next note. Remote Control's process is started only with a note read from what still
 * stands (`remoteControl`).
 */
function noteBasis(all: LogRecord[], d: Derived, agent: Agent): string {
  const read = shown(all, d.withdrawn).filter(record => carriedRecord(record) || record.type === 'turn' || record.type === 'turn-end');
  return JSON.stringify([read.length, read.at(-1)?.seq ?? null, [...d.withdrawn].sort(), d.notes, d.pins.map(pin => pin.id), d.edits[agent] ?? null]);
}

/** Pins with whether a note carries each (`pinFits`), as the note reckons it. */
const fitted = (pins: BriefPin[]): BriefPin[] => {
  const fits = pinFits(pins);
  return pins.map((pin, index) => ({ ...pin, fits: fits[index] }));
};
/** The ids of the pins a generated note carries (`noteText`): none on a same-agent resume. */
const carriedPins = (pins: BriefPin[], why: string): string[] => {
  if (why === 'same-agent') return [];
  const fits = pinFits(pins);
  return pins.filter((_, index) => fits[index]).map(pin => pin.id);
};
/** A note preview's pins, only where the chat has any: a preview without pins is as before Trace View. */
const previewPins = (d: Derived): Pick<BriefPreview, 'pins'> => (d.pins.length ? { pins: fitted(d.pins) } : {});

/** The last of a side chat's parent's records its agent is given, by its number in the parent's log (`sideBefore`). */
const lastEarlier = (records: LogRecord[]): number => Math.max(...records.map(record => (record as { earlier?: number }).earlier ?? -Infinity));

/**
 * The records of a side chat's parent that only the parent's own sessions and screen read, which its agent is not given
 * (`sideBefore`). Its pins and unpins are given: a side chat's note carries the parent's pins, as it does its notes.
 */
const PARENT_ONLY = new Set<LogRecord['type']>(['chat', 'meta', 'checkout', 'session', 'rewind', 'selection', 'restore', 'rewind-undo', 'note-edit']);

/** A side chat's own first message: the first user message after its first `selection` record (`open`). */
function sideFirst(file: string): string | undefined {
  let past = false;
  let text: string | undefined;
  scanLog(file, 'start', line => {
    const type = typeOf(line);
    if (!past) {
      past = type === 'selection';
      return true;
    }
    if (type !== 'message') return true;
    const record = parseLine(file, line);
    if (record.type !== 'message' || record.role !== 'user') return true;
    text = record.from?.text ?? record.text;
    return false;
  });
  return text;
}

/**
 * An image the user chose with + or dropped, by its absolute path, which the engine reads itself, refused
 * for a protected path or unreadable file, where its first bytes are not an image, or over `IMAGE_BYTES`. Also used to
 * read an image carried by its path to a remote chat (`readImageFile`); a local one is copied (`imageAt`).
 */
/** An image chosen by its absolute path: its real path and its type, read from its first bytes (refusing protected paths). */
async function imageAt(chosen: unknown): Promise<{ real: string; extension: string }> {
  if (typeof chosen !== 'string' || !path.isAbsolute(chosen)) throw invalid('Give the image by its absolute path.');
  let real: string;
  try { real = await fs.promises.realpath(chosen); } catch { throw invalid(`There is no file at ${chosen}.`); }
  if (refusedPaths([chosen, real]).length) throw invalid('Poly does not read that file: it is private or a key (F8).');
  const stat = await fs.promises.stat(real);
  if (!stat.isFile()) throw invalid(`${chosen} is not a file.`);
  const handle = await fs.promises.open(real, 'r');
  const head = Buffer.alloc(32);
  try { await handle.read(head, 0, head.length, 0); } finally { await handle.close(); }
  const extension = imageExtension(head.subarray(0, Math.min(head.length, stat.size)));
  if (!extension) throw invalid('That file is not a PNG, JPEG, GIF or WebP image.');
  return { real, extension };
}

async function readImage(chosen: unknown): Promise<{ name: string; bytes: Buffer; extension: string }> {
  if (typeof chosen !== 'string' || !path.isAbsolute(chosen)) throw invalid('Give the image by its absolute path.');
  let real: string;
  try { real = await fs.promises.realpath(chosen); } catch { throw invalid(`There is no file at ${chosen}.`); }
  if (refusedPaths([chosen, real]).length) throw invalid('Poly does not read that file: it is private or a key (F8).');
  const stat = await fs.promises.stat(real);
  if (!stat.isFile()) throw invalid(`${chosen} is not a file.`);
  // An image carried to another machine travels whole in one request (`IMAGE_BYTES`).
  if (stat.size > IMAGE_BYTES) throw invalid(TOO_LARGE);
  const bytes = await fs.promises.readFile(real);
  if (bytes.length > IMAGE_BYTES) throw invalid(TOO_LARGE);
  const extension = imageExtension(bytes);
  if (!extension) throw invalid('That file is not a PNG, JPEG, GIF or WebP image.');
  return { name: path.basename(chosen), bytes, extension };
}

/**
 * The one file under the Codex CLI's home that Poly reads: an image Codex generated, by the path its own item gives
 * (`savedPath`: app-server-protocol `v2/item.rs`, `ImageGenerationItem.saved_path`). Codex saves it as
 * `<CODEX_HOME>/generated_images/<session>/<call>.png` (codex-rs `ext/image-generation/src/artifact.rs`,
 * `image_generation_artifact_path`, under the root `app-server/src/extensions.rs` gives it, `config.codex_home`), and the
 * Codex app shows that file (its `savedPath` as the image's source). Read only where its real path lies inside that
 * folder's real path, a regular file, an image by its bytes, within `IMAGE_BYTES`; every other path stays refused (`readImage`).
 */
async function readGeneratedImage(saved: string): Promise<{ name: string; type: string; data: string }> {
  const refused = (): never => { throw invalid('Poly does not read that file: it is private or a key (F8).'); };
  if (typeof saved !== 'string' || !path.isAbsolute(saved)) refused();
  let folder: string, real: string;
  try {
    folder = await fs.promises.realpath(path.join(codexHome(), 'generated_images'));
    real = await fs.promises.realpath(saved);
  } catch { throw invalid('The generated image file is missing.'); }
  const inside = path.relative(folder, real);
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside) || refusedPaths([`/${inside}`]).length) refused();
  const stat = await fs.promises.stat(real);
  if (!stat.isFile()) refused();
  if (stat.size > IMAGE_BYTES) throw invalid(TOO_LARGE);
  const bytes = await fs.promises.readFile(real);
  const extension = imageExtension(bytes);
  if (bytes.length > IMAGE_BYTES) throw invalid(TOO_LARGE);
  if (!extension) throw invalid('The generated image is not a PNG, JPEG, GIF or WebP image.');
  return { name: path.basename(real), type: IMAGE_TYPES[extension], data: bytes.toString('base64') };
}

/**
 * An image the user chose with + or dropped, by its absolute path on this Mac, read as `saveImage` reads one, with
 * its refusals (protected paths, not a PNG, JPEG, GIF or WebP, over `IMAGE_BYTES`), as the bytes a pasted image is sent with, so that
 * `server/routes.ts` sends it to the machine of a chat there.
 */
export async function readImageFile(file: string): Promise<{ name: string; type: string; data: string }> {
  const { name, bytes, extension } = await readImage(file);
  return { name, type: IMAGE_TYPES[extension], data: bytes.toString('base64') };
}
