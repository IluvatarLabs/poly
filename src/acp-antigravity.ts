// Antigravity CLI native transcript/sub-agent reader and live sub-agent tracker for `src/acp.ts`.
// `agy acp` spawns sub-agents via `invoke_subagent` and writes their descriptors into
// `~/.gemini/antigravity-cli/brain/<parent>/.system_generated/subagents/<child>.json` and their full step logs into
// `~/.gemini/antigravity-cli/brain/<child>/.system_generated/logs/transcript.jsonl`.
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Agent, EndedSubagent, FileChange, StepKind, SubagentRecord } from './contract.ts';
import type { SessionRecord } from './session-records.ts';
import type { EventItem, TaskInfo, WorkerCallbacks } from './worker-types.ts';

/**
 * Failures agy says as a reply, whole, and ends the turn `end_turn` with (Orca `antigravity-dialect.ts`). Its others are
 * notices (`failedNotice`).
 */
export const AGY_TURN_FAILURE_NOTICE = /^\s*(?:API key not valid\. Please pass a valid API key\.|Agent execution error: failed to create Gemini client: [^\n]*|Agent connection was lost and could not be re-established: Failed to rebuild agent: [\s\S]*)\s*$/;
export const AGY_SAFE_ID = /^[A-Za-z0-9_-]+$/;

const AGY_FILE_TOOLS = new Set(['write_file', 'edit_file', 'replace_file_content', 'multi_replace_file_content']);
const AGY_TRANSCRIPT_REL = path.join('.system_generated', 'logs', 'transcript.jsonl');
const BG_TASK_ID_RE = /Tool is running as a background task with task id:\s*(\S+)/;
const BG_TASK_LOG_RE = /Task logs are available at:\s*(?:file:\/\/)?([^\s\n]+)/;
const CLI_FLAG_WITH_ARG = new Set(['-m', '--model', '-c', '--config', '-C', '--cd', '-p', '--profile', '-s', '--sandbox', '-a', '--ask-for-approval', '--add-dir', '--output-schema', '-o', '--output-last-message', '--reviewer-cmd', '--reviewer-model']);

function shellSegments(command: string): string[][] {
  const segments: string[][] = [];
  let words: string[] = [], cur = '', inWord = false, quote: "'" | '"' | null = null;
  const heredocs: { delim: string; stripTabs: boolean }[] = [];
  const pushWord = () => { if (inWord) { words.push(cur); cur = ''; inWord = false; } };
  const pushSeg = () => { pushWord(); if (words.length) { segments.push(words); words = []; } };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (quote === "'" && ch === "'") quote = null;
      else if (quote === '"' && ch === '\\' && i + 1 < command.length && '"\\$`'.includes(command[i + 1])) cur += command[++i];
      else if (quote === '"' && ch === '"') quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) { cur += command[++i]; inWord = true; continue; }
    if (ch === "'" || ch === '"') { quote = ch; inWord = true; continue; }
    if (ch === '<' && command[i + 1] === '<' && command[i + 2] !== '<') {
      const m = /^<<(-)?\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][A-Za-z0-9_]*))/.exec(command.slice(i));
      if (m) { pushWord(); heredocs.push({ delim: m[2] || m[3] || m[4], stripTabs: Boolean(m[1]) }); i += m[0].length - 1; continue; }
    }
    if (ch === '\n') {
      pushSeg();
      while (heredocs.length && i < command.length) {
        const { delim, stripTabs } = heredocs.shift()!;
        let pos = i + 1;
        while (pos < command.length) {
          const nl = command.indexOf('\n', pos);
          const line = command.slice(pos, nl < 0 ? command.length : nl).replace(/\r$/, '');
          pos = nl < 0 ? command.length : nl + 1;
          if ((stripTabs ? line.replace(/^\t+/, '') : line) === delim) break;
        }
        i = pos - 1;
      }
      continue;
    }
    if (ch === ';' || ch === '(' || ch === ')') { pushSeg(); continue; }
    if (ch === '&' && (command[i - 1] === '>' || command[i - 1] === '<')) { cur += ch; inWord = true; continue; }
    if (ch === '&' || ch === '|') { pushSeg(); if (command[i + 1] === ch) i++; continue; }
    if (/\s/.test(ch)) { pushWord(); continue; }
    cur += ch; inWord = true;
  }
  pushSeg();
  return segments;
}

