#!/usr/bin/env node
// Thin stdio Agent Client Protocol (ACP v1) adapter for NVIDIA's `noca-agent` CLI (`agent/`).
// Bridges ACP JSON-RPC 2.0 (`initialize`, `session/new`, `session/load`, `session/list`, `session/set_mode`,
// `session/prompt`, `session/cancel`, `session/request_permission`) to `noca-agent` subcommands (`config`, `list`,
// `run`, `status`, `result`, `events`, `respond`, `resume`, `replan`, `pause`, `stop`) without reading credentials,
// auto-loading untrusted workspace configs, opening network ports, or injecting Poly instructions into prompts.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { withBinaryPath } from '../binaries.ts';

const execFileAsync = promisify(execFile);

const MAX_LINE_BYTES = 16 * 1024 * 1024;
const CLI_SHORT_TIMEOUT_MS = 30_000;
const EVENT_POLL_MS = 500;
const MAX_TASK_ID_LEN = 128;
const VALID_TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

interface AdapterConfig {
  bin: string;
  configPath: string | null;
  stateDir: string | null;
}

interface RpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface CliEnvelope {
  command?: string | null;
  task_id?: string | null;
  ok?: boolean;
  data?: Record<string, unknown>;
  error?: { code?: string; message?: string; retryable?: boolean };
}

interface PendingClientCall {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

interface PendingInputReq {
  id: string;
  payload: Record<string, unknown>;
  isApproval: boolean;
}

interface SessionState {
  sessionId: string;
  activeTaskId: string;
  turnCount: number;
  cwd: string;
  mode: 'sequential' | 'parallel';
  started: boolean;
  lastEventSeq: number;
  lastPlan: unknown;
  stepStatuses: Map<string, string>;
  running: boolean;
  cancelled: boolean;
  activeChild: ChildProcess | null;
  activePermCancel: (() => void) | null;
}

function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function parseArgs(argv: string[]): AdapterConfig {
  let bin = 'noca-agent';
  let configPath: string | null = null;
  let stateDir: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--bin' && argv[i + 1]) {
      bin = argv[i + 1];
      i += 1;
    } else if (arg === '--config' && argv[i + 1]) {
      configPath = argv[i + 1];
      i += 1;
    } else if (arg === '--state-dir' && argv[i + 1]) {
      stateDir = argv[i + 1];
      i += 1;
    }
  }
  return { bin, configPath, stateDir };
}

/**
 * Resolves explicit `--config`, `NOCA_AGENT_CONFIG`, or user home `~/.noca/agent.toml` without reading any secret
 * values. Never auto-discovers `agent.toml` inside the project `cwd` so an untrusted repository cannot hijack
 * MCP commands, model endpoints, or service URLs.
 */
function resolveConfigPath(explicit: string | null, env: NodeJS.ProcessEnv): string | null {
  if (explicit) return explicit;
  if (env.NOCA_AGENT_CONFIG?.trim()) return env.NOCA_AGENT_CONFIG.trim();
  const inHome = path.join(os.homedir(), '.noca', 'agent.toml');
  try {
    if (fs.statSync(inHome).isFile()) return inHome;
  } catch { /* absent */ }
  return null;
}

function baseCliArgs(cfg: AdapterConfig, env: NodeJS.ProcessEnv): string[] {
  const args: string[] = [];
  const configFile = resolveConfigPath(cfg.configPath, env);
  if (configFile) args.push(`--config=${configFile}`);
  const stateDir = cfg.stateDir || env.NOCA_AGENT_STATE_DIR?.trim() || null;
  if (stateDir) args.push(`--state-dir=${stateDir}`);
  return args;
}

