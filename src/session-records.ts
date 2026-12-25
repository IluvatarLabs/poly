// A CLI session's records normalized into chat records: what History reads of a session it shows or
// brings in (`src/importer.ts`, `readSession`), and what a sub-agent's tab reads of its sub-agent (`src/claude.ts`
// `readClaudeSubagent`, `src/codex.ts` `readSteps`), read one way. A module of pure reads, with nothing that runs as it
// loads: the providers' workers import it, where `src/importer.ts`, a child of the engine's own, answers the engine's
// messages as its calls once loaded (the cause of the worker's crash this module was made for, 2026-12-03).
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import type { CodexClient } from './codex.ts';
import type { FileChange, StepKind } from './contract.ts';
import { claudeHome } from '../server/explorer.ts';

/** An item of a thread's turn as `thread/read` gives it (`v2/item.rs`, `ThreadItem`): its messages, and its tool calls. */
export interface CodexItem {
  type?: string; id?: string; text?: string; content?: { type?: string; text?: string }[];
  command?: string; aggregatedOutput?: string | null; exitCode?: number | null; status?: string;
  changes?: unknown; server?: string; tool?: string; arguments?: unknown; result?: unknown; error?: unknown; query?: string; path?: string;
  contentItems?: unknown; success?: boolean | null;
}
/** A thread as far as its items are read here (`v2/thread_data.rs`, `Thread`): its turns, where it gives them whole. */
interface ThreadOf { turns?: { startedAt?: number | null; completedAt?: number | null; items?: CodexItem[] }[] }
/** An item with its start and end, as `thread/items/list` gives them, or its turn's in a thread given whole. */
export type TimedItem = { item: CodexItem; startedAt: string | null; completedAt: string | null };
const iso = (ms: number | null | undefined): string | null => (typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null);

/** Claude Code's name in its projects folder for a folder: every character but a letter or digit made `-`, one over 200 cut,
 *  with its hash after it (`sdk.mjs` `ju`). */
export const claudeName = (folder: string): string => folder.replace(/[^a-zA-Z0-9]/g, '-');
/** Whether `dir`, a folder of Claude's projects folder, is the one Claude Code names for `folder`. */
export function claudeDirOf(folder: string, dir: string): boolean {
  const name = claudeName(folder);
  return name.length <= 200 ? dir === name : dir.startsWith(`${name.slice(0, 200)}-`);
}

/**
 * Where Claude Code keeps a session's transcript: the project folder named for the folder the session began in, which
 * need not be the chat's folder now (the chat follows its session to another working tree and back, `engine.ts`
 * `follow`), while Claude Code resumes the session from any folder (CLI 2.1.340, run on 2026-12-09). The SDK's reader
 * looks only under the folder it is given and the roots of that repository's worktrees, and gives no message at all for
 * a session it does not find there (`getSessionMessages`: "empty array if session not found"). So the file is looked for
 * under the chat's folder first, else in every project folder, as the reader does when given no folder (`dir` null).
 */
export async function claudeTranscript(id: string, folderPath: string): Promise<{ file: string | null; dir: string | null }> {
  const root = path.join(claudeHome(), 'projects');
  const held = async (dir: string) => {
    const file = path.join(root, dir, `${id}.jsonl`);
    return (await stat(file).then(found => found.isFile(), () => false)) ? [{ dir, file }] : [];
  };
  const own = await held(claudeName(folderPath));
  const found = own.length ? own : (await Promise.all((await readdir(root).catch(() => [] as string[])).map(held))).flat();
  const mine = found.find(({ dir }) => claudeDirOf(folderPath, dir));
  return mine ? { file: mine.file, dir: folderPath } : { file: found[0]?.file ?? null, dir: null };
}

/**
 * A Claude message's blocks with what it told the person between two tool calls as text: Claude Code gives some of those
 * words, shortened, in a `thinking` block (seen on 2.1.357). A live message names these blocks (`narration_block_indexes`,
 * which `sdk.d.ts` does not declare); a saved one does not, but the block's signature holds the word. Thinking stays as it is.
 */
export function withNarration<Block extends { type: string; text?: string; thinking?: string }>(content: Block[], named?: unknown): Block[] {
  const narrates = (block: Block, at: number) => (Array.isArray(named) ? named.includes(at)
    : Buffer.from(String((block as { signature?: unknown }).signature ?? '').slice(0, 64), 'base64').includes('narration'));
  return content.map((block, at) => (block?.type === 'thinking' && block.thinking?.trim() && narrates(block, at)
    ? { ...block, type: 'text', text: block.thinking.trim() } : block));
}