function readCliFlag(args: string[], names: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    for (const name of names) {
      if (args[i] === name && i + 1 < args.length) return args[i + 1];
      if (args[i].startsWith(`${name}=`)) return args[i].slice(name.length + 1) || null;
    }
  }
  return null;
}

/** Detects shell-spawned cross-harness CLI sub-agents (`codex exec`, `claude -p`, `factory-review`, `opencode run`, `kilo run`). */
export function detectCrossHarnessCli(command: string, parentAgent: Agent, summary?: string, depth = 0): { agent: Agent; model: string | null; label: string } | null {
  if (!command || depth > 2) return null;
  for (const raw of shellSegments(command)) {
    let i = 0;
    while (i < raw.length) {
      const tok = raw[i], base = path.basename(tok);
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok) || /^(?:if|then|do|else|elif|!)$/.test(tok) || base === 'nohup' || base === 'command' || base === 'exec' || base === 'time') { i++; continue; }
      if (base === 'env') {
        i++;
        while (i < raw.length && (raw[i].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(raw[i]))) { if (/^-[uCS]$/.test(raw[i]) && i + 1 < raw.length) i++; i++; }
        continue;
      }
      if (base === 'caffeinate') { i++; while (i < raw.length && /^-[dimsu]+$/.test(raw[i])) i++; continue; }
      if (base === 'nice') { i++; if (raw[i] === '-n' && i + 1 < raw.length) i += 2; else if (/^-\d+$/.test(raw[i] || '')) i++; continue; }
      if (base === 'stdbuf') { i++; while (i < raw.length && /^-[ioe]/.test(raw[i])) i += raw[i].length === 2 ? 2 : 1; continue; }
      if (base === 'timeout' || base === 'gtimeout') {
        i++;
        while (i < raw.length && raw[i].startsWith('-')) { if (/^(?:-[sk]|--signal|--kill-after)$/.test(raw[i]) && i + 1 < raw.length) i++; i++; }
        if (i < raw.length) i++;
        continue;
      }
      break;
    }
    if (i >= raw.length) continue;
    const bin = path.basename(raw[i]), args = raw.slice(i + 1);
    if ((bin === 'bash' || bin === 'sh' || bin === 'zsh') && args.length >= 2) {
      const cAt = args.findIndex(arg => /^-[a-zA-Z]*c$/.test(arg));
      const inner = cAt >= 0 && args[cAt + 1] ? detectCrossHarnessCli(args[cAt + 1], parentAgent, summary, depth + 1) : null;
      if (inner) return inner;
      continue;
    }
    if (args.some(a => a === '--version' || a === '-v' || a === '--help' || a === '-h')) continue;
    const firstPos = () => {
      for (let j = 0; j < args.length; j++) {
        if (args[j] === '--') return args[j + 1] ?? null;
        if (args[j].startsWith('-')) { if (CLI_FLAG_WITH_ARG.has(args[j])) j++; continue; }
        return args[j];
      }
      return null;
    };
    let agent: Agent | null = null, model: string | null = null, fallback = '';
    if (bin === 'codex' && firstPos() === 'exec') {
      agent = 'codex'; model = readCliFlag(args, ['-m', '--model']); fallback = 'Codex exec';
    } else if (bin === 'factory-review') {
      const rev = (readCliFlag(args, ['--reviewer-cmd']) || '').toLowerCase();
      agent = /\bclaude\b/.test(rev) ? 'claude' : /\bagy\b/.test(rev) ? 'antigravity' : 'codex';
      model = readCliFlag(args, ['--reviewer-model', '--model', '-m']);
      fallback = agent === 'claude' ? 'Claude review' : agent === 'antigravity' ? 'Antigravity review' : 'Codex review';
    } else if (bin === 'claude' && args.some(a => a === '-p' || a === '--print')) {
      agent = 'claude'; model = readCliFlag(args, ['--model', '-m']); fallback = 'Claude run';
    } else if ((bin === 'opencode' || bin === 'kilo') && firstPos() === 'run') {
      agent = bin; model = readCliFlag(args, ['-m', '--model']); fallback = bin === 'opencode' ? 'OpenCode run' : 'Kilo run';
    }
    if (!agent || agent === parentAgent) continue;
    const cleanSummary = typeof summary === 'string' && summary.trim() ? summary.trim() : '';
    return { agent, model: model || null, label: cleanSummary || (model && model.length <= 32 ? `${fallback} · ${model}` : fallback) };
  }
  return null;
}

