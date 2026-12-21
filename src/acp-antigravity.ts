// Antigravity CLI native transcript/sub-agent reader and live sub-agent tracker for `src/acp.ts`.
// `agy acp` spawns sub-agents via `invoke_subagent` and writes their descriptors into
// `~/.gemini/antigravity-cli/brain/<parent>/.system_generated/subagents/<child>.json` and their full step logs into
// `~/.gemini/antigravity-cli/brain/<child>/.system_generated/logs/transcript.jsonl`.
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EndedSubagent, FileChange, StepKind, SubagentRecord } from './contract.ts';
import type { SessionRecord } from './session-records.ts';
import type { EventItem, TaskInfo, WorkerCallbacks } from './worker-types.ts';

/** Antigravity ACP notices that signal a failed turn even when `session/prompt` answers `end_turn` (Orca `antigravity-dialect.ts`). */
export const AGY_TURN_FAILURE_NOTICE = /^\s*(?:\u26a0 (?:UNAUTHENTICATED \(code 401\)|agent executor error): [^\n]*|API key not valid\. Please pass a valid API key\.|Agent execution error: failed to create Gemini client: [^\n]*|Agent connection was lost and could not be re-established: Failed to rebuild agent: [\s\S]*)\s*$/;
export const AGY_SAFE_ID = /^[A-Za-z0-9_-]+$/;

const AGY_FILE_TOOLS = new Set(['write_file', 'edit_file', 'replace_file_content', 'multi_replace_file_content']);
const AGY_TRANSCRIPT_REL = path.join('.system_generated', 'logs', 'transcript.jsonl');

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

export function relativeTo(cwd: string, filePath: string): string {
  if (!cwd || !filePath || !path.isAbsolute(filePath)) return filePath;
  const rel = path.relative(cwd, filePath);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : filePath;
}

export function uriToPath(uri: unknown): string | null {
  if (typeof uri !== 'string' || !uri) return null;
  if (uri.startsWith('file://')) {
    try { return fileURLToPath(uri); } catch { return null; }
  }
  return uri;
}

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