// The text a Claude transcript message carries: a string, or its text blocks. Tool calls and their results are not
// messages of the conversation.
export function claudeText(message: unknown): string {
  const content = (message as { content?: unknown } | null)?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return withNarration(content).filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text as string).join('\n');
}

/**
 * A Codex thread and every item of it in order, each with its timestamp, read as Codex's own client reads a thread
 * (`tui/src/app_server_session.rs`, `thread_read`; `tui/src/app_server_session/history.rs`,
 * `hydrate_initial_thread_history`): its metadata first (`thread/read` with no turns); a legacy thread whole, its items
 * timed by their turn; a paginated thread's items page by page (`thread/items/list`, oldest first, each page's cursor the
 * next, a cursor seen twice ending it), timed by their own start and end. History reads a thread so (`src/importer.ts`), and a
 * sub-agent's tab its thread (`src/codex.ts`, `readSteps`). A
 * whole read of a paginated thread is what Codex warns of ("Full-history hydration is deprecated for paginated threads",
 * `app-server/src/request_processors/thread_processor.rs`, `thread_read`); this reads the same items without it.
 */
export async function threadItems<Thread extends ThreadOf = ThreadOf>(client: CodexClient, threadId: string, before?: (thread: Thread) => Promise<void>): Promise<{ thread: Thread & { historyMode?: string }; items: TimedItem[] }> {
  const { thread } = await client.request<{ thread: Thread & { historyMode?: string } }>('thread/read', { threadId });
  await before?.(thread);
  if (thread.historyMode !== 'paginated') {
    const whole = await client.request<{ thread: ThreadOf }>('thread/read', { threadId, includeTurns: true });
    return { thread, items: (whole.thread.turns ?? []).flatMap(turn => (turn.items ?? []).map(item => ({
      item, startedAt: iso((turn.startedAt ?? NaN) * 1000), completedAt: iso((turn.completedAt ?? NaN) * 1000),
    }))) };
  }
  const entries = await client.list<{ item?: CodexItem; startedAtMs?: number | null; completedAtMs?: number | null } | null>('thread/items/list', { threadId });
  return { thread, items: entries.flatMap(entry => (entry?.item ? [{ item: entry.item, startedAt: iso(entry.startedAtMs), completedAt: iso(entry.completedAtMs) }] : [])) };
}

/** One thing a session did, in order: a message, or a tool call with its output, as the engine writes a live turn's
 *  `message` and `step` records (`src/turn.ts`), so that a switch's note has its "Work done" (`src/brief.ts`). `id`, a
 *  step's own id as its CLI names the call, only where `own` asks for it (`claudeRecords`, `codexRecords`). */
export type SessionRecord =
  | { type: 'message'; role: 'user' | 'assistant'; text: string; at: string | null }
  | { type: 'step'; kind: StepKind; title: string; input: unknown; output: string | null; status: 'ok' | 'failed' | 'declined' | 'interrupted'; exitCode: number | null; files: FileChange[]; server?: string; id?: string };

// A path inside the session's folder, relative to it; any other, as it was named.
const relativeIn = (folderPath: string) => (file: unknown): string => {
  const named = typeof file === 'string' ? file : '';
  const inside = named && path.isAbsolute(named) ? path.relative(folderPath, named) : named;
  return inside && !inside.startsWith('..') && !path.isAbsolute(inside) ? inside : named;
};

/**
 * A Claude transcript's messages as records (`readSession`, and a sub-agent's tab through `src/claude.ts`
 * `readClaudeSubagent`, so both read a transcript one way): each message's text, a `tool_use` block a step and its
 * `tool_result` that step's output, as a live turn reads them (`src/turn.ts`, `claudeKind`, `resultText`).
 * `own`: each step with its call's own id and each message with the time Claude Code wrote on it (`timestamp`, which the
 * SDK gives and `sdk.d.ts` does not declare), for a tab that keeps a step open across readings; the import and the
 * switch's note read none of them, so they are not given there.
 */
