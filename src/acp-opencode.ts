// Live OpenCode / Kilo sub-agent & turn-state tracker for `src/acp.ts`
// (`subagent`, `task`, `delegate_task`, `background_task` + `opencode/session/child_update` / child-session updates),
// and of the commands OpenCode runs in the background.
import { readLogTailSync } from './acp-antigravity.ts';
import type { FileChange, StepKind, SubagentRecord } from './contract.ts';
import type { SessionRecord } from './session-records.ts';
import type { EventItem, TaskInfo, WorkerCallbacks } from './worker-types.ts';

/** OpenCode / Kilo tool names that launch sub-agent child sessions (built-in `subagent`, OpenCode 2.x, and `task`; plugin delegation tools). */
const OC_SUBAGENT_TOOLS = new Set(['subagent', 'task', 'delegate_task', 'background_task']);
/** OpenCode / Kilo companion tools that report or cancel a running background sub-agent. */
const OC_SUBAGENT_FOLLOWUP_TOOLS = new Set(['background_output', 'task_output', 'background_cancel']);
/** Minimum interval between `session/load` polls for a running OpenCode / Kilo child session without live child updates. */
const OC_CHILD_READ_THROTTLE_MS = 4_000;
/** How long a `subagent` ask waits on a child-session read before it falls back; the read itself keeps going and fills the cache. */
const OC_CHILD_READ_WAIT_MS = 10_000;
/** How often the commands running in the background are looked at: OpenCode tells a client of a command's start, never of its end. */
const OC_SHELL_POLL_MS = 1_000;

