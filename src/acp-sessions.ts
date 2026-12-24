// An ACP agent's sessions outside a chat's turns, each in a process of its own: listed, read whole, forked and deleted by the
// agent's own methods, and its settings read with no session (`acp-client.ts`).
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { relativeTo } from './acp-antigravity.ts';
import { AcpClient, isRefusal, rejectClientRequests, selectorsOf, sessionCaps, wantsSignIn, type Initialized, type Opened, type RpcMessage } from './acp-client.ts';
import type { AgentSelector, FileChange, StepKind } from './contract.ts';
import { PolyError } from './contract.ts';
import type { SessionRecord } from './session-records.ts';

export interface AcpListedSession {
  id: string;
  title: string;
  folder: string;
  updatedAt: string;
}

export function acpStepKind(kind: unknown): StepKind {
  switch (kind) {
    case 'execute': return 'command';
    case 'edit':
    case 'delete':
    case 'move': return 'file-change';
    case 'search': return 'search';
    default: return 'tool';
  }
}

export function acpTextFromContent(content: unknown): string | null {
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

export function acpFilesFromUpdate(update: Record<string, unknown>, cwd: string): FileChange[] {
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
 * (`docs/rfds/session-options.mdx`); else, only with `probe`, for an agent shown to list no session it opened and left
 * unused, a `session/new`. Only the user can request deletion.
 * `none` where its `initialize` offers none of these; null where it speaks no protocol 1; an agent's refusal is
 * thrown in its own words.
 */
export async function readAcpSettings(agent: string, bin: string, args: string[], cwd: string, { probe = false }: { probe?: boolean } = {}):
  Promise<{ from: 'options' | 'probe'; selectors: AgentSelector[] } | { from: 'none' } | null> {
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
    if (!probe) return { from: 'none' };
    return { from: 'probe', selectors: read(await client.request<Opened | null>('session/new', { cwd, mcpServers: [] }, 30_000)) };
  } finally {
    await client.end();
  }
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

/** Where Antigravity's `session/fork` cuts the session: after the message it names so (`messageId`, agy 1.6.3); without one, at its end. */
export const forkPoint = (messageId?: string | null) => (messageId ? { _meta: { jetbrains: { air: { fork: { messageId } } } } } : {});

/**
 * Forks an ACP session natively via `session/fork` when the agent advertises `sessionCapabilities.fork`, at `messageId`
 * where one is given (Antigravity's). Returns `{ supported: false }` when the agent does not advertise fork, or refuses this one
 * for anything but a sign-in (`notOpened`), so the caller falls back to a new session with the switch note.
 */
export async function forkAcpSession(
  agent: string, bin: string, args: string[], sessionId: string, cwd: string, messageId?: string,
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
      forked = await client.request<Opened | null>('session/fork', { sessionId, cwd, mcpServers: [], ...forkPoint(messageId) }, 30_000);
    } catch (error) {
      if (isRefusal(error) && !wantsSignIn(error)) return { supported: false };
      throw error;
    }
    if (typeof forked?.sessionId !== 'string' || !forked.sessionId) throw new Error('The agent forked no session: it sent no session id.');
    return { supported: true, sessionId: forked.sessionId };
  } finally {
    client.close();
  }
}