/** Builds a bounded `<= 128`-char task ID matching NOCA's `identifier` regex without colliding with existing tasks. */
function nextTurnTaskId(sessionId: string, startTurn: number, existing: ReadonlySet<string>): { taskId: string; turnCount: number } {
  for (let turn = Math.max(2, startTurn); turn < startTurn + 10_000; turn += 1) {
    const suffix = `-t${turn}`;
    const prefix = sessionId.slice(0, Math.max(1, MAX_TASK_ID_LEN - suffix.length));
    const candidate = `${prefix}${suffix}`;
    if (VALID_TASK_ID.test(candidate) && !existing.has(candidate)) {
      return { taskId: candidate, turnCount: turn };
    }
  }
  const fallback = `poly-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  return { taskId: fallback, turnCount: startTurn + 1 };
}

function parseEnvelope(stdout: string, stderr: string, fallbackCmd: string): CliEnvelope {
  const lines = stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]) as CliEnvelope;
      if (parsed && typeof parsed === 'object' && typeof parsed.ok === 'boolean') return parsed;
    } catch { /* ignore non-JSON prelude */ }
  }
  const detail = stderr.trim() || stdout.trim() || `${fallbackCmd} produced no structured output`;
  return { command: fallbackCmd, ok: false, error: { code: 'invalid_output', message: detail } };
}

async function runCliJson(
  cfg: AdapterConfig,
  cwd: string,
  subArgs: string[],
  timeoutMs = CLI_SHORT_TIMEOUT_MS,
): Promise<CliEnvelope> {
  const fullArgs = [...baseCliArgs(cfg, process.env), ...subArgs];
  const env = withBinaryPath(cfg.bin, process.env);
  try {
    const { stdout, stderr } = await execFileAsync(cfg.bin, fullArgs, {
      cwd,
      env,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
    return parseEnvelope(stdout, stderr, subArgs[0] || 'noca-agent');
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string; code?: string };
    if (err.stdout) {
      const parsed = parseEnvelope(err.stdout, err.stderr || '', subArgs[0] || 'noca-agent');
      if (typeof parsed.ok === 'boolean') return parsed;
    }
    return {
      command: subArgs[0] || 'noca-agent',
      ok: false,
      error: { code: err.code || 'cli_failed', message: err.stderr?.trim() || err.message || 'noca-agent failed' },
    };
  }
}

function spawnCliJson(
  cfg: AdapterConfig,
  cwd: string,
  subArgs: string[],
  onSpawn?: (child: ChildProcess) => void,
): Promise<CliEnvelope> {
  return new Promise(resolve => {
    const fullArgs = [...baseCliArgs(cfg, process.env), ...subArgs];
    const env = withBinaryPath(cfg.bin, process.env);
    const child = spawn(cfg.bin, fullArgs, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    onSpawn?.(child);
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < MAX_LINE_BYTES) stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < 256 * 1024) stderr += chunk;
    });
    child.on('error', err => {
      resolve({ command: subArgs[0] || 'noca-agent', ok: false, error: { code: 'spawn_failed', message: err.message } });
    });
    child.on('close', () => {
      resolve(parseEnvelope(stdout, stderr, subArgs[0] || 'noca-agent'));
    });
  });
}

function promptTextOf(params: Record<string, unknown>): string {
  const blocks = Array.isArray(params.prompt) ? params.prompt : [];
  const parts: string[] = [];
  for (const raw of blocks) {
    const block = asObj(raw);
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text.trim());
    } else if (block.type === 'resource' && block.resource && typeof block.resource === 'object') {
      const res = asObj(block.resource);
      if (typeof res.text === 'string' && res.text.trim()) parts.push(res.text.trim());
    }
  }
  return parts.join('\n\n').trim();
}

function mapStepStatus(status: unknown): 'pending' | 'in_progress' | 'completed' {
  if (status === 'completed' || status === 'succeeded') return 'completed';
  if (status === 'running' || status === 'in_progress') return 'in_progress';
  return 'pending';
}

function formatPlanEntries(
  plan: unknown,
  steps: unknown,
  stepStatuses?: Map<string, string>,
): Array<{ content: string; status: 'pending' | 'in_progress' | 'completed'; priority: string }> {
  const statusById = new Map<string, string>(stepStatuses);
  if (Array.isArray(steps)) {
    for (const raw of steps) {
      if (typeof raw === 'string' && raw) {
        statusById.set(raw, 'completed');
        continue;
      }
      const s = asObj(raw);
      const id = typeof s.step_id === 'string' ? s.step_id : typeof s.id === 'string' ? s.id : '';
      if (id && typeof s.status === 'string') statusById.set(id, s.status);
    }
  }
  const rawSteps = Array.isArray(plan)
    ? plan
    : Array.isArray(asObj(plan).steps)
      ? (asObj(plan).steps as unknown[])
      : [];
  const entries: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed'; priority: string }> = [];
  for (const raw of rawSteps) {
    const item = asObj(raw);
    const id = typeof item.id === 'string' ? item.id : '';
    const desc = typeof item.description === 'string' ? item.description.trim()
      : typeof item.title === 'string' ? item.title.trim()
      : id;
    if (!desc) continue;
    const profile = typeof item.profile === 'string' && item.profile ? `[${item.profile}] ` : '';
    entries.push({
      content: `${profile}${desc}`,
      status: mapStepStatus(statusById.get(id) ?? item.status),
      priority: 'medium',
    });
  }
  return entries;
}

function formatFinalAnswer(data: Record<string, unknown>): string {
  const final = asObj(data.final);
  const lines: string[] = [];
  if (typeof final.conclusion === 'string' && final.conclusion.trim()) lines.push(final.conclusion.trim());
  else if (typeof final.summary === 'string' && final.summary.trim()) lines.push(final.summary.trim());
  else if (typeof final.answer === 'string' && final.answer.trim()) lines.push(final.answer.trim());
  else if (typeof final.reason === 'string' && final.reason.trim()) lines.push(final.reason.trim());

  const reqs = Array.isArray(final.requirements) ? final.requirements : [];
  if (reqs.length) {
    const items = reqs
      .map(r => {
        const rec = asObj(r);
        const reqText = typeof rec.requirement === 'string' ? rec.requirement
          : typeof rec.requirement_id === 'string' ? rec.requirement_id : '';
        const st = typeof rec.status === 'string' ? rec.status : '';
        if (!reqText) return null;
        return `- ${reqText}${st ? ` (${st})` : ''}`;
      })
      .filter((x): x is string => Boolean(x));
    if (items.length) lines.push(items.join('\n'));
  }

  if (!lines.length && Array.isArray(data.steps)) {
    for (const raw of data.steps) {
      const step = asObj(raw);
      const out = asObj(step.output);
      if (typeof out.conclusion === 'string' && out.conclusion.trim()) {
        lines.push(out.conclusion.trim());
      } else if (typeof out.summary === 'string' && out.summary.trim()) {
        lines.push(out.summary.trim());
      }
    }
  }

  const status = typeof data.status === 'string' ? data.status : 'completed';
  return lines.join('\n\n') || `Task ${status}.`;
}

function findPendingInputs(data: Record<string, unknown>): PendingInputReq[] {
  const reqs = Array.isArray(data.requests) ? data.requests : [];
  const pending: PendingInputReq[] = [];
  for (const raw of reqs) {
    const req = asObj(raw);
    if (req.kind === 'input' && req.status === 'pending' && typeof req.id === 'string' && req.id) {
      const payload = asObj(req.payload);
      const approvals = Array.isArray(payload.approvals) ? payload.approvals : [];
      pending.push({ id: req.id, payload, isApproval: approvals.length > 0 });
    }
  }
  return pending;
}

function formatQuestion(payload: Record<string, unknown>): string {
  if (typeof payload.question === 'string' && payload.question.trim()) return payload.question.trim();
  if (typeof payload.message === 'string' && payload.message.trim()) return payload.message.trim();
  if (typeof payload.prompt === 'string' && payload.prompt.trim()) return payload.prompt.trim();
  return `NOCA Agent needs your input:\n\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
}