export function isOpenCodeSubagentAgent(agent: string): boolean {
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

export function sanitizeChildSessionId(raw: unknown, parentSessionId: string | null): string | null {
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
    const found = tryId(meta?.sessionID) ?? tryId(meta?.sessionId) ?? tryId(meta?.session_id) ?? tryId(meta?.jobId)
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
    const found = tryId(input.sessionID) ?? tryId(input.session_id) ?? tryId(input.sessionId) ?? tryId(input.task_id);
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
  // OpenCode 2.x runs every `subagent` in the background, and says so in the call's result.
  if (meta?.background === true || meta?.status === 'running') return true;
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

export interface TrackedOcSub {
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

export interface OcTrackerContext {
  enabled: boolean;
  provider: string;
  bin: string;
  launchArgs: string[];
  workspace: string;
  autonomousStaleMs: number;
  getSessionId: () => string | null;
  getInTurn: () => boolean;
  getAutonomous: () => boolean;
  getCanLoadOrResume: () => boolean;
  getSteers: () => boolean;
  subWaiting: (id: string) => boolean;
  scheduleAutonomousSettle: () => void;
  request: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  buildPrompt: (text: string, images: string[]) => Promise<Record<string, unknown>[]>;
  event: WorkerCallbacks['event'];
  tasks: WorkerCallbacks['tasks'];
  acpStepKind: (kind: unknown) => StepKind;
  acpTextFromContent: (content: unknown) => string | null;
  acpFilesFromUpdate: (update: Record<string, unknown>, cwd: string) => FileChange[];
  readAcpSession: (agent: string, bin: string, args: string[], sessionId: string, cwd: string) => Promise<{ records: SessionRecord[] }>;
}

export function createOcSubagentTracker(ctx: OcTrackerContext) {
  const taskCalls = new Map<string, string>();
  const backgroundCalls = new Set<string>();
  const followupCalls = new Map<string, string>();
  const pending = new Map<string, PendingOcSpawn>();
  const subs = new Map<string, TrackedOcSub>();
  const callToSub = new Map<string, string>();
  const aliases = new Map<string, string>();
  const childReads = new Map<string, Promise<SubagentRecord[]>>();
  const childReadMisses = new Map<string, number>();
  const attached = new Set<string>();
  // The commands OpenCode runs in the background, by its id for each, from the result of the call that started one
  // (`metadata.status`, `running`) until its process is gone.
  const shells = new Map<string, { task: TaskInfo; pid: number; log: string | null }>();
  let shellPoll: NodeJS.Timeout | null = null;
  // The open sub-agents and commands whose end OpenCode will not tell of (`lose`), by id.
  const unheard = new Set<string>();
  let lastTasksJson = '[]';
  let userChunkBuf = '';

  const resolveSubId = (id: string): string => aliases.get(id) ?? callToSub.get(id) ?? id;

  // When the last sub-agent the turn waits for is taken as gone unreported; 0 with none.
  const staleAt = (): number => {
    if (!ctx.enabled) return 0;
    const heard = [
      ...[...pending.values()].filter(item => !item.background).map(item => item.updatedAt),
      ...[...subs.values()].filter(sub => !sub.background && !sub.reportedEnd).map(sub => sub.lastActivityAt),
    ];
    return heard.length ? Math.max(...heard) + ctx.autonomousStaleMs : 0;
  };

  const publishTasks = () => {
    if (!ctx.enabled) return;
    const activeList: TaskInfo[] = [
      ...[...subs.values()]
        .filter(sub => !sub.reportedEnd)
        .map((sub): TaskInfo => ({
          id: sub.id, kind: 'agent', title: sub.title,
          cwd: ctx.workspace, sub: null, state: ctx.subWaiting(sub.id) ? 'waiting' : 'running',
          stoppable: true, output: false,
          type: sub.typeName, task: sub.task, startedAt: sub.startedAt,
          tools: sub.tools, tokens: sub.tokens, latest: sub.latest, canMessage: ctx.provider === 'opencode' && ctx.getSteers(),
          ...(sub.pendingId && sub.pendingId !== sub.id ? { pendingId: sub.pendingId } : {}),
        })),
      ...[...pending.values()].map((item): TaskInfo => ({
        id: item.toolCallId, kind: 'agent', title: item.title,
        cwd: ctx.workspace, sub: null, state: 'running',
        stoppable: false, output: false,
        type: item.typeName, task: item.prompt, startedAt: item.startedAt,
        tools: null, tokens: null, latest: null, canMessage: false,
      })),
      ...[...shells.values()].map(shell => shell.task),
    ];
    const nextJson = JSON.stringify(activeList);
    if (nextJson !== lastTasksJson) {
      lastTasksJson = nextJson;
      ctx.tasks(activeList);
    }
    ctx.scheduleAutonomousSettle();
  };

  const stopPoll = () => { if (shellPoll) clearInterval(shellPoll); shellPoll = null; };
  const lookAtShells = () => {
    const open = shells.size;
    for (const [id, shell] of shells) {
      try { process.kill(shell.pid, 0); } catch (error) { if ((error as { code?: string }).code === 'ESRCH') shells.delete(id); }
    }
    if (!shells.size) stopPoll();
    // Only then: each publishing puts off the end of a run the agent began itself (`scheduleAutonomousSettle`).
    if (shells.size < open) publishTasks();
  };

  const recordShell = (update: Record<string, unknown>, command: unknown, sub: string | null) => {
    const meta = (update.rawOutput as { metadata?: { status?: unknown; shellID?: unknown; pid?: unknown } } | null | undefined)?.metadata;
    if (meta?.status !== 'running' || typeof meta.shellID !== 'string' || typeof meta.pid !== 'number' || shells.has(meta.shellID)) return;
    shells.set(meta.shellID, {
      pid: meta.pid, log: /^Output is streaming to: (.+)$/m.exec(ctx.acpTextFromContent(update.content) ?? '')?.[1] ?? null,
      task: {
        id: meta.shellID, kind: 'command', title: typeof command === 'string' ? command : String(update.title ?? 'shell'), cwd: ctx.workspace, sub,
        state: 'running', stoppable: false, output: true, startedAt: new Date().toISOString(),
      },
    });
    publishTasks();
    shellPoll ??= setInterval(lookAtShells, OC_SHELL_POLL_MS);
    shellPoll.unref();
  };

  const taskOutput = async (id: string): Promise<string> => {
    const shell = shells.get(id);
    if (!shell) throw new Error('This command is no longer running.');
    return (shell.log && readLogTailSync(shell.log)) || '';
  };

  const emitSubStart = (sub: TrackedOcSub) => {
    const session = ctx.getSessionId();
    if (sub.reportedStart || !session) return;
    sub.reportedStart = true;
    ctx.event({
      type: 'acp', session_id: session, sub: sub.id,
      item: {
        sessionUpdate: 'subagent', id: sub.id, state: 'running',
        name: sub.title, type: sub.typeName, task: sub.task, model: sub.model, startedAt: sub.startedAt,
      } as unknown as EventItem,
    });
  };

  const flushChildText = (sub: TrackedOcSub) => {
    if (sub.pendingRole === 'thought' && sub.pendingText.trim()) {
      sub.liveRecords.push({ type: 'step', kind: 'reasoning', title: 'thinking', input: null, output: sub.pendingText, status: 'ok', exitCode: null, files: [] });
    } else if (sub.pendingRole && sub.pendingRole !== 'thought' && sub.pendingText.trim()) {
      sub.liveRecords.push({ type: 'message', role: sub.pendingRole, text: sub.pendingText, at: new Date().toISOString() });
    }
    sub.pendingRole = null;
    sub.pendingText = '';
  };

  const finishSub = (sub: TrackedOcSub, state: 'done' | 'failed' | 'stopped', output: string | null) => {
    const session = ctx.getSessionId();
    if (sub.reportedEnd || !session) return;
    emitSubStart(sub);
    flushChildText(sub);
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
    childReadMisses.delete(sub.id);
    // Emit the sub-agent's end event BEFORE publishing the updated task list without it (`src/worker-types.ts`, `tasks`).
    ctx.event({
      type: 'acp', session_id: session, sub: sub.id,
      item: {
        sessionUpdate: 'subagent', id: sub.id, state,
        name: sub.title, type: sub.typeName, task: sub.task, model: sub.model,
        tools: sub.tools, tokens: sub.tokens, output: sub.output,
      } as unknown as EventItem,
    });
    publishTasks();
  };

  /** Finalizes any foreground OpenCode/Kilo sub-agent calls left open when their parent turn ends or is cancelled. */
  const settleForeground = (interrupted: boolean) => {
    if (!ctx.enabled) return;
    const hadPending = pending.size > 0;
    if (hadPending) pending.clear();
    for (const sub of subs.values()) {
      if (!sub.background && !sub.reportedEnd) finishSub(sub, interrupted ? 'stopped' : 'done', null);
    }
    if (hadPending) publishTasks();
  };

  const promotePending = (toolCallId: string, childId: string, allowReopen = true): TrackedOcSub => {
    const item = pending.get(toolCallId);
    if (item) pending.delete(toolCallId);
    callToSub.set(toolCallId, childId);
    if (toolCallId !== childId) aliases.set(toolCallId, childId);
    const now = Date.now();
    let sub = subs.get(childId);
    if (!sub) {
      sub = {
        id: childId,
        toolCallId,
        pendingId: toolCallId !== childId ? toolCallId : null,
        title: item?.title || childId.slice(0, 8),
        typeName: item?.typeName ?? null,
        task: item?.prompt ?? null,
        model: item?.model ?? null,
        background: item?.background ?? false,
        startedAt: item?.startedAt ?? new Date().toISOString(),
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
      subs.set(childId, sub);
    } else {
      const priorCall = sub.toolCallId;
      sub.toolCallId = toolCallId;
      if (toolCallId !== childId && !sub.pendingId) sub.pendingId = toolCallId;
      sub.lastActivityAt = now;
      if (item?.title && (sub.title === childId.slice(0, 8) || sub.title === 'Sub-agent')) sub.title = item.title;
      if (item?.typeName && !sub.typeName) sub.typeName = item.typeName;
      if (item?.prompt && !sub.task) sub.task = item.prompt;
      if (item?.model && !sub.model) sub.model = item.model;
      if (item?.background) sub.background = true;
      if (allowReopen && sub.reportedEnd && priorCall !== null && priorCall !== toolCallId) {
        sub.reportedStart = false;
        sub.reportedEnd = false;
        sub.state = 'running';
        sub.endedAt = null;
        sub.cachedRead = null;
      }
    }
    if (!sub.reportedEnd) {
      emitSubStart(sub);
      publishTasks();
    }
    return sub;
  };

  const matchPendingForChild = (linkedCall: string | null, title: string | null): string | null => {
    if (linkedCall && pending.has(linkedCall)) return linkedCall;
    if (title) {
      const lower = title.toLowerCase();
      const matches = [...pending.values()].filter(item =>
        item.title.toLowerCase() === lower
        || (item.title !== 'Sub-agent' && item.title !== item.typeName && lower.startsWith(item.title.toLowerCase())));
      if (matches.length === 1) return matches[0].toolCallId;
    }
    if (pending.size === 1) return [...pending.keys()][0];
    return null;
  };

  const ensureChild = (
    childId: string,
    opts: { title?: string | null; linkedCall?: string | null; background?: boolean; createIfMissing?: boolean },
  ): TrackedOcSub | null => {
    const title = opts.title?.trim() || null;
    let sub = subs.get(childId);
    if (!sub) {
      const matchedCall = matchPendingForChild(opts.linkedCall ?? null, title);
      if (matchedCall) {
        sub = promotePending(matchedCall, childId);
      } else if (opts.createIfMissing) {
        sub = {
          id: childId, toolCallId: null, pendingId: null, title: title || childId.slice(0, 8), typeName: null,
          task: null, model: null, background: opts.background ?? false,
          startedAt: new Date().toISOString(), endedAt: null, lastActivityAt: Date.now(), state: 'running',
          tools: null, tokens: null, latest: null, output: null, reportedStart: false, reportedEnd: false,
          liveRecords: [], liveSteps: new Map(), pendingRole: null, pendingText: '', cachedRead: null,
        };
        subs.set(childId, sub);
        emitSubStart(sub);
        publishTasks();
      } else {
        return null;
      }
    }
    sub.lastActivityAt = Date.now();
    if (title && (sub.title === childId.slice(0, 8) || sub.title === 'Sub-agent')) {
      sub.title = title;
      publishTasks();
    }
    return sub;
  };

  const handleChildUpdate = (childId: string, params: Record<string, unknown>, update: Record<string, unknown>) => {
    const session = ctx.getSessionId();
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
    const parentMatch = uMeta?.parentSessionId === session || pMeta?.parentSessionId === session
      || uChildMeta?.parentSessionId === session || uChildMeta?.rootSessionId === session
      || pChildMeta?.parentSessionId === session || pChildMeta?.rootSessionId === session;
    const title = typeof params.title === 'string' && params.title.trim() ? params.title.trim()
      : typeof uChildMeta?.title === 'string' && uChildMeta.title.trim() ? uChildMeta.title.trim() : null;
    const sub = ensureChild(childId, { title, linkedCall, background: !ctx.getInTurn() && !ctx.getAutonomous(), createIfMissing: parentMatch });
    if (!sub) return;
    sub.lastActivityAt = Date.now();
    if (update.sessionUpdate === 'session_info_update' && typeof update.title === 'string' && update.title.trim()) {
      sub.title = update.title.trim();
      publishTasks();
      return;
    }
    if (update.sessionUpdate === 'user_message_chunk' || update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk') {
      const role = update.sessionUpdate === 'user_message_chunk' ? 'user' : update.sessionUpdate === 'agent_thought_chunk' ? 'thought' : 'assistant';
      const content = update.content as { type?: unknown; text?: unknown } | undefined;
      if (content?.type !== 'text' || typeof content.text !== 'string') return;
      if (sub.pendingRole !== role) { flushChildText(sub); sub.pendingRole = role; }
      sub.pendingText += content.text;
      ctx.scheduleAutonomousSettle();
      return;
    }
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      flushChildText(sub);
      const id = typeof update.toolCallId === 'string' && update.toolCallId ? update.toolCallId : '';
      const existing = id ? sub.liveSteps.get(id) : undefined;
      // OpenCode puts the sub-agent's name before each of its calls' titles.
      const named = `${uChildMeta?.title ?? ''}: `;
      if (uChildMeta?.title && typeof update.title === 'string' && update.title.startsWith(named)) update = { ...update, title: update.title.slice(named.length) };
      const stepTitle = typeof update.title === 'string' && update.title ? update.title : String(update.name ?? 'tool');
      const output = ctx.acpTextFromContent(update.content) ?? (typeof update.rawOutput === 'string' ? update.rawOutput : null);
      const files = ctx.acpFilesFromUpdate(update, ctx.workspace);
      if (existing) {
        if (typeof update.title === 'string' && update.title) existing.title = update.title;
        if (update.kind !== undefined) existing.kind = ctx.acpStepKind(update.kind);
        if (update.rawInput !== undefined) existing.input = update.rawInput;
        if (output !== null) existing.output = output;
        if (update.status === 'failed' || update.status === 'completed') existing.status = update.status === 'failed' ? 'failed' : 'ok';
        if (files.length) existing.files = files;
      } else {
        const step: Extract<SubagentRecord, { type: 'step' }> = {
          type: 'step', ...(id ? { id } : {}), kind: ctx.acpStepKind(update.kind), title: stepTitle,
          input: update.rawInput ?? null, output, status: update.status === 'failed' ? 'failed' : 'ok', exitCode: null, files,
        };
        if (id) sub.liveSteps.set(id, step);
        sub.liveRecords.push(step);
        sub.tools = (sub.tools ?? 0) + 1;
      }
      if (stepTitle && stepTitle !== 'tool') sub.latest = stepTitle;
      recordShell(update, ((existing?.input ?? update.rawInput) as { command?: unknown } | null | undefined)?.command, childId);
      publishTasks();
      return;
    }
    if (update.sessionUpdate === 'usage_update' && typeof update.used === 'number' && update.used > 0) {
      sub.tokens = update.used;
      publishTasks();
    }
  };

  const handleChildNotification = (params: Record<string, unknown>, update: Record<string, unknown> | null) => {
    const childId = sanitizeChildSessionId(params.childSessionId, ctx.getSessionId());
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
        const sub = ensureChild(childId, { title, linkedCall, background: !ctx.getInTurn() && !ctx.getAutonomous(), createIfMissing: true });
        if (!sub) return;
        if (sub.reportedEnd) {
          sub.reportedStart = false;
          sub.reportedEnd = false;
          sub.state = 'running';
          sub.endedAt = null;
          sub.cachedRead = null;
        }
        emitSubStart(sub);
        publishTasks();
      } else if (status === 'completed' || status === 'interrupted' || status === 'failed') {
        const sub = ensureChild(childId, { title, linkedCall, background: !ctx.getInTurn() && !ctx.getAutonomous(), createIfMissing: false });
        if (!sub || sub.reportedEnd) return;
        const finalState: 'done' | 'failed' | 'stopped' = status === 'completed' ? 'done' : status === 'interrupted' ? 'stopped' : 'failed';
        finishSub(sub, finalState, status === 'failed' ? formatOcChildError(params.error) : null);
      }
      return;
    }
    if (params.type === 'update' && update) {
      const sub = ensureChild(childId, { title, linkedCall, background: !ctx.getInTurn() && !ctx.getAutonomous(), createIfMissing: true });
      if (sub) handleChildUpdate(childId, params, update);
    }
  };

  const liveSnapshot = (sub: TrackedOcSub): SubagentRecord[] => {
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

  const fallbackRecords = (sub: TrackedOcSub | undefined): SubagentRecord[] => {
    if (!sub) return [];
    if (sub.liveRecords.length > 0 || sub.pendingText.trim()) {
      const snapshot = liveSnapshot(sub);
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

  const readSubagent = async (id: string): Promise<SubagentRecord[]> => {
    const pendingItem = pending.get(id);
    if (pendingItem) return pendingItem.prompt ? [{ type: 'message', role: 'user', text: pendingItem.prompt, at: pendingItem.startedAt }] : [];
    const resolvedId = resolveSubId(id);
    const sub = subs.get(resolvedId);
    if (sub && !sub.reportedEnd && (sub.liveRecords.length > 0 || sub.pendingText.trim())) {
      return liveSnapshot(sub);
    }
    if (sub?.cachedRead && (sub.cachedRead.final || Date.now() - sub.cachedRead.at < OC_CHILD_READ_THROTTLE_MS)) {
      return sub.cachedRead.records;
    }
    const missedAt = childReadMisses.get(resolvedId);
    if (missedAt !== undefined && Date.now() - missedAt < OC_CHILD_READ_THROTTLE_MS) return fallbackRecords(sub);
    if (!ctx.getCanLoadOrResume() || !sanitizeChildSessionId(resolvedId, ctx.getSessionId())) return fallbackRecords(sub);
    let read = childReads.get(resolvedId);
    if (!read) {
      const startedEnded = Boolean(sub?.reportedEnd);
      read = (async () => {
        try {
          const loaded = await ctx.readAcpSession(ctx.provider, ctx.bin, ctx.launchArgs, resolvedId, ctx.workspace);
          if (loaded.records.length > 0) {
            childReadMisses.delete(resolvedId);
            if (sub && (startedEnded || !sub.reportedEnd)) {
              sub.cachedRead = { at: Date.now(), final: startedEnded && sub.reportedEnd, records: loaded.records };
            }
            return loaded.records;
          }
        } catch { /* Fall back to tracked prompt/output when child session cannot be loaded yet. */ }
        childReadMisses.set(resolvedId, Date.now());
        return fallbackRecords(sub);
      })().finally(() => { childReads.delete(resolvedId); });
      childReads.set(resolvedId, read);
    }
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), OC_CHILD_READ_WAIT_MS);
      timer.unref?.();
    });
    try {
      const records = await Promise.race([read, timedOut]);
      return records ?? fallbackRecords(sub);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const scanBackgroundCompletion = (chunkText: string) => {
    if (!ctx.enabled || !subs.size) return;
    userChunkBuf = (userChunkBuf + chunkText).slice(-8_000);
    const taskTag = /<task\b([^>]*)>/gi;
    let match: RegExpExecArray | null;
    while ((match = taskTag.exec(userChunkBuf)) !== null) {
      const attrs = match[1];
      const idAttr = /\bid="([^"]+)"/i.exec(attrs)?.[1];
      const stateAttr = /\bstate="(completed|error|failed|cancelled)"/i.exec(attrs)?.[1]?.toLowerCase();
      if (!idAttr || !stateAttr) continue;
      const sub = subs.get(idAttr);
      if (!sub || sub.reportedEnd) continue;
      const finalState: 'done' | 'failed' | 'stopped' = stateAttr === 'cancelled' ? 'stopped' : stateAttr === 'completed' ? 'done' : 'failed';
      finishSub(sub, finalState, null);
    }
  };

  /**
   * Processes an OpenCode/Kilo sub-agent launch or companion tool update.
   * Returns `true` when the raw tool call should be suppressed from the parent timeline.
   */
  const handleToolUpdate = (
    update: Record<string, unknown>,
    merged: Record<string, unknown>,
    callName: string,
    session: string,
  ): boolean => {
    if (!ctx.enabled || (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') || typeof update.toolCallId !== 'string') {
      return false;
    }
    const toolCallId = update.toolCallId;
    recordShell(update, (merged.rawInput as { command?: unknown } | null | undefined)?.command, null);
    const ocToolName = isOcSubagentCallUpdate(update, merged, callName, taskCalls);
    if (ocToolName) {
      taskCalls.set(toolCallId, ocToolName);
      const rawIn = merged.rawInput && typeof merged.rawInput === 'object' && !Array.isArray(merged.rawInput)
        ? merged.rawInput as Record<string, unknown> : null;
      const rawOut = merged.rawOutput && typeof merged.rawOutput === 'object' && !Array.isArray(merged.rawOutput)
        ? merged.rawOutput as Record<string, unknown> : null;
      const outputText = ctx.acpTextFromContent(update.content) ?? ctx.acpTextFromContent(merged.content)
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
      if (background) backgroundCalls.add(toolCallId);
      const isBg = background || backgroundCalls.has(toolCallId);
      const explicitForeground = !isBg && (update.status === 'completed' || rawOut !== null || Boolean(rawIn && Object.keys(rawIn).length));
      const childId = extractOcSessionId(update, merged, outputText, session) ?? callToSub.get(toolCallId) ?? null;

      if (update.status === 'failed') {
        pending.delete(toolCallId);
        if (childId) {
          const sub = subs.get(childId) ?? promotePending(toolCallId, childId);
          sub.title = title;
          if (typeName) sub.typeName = typeName;
          if (prompt && !sub.task) sub.task = prompt;
          if (model) sub.model = model;
          finishSub(sub, 'failed', outputText);
        } else {
          publishTasks();
        }
      } else if (update.status === 'completed') {
        const targetId = childId ?? toolCallId;
        const sub = promotePending(toolCallId, targetId, false);
        sub.title = title;
        if (typeName) sub.typeName = typeName;
        if (prompt && !sub.task) sub.task = prompt;
        if (model) sub.model = model;
        if (isBg) sub.background = true;
        else if (explicitForeground) sub.background = false;
        if (!sub.reportedEnd) {
          if (sub.background) publishTasks();
          else finishSub(sub, 'done', outputText);
        }
      } else if (childId) {
        const sub = promotePending(toolCallId, childId);
        sub.title = title;
        if (typeName) sub.typeName = typeName;
        if (prompt && !sub.task) sub.task = prompt;
        if (model) sub.model = model;
        if (isBg) sub.background = true;
        else if (explicitForeground) sub.background = false;
        if (!sub.reportedEnd) publishTasks();
      } else {
        const existingPending = pending.get(toolCallId);
        pending.set(toolCallId, {
          toolCallId, toolName: ocToolName, title,
          typeName: typeName ?? existingPending?.typeName ?? null,
          prompt: prompt ?? existingPending?.prompt ?? null,
          model: model ?? existingPending?.model ?? null,
          background: isBg || (existingPending?.background ?? false),
          startedAt: existingPending?.startedAt ?? new Date().toISOString(),
          updatedAt: Date.now(),
        });
        publishTasks();
      }
      return update.status !== 'failed' || callToSub.has(toolCallId);
    }

    // Companion background tools (`background_output`, `task_output`, `background_cancel`).
    const normalized = callName.trim().toLowerCase();
    if (OC_SUBAGENT_FOLLOWUP_TOOLS.has(normalized)) followupCalls.set(toolCallId, normalized);
    const followup = followupCalls.get(toolCallId);
    if (followup && (update.status === 'completed' || update.status === 'failed')) {
      const rawIn = merged.rawInput && typeof merged.rawInput === 'object' && !Array.isArray(merged.rawInput)
        ? merged.rawInput as Record<string, unknown> : null;
      const outputText = ctx.acpTextFromContent(update.content) ?? ctx.acpTextFromContent(merged.content)
        ?? (typeof update.rawOutput === 'string' ? update.rawOutput : null);
      if (followup === 'background_cancel' && rawIn?.all === true) {
        for (const sub of subs.values()) if (!sub.reportedEnd) finishSub(sub, 'stopped', null);
      } else {
        const targetId = extractOcSessionId(update, merged, outputText, session);
        const sub = targetId ? subs.get(targetId) : undefined;
        if (sub && !sub.reportedEnd) {
          if (followup === 'background_cancel') {
            finishSub(sub, 'stopped', outputText);
          } else if (update.status === 'completed' && !(outputText && /\b(?:still running|status:\s*running|state="running")\b/i.test(outputText))) {
            const failed = Boolean(outputText && /\b(?:status:\s*(?:error|failed)|state="error")\b/i.test(outputText));
            finishSub(sub, failed ? 'failed' : 'done', outputText);
          }
        }
      }
    }
    return false;
  };

  /** Opens a sub-agent's session here, once, so that this client can ask of it. */
  const attach = async (id: string) => {
    if (attached.has(id)) return;
    await ctx.request('session/resume', { sessionId: id, cwd: ctx.workspace, mcpServers: [] });
    attached.add(id);
  };

  // `session/cancel` ends a prompt of this client's alone, which a sub-agent's run is not; `session/close` interrupts whatever
  // the session runs (OpenCode 2.5.1). Kilo closes only a session this client opened (7.11.2).
  const stopSub = async (sub: TrackedOcSub) => {
    if (ctx.provider === 'kilo') await attach(sub.id);
    await ctx.request('session/close', { sessionId: sub.id });
    attached.delete(sub.id);
    finishSub(sub, 'stopped', null);
  };

  const stopTask = async (id: string) => {
    const sub = subs.get(resolveSubId(id));
    if (!sub || sub.reportedEnd) throw new Error('There is no such running sub-agent in this session.');
    await stopSub(sub);
  };

  const stopAll = async (options: { sub?: string; agents?: boolean }) => {
    const only = options.sub ? resolveSubId(options.sub) : null;
    await Promise.all([...subs.values()].filter(sub => !sub.reportedEnd && (!only || sub.id === only)).map(stopSub));
  };

  /**
   * A message into a running sub-agent, as OpenCode takes one into any session it runs (`_session/steering`). One that has
   * ended takes none: OpenCode would run it and then the main agent on its result, and tell this client nothing of either.
   */
  const messageSubagent = async (id: string, text: string, images: string[]) => {
    const sub = subs.get(resolveSubId(id));
    if (!sub || sub.reportedEnd) throw new Error('This sub-agent has finished, so it takes no message.');
    const prompt = await ctx.buildPrompt(text, images);
    await attach(sub.id);
    const answer = await ctx.request('_session/steering', { sessionId: sub.id, prompt }) as { outcome?: unknown } | null;
    if (answer?.outcome !== 'injected') throw new Error('This sub-agent has finished, so it takes no message.');
    flushChildText(sub);
    sub.liveRecords.push({ type: 'message', role: 'user', text, at: new Date().toISOString() });
  };

  const open = (): string[] => [...shells.keys(), ...[...subs.values()].filter(sub => !sub.reportedEnd).map(sub => sub.id)];
  /** OpenCode's reporting of the work now open has ended (`acp.ts` `load`): its end is looked for instead (`look`). */
  const lose = () => { for (const id of open()) unheard.add(id); };
  /** Whether OpenCode tells of the runs its session begins by itself: it does while work it reports is open. */
  const live = (): boolean => open().some(id => !unheard.has(id));
  /**
   * Whether work whose end goes untold has ended since the last look; `runs` asks whether a session still runs. Of a sub-agent
   * that has, its session says the rest: one that ended without a reply failed, its error reaching no client.
   */
  const look = async (runs: (id: string) => Promise<boolean>): Promise<boolean> => {
    if (shells.size) lookAtShells();
    let ended = false;
    for (const id of unheard) {
      const sub = subs.get(id);
      if (sub ? !sub.reportedEnd && await attach(id).then(() => runs(id), error => (error as { code?: unknown }).code === undefined) : shells.has(id)) continue;
      unheard.delete(id);
      ended = true;
      if (!sub || sub.reportedEnd) continue;
      Object.assign(sub, { liveRecords: [], liveSteps: new Map(), pendingRole: null, pendingText: '', tools: null });
      const replied = await ctx.request('session/load', { sessionId: id, cwd: ctx.workspace, mcpServers: [] }).then(() => {
        const last = liveSnapshot(sub).at(-1);
        return last?.type === 'message' && last.role === 'assistant';
      }, () => true);
      finishSub(sub, replied ? 'done' : 'failed', null);
    }
    return ended;
  };

  /** The sub-agent a request is for: its own session's, or the main session's with the sub-agent's before the call's id (OpenCode 2.x). */
  const askedBy = (params: Record<string, unknown>): { id: string; name: string } | null => {
    const call = String((params.toolCall as { toolCallId?: unknown } | undefined)?.toolCallId ?? params.toolCallId ?? '');
    const sub = [...subs.values()].find(item => item.id === params.sessionId || call.startsWith(`${item.id}:`));
    return sub ? { id: sub.id, name: sub.title } : null;
  };

  return {
    subs,
    hasTaskCall: (id: string) => taskCalls.has(id),
    staleAt,
    publishTasks,
    settleForeground,
    handleChildNotification,
    handleChildUpdate,
    scanBackgroundCompletion,
    handleToolUpdate,
    readSubagent,
    stopTask,
    stopAll,
    messageSubagent,
    unheard,
    lose,
    live,
    look,
    askedBy,
    taskOutput,
    stopPoll,
  };
}