export async function claudeRecords(messages: SessionMessage[], folderPath: string, { own = false }: { own?: boolean } = {}): Promise<SessionRecord[]> {
  const { claudeKind, cutOutput, resultText } = await import('./turn.ts');
  const relative = relativeIn(folderPath);
  const records: SessionRecord[] = [];
  const open = new Map<string, Extract<SessionRecord, { type: 'step' }>>();
  for (const message of messages) {
    if ((message.type !== 'user' && message.type !== 'assistant') || message.parent_tool_use_id) continue;
    const text = claudeText(message.message);
    const stamp = (message as { timestamp?: unknown }).timestamp;
    if (text.trim()) records.push({ type: 'message', role: message.type, text, at: own && typeof stamp === 'string' ? stamp : null });
    const content = (message.message as { content?: unknown } | null)?.content;
    for (const block of Array.isArray(content) ? content as Record<string, unknown>[] : []) {
      if (message.type === 'assistant' && block?.type === 'tool_use' && typeof block.id === 'string') {
        const name = String(block.name ?? 'tool');
        const input = (block.input && typeof block.input === 'object' ? block.input : {}) as Record<string, unknown>;
        const kind = ['Agent', 'Task'].includes(name) ? 'agent' as const : claudeKind(name);
        const file = name === 'NotebookEdit' ? input.notebook_path : input.file_path;
        const step: Extract<SessionRecord, { type: 'step' }> = { type: 'step', kind, title: kind === 'agent' ? String(input.subagent_type ?? name) : name,
          input: kind === 'agent' ? { type: input.subagent_type ?? null, task: input.description ?? null } : block.input ?? null,
          output: null, status: 'ok', exitCode: null, files: kind === 'file-change' && relative(file) ? [{ path: relative(file), kind: 'update' }] : [],
          ...(own ? { id: block.id } : {}) };
        open.set(block.id, step);
        records.push(step);
      } else if (message.type === 'user' && block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        const step = open.get(block.tool_use_id);
        if (!step) continue;
        const output = resultText(block.content);
        step.output = cutOutput(output);
        step.status = block.is_error === true ? 'failed' : 'ok';
        if (step.title === 'Write') step.files = step.files.map(change => ({ ...change, kind: /\bcreated\b/i.test(output) ? 'add' : 'update' }));
      }
    }
  }
  return records;
}

/**
 * A Codex thread's items as records (`readSession`, and a sub-agent's tab through `src/codex.ts` `readSteps`, so both
 * read a thread one way): each message timed, and its command, file-change, MCP, dynamic-tool, search and image items its
 * steps, as a live turn reads them (`codexStep`). `own`: each step with its item's own id, as `claudeRecords`.
 */
export async function codexRecords(items: TimedItem[], folderPath: string, { own = false }: { own?: boolean } = {}): Promise<SessionRecord[]> {
  const { cutOutput, fileChanges } = await import('./turn.ts');
  const relative = relativeIn(folderPath);
  const statusOf = (item: CodexItem): Extract<SessionRecord, { type: 'step' }>['status'] =>
    item.status === 'declined' ? 'declined' : item.status === 'failed' || item.error || item.success === false || (typeof item.exitCode === 'number' && item.exitCode !== 0) ? 'failed' : 'ok';
  const step = (item: CodexItem, kind: StepKind, title: string, input: unknown, output: string | null, files: FileChange[] = []): SessionRecord =>
    ({ type: 'step', kind, title, input, output: output === null ? null : cutOutput(output), status: statusOf(item), exitCode: typeof item.exitCode === 'number' ? item.exitCode : null, files, ...(item.server ? { server: item.server } : {}),
      ...(own && typeof item.id === 'string' ? { id: item.id } : {}) });
  return items.flatMap(({ item, startedAt, completedAt }): SessionRecord[] => {
    if (item.type === 'userMessage') {
      const text = (item.content ?? []).filter(input => input?.type === 'text' && typeof input.text === 'string').map(input => input.text as string).join('\n');
      return text.trim() ? [{ type: 'message', role: 'user', text, at: startedAt }] : [];
    }
    if (item.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim()) {
      return [{ type: 'message', role: 'assistant', text: item.text, at: completedAt }];
    }
    if (item.type === 'commandExecution') return [step(item, 'command', 'command_execution', { command: String(item.command ?? '') }, String(item.aggregatedOutput ?? ''))];
    if (item.type === 'fileChange') return [step(item, 'file-change', 'file_change', null, null, fileChanges(item.changes).map(change => ({ ...change, path: relative(change.path), ...(change.to ? { to: relative(change.to) } : {}) })))];
    if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
      const result = item.type === 'mcpToolCall' ? item.result : item.contentItems;
      return [step(item, 'tool', item.tool || item.type, item.arguments ?? null, result === undefined || result === null ? null : typeof result === 'string' ? result : JSON.stringify(result))];
    }
    if (item.type === 'webSearch') return [step(item, 'search', 'web_search', { query: String(item.query ?? '') }, null)];
    if (item.type === 'imageView') return [step(item, 'image', 'image_view', { path: String(item.path ?? '') }, null)];
    return [];
  });
}
