#!/usr/bin/env node
// The "Poly chats" MCP server (stdio), which a CLI runs only where the person switched it on for that CLI (Settings,
// Agents), written into the CLI's own MCP settings by the CLI's own means (`chats.ts`). It lets the chat that runs it
// list the other chats of the same Poly, read one, send one a message, start a new worker chat (`start_chat`), and move
// itself to another folder of its project (`move_chat`, made as its turn ends). It opens no port and starts no server: each
// request is a file in the mailbox of Poly's data folder, which the engine reads, answers into a file beside it, and
// deletes (`src/services/mailbox-service.ts`). Which mailbox, and which chat it speaks for, it knows from the
// environment the engine gives the process of a chat whose CLI has it switched on (`POLY_MAILBOX`; `POLY_CHAT`, the
// chat's id and a token made for that process, `<chat>.<token>`), which the CLI passes on to it (Codex by the `env_vars`
// its entry names); the engine takes a request only with the token of that chat's live process. Started without them
// (the person's own sessions in a terminal, which the user-level entry reaches too), it offers no tool.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { POLY_VERSION } from '../version.ts';

/**
 * Maximum length of a chat-to-chat message, in characters. Keeping messages bounded prevents large queued payloads
 * from bloating chat logs (longer content should be written to a file and referenced by path).
 */
export const MAILBOX_TEXT_LIMIT = 65_536;
/** How long a tool waits for the engine's answer, which comes once the message is queued, before its turn starts. */
const ANSWER_MS = 60_000;

/** The chat this process speaks for and its mailbox, from the two names the engine gives it; null where it has none. */
export function chatsIdentity(env: NodeJS.ProcessEnv = process.env): { chat: string; token: string; mailbox: string } | null {
  const mailbox = env.POLY_MAILBOX;
  const given = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{32,128})$/.exec(env.POLY_CHAT ?? '');
  if (!mailbox || !path.isAbsolute(mailbox) || !given) return null;
  return { chat: given[1], token: given[2], mailbox };
}

interface JsonRpcRequest { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }

const TOOLS = [
  {
    name: 'list_chats',
    description: 'Lists the chats open in Poly across this machine and connected remote machines: each chat\'s id, title, agent, project, machine (when on another machine), whether it is working now, and the chat a side chat belongs to. The chat you are in is marked "you".',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'read_chat',
    description: 'Reads the last messages of a Poly chat on this machine or a connected remote machine, as its person and its agent wrote them.',
    inputSchema: {
      type: 'object',
      properties: {
        chat: { type: 'string', description: 'The chat\'s id, from list_chats.' },
        limit: { type: 'number', description: 'How many of its last messages, 1 to 50 (40 if left out).' },
      },
      required: ['chat'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'send_to_chat',
    description: 'Sends a message to another Poly chat on this machine or a connected remote machine. Its agent gets it as a message from this chat: at once if it is idle, else when its current turn ends, or when its person sends it. Its person sees it in that chat. To answer a message from another chat, send to the chat id its first line names.',
    inputSchema: {
      type: 'object',
      properties: {
        chat: { type: 'string', description: 'The chat\'s id, from list_chats or from the message being answered.' },
        text: { type: 'string', description: 'The message.' },
      },
      required: ['chat', 'text'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'move_chat',
    description: 'Moves this chat to another folder of its project on this machine, such as another worktree of its repository (make one first with git worktree add if you need a new one). The move is made when your current turn ends: your next turn goes on in that folder with this conversation, and the chat\'s files, changes and terminals follow it.',
    inputSchema: {
      type: 'object',
      properties: {
        folder: { type: 'string', description: 'The folder\'s absolute path on this machine: a worktree or checkout of this chat\'s project, or one of its folders.' },
      },
      required: ['folder'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'start_chat',
    description: 'Starts a new worker chat in Poly under this chat\'s project and sends it an initial task. It runs with the CLI\'s own normal permissions (never auto-approved). By default (notify: true), this chat is notified when the worker finishes its turn or waits on the user.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The initial task or prompt for the new chat.' },
        agent: { type: 'string', description: 'Optional agent id to run (for example claude, codex, antigravity, opencode). Defaults to this chat\'s agent.' },
        title: { type: 'string', description: 'Optional short title for the new chat.' },
        folder: { type: 'string', description: 'Optional absolute path of a folder or worktree in this chat\'s project, if different from this chat\'s folder.' },
        notify: { type: 'boolean', description: 'Whether to notify this chat when the worker finishes its turn or waits on the user (default true).' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
];

function write(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
}

const text = (words: string, isError = false) => ({ ...(isError ? { isError: true } : {}), content: [{ type: 'text', text: words }] });

/** One request to the engine: written whole (a temporary name, then renamed), answered in `out/` under the same id. */
async function ask(request: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
  const identity = chatsIdentity();
  if (!identity) return { ok: false, text: 'This session was not started by a Poly chat, so it has no other chats to reach.' };
  const { chat, token, mailbox } = identity;
  const id = randomUUID();
  const inbox = path.join(mailbox, 'in');
  const answer = path.join(mailbox, 'out', `${id}.json`);
  const part = path.join(inbox, `${id}.part`);
  try {
    fs.writeFileSync(part, JSON.stringify({ v: 2, id, chat, token, ...request }), { mode: 0o600, flag: 'wx' });
    fs.renameSync(part, path.join(inbox, `${id}.json`));
  } catch (error) {
    try { fs.unlinkSync(part); } catch { /* not written */ }
    return { ok: false, text: `Poly's mailbox could not be written (${(error as Error).message}). Is Poly running?` };
  }
  for (const until = performance.now() + ANSWER_MS; performance.now() < until;) {
    let raw: string | null = null;
    try { raw = fs.readFileSync(answer, 'utf8'); } catch { /* not yet */ }
    if (raw !== null) {
      try { fs.unlinkSync(answer); } catch { /* the engine's to clear */ }
      try {
        const parsed = JSON.parse(raw) as { ok?: unknown; text?: unknown };
        return { ok: parsed.ok === true, text: typeof parsed.text === 'string' ? parsed.text : '' };
      } catch {
        return { ok: false, text: 'Poly\'s answer could not be read.' };
      }
    }
    await new Promise(done => setTimeout(done, 100));
  }
  try { fs.unlinkSync(path.join(inbox, `${id}.json`)); } catch { /* taken */ }
  return { ok: false, text: 'Poly did not answer within a minute. Is Poly running?' };
}

async function call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (name === 'list_chats') {
    const answer = await ask({ op: 'list' });
    return text(answer.text, !answer.ok);
  }
  if (name === 'move_chat') {
    const folder = typeof args.folder === 'string' ? args.folder.trim() : '';
    if (!folder) return text('Name the folder by its absolute path.', true);
    const answer = await ask({ op: 'move', folder });
    return text(answer.text, !answer.ok);
  }
  if (name === 'start_chat') {
    const words = typeof args.text === 'string' ? args.text : '';
    if (!words.trim()) return text('Write the task for the new chat.', true);
    if (words.length > MAILBOX_TEXT_LIMIT) {
      return text(`The task is ${words.length.toLocaleString('en-US')} characters, over the ${MAILBOX_TEXT_LIMIT.toLocaleString('en-US')} a message may hold. Shorten it, or put the bulk in a file the new chat can read and send its path.`, true);
    }
    if (args.agent !== undefined && typeof args.agent !== 'string') return text('Name the agent by its id.', true);
    if (args.title !== undefined && typeof args.title !== 'string') return text('Give the title as text.', true);
    if (args.folder !== undefined && typeof args.folder !== 'string') return text('Name the folder by its absolute path.', true);
    if (args.notify !== undefined && typeof args.notify !== 'boolean') return text('notify must be true or false.', true);
    const agent = typeof args.agent === 'string' && args.agent.trim() ? args.agent.trim() : undefined;
    const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined;
    const folder = typeof args.folder === 'string' && args.folder.trim() ? args.folder.trim() : undefined;
    const notify = typeof args.notify === 'boolean' ? args.notify : true;
    const answer = await ask({
      op: 'start',
      text: words,
      ...(agent !== undefined ? { agent } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(folder !== undefined ? { folder } : {}),
      notify,
    });
    return text(answer.text, !answer.ok);
  }
  const chat = typeof args.chat === 'string' ? args.chat.trim() : '';
  if (!chat) return text('Name the chat by its id, from list_chats.', true);
  if (name === 'read_chat') {
    const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : undefined;
    const answer = await ask({ op: 'read', target: chat, ...(limit !== undefined ? { limit } : {}) });
    return text(answer.text, !answer.ok);
  }
  if (name === 'send_to_chat') {
    const words = typeof args.text === 'string' ? args.text : '';
    if (!words.trim()) return text('Write the message.', true);
    if (words.length > MAILBOX_TEXT_LIMIT) {
      return text(`The message is ${words.length.toLocaleString('en-US')} characters, over the ${MAILBOX_TEXT_LIMIT.toLocaleString('en-US')} a message may hold. Shorten it, or put the bulk in a file the other chat can read and send its path.`, true);
    }
    const answer = await ask({ op: 'send', target: chat, text: words });
    return text(answer.text, !answer.ok);
  }
  return text(`Unknown tool: ${name}`, true);
}

async function handle(message: JsonRpcRequest): Promise<void> {
  const { id, method } = message;
  if (!method || id === undefined) return;
  if (method === 'initialize') {
    const asked = message.params?.protocolVersion;
    write({ id, result: { protocolVersion: typeof asked === 'string' && asked ? asked : '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'poly-chats', version: POLY_VERSION } } });
  } else if (method === 'ping') {
    write({ id, result: {} });
  } else if (method === 'tools/list') {
    // No chat to speak for, no tool: nothing that would only fail, and nothing a model is given each turn for it.
    write({ id, result: { tools: chatsIdentity() ? TOOLS : [] } });
  } else if (method === 'tools/call') {
    const name = typeof message.params?.name === 'string' ? message.params.name : '';
    const raw = message.params?.arguments;
    const args = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    write({ id, result: await call(name, args) });
  } else {
    write({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

// Node names the main module by its real path, and the script is given through the snapshot's `current` link (`chats.ts`).
const isMain = Boolean(process.argv[1]) && (() => {
  try { return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();
if (isMain) {
  readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
    if (!line.trim()) return;
    let parsed: JsonRpcRequest;
    try { parsed = JSON.parse(line) as JsonRpcRequest; } catch { write({ id: null, error: { code: -32700, message: 'Parse error' } }); return; }
    void handle(parsed).catch(error => {
      if (parsed.id !== undefined) write({ id: parsed.id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } });
    });
  });
}