function commandOutputText(update: Record<string, unknown>, merged: Record<string, unknown>): { text: string; exitCode: number | null } {
  const rawOut = update.rawOutput ?? merged.rawOutput;
  let text = '', exitCode: number | null = null;
  if (typeof rawOut === 'string') text = rawOut;
  else if (rawOut && typeof rawOut === 'object' && !Array.isArray(rawOut)) {
    const obj = rawOut as Record<string, unknown>;
    text = ([obj.combinedOutput, obj.combined_output, obj.output].find(v => typeof v === 'string') as string | undefined)
      || [obj.stdout, obj.stderr].filter((v): v is string => typeof v === 'string' && v.length > 0).join('\n');
    if (typeof (obj.exitCode ?? obj.exit_code) === 'number') exitCode = Number(obj.exitCode ?? obj.exit_code);
  }
  if (!text) {
    const content = (Array.isArray(update.content) ? update.content : Array.isArray(merged.content) ? merged.content : []) as Record<string, unknown>[];
    text = content.flatMap(item => {
      const inner = item?.type === 'content' && item.content && typeof item.content === 'object' ? item.content as { type?: unknown; text?: unknown } : item;
      return inner?.type === 'text' && typeof inner.text === 'string' && inner.text ? [inner.text] : [];
    }).join('\n');
  }
  if (exitCode === null && text) { const code = /Command exited with code (-?\d+)/.exec(text); if (code) exitCode = Number(code[1]); }
  return { text, exitCode };
}

export function readLogTailSync(filePath: string, maxBytes = 65_536): string | null {
  try {
    const stat = fsSync.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return null;
    const start = Math.max(0, stat.size - maxBytes), fd = fsSync.openSync(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(stat.size - start);
      fsSync.readSync(fd, buf, 0, buf.length, start);
      const raw = buf.toString('utf8');
      return (start > 0 ? `[… earlier log output omitted …]\n${raw}` : raw).trim() || null;
    } finally { fsSync.closeSync(fd); }
  } catch { return null; }
}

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

/** A message of agy's own to the person (a failure of its own, or a hook's `errorMessage`), not its model's: one chunk, whole. */
export const AGY_NOTICE = /^\n\u26a0 [\s\S]*\n$/;

/**
 * What the person's own hook said as it refused a message of theirs (`PreInvocation` with `terminationBehavior`
 * "terminate"), where the turn closed with that notice, `messageId`: agy's transcript has it as the hook's (`SYSTEM_SDK`)
 * right after the message (`message`), which its model was not given. Null for any other notice. One that refuses with no
 * words ends the turn in silence, there too (agy 1.6.3).
 */
export function refusedByHook(session: string, messageId: unknown): { said: string; message: string } | null {
  const steps = readAgyTranscriptSync(session);
  let at = steps.findLastIndex(step => `step-${step.step_index}` === messageId);
  const said: string[] = [];
  for (; steps[at]?.source === 'SYSTEM_SDK'; at--) if (steps[at].type === 'ERROR_MESSAGE') said.unshift(String(steps[at].error ?? ''));
  return said.length && steps[at]?.type === 'USER_INPUT' ? { said: said.join('\n'), message: String(steps[at].content ?? '') } : null;
}

