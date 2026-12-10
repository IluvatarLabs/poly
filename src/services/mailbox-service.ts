// Chat-to-chat messages: the engine's side of the Poly chats MCP server (`src/final-machines/chats-mcp.ts`), which a CLI runs only where the user
// switched it on for that CLI. The server writes each request as a file into `<data>/mailbox/in/`; the engine reads it,
// deletes it, checks that it comes from a chat this engine is running with the switch on, by the token that chat's
// process was given, does it, and answers into `<data>/mailbox/out/` under the same id. No port and no server: two
// folders of the data folder, so a copy of Poly on another data folder never reaches the
// primary instance's chats. The boundary is the macOS user account: the folders are this user's alone (0700), and any process of
// this user could read a chat's process's environment, as it could read the chats' logs themselves.
import fs from 'node:fs';
import path from 'node:path';
import { MAILBOX_TEXT_LIMIT } from '../final-machines/chats-mcp.ts';

/** Orca's bounds on reading another agent's transcript: 40 messages unless asked, at most 50, at most 512 KB in all. */
const READ_DEFAULT = 40;
const READ_MAX = 50;
const READ_BYTES = 512 * 1024;
/** Orca's mark where it cuts a transcript's text (`worker-transcript-payload.ts`, `TRUNCATION_MARKER`). */
const CUT_MARK = '\n… (truncated)';
/**
 * Claude Code's own bound on agents messaging each other: at most 50 messages between two of them without anyone else
 * messaging either, after which a send is refused and the agent is told to stop and tell the person (Claude Code 2.1.337,
 * its hop count per pair of agents, reset for a pair's member by a message from anyone else).
 */
const PAIR_LIMIT = 50;
/**
 * Claude Code's own bound on a chain of messages (2.1.337, its limiter's `maxChainLength: 28`, refused past it as
 * `hop-runaway`): a message carries how many chats' messages led to it since a person last wrote, and the 29th is
 * refused, so a ring of chats, which the pair limit never stops, ends.
 */
const CHAIN_LIMIT = 28;
/**
 * Claude Code's own bound on one sender, across every chat it messages (2.1.337, its limiter's `bucketCapacity: 30` and
 * `refillPerSecond: 0.5`): 30 at once, then one more each 2 s. Its other two are not copied: the same words dropped within
 * 30 s (a sender answered once its message is queued does not send again for a slow answer), and 10 messages to itself
 * (a chat cannot message itself).
 */
const RATE_BURST = 30;
const RATE_REFILL = 0.5;
/** A request file larger than this is not a request: a message's characters at six bytes each (JSON's `\\u` escape), and the request around it. */
const FILE_BYTES = MAILBOX_TEXT_LIMIT * 6 + 64 * 1024;

export interface MailboxChat {
  id: string; title: string; agent: string; project: string | null; working: boolean; sideOf: string | null;
}
export interface MailboxMessage { role: 'user' | 'assistant'; from: string | null; agent: string | null; text: string }

export interface MailboxHost {
  /** The chats a message can reach, most recent first. */
  chats: () => MailboxChat[];
  /** The chat's name and its messages, oldest first: none of a withdrawn turn. Throws where no chat can reach it. */
  messages: (chatId: string) => { title: string; messages: MailboxMessage[] };
  /**
   * Whether the request speaks for the chat: `ok` where the chat's live process holds this token, its CLI has the server
   * switched on now, and other chats can reach it; else why not.
   */
  speaker: (chatId: string, token: string) => 'ok' | 'unknown' | { off: string } | 'unreachable';
  /** Queues the message in the target chat, as a follow-up from the sender, `hop` its place in its chain; answers at once. */
  deliver: (sender: string, target: string, text: string, hop: number) => Promise<string>;
  /** Moves the asking chat to the folder as its running turn ends, else at once (`worktree-service.ts` `moveAsked`). */
  move: (chatId: string, folder: string) => Promise<string>;
  title: (chatId: string) => string;
}

interface Request { v: 2; id: string; chat: string; token: string; op: 'list' | 'read' | 'send' | 'move'; target?: string; limit?: number; text?: string; folder?: string }

export class MailboxService {
  readonly dir: string;
  private readonly inbox: string;
  private readonly outbox: string;
  private readonly host: MailboxHost;
  private watcher: fs.FSWatcher | null = null;
  private timer: NodeJS.Timeout | null = null;
  private work: Promise<void> = Promise.resolve();
  private scanning = false;
  private again = false;
  private closed = false;
  /** Messages between two chats since anyone else messaged either, by the pair's ids in order (`PAIR_LIMIT`). */
  private readonly pairs = new Map<string, number>();
  /**
   * Each chat's place in a chain (`CHAIN_LIMIT`): the hop of the message that started its latest turn, none where the
   * person's own did (`began`, `heard`). Kept in memory, as Claude Code keeps its own; a restart ends every turn.
   */
  private readonly chains = new Map<string, number>();
  /** Each sending chat's sends left now (`RATE_BURST`, `RATE_REFILL`), as at its last send. Kept in memory. */
  private readonly allowances = new Map<string, { left: number; at: number }>();