function formatApprovalTitle(payload: Record<string, unknown>): string {
  const approvals = Array.isArray(payload.approvals) ? payload.approvals : [];
  const names = approvals
    .map(item => {
      const rec = asObj(item);
      return typeof rec.tool === 'string' ? rec.tool
        : typeof rec.tool_name === 'string' ? rec.tool_name
        : typeof rec.name === 'string' ? rec.name
        : '';
    })
    .filter(Boolean);
  if (names.length) return `Approve NOCA tool: ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` (+${names.length - 3})` : ''}`;
  if (typeof payload.reason === 'string' && payload.reason.trim()) return payload.reason.trim();
  return 'Approve NOCA tool execution';
}

export function startNocaAcpServer(cfg: AdapterConfig): void {
  const sessions = new Map<string, SessionState>();
  const clientPending = new Map<number, PendingClientCall>();
  let nextClientId = 1;

  const send = (msg: Record<string, unknown>): void => {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
  };

  const notifyUpdate = (sessionId: string, update: Record<string, unknown>): void => {
    send({ method: 'session/update', params: { sessionId, update } });
  };

  const requestClient = (method: string, params: Record<string, unknown>): { promise: Promise<unknown>; cancel: () => void } => {
    const id = nextClientId++;
    let settled = false;
    let rejectFn: ((error: Error) => void) | null = null;
    const promise = new Promise<unknown>((resolve, reject) => {
      rejectFn = reject;
      clientPending.set(id, {
        resolve: value => { if (!settled) { settled = true; resolve(value); } },
        reject: error => { if (!settled) { settled = true; reject(error); } },
      });
      send({ id, method, params });
    });
    const cancel = () => {
      if (settled) return;
      settled = true;
      clientPending.delete(id);
      rejectFn?.(new Error('cancelled'));
    };
    return { promise, cancel };
  };

  const emitChunk = (sessionId: string, kind: 'user_message_chunk' | 'agent_message_chunk' | 'agent_thought_chunk', text: string): void => {
    if (!text) return;
    notifyUpdate(sessionId, { sessionUpdate: kind, content: { type: 'text', text } });
  };

  const latestEventSeqOf = async (cwd: string, taskId: string): Promise<number> => {
    let cursor = 0;
    for (let page = 0; page < 20; page += 1) {
      const env = await runCliJson(cfg, cwd, [
        'events', `--task-id=${taskId}`, `--after=${cursor}`, '--limit=1000',
      ], 10_000);
      if (!env.ok || !env.data) break;
      const events = Array.isArray(env.data.events) ? env.data.events : [];
      if (!events.length) break;
      let maxSeq = cursor;
      for (const raw of events) {
        const seq = typeof asObj(raw).seq === 'number' ? (asObj(raw).seq as number) : 0;
        if (seq > maxSeq) maxSeq = seq;
      }
      if (maxSeq <= cursor) break;
      cursor = maxSeq;
      if (events.length < 1000) break;
    }
    return cursor;
  };

  const listTaskIds = async (cwd: string): Promise<Set<string>> => {
    const res = await runCliJson(cfg, cwd, ['list'], 15_000);
    const ids = new Set<string>();
    const tasks = Array.isArray(res.data?.tasks) ? res.data.tasks : [];
    for (const raw of tasks) {
      const tid = typeof asObj(raw).task_id === 'string' ? (asObj(raw).task_id as string) : '';
      if (tid) ids.add(tid);
    }
    return ids;
  };

  const streamEvents = async (session: SessionState): Promise<void> => {
    const env = await runCliJson(cfg, session.cwd, [
      'events', `--task-id=${session.activeTaskId}`, `--after=${session.lastEventSeq}`, '--limit=100',
    ], 10_000);
    if (!env.ok || !env.data) return;
    const events = Array.isArray(env.data.events) ? env.data.events : [];
    for (const raw of events) {
      const ev = asObj(raw);
      const seq = typeof ev.seq === 'number' ? ev.seq : 0;
      if (seq > session.lastEventSeq) session.lastEventSeq = seq;
      const kind = typeof ev.kind === 'string' ? ev.kind : '';
      // `noca_agent.store.Store.events()` emits `{"seq", "kind", "data"}` (accept `payload` fallback too).
      const payload = asObj(ev.data ?? ev.payload);
      if (kind === 'progress') {
        if (payload.plan !== undefined) session.lastPlan = payload.plan;
        if (Array.isArray(payload.started_steps)) {
          for (const sid of payload.started_steps) {
            if (typeof sid === 'string' && sid) session.stepStatuses.set(sid, 'in_progress');
          }
        }
        if (Array.isArray(payload.steps)) {
          for (const s of payload.steps) {
            if (typeof s === 'string' && s) session.stepStatuses.set(s, 'completed');
            else {
              const obj = asObj(s);
              const id = typeof obj.step_id === 'string' ? obj.step_id : typeof obj.id === 'string' ? obj.id : '';
              if (id && typeof obj.status === 'string') session.stepStatuses.set(id, obj.status);
            }
          }
        }
        const entries = formatPlanEntries(session.lastPlan, payload.steps, session.stepStatuses);
        if (entries.length) notifyUpdate(session.sessionId, { sessionUpdate: 'plan', entries });
        const reason = typeof payload.reason === 'string' ? payload.reason : '';
        if (reason && reason !== 'steps_settled') {
          emitChunk(session.sessionId, 'agent_thought_chunk', `State: ${payload.status || 'running'} (${reason})\n`);
        }
      } else if (kind === 'audit' && typeof payload.tool === 'string') {
        const auditEvent = typeof payload.event === 'string' ? payload.event : '';
        const callId = typeof payload.call_id === 'string' && payload.call_id ? payload.call_id : `noca-ev-${seq}`;
        if (auditEvent === 'tool_started') {
          notifyUpdate(session.sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId: callId,
            title: payload.tool,
            kind: 'other',
            status: 'in_progress',
            rawInput: payload.arguments ?? payload,
          });
        } else if (auditEvent === 'tool_finished') {
          notifyUpdate(session.sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: callId,
            title: payload.tool,
            status: 'completed',
            rawOutput: payload.result,
          });
        } else if (auditEvent === 'tool_error' || auditEvent === 'tool_validation_error') {
          notifyUpdate(session.sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: callId,
            title: payload.tool,
            status: 'failed',
            rawOutput: { error: payload.error },
          });
        } else {
          notifyUpdate(session.sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId: callId,
            title: payload.tool,
            kind: 'other',
            status: 'completed',
            rawInput: payload.arguments ?? payload,
          });
        }
      }
    }
  };

  const runTaskAttempt = async (session: SessionState, subArgs: string[]): Promise<CliEnvelope> => {
    if (session.cancelled) {
      return { command: subArgs[0] || 'noca-agent', task_id: session.activeTaskId, ok: true, data: { status: 'paused' } };
    }
    let polling = false;
    const timer = setInterval(() => {
      if (polling || session.cancelled) return;
      polling = true;
      void streamEvents(session).finally(() => { polling = false; });
    }, EVENT_POLL_MS);
    try {
      const result = await spawnCliJson(cfg, session.cwd, subArgs, child => {
        session.activeChild = child;
        if (session.cancelled && child.exitCode === null) {
          try { child.kill('SIGINT'); } catch { /* ignore */ }
        }
      });
      if (!session.cancelled) await streamEvents(session);
      return result;
    } finally {
      clearInterval(timer);
      session.activeChild = null;
    }
  };

  const probeConfig = async (cwd: string): Promise<{ model: string | null }> => {
    const res = await runCliJson(cfg, cwd, ['config'], 10_000);
    if (!res.ok || !res.data) return { model: null };
    const models = asObj(res.data.models);
    const def = asObj(models.default);
    const model = typeof def.model === 'string' && def.model.trim() ? def.model.trim() : null;
    return { model };
  };

  const buildSessionOpened = (session: SessionState, modelName: string | null): Record<string, unknown> => ({
    sessionId: session.sessionId,
    modes: {
      currentModeId: session.mode,
      availableModes: [
        { id: 'sequential', name: 'Sequential', description: 'Run planned steps one at a time.' },
        { id: 'parallel', name: 'Parallel', description: 'Run independent planned steps concurrently.' },
      ],
    },
    ...(modelName ? {
      models: {
        currentModelId: modelName,
        availableModels: [{ modelId: modelName, name: modelName }],
      },
    } : {}),
  });

  const handleRequest = async (id: number | string, method: string, params: Record<string, unknown>): Promise<void> => {
    try {
      if (method === 'initialize') {
        send({
          id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'noca-agent', version: '0.1.0' },
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: false, embeddedContext: true },
              sessionCapabilities: { list: {}, load: {} },
            },
          },
        });
        return;
      }

      if (method === 'session/new') {
        const cwd = typeof params.cwd === 'string' && path.isAbsolute(params.cwd) ? params.cwd : process.cwd();
        const sessionId = `poly-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        const session: SessionState = {
          sessionId,
          activeTaskId: sessionId,
          turnCount: 0,
          cwd,
          mode: 'sequential',
          started: false,
          lastEventSeq: 0,
          lastPlan: null,
          stepStatuses: new Map(),
          running: false,
          cancelled: false,
          activeChild: null,
          activePermCancel: null,
        };
        sessions.set(sessionId, session);
        const { model } = await probeConfig(cwd);
        send({ id, result: buildSessionOpened(session, model) });
        return;
      }

      if (method === 'session/list') {
        const cwd = typeof params.cwd === 'string' && path.isAbsolute(params.cwd) ? params.cwd : process.cwd();
        const res = await runCliJson(cfg, cwd, ['list'], 15_000);
        if (!res.ok) {
          send({ id, result: { sessions: [] } });
          return;
        }
        const tasks = Array.isArray(res.data?.tasks) ? res.data.tasks : [];
        const listed = tasks
          .map(raw => {
            const t = asObj(raw);
            const tid = typeof t.task_id === 'string' ? t.task_id : '';
            if (!tid) return null;
            const query = typeof t.query === 'string' ? t.query.trim() : '';
            return { sessionId: tid, cwd, title: query.slice(0, 120) || tid };
          })
          .filter((x): x is { sessionId: string; cwd: string; title: string } => x !== null);
        send({ id, result: { sessions: listed } });
        return;
      }

      if (method === 'session/load') {
        const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
        if (!VALID_TASK_ID.test(sessionId)) {
          send({ id, error: { code: -32602, message: 'Invalid NOCA task sessionId.' } });
          return;
        }
        const cwd = typeof params.cwd === 'string' && path.isAbsolute(params.cwd) ? params.cwd : process.cwd();
        // Discover any follow-up turn tasks (`${prefix}-t<N>`) belonging to this session so reload resumes the latest turn.
        const existingIds = await listTaskIds(cwd);
        let activeTaskId = sessionId;
        let maxTurn = 1;
        for (const tid of existingIds) {
          const match = /-t(\d+)$/.exec(tid);
          if (!match) continue;
          const turnNum = Number(match[1]);
          const suffix = `-t${turnNum}`;
          const expectedPrefix = sessionId.slice(0, Math.max(1, MAX_TASK_ID_LEN - suffix.length));
          if (tid === `${expectedPrefix}${suffix}` && turnNum > maxTurn) {
            maxTurn = turnNum;
            activeTaskId = tid;
          }
        }
        const res = await runCliJson(cfg, cwd, ['result', `--task-id=${activeTaskId}`], 15_000);
        if (!res.ok || !res.data) {
          send({ id, error: { code: -32004, message: res.error?.message || `No conversation found with session ID ${sessionId}` } });
          return;
        }
        const data = res.data;
        const mode = data.mode === 'parallel' ? 'parallel' : 'sequential';
        const lastEventSeq = await latestEventSeqOf(cwd, activeTaskId);
        const session: SessionState = {
          sessionId,
          activeTaskId,
          turnCount: maxTurn,
          cwd,
          mode,
          started: true,
          lastEventSeq,
          lastPlan: data.plan ?? null,
          stepStatuses: new Map(),
          running: false,
          cancelled: false,
          activeChild: null,
          activePermCancel: null,
        };
        sessions.set(sessionId, session);
        if (typeof data.query === 'string' && data.query.trim()) {
          emitChunk(sessionId, 'user_message_chunk', data.query.trim());
        }
        const entries = formatPlanEntries(data.plan, data.steps);
        if (entries.length) notifyUpdate(sessionId, { sessionUpdate: 'plan', entries });
        const pendingQuestion = findPendingInputs(data).find(req => !req.isApproval);
        if (pendingQuestion) {
          emitChunk(sessionId, 'agent_message_chunk', formatQuestion(pendingQuestion.payload));
        } else if (data.final || data.status === 'succeeded' || data.status === 'failed' || data.status === 'stopped') {
          emitChunk(sessionId, 'agent_message_chunk', formatFinalAnswer(data));
        }
        const { model } = await probeConfig(cwd);
        send({ id, result: buildSessionOpened(session, model) });
        return;
      }

      if (method === 'session/set_mode') {
        const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
        const modeId = params.modeId === 'parallel' ? 'parallel' : params.modeId === 'sequential' ? 'sequential' : null;
        const session = sessions.get(sessionId);
        if (!session) { send({ id, error: { code: -32602, message: 'Unknown sessionId.' } }); return; }
        if (!modeId) { send({ id, error: { code: -32602, message: 'Mode must be sequential or parallel.' } }); return; }
        session.mode = modeId;
        send({ id, result: {} });
        return;
      }

      if (method === 'session/prompt') {
        const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
        const session = sessions.get(sessionId);
        if (!session) { send({ id, error: { code: -32602, message: 'Unknown sessionId.' } }); return; }
        if (session.running) { send({ id, error: { code: -32603, message: 'A turn is already running for this session.' } }); return; }
        const text = promptTextOf(params);
        if (!text) { send({ id, error: { code: -32602, message: 'Prompt text is empty.' } }); return; }

        session.running = true;
        session.cancelled = false;
        const approveTools = process.env.NOCA_ACP_APPROVE_TOOLS === '1';

        try {
          let runRes: CliEnvelope;
          if (!session.started) {
            const runArgs = ['run', `--task-id=${session.activeTaskId}`, `--query=${text}`, `--mode=${session.mode}`];
            if (approveTools) runArgs.push('--approve-tools');
            session.started = true;
            session.turnCount = 1;
            runRes = await runTaskAttempt(session, runArgs);
          } else {
            const st = await runCliJson(cfg, session.cwd, ['status', `--task-id=${session.activeTaskId}`], 15_000);
            if (session.cancelled) {
              send({ id, result: { stopReason: 'cancelled' } });
              return;
            }
            const curStatus = typeof st.data?.status === 'string' ? st.data.status : '';
            const pendingInputs = st.data ? findPendingInputs(st.data) : [];
            const pendingQuestion = pendingInputs.find(req => !req.isApproval);
            if (curStatus === 'awaiting_input' && pendingQuestion) {
              const ans = await runCliJson(cfg, session.cwd, [
                'respond', `--task-id=${session.activeTaskId}`, `--request-id=${pendingQuestion.id}`, `--answer=${text}`,
              ]);
              if (!ans.ok) throw new Error(ans.error?.message || 'Could not record answer for NOCA Agent.');
              if (session.cancelled) {
                send({ id, result: { stopReason: 'cancelled' } });
                return;
              }
              runRes = await runTaskAttempt(session, ['resume', `--task-id=${session.activeTaskId}`]);
            } else if (curStatus === 'succeeded' || curStatus === 'failed' || curStatus === 'stopped' || !st.ok) {
              const existingIds = await listTaskIds(session.cwd);
              if (session.cancelled) {
                send({ id, result: { stopReason: 'cancelled' } });
                return;
              }
              const next = nextTurnTaskId(session.sessionId, session.turnCount + 1, existingIds);
              session.turnCount = next.turnCount;
              session.activeTaskId = next.taskId;
              session.lastEventSeq = 0;
              session.lastPlan = null;
              session.stepStatuses.clear();
              const runArgs = ['run', `--task-id=${session.activeTaskId}`, `--query=${text}`, `--mode=${session.mode}`];
              if (approveTools) runArgs.push('--approve-tools');
              runRes = await runTaskAttempt(session, runArgs);
            } else {
              const rep = await runCliJson(cfg, session.cwd, [
                'replan', `--task-id=${session.activeTaskId}`, `--message=${text}`,
              ]);
              if (!rep.ok) throw new Error(rep.error?.message || 'Could not queue replan for NOCA Agent.');
              if (session.cancelled) {
                send({ id, result: { stopReason: 'cancelled' } });
                return;
              }
              runRes = await runTaskAttempt(session, ['resume', `--task-id=${session.activeTaskId}`]);
            }
          }

          // Interactive approval loop: answer ALL pending approvals (parallel mode may emit >1) before resuming,
          // and never call `resume` while a non-approval user question is also pending (`unanswered_input`).
          while (!session.cancelled && runRes.ok && runRes.data?.status === 'awaiting_input') {
            const pendingAll = findPendingInputs(runRes.data);
            const approvals = pendingAll.filter(req => req.isApproval);
            const questions = pendingAll.filter(req => !req.isApproval);
            if (!approvals.length) break;

            for (const req of approvals) {
              if (session.cancelled) break;
              const perm = requestClient('session/request_permission', {
                sessionId: session.sessionId,
                toolCall: {
                  toolCallId: req.id,
                  title: formatApprovalTitle(req.payload),
                  kind: 'other',
                  rawInput: req.payload,
                },
                options: [
                  { optionId: 'approve', name: 'Approve', kind: 'allow_once' },
                  { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
                ],
              });
              session.activePermCancel = perm.cancel;
              let decision: 'approve' | 'deny' | 'cancelled' = 'cancelled';
              try {
                const answer = asObj(await perm.promise);
                const outcome = asObj(answer.outcome);
                if (outcome.outcome === 'selected') {
                  decision = outcome.optionId === 'approve' ? 'approve' : 'deny';
                }
              } catch {
                decision = 'cancelled';
              } finally {
                session.activePermCancel = null;
              }
              if (session.cancelled || decision === 'cancelled') {
                session.cancelled = true;
                break;
              }
              const resp = await runCliJson(cfg, session.cwd, [
                'respond', `--task-id=${session.activeTaskId}`, `--request-id=${req.id}`, `--decision=${decision}`,
              ]);
              if (!resp.ok) throw new Error(resp.error?.message || 'Could not record NOCA approval decision.');
            }

            if (session.cancelled || questions.length > 0) break;
            runRes = await runTaskAttempt(session, ['resume', `--task-id=${session.activeTaskId}`]);
          }

          if (session.cancelled) {
            send({ id, result: { stopReason: 'cancelled' } });
            return;
          }

          if (!runRes.ok) {
            const errCode = runRes.error?.code || 'noca_error';
            const errMsg = runRes.error?.message || 'NOCA Agent failed.';
            send({ id, error: { code: -32000, message: `noca-agent (${errCode}): ${errMsg}` } });
            return;
          }

          const data = asObj(runRes.data);
          const entries = formatPlanEntries(data.plan, data.steps, session.stepStatuses);
          if (entries.length) notifyUpdate(session.sessionId, { sessionUpdate: 'plan', entries });

          const status = typeof data.status === 'string' ? data.status : '';
          if (status === 'failed') {
            send({ id, error: { code: -32000, message: formatFinalAnswer(data) } });
            return;
          }
          if (status === 'stopped' || status === 'interrupted') {
            emitChunk(session.sessionId, 'agent_message_chunk', formatFinalAnswer(data));
            send({ id, result: { stopReason: 'cancelled' } });
            return;
          }

          const pendingQuestion = findPendingInputs(data).find(req => !req.isApproval);
          if (status === 'awaiting_input' && pendingQuestion) {
            emitChunk(session.sessionId, 'agent_message_chunk', formatQuestion(pendingQuestion.payload));
          } else {
            emitChunk(session.sessionId, 'agent_message_chunk', formatFinalAnswer(data));
          }
          send({ id, result: { stopReason: 'end_turn' } });
        } catch (error) {
          if (session.cancelled) {
            send({ id, result: { stopReason: 'cancelled' } });
          } else {
            send({ id, error: { code: -32000, message: (error as Error).message } });
          }
        } finally {
          session.running = false;
        }
        return;
      }

      send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
    } catch (error) {
      send({ id, error: { code: -32603, message: (error as Error).message } });
    }
  };

  const handleCancel = (params: Record<string, unknown>): void => {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    const session = sessions.get(sessionId);
    if (!session) return;
    session.cancelled = true;
    session.activePermCancel?.();
    void runCliJson(cfg, session.cwd, ['pause', `--task-id=${session.activeTaskId}`], 10_000).catch(() => {});
    const child = session.activeChild;
    if (child && child.exitCode === null) {
      try { child.kill('SIGINT'); } catch { /* ignore */ }
      setTimeout(() => {
        if (child.exitCode === null) {
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
        }
      }, 2_000).unref();
    }
  };

  const shutdownAll = (): void => {
    for (const session of sessions.values()) {
      session.cancelled = true;
      session.activePermCancel?.();
      if (session.activeChild && session.activeChild.exitCode === null) {
        try { session.activeChild.kill('SIGTERM'); } catch { /* ignore */ }
      }
    }
    process.exit(0);
  };

  const handleLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: RpcMessage;
    try {
      msg = JSON.parse(trimmed) as RpcMessage;
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    // Client response to an agent-initiated request (e.g. `session/request_permission`).
    if (msg.method === undefined && typeof msg.id === 'number' && clientPending.has(msg.id)) {
      const pending = clientPending.get(msg.id)!;
      clientPending.delete(msg.id);
      if (msg.error) pending.reject(new Error(msg.error.message || 'Client RPC error'));
      else pending.resolve(msg.result);
      return;
    }
    if (msg.method === 'session/cancel') {
      handleCancel(asObj(msg.params));
      return;
    }
    if (typeof msg.method === 'string' && msg.id !== undefined) {
      void handleRequest(msg.id, msg.method, asObj(msg.params));
    }
  };

  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk;
    if (Buffer.byteLength(buffer, 'utf8') > MAX_LINE_BYTES) {
      process.stderr.write('noca-acp: incoming JSON-RPC frame exceeded size limit.\n');
      process.exit(1);
    }
    for (;;) {
      const nl = buffer.indexOf('\n');
      if (nl < 0) break;
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      handleLine(line);
    }
  });
  process.stdin.on('end', shutdownAll);
  process.on('SIGTERM', shutdownAll);
  process.on('SIGINT', shutdownAll);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startNocaAcpServer(parseArgs(process.argv.slice(2)));
}