export function listAgySubagents(sessionId: string): AgySubagentMeta[] {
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

export function inspectAgyChild(childId: string): AgyChildInspection {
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

// ---- Live Antigravity sub-agent tracker used inside `runAcp()` ------------------------------------------------------

interface PendingAgySpawn {
  toolCallId: string;
  role: string | null;
  typeName: string | null;
  prompt: string | null;
  model: string | null;
  startedAt: string;
}

export interface TrackedAgySub {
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

type PromptResult = { stopReason?: string; usage?: Record<string, unknown> } | null;

export interface AgyTrackerContext {
  enabled: boolean;
  workspace: string;
  mcpServers: unknown[];
  startupMs: number;
  getSessionId: () => string | null;
  subWaiting: (id: string) => boolean;
  send: (msg: Record<string, unknown>) => void;
  request: <T>(method: string, params: Record<string, unknown>, timeoutMs: number | null) => Promise<T>;
  event: WorkerCallbacks['event'];
  tasks: WorkerCallbacks['tasks'];
}

export function createAgySubagentTracker(ctx: AgyTrackerContext) {
  const initialSubIds = new Set<string>();
  const pendingSpawns: PendingAgySpawn[] = [];
  const subs = new Map<string, TrackedAgySub>();
  const stoppedSubs = new Set<string>();
  const loadedSubs = new Set<string>();
  const activeSubPrompts = new Map<string, Promise<PromptResult>>();
  let lastTasksJson = '[]';
  let pollTimer: NodeJS.Timeout | null = null;

  const stopPoll = () => {
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  };

  const sync = (finalizingTurn = false) => {
    const session = ctx.getSessionId();
    if (!ctx.enabled || !session) return;
    const metas = listAgySubagents(session);
    const metaById = new Map(metas.map(meta => [meta.id, meta]));
    for (const meta of metas) {
      if (initialSubIds.has(meta.id) || subs.has(meta.id)) continue;
      let matchAt = pendingSpawns.findIndex(spawn =>
        (meta.role && spawn.role && meta.role === spawn.role)
        && (!meta.typeName || !spawn.typeName || meta.typeName === spawn.typeName));
      if (matchAt < 0 && meta.role) matchAt = pendingSpawns.findIndex(spawn => spawn.role === meta.role);
      if (matchAt < 0 && pendingSpawns.length) matchAt = 0;
      const spawn = matchAt >= 0 ? pendingSpawns.splice(matchAt, 1)[0] : null;
      subs.set(meta.id, {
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
    const parentReports = subs.size ? parentReportedSubagents(session) : new Map<string, string>();
    for (const sub of subs.values()) {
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
        ctx.event({
          type: 'acp', session_id: session, sub: sub.id,
          item: {
            sessionUpdate: 'subagent', id: sub.id, state: 'running',
            name, type: sub.typeName, task: sub.task, model: sub.model, startedAt: sub.startedAt,
          } as unknown as EventItem,
        });
      }
      if (sub.state !== 'running') {
        sub.reportedEnd = true;
        ctx.event({
          type: 'acp', session_id: session, sub: sub.id,
          item: {
            sessionUpdate: 'subagent', id: sub.id, state: sub.state,
            name, type: sub.typeName, task: sub.task, model: sub.model,
            tools: sub.tools, tokens: sub.tokens, output: sub.output,
          } as unknown as EventItem,
        });
      }
    }
    const activeList: TaskInfo[] = [...subs.values()]
      .filter(sub => !sub.reportedEnd)
      .map(sub => ({
        id: sub.id, kind: 'agent', title: sub.role || sub.typeName || sub.id.slice(0, 8),
        cwd: sub.workspace ?? ctx.workspace, sub: null, state: ctx.subWaiting(sub.id) ? 'waiting' : 'running',
        stoppable: true, output: false,
        type: sub.typeName, task: sub.task, startedAt: sub.startedAt,
        tools: sub.tools, tokens: sub.tokens, latest: sub.latest, canMessage: true,
      }));
    const nextJson = JSON.stringify(activeList);
    if (nextJson !== lastTasksJson) {
      lastTasksJson = nextJson;
      ctx.tasks(activeList);
    }
    if (activeList.length > 0 || pendingSpawns.length > 0) {
      if (!pollTimer) {
        pollTimer = setTimeout(() => { pollTimer = null; sync(false); }, 400);
        pollTimer.unref?.();
      }
    } else {
      stopPoll();
    }
  };

  const recordInvokeCall = (toolCallId: string, update: Record<string, unknown>, merged: Record<string, unknown>) => {
    const input = (merged.rawInput ?? merged.args) as Record<string, unknown> | undefined;
    if (update.status === 'failed') {
      const dropAt = pendingSpawns.findIndex(item => item.toolCallId === toolCallId);
      if (dropAt >= 0) pendingSpawns.splice(dropAt, 1);
    } else if (!pendingSpawns.some(item => item.toolCallId === toolCallId)) {
      pendingSpawns.push({
        toolCallId,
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
    if (directId && !subs.has(directId)) {
      const dropAt = pendingSpawns.findIndex(item => item.toolCallId === toolCallId);
      const spawn = dropAt >= 0 ? pendingSpawns.splice(dropAt, 1)[0] : null;
      subs.set(directId, {
        id: directId, role: spawn?.role ?? null, typeName: spawn?.typeName ?? null,
        task: spawn?.prompt ?? null, model: spawn?.model && spawn.model !== 'inherit' ? spawn.model : null,
        workspace: uriToPath(Array.isArray(outObj?.workspaceUris) ? outObj.workspaceUris[0] : null),
        startedAt: spawn?.startedAt ?? new Date().toISOString(), state: 'running',
        tools: null, tokens: null, latest: null, output: null, reportedStart: false, reportedEnd: false,
      });
    }
  };

  const markExisting = (session: string) => {
    for (const existing of listAgySubagents(session)) initialSubIds.add(existing.id);
  };

  const stopTask = async (session: string, id: string) => {
    if (!AGY_SAFE_ID.test(id)) throw new Error('Invalid Antigravity sub-agent id.');
    if (!subs.has(id) && !antigravitySubagentInfo(session, id)) {
      throw new Error('There is no such sub-agent in this session.');
    }
    // Live-verified on agy 1.5.24: `session/cancel` targeting the child's conversationId cancels its active step
    // immediately without requiring `session/load` and without canceling the parent turn.
    stoppedSubs.add(id);
    ctx.send({ method: 'session/cancel', params: { sessionId: id } });
    sync(false);
  };

  const stopAll = async (options: { sub?: string; agents?: boolean }) => {
    if (options.sub) {
      if (!AGY_SAFE_ID.test(options.sub)) throw new Error('Invalid Antigravity sub-agent id.');
      stoppedSubs.add(options.sub);
      ctx.send({ method: 'session/cancel', params: { sessionId: options.sub } });
      sync(false);
      return;
    }
    for (const sub of subs.values()) {
      if (sub.reportedEnd) continue;
      stoppedSubs.add(sub.id);
      ctx.send({ method: 'session/cancel', params: { sessionId: sub.id } });
    }
    sync(false);
  };

  const messageSubagent = async (
    session: string,
    id: string,
    text: string,
    images: string[],
    opts: { takesImages: boolean; canLoadSession: boolean; buildPrompt: (text: string, images: string[]) => Promise<Record<string, unknown>[]> },
  ) => {
    if (!AGY_SAFE_ID.test(id)) throw new Error('Invalid Antigravity sub-agent id.');
    const meta = antigravitySubagentInfo(session, id);
    const existing = subs.get(id);
    if (!existing && !meta) throw new Error('There is no such sub-agent in this session.');
    if (!text.trim() && !images.length) throw new Error('Write a message.');
    if (images.length && !opts.takesImages) throw new Error('This agent does not take images, so nothing was sent.');
    const blocks = await opts.buildPrompt(text, images);
    const subCwd = existing?.workspace ?? meta?.workspace ?? ctx.workspace;
    if (!loadedSubs.has(id)) {
      if (!opts.canLoadSession) {
        throw new Error('This agent cannot load its sub-agent session: it does not offer session/load.');
      }
      await ctx.request('session/load', { sessionId: id, cwd: subCwd, mcpServers: ctx.mcpServers }, ctx.startupMs);
      loadedSubs.add(id);
    }
    stoppedSubs.delete(id);
    let sub = subs.get(id);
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
      subs.set(id, sub);
    } else {
      sub.state = 'running';
      sub.reportedEnd = false;
    }
    const promptReq = ctx.request<PromptResult>('session/prompt', { sessionId: id, prompt: blocks }, null);
    activeSubPrompts.set(id, promptReq);
    sync(false);
    const earlyError = await Promise.race([
      promptReq.then(() => null, (error: Error) => error),
      new Promise<null>(resolve => {
        const timer = setTimeout(() => resolve(null), 150);
        timer.unref?.();
      }),
    ]);
    if (earlyError) {
      if (activeSubPrompts.get(id) === promptReq) activeSubPrompts.delete(id);
      sync(false);
      throw earlyError;
    }
    void promptReq.then(
      result => {
        if (activeSubPrompts.get(id) === promptReq) activeSubPrompts.delete(id);
        if (result?.stopReason === 'cancelled') stoppedSubs.add(id);
        sync(false);
      },
      () => {
        if (activeSubPrompts.get(id) === promptReq) activeSubPrompts.delete(id);
        sync(false);
      },
    );
    return { sessionId: id };
  };

  return {
    subs,
    loadedSubs,
    stopPoll,
    sync,
    recordInvokeCall,
    markExisting,
    stopTask,
    stopAll,
    messageSubagent,
  };
}