  constructor(root: string, host: MailboxHost) {
    this.dir = path.join(root, 'mailbox');
    this.inbox = path.join(this.dir, 'in');
    this.outbox = path.join(this.dir, 'out');
    this.host = host;
  }

  start(): void {
    for (const dir of [this.dir, this.inbox, this.outbox]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700);
    }
    // What an engine before this one left: requests from chats no longer running, answers no one took.
    for (const dir of [this.inbox, this.outbox]) for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { force: true });
    try {
      this.watcher = fs.watch(this.inbox, () => this.scan());
      this.watcher.on('error', error => console.error('Poly stopped watching its mailbox:', error.message));
    } catch (error) {
      console.error('Poly could not watch its mailbox:', (error as Error).message);
    }
    // A watch can miss a file on some volumes: a slow look as well, which finds what the watch did not.
    this.timer = setInterval(() => this.scan(), 2_000).unref();
    this.scan();
  }

  close(): void {
    this.closed = true;
    this.watcher?.close();
    if (this.timer) clearInterval(this.timer);
  }

  /** The person wrote in this chat: every count of messages between it and another chat starts again, and its chain. */
  heard(chatId: string): void {
    for (const key of [...this.pairs.keys()]) if (key.split(' ').includes(chatId)) this.pairs.delete(key);
    this.chains.delete(chatId);
  }

  /** A turn of the chat began: from another chat's message, at that message's hop; from the person's, at none. */
  began(chatId: string, hop: number): void {
    if (hop > 0) this.chains.set(chatId, hop);
    else this.chains.delete(chatId);
  }

  private scan(): void {
    if (this.closed) return;
    if (this.scanning) { this.again = true; return; }
    this.scanning = true;
    this.work = this.work.then(async () => {
      do {
        this.again = false;
        let names: string[] = [];
        // In the order they came: by the time each was written (its `.part`, renamed whole), then by name.
        try { names = fs.readdirSync(this.inbox).filter(name => name.endsWith('.json')); } catch { names = []; }
        const written = new Map(names.map(name => {
          try { return [name, fs.lstatSync(path.join(this.inbox, name)).mtimeMs] as const; } catch { return [name, 0] as const; }
        }));
        names.sort((a, b) => (written.get(a) ?? 0) - (written.get(b) ?? 0) || a.localeCompare(b));
        for (const name of names) await this.take(name);
      } while (this.again && !this.closed);
    }).catch(error => console.error('Poly could not read its mailbox:', (error as Error).message))
      .finally(() => { this.scanning = false; });
  }

  private async take(name: string): Promise<void> {
    const file = path.join(this.inbox, name);
    const id = name.slice(0, -'.json'.length);
    let raw: string;
    try {
      const stat = fs.lstatSync(file);
      // Only a plain file of this user's, of a request's size, is read; anything else goes unread.
      if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid()) || stat.size > FILE_BYTES) {
        fs.rmSync(file, { force: true });
        return;
      }
      raw = fs.readFileSync(file, 'utf8');
      fs.rmSync(file, { force: true });
    } catch {
      return;
    }
    if (!/^[0-9a-f-]{36}$/.test(id)) return;
    let request: Request;
    try {
      request = JSON.parse(raw) as Request;
    } catch {
      this.answer(id, false, 'The request could not be read.');
      return;
    }
    try {
      this.answer(id, true, await this.handle(request));
    } catch (error) {
      this.answer(id, false, (error as Error).message);
    }
  }

  private answer(id: string, ok: boolean, text: string): void {
    const part = path.join(this.outbox, `${id}.part`);
    try {
      fs.writeFileSync(part, JSON.stringify({ ok, text }), { mode: 0o600 });
      fs.renameSync(part, path.join(this.outbox, `${id}.json`));
    } catch (error) {
      fs.rmSync(part, { force: true });
      console.error('Poly could not answer a chat\'s request:', (error as Error).message);
    }
  }

  private async handle(request: Request): Promise<string> {
    if (!request || typeof request !== 'object' || request.v !== 2 || typeof request.chat !== 'string' || typeof request.token !== 'string') {
      throw new Error('The request could not be read.');
    }
    const who = this.host.speaker(request.chat, request.token);
    if (who === 'unknown') throw new Error('This tool was not started by a chat Poly is running.');
    if (who === 'unreachable') throw new Error('This chat cannot reach other chats: it is not one Poly lists (a History session\'s or a sub-agent\'s tab, or one archived).');
    if (typeof who === 'object') throw new Error(`Message other chats is off for ${who.off}. Its person can switch it on in Poly's Settings, Agents.`);
    const sender = request.chat;
    if (request.op === 'list') {
      const lines = this.host.chats().map(chat => [
        `- ${chat.id}${chat.id === sender ? ' (you)' : ''}: "${chat.title || 'New chat'}"`,
        chat.agent, chat.project ? `project ${chat.project}` : null, chat.working ? 'working' : 'idle', chat.sideOf ? `side chat of ${chat.sideOf}` : null,
      ].filter(Boolean).join(' · '));
      return lines.length ? lines.join('\n') : 'No chats.';
    }
    if (request.op === 'move') {
      const folder = typeof request.folder === 'string' ? request.folder.trim() : '';
      if (!folder) throw new Error('Name the folder by its absolute path.');
      return this.host.move(sender, folder);
    }
    const target = typeof request.target === 'string' ? request.target : '';
    if (!target) throw new Error('Name the chat by its id, from list_chats.');
    if (request.op === 'read') {
      const limit = Math.min(READ_MAX, Math.max(1, Number.isInteger(request.limit) ? request.limit as number : READ_DEFAULT));
      const { title, messages } = this.host.messages(target);
      const head = `Chat "${title}" (${target}), its last `;
      const picked: string[] = [];
      let bytes = Buffer.byteLength(`${head}50 messages:\n\n`);
      for (const message of messages.slice(-limit).reverse()) {
        const who = message.role === 'assistant' ? message.agent ?? 'Agent' : message.from ? `From ${message.from}` : 'Person';
        let block = `[${who}]\n${message.text}`;
        const size = Buffer.byteLength(block) + 2;
        if (bytes + size > READ_BYTES) {
          if (picked.length) break;
          // The newest message alone is over the bound: its start, cut where it would pass it, as Orca cuts a block.
          block = `${Buffer.from(block).subarray(0, Math.max(0, READ_BYTES - bytes - Buffer.byteLength(CUT_MARK) - 2)).toString('utf8').replace(/\uFFFD+$/, '')}${CUT_MARK}`;
        }
        bytes += Buffer.byteLength(block) + 2;
        picked.unshift(block);
      }
      return picked.length ? `${head}${picked.length} message${picked.length === 1 ? '' : 's'}:\n\n${picked.join('\n\n')}` : `Chat "${title}" has no messages yet.`;
    }
    if (request.op === 'send') {
      const text = typeof request.text === 'string' ? request.text : '';
      if (!text.trim()) throw new Error('Write the message.');
      if (text.length > MAILBOX_TEXT_LIMIT) throw new Error(`The message is over the ${MAILBOX_TEXT_LIMIT.toLocaleString('en-US')} characters a message may hold. Put the bulk in a file the other chat can read, and send its path.`);
      if (target === sender) throw new Error('That is this chat.');
      const hop = (this.chains.get(sender) ?? 0) + 1;
      if (hop > CHAIN_LIMIT) {
        throw new Error(`Not sent: this would be message ${hop} in a chain of chats messaging each other with no person writing in between, past the ${CHAIN_LIMIT} a chain may hold. Tell the person the chain reached its limit and what is left, and stop.`);
      }
      const pair = [sender, target].sort().join(' ');
      const count = (this.pairs.get(pair) ?? 0) + 1;
      if (count > PAIR_LIMIT) {
        throw new Error(`Not sent: ${PAIR_LIMIT} messages have passed between this chat and "${this.host.title(target) || 'New chat'}" with no one else writing to either. Tell the person the limit was reached and what is left, and stop.`);
      }
      const kept = this.allowances.get(sender);
      const now = Date.now();
      const left = kept ? Math.min(RATE_BURST, kept.left + ((now - kept.at) / 1000) * RATE_REFILL) : RATE_BURST;
      if (left < 1) {
        throw new Error(`Not sent: this chat has sent ${RATE_BURST} messages to other chats in a short time, the most it may send at once; one more may go every ${1 / RATE_REFILL} seconds. Wait before sending again, or tell the person.`);
      }
      const answer = await this.host.deliver(sender, target, text, hop);
      this.allowances.set(sender, { left: left - 1, at: now });
      // The target heard from someone: its counts with every other chat start again.
      for (const key of [...this.pairs.keys()]) if (key !== pair && key.split(' ').includes(target)) this.pairs.delete(key);
      this.pairs.set(pair, count);
      return answer;
    }
    throw new Error('The request could not be read.');
  }
}