/**
 * Whether a notice that closes a turn says it failed, in whatever words: agy's transcript has a step, by the message's id, for
 * a hook's words and for a reply that reads like a notice, and none for agy's own failure (1.6.3).
 */
export function failedNotice(session: string, messageId: unknown): boolean {
  const steps = readAgyTranscriptSync(session);
  return steps.length > 0 && !steps.some(step => `step-${step.step_index}` === messageId);
}

const agyTranscriptCache = new Map<string, { mtimeMs: number; size: number; steps: AgyTranscriptStep[] }>();

function readAgyTranscriptSync(id: string): AgyTranscriptStep[] {
  const dir = antigravityBrainDir(id);
  if (!dir) return [];
  const file = path.join(dir, AGY_TRANSCRIPT_REL);
  let stat: fsSync.Stats;
  try { stat = fsSync.statSync(file); } catch { return []; }
  const cached = agyTranscriptCache.get(id);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.steps;
  try {
    const steps = parseAgyJsonLines(fsSync.readFileSync(file, 'utf8'));
    if (agyTranscriptCache.size > 64) agyTranscriptCache.clear();
    agyTranscriptCache.set(id, { mtimeMs: stat.mtimeMs, size: stat.size, steps });
    return steps;
  } catch { return []; }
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

function parentReportedSubagentsFromSteps(steps: AgyTranscriptStep[]): Map<string, string> {
  const reports = new Map<string, string>();
  for (const step of steps) {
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

export interface TrackedCliSub {
  id: string; agent: Agent; title: string; command: string; model: string | null;
  startedAt: string; endedAt: string | null; state: TaskInfo['state'];
  bgTaskId: string | null; logPath: string | null; output: string | null; reportedEnd: boolean;
  /** Started to outlast its turn (`IsDaemon`): it ends only where agy says its call did. */
  daemon: boolean;
}

type PromptResult = { stopReason?: string; usage?: Record<string, unknown> } | null;

export interface AgyTrackerContext {
  enabled: boolean;
  workspace: string;
  mcpServers: unknown[];
  startupMs: number;
  getSessionId: () => string | null;
  subWaiting: (id: string) => boolean;
  inTurn: () => boolean;
  send: (msg: Record<string, unknown>) => void;
  request: <T>(method: string, params: Record<string, unknown>, timeoutMs: number | null) => Promise<T>;
  event: WorkerCallbacks['event'];
  tasks: WorkerCallbacks['tasks'];
}

export function createAgySubagentTracker(ctx: AgyTrackerContext) {
  const initialSubIds = new Set<string>();
  const pendingSpawns: PendingAgySpawn[] = [];
  const subs = new Map<string, TrackedAgySub>();
  const cliSubs = new Map<string, TrackedCliSub>();
  // The commands agy keeps running past their turn (`run_command` with `IsDaemon`: a dev server), by tool call, from the
  // call to the update that ends it, which agy sends whenever that is (agy 1.6.3). `step`: its call's step is still open.
  // Any other background command keeps the turn itself open.
  const daemons = new Map<string, { task: TaskInfo; step: boolean; log?: string }>();
  // Those a Stop between turns ends (`endDaemons`): their end is the list's alone, and starts no turn (`daemonStopped`).
  const stoppedDaemons = new Set<string>();
  const stoppedSubs = new Set<string>();
  const loadedSubs = new Set<string>();
  const activeSubPrompts = new Map<string, Promise<PromptResult>>();
  let lastTasksJson = '[]';
  let pollTimer: NodeJS.Timeout | null = null;

  const stopPoll = () => {
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  };

  const emitCliSub = (session: string, sub: TrackedCliSub, final: boolean) => ctx.event({
    type: 'acp', session_id: session, sub: sub.id,
    item: {
      sessionUpdate: 'subagent', id: sub.id, agent: sub.agent, state: final ? sub.state : 'running',
      name: sub.title, type: null, task: sub.command, model: sub.model,
      ...(final ? { output: sub.output } : { startedAt: sub.startedAt }),
    } as unknown as EventItem,
  });

  const finishCliSub = (session: string, cli: TrackedCliSub, state: TaskInfo['state'], output?: string | null, endedAt?: string) => {
    cli.state = state;
    if (output !== undefined) cli.output = output;
    else cli.output ??= cli.logPath ? readLogTailSync(cli.logPath) : null;
    cli.endedAt = endedAt || new Date().toISOString();
    cli.reportedEnd = true;
    emitCliSub(session, cli, true);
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
    const hasBgCli = [...cliSubs.values()].some(cli => !cli.reportedEnd && Boolean(cli.bgTaskId));
    const parentSteps = (subs.size || hasBgCli) ? readAgyTranscriptSync(session) : [];
    const parentReports = subs.size ? parentReportedSubagentsFromSteps(parentSteps) : new Map<string, string>();
    for (const cli of cliSubs.values()) {
      if (cli.reportedEnd || !cli.bgTaskId) continue;
      const doneMarker = `Task id "${cli.bgTaskId}" finished with result:`, idMarker = `Task id "${cli.bgTaskId}"`;
      for (const step of parentSteps) {
        if (step.type !== 'SYSTEM_MESSAGE' || typeof step.content !== 'string') continue;
        const doneAt = step.content.indexOf(doneMarker);
        const killed = doneAt < 0 && step.content.includes(idMarker) && /\b(?:killed|terminated|cancelled|canceled|stopped)\b/i.test(step.content);
        if (doneAt < 0 && !killed) continue;
        const rawBody = (doneAt >= 0 ? step.content.slice(doneAt + doneMarker.length) : step.content).replace(/<\/SYSTEM_MESSAGE>[\s\S]*$/i, '').trim();
        const body = cleanAgyOutput(rawBody) ?? rawBody;
        const exitMatch = /Command exited with code (-?\d+)/.exec(body);
        const exitCode = exitMatch ? Number(exitMatch[1]) : null;
        const logTail = cli.logPath ? readLogTailSync(cli.logPath) : null;
        const output = (body && !/^Command exited with code -?\d+\.?$/.test(body) ? body : null) ?? logTail ?? (body || null);
        finishCliSub(session, cli, killed ? 'stopped' : exitCode !== null && exitCode !== 0 ? 'failed' : 'done', output, typeof step.created_at === 'string' ? step.created_at : undefined);
        break;
      }
    }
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
    const activeList: TaskInfo[] = [
      ...[...subs.values()]
        .filter(sub => !sub.reportedEnd)
        .map((sub): TaskInfo => ({
          id: sub.id, kind: 'agent', title: sub.role || sub.typeName || sub.id.slice(0, 8),
          cwd: sub.workspace ?? ctx.workspace, sub: null, state: ctx.subWaiting(sub.id) ? 'waiting' : 'running',
          stoppable: true, output: false,
          type: sub.typeName, task: sub.task, startedAt: sub.startedAt,
          tools: sub.tools, tokens: sub.tokens, latest: sub.latest, canMessage: true,
        })),
      ...[...cliSubs.values()]
        .filter(cli => !cli.reportedEnd)
        .map((cli): TaskInfo => ({
          id: cli.id, kind: 'agent', agent: cli.agent, title: cli.title,
          cwd: ctx.workspace, sub: null, state: 'running',
          stoppable: false, output: false,
          type: null, task: cli.command, startedAt: cli.startedAt, canMessage: false,
        })),
      ...[...daemons.values()].map(daemon => daemon.task),
    ];
    const nextJson = JSON.stringify(activeList);
    if (nextJson !== lastTasksJson) {
      lastTasksJson = nextJson;
      ctx.tasks(activeList);
    }
    const needsPoll = [...subs.values()].some(sub => !sub.reportedEnd)
      || pendingSpawns.length > 0
      || [...cliSubs.values()].some(cli => !cli.reportedEnd && Boolean(cli.bgTaskId));
    if (needsPoll) {
      if (!pollTimer) {
        pollTimer = setTimeout(() => { pollTimer = null; sync(false); }, 400);
        pollTimer.unref?.();
      }
    } else {
      stopPoll();
    }
  };

  const recordCommandCall = (toolCallId: string, update: Record<string, unknown>, merged: Record<string, unknown>) => {
    const session = ctx.getSessionId();
    if (!ctx.enabled || !session) return;
    const key = `cli:${toolCallId}`;
    let sub = cliSubs.get(key);
    const isCanceled = update.status === 'cancelled' || update.status === 'canceled';
    const over = update.status === 'completed' || update.status === 'failed' || isCanceled;
    if (daemons.has(toolCallId)) {
      // `pending`: it waits for the person's approval, and has not started.
      if (over || update.status === 'pending') { daemons.delete(toolCallId); sync(false); }
      return;
    }
    if (!sub) {
      const input = (merged.rawInput ?? merged.args) as Record<string, unknown> | undefined;
      const command = input && (
        typeof input.CommandLine === 'string' ? input.CommandLine
          : typeof input.command === 'string' ? input.command
          : Array.isArray(input.command) ? input.command.join(' ')
          : typeof input.command_line === 'string' ? input.command_line
          : typeof input.commandLine === 'string' ? input.commandLine
          : ''
      ) || '';
      if (!command.trim()) return;
      const summary = typeof input?.toolSummary === 'string' && input.toolSummary.trim()
        ? input.toolSummary.trim()
        : typeof merged.title === 'string' && merged.title.trim() && merged.title.trim() !== 'run_command' && merged.title.trim() !== command.trim()
          ? merged.title.trim()
          : undefined;
      const detected = detectCrossHarnessCli(command, 'antigravity', summary);
      const daemon = input?.IsDaemon === true && update.status === 'in_progress';
      if (!detected) {
        if (!daemon) return;
        daemons.set(toolCallId, {
          step: true,
          task: {
            id: toolCallId, kind: 'command', title: command.trim(), cwd: typeof input?.Cwd === 'string' ? input.Cwd : ctx.workspace, sub: null,
            state: 'running', stoppable: false, output: true, startedAt: new Date().toISOString(),
          },
        });
        sync(false);
        return;
      }
      sub = {
        id: key, agent: detected.agent, title: detected.label, command: command.trim(), model: detected.model,
        startedAt: new Date().toISOString(), endedAt: null, state: 'running',
        bgTaskId: null, logPath: null, output: null, reportedEnd: false, daemon,
      };
      cliSubs.set(key, sub);
      emitCliSub(session, sub, false);
    }
    if (over && !sub.reportedEnd) {
      const { text, exitCode } = commandOutputText(update, merged);
      const bgMatch = !isCanceled ? BG_TASK_ID_RE.exec(text) : null;
      if (bgMatch) {
        sub.bgTaskId = bgMatch[1].replace(/[.,;:'"]+$/, '');
        const logMatch = BG_TASK_LOG_RE.exec(text);
        if (logMatch) sub.logPath = uriToPath(logMatch[1]) ?? logMatch[1].replace(/[.,;:'"]+$/, '');
      } else {
        finishCliSub(session, sub, isCanceled ? 'stopped' : update.status === 'failed' || (exitCode !== null && exitCode !== 0) ? 'failed' : 'done', cleanAgyOutput(text) ?? (text.trim() || null));
      }
    }
    sync(false);
  };

  const recordManageTask = (update: Record<string, unknown>, merged: Record<string, unknown>) => {
    const session = ctx.getSessionId();
    if (!ctx.enabled || !session || update.status !== 'completed') return;
    const input = (merged.rawInput ?? merged.args) as Record<string, unknown> | undefined;
    const action = String(input?.Action ?? input?.action ?? '').toLowerCase();
    const taskId = typeof input?.TaskId === 'string' ? input.TaskId.trim() : typeof input?.taskId === 'string' ? input.taskId.trim() : '';
    if (action !== 'kill' || !taskId) return;
    let changed = false;
    for (const cli of cliSubs.values()) {
      if (cli.reportedEnd || cli.bgTaskId !== taskId) continue;
      finishCliSub(session, cli, 'stopped');
      changed = true;
    }
    if (changed) sync(false);
  };

  const settleForeground = (interrupted: boolean) => {
    const session = ctx.getSessionId();
    if (!ctx.enabled || !session) return;
    let changed = false;
    // The turn is over and a dev server runs on: its call is done, not cut (`turn.ts` `end` marks an open step interrupted).
    for (const [toolCallId, daemon] of daemons) {
      if (!daemon.step) continue;
      daemon.step = false;
      ctx.event({ type: 'acp', session_id: session, item: { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' } as unknown as EventItem });
    }
    for (const cli of cliSubs.values()) {
      if (cli.reportedEnd || cli.bgTaskId || cli.daemon) continue;
      finishCliSub(session, cli, interrupted ? 'stopped' : 'done');
      changed = true;
    }
    if (changed) sync(false);
  };

  const readCliSubagent = async (id: string): Promise<SubagentRecord[]> => {
    const sub = cliSubs.get(id);
    if (!sub) return [];
    const records: SubagentRecord[] = [{ type: 'message', role: 'user', text: sub.command, at: sub.startedAt }];
    const output = sub.output ?? (sub.logPath ? readLogTailSync(sub.logPath) : null);
    if (output) records.push({ type: 'message', role: 'assistant', text: output, at: sub.endedAt ?? new Date().toISOString() });
    return records;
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

  /** `session/cancel`, sent with no turn of the person's running, ends every background command (agy 1.6.3). */
  const endDaemons = () => { for (const id of daemons.keys()) stoppedDaemons.add(id); };

  // agy has no request that ends one background command: `session/cancel` ends them all, and the turn with them, so it is
  // sent for them only between turns.
  const stopAll = async (options: { sub?: string; agents?: boolean }) => {
    const session = ctx.getSessionId();
    if (!options.sub && !options.agents && daemons.size && session) {
      if (ctx.inTurn()) throw new Error('Antigravity ends its background commands only together with its turn. Stop the turn, or ask it to end the command.');
      endDaemons();
      ctx.send({ method: 'session/cancel', params: { sessionId: session } });
      return;
    }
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

  /** Takes an update of a command a Stop between turns ended (`endDaemons`); false for any other. */
  const daemonStopped = (update: Record<string, unknown>): boolean => {
    const id = String(update.toolCallId ?? '');
    if (!stoppedDaemons.has(id)) return false;
    recordCommandCall(id, update, update);
    return true;
  };

  /** A background command's latest output: agy's own log of it, which its transcript names under the command. */
  const taskOutput = async (session: string, id: string): Promise<string> => {
    const daemon = daemons.get(id);
    if (!daemon) throw new Error('This command is no longer running.');
    // The same command may run twice: each has the first log begun since it was (agy's times are whole seconds) that no other has.
    const steps = daemon.log ? [] : readAgyTranscriptSync(session);
    for (const item of daemons.values()) {
      const since = new Date(Date.parse(item.task.startedAt!) - 1_000).toISOString().slice(0, 19);
      item.log ??= steps.filter(step => String(step.created_at) >= since && String(step.content).includes(`Task Description: ${item.task.title}`))
        .map(step => uriToPath(BG_TASK_LOG_RE.exec(step.content!)?.[1]))
        .find(log => log && ![...daemons.values()].some(other => other.log === log)) ?? undefined;
    }
    return (daemon.log && readLogTailSync(daemon.log)) || '';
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

  return { subs, loadedSubs, stopPoll, sync, recordInvokeCall, recordCommandCall, recordManageTask, settleForeground, readCliSubagent, markExisting, stopTask, stopAll, endDaemons, daemonStopped, taskOutput, messageSubagent };
}
