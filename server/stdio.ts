// The engine's host for the Mac app. The app starts it as its own child and passes it the GUI's requests over this
// process's standard input, one JSON object per line; answers and the engine's events go back on standard output the
// same way. No port is open, and it ends when the app's end of the pipe closes. The requests are the ones
// `server/main.ts` takes over HTTP, answered by the same table (`server/routes.ts`), so the page in the app's window is
// the page a browser gets from `npm start`, unchanged. It holds no chat state. stderr is the engine's log.
//
//   app → host   {"id": 7, "method": "POST", "path": "/api/chats/<id>/send", "body": "<the request body, as text>"}
//   host → app   {"id": 7, "status": 202, "headers": {…}, "body": "<the response body, as text>"}
//   host → app   {"id": 8, "status": 200, "headers": {…}, "body64": "<the response's bytes, in base64>"}
//   host → app   {"id": 9, "status": 206, "headers": {…}, "more": true}       a large answer's head, then its pieces:
//   host → app   {"id": 9, "piece64": "<the next bytes, at most 1 MiB, in base64>"}
//   host → app   {"id": 9, "end": true}                    or, where reading failed after the head, with "error": "<words>"
//   app → host   {"id": 9, "method": "GET", "path": "/api/files/media?…", "range": "bytes=0-"}   the page's `Range`
//   app → host   {"cancel": 9}                             the page gave up: that answer stops, and nothing more comes
//   host → app   {"event": "chat", "data": "<the event, as JSON text>"}    what main.ts sends as a Server-Sent Event
//   host → app   {"event": "ready", "data": "{}"}                          once, when the engine is open
//
// A body travels as text inside the line: a string the engine cut through a character stays an escape inside that
// text, for the page's own JSON parser as over HTTP, and the line itself is always JSON a strict reader accepts. Bytes
// (an image, a file's raw bytes) are not text, so they travel as `body64` in place of `body`.
// An answer over 1 MiB, or one streamed from disk, goes in pieces, each written once the
// one before has gone into the pipe, so that no answer is ever one string too long for the runtime, nor held whole in
// the pipe's queue; the app hands each piece to WebKit as it comes. Lines of other answers and events go between them.
//
// `--remote <connection id>`: the same host, run on another machine of the user's by the Mac's engine,
// over `ssh`, from `~/.poly/engine/<version>/`, with Poly's own Node.js from `~/.poly/node/<node>/` (`src/remote.ts`);
// the Mac's engine is its app. The engine is told its connection (a project's id then hashes it in) and connects to no
// machine. A line with no method, the Mac's `{}` every 5 s, is not answered; 60 s after the last line it received the host
// ends as when its input ends, as Herdr's bridge closes after a minute with no traffic (`src/platform/remote_bridge.rs:8`).
// Each line it hears is marked on the lock's holder file (`src/lock.ts`, `heard`), so that a new engine there can tell
// it from an engine whose Mac is gone; one that finds the lock held by such an engine ends it and takes its place
// (`endStaleHolder`), and one held by an engine a Mac is using, or by another Mac's whose ssh session lives, refuses, in
// words naming it.
// Once its engine holds that machine's lock, it removes the other versions under `~/.poly/engine/` and `~/.poly/node/`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { Engine, RemoteMailboxRequest } from '../src/index.ts';
import type { Body, Reply } from './routes.ts';

// stdout carries protocol lines and nothing else. Whatever writes to stdout in JavaScript (`console.log`, `.info`,
// `.debug`, `.dir`, `.table`, `process.stdout.write`) calls the `write` of the one `process.stdout` object; from here on
// that `write` goes to stderr, and only `protocol`, the original, reaches stdout. The engine and everything it loads are
// imported after this line (the `import()` below; `import type` loads nothing), so not even a module that printed as it
// loaded gets through. No child process may share this stdout: the agent's worker gets none (`src/engine.ts`, `fork`),
// nor does the child that reads the CLIs' sessions (`src/engine.ts`, `read`; its stderr is this log);
// `codex app-server`, `git`, `gh`, `open` (`execFile`'s pipes, `server/routes.ts`) and the Claude CLI the Agent SDK
// starts for `models` (its `spawnLocalProcess`: `stdio:["pipe","pipe","pipe"]`, SDK 0.3.318) run on pipes of their own;
// a terminal's shell runs on its own pseudo-terminal.
const stdout = process.stdout;
const protocol = stdout.write.bind(stdout);
stdout.write = process.stderr.write.bind(process.stderr);

// The engine's modules come through Node's own compile cache, as `server/main.ts` says, here and on another machine.
import { constants, enableCompileCache } from 'node:module';
const cache = enableCompileCache();
if (cache.status === constants.compileCacheStatus.FAILED) console.error(`Poly: no module compile cache: ${cache.message}`);
const { openEngine } = await import('../src/index.ts');
const { SECURITY_HEADERS, errorReply, get, json, post } = await import('./routes.ts');
const { PIECE } = await import('./explorer.ts');
// A body's bytes, a piece at a time.
function* slices(bytes: Buffer): Generator<Buffer> {
  for (let at = 0; at < bytes.length; at += PIECE) yield bytes.subarray(at, at + PIECE);
}

/**
 * One message, one line: `JSON.stringify` writes no raw newline, and one write keeps the line whole and behind the ones
 * before it. A line the pipe cannot take at once stays, whole and in order, in the stream's queue, which goes out as the
 * app reads (pipes are asynchronous on POSIX: Node's `process` documentation, "A note on process I/O"). While the app
 * reads, nothing is dropped, and a host asked to end waits for the queue to go out first (`shutdown`).
 */
function send(message: Record<string, unknown>): void {
  protocol(`${JSON.stringify(message)}\n`);
}

/**
 * Removes the folders under `~/.poly/engine/` except the one this engine runs from, and under `~/.poly/node/` except the
 * one of the Node.js it runs on (`<node>/bin/node`), once this engine holds the machine's lock, so nothing runs from them.
 * Each only where this host runs from such a folder: never beside a checkout, nor on a Node.js of the machine's own.
 */
function removeOtherVersions(): void {
  const engine = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  let node: string;
  try { node = path.dirname(path.dirname(fs.realpathSync(process.execPath))); } catch { node = ''; }
  for (const [folder, own] of [['engine', engine], ['node', node]]) {
    let parent: string;
    let names: string[];
    try {
      parent = fs.realpathSync(path.join(os.homedir(), '.poly', folder));
      names = fs.readdirSync(parent);
    } catch {
      continue;
    }
    if (path.dirname(own) !== parent) continue;
    for (const name of names) {
      if (name === path.basename(own)) continue;
      fs.promises.rm(path.join(parent, name), { recursive: true, force: true })
        .catch(error => console.error(`An old version at ${path.join(parent, name)} could not be removed:`, (error as Error).message));
    }
  }
}

import { eachLine } from '../src/final-machines/lines.ts';
const { FolderInUse, closing: closingHolder, endStaleHolder, heard: heardHolder } = await import('../src/lock.ts');
async function main(): Promise<void> {
  const dataDir = process.env.POLY_DATA || path.join(os.homedir(), '.poly');
  const flag = process.argv.indexOf('--remote');
  const remote = flag >= 0 ? process.argv[flag + 1] : undefined;
  if (flag >= 0 && !remote) {
    console.error('--remote takes the id of the connection this engine runs for.');
    process.exitCode = 2;
    return;
  }
  const open = () => openEngine(remote ? { dataDir, remote } : { dataDir });
  let engine: Engine;
  try {
    engine = open();
  } catch (error) {
    // The lock's refusal, or the file that could not be read, in the engine's words; nothing went to stdout. On another
    // machine, the lock held by an earlier engine of this account's whose Mac is gone: that one is ended and this one
    // takes its place; held by one a Mac is using, or by a Poly run there, the words name it (`src/remote.ts` reads
    // "Another Poly is using" in them, and tries again by itself).
    if (!remote || !(error instanceof FolderInUse)) {
      console.error((error as Error).message);
      process.exitCode = 1;
      return;
    }
    const held = await endStaleHolder(error.folder, remote);
    console.error(held.words);
    if (!held.freed) {
      process.exitCode = 1;
      return;
    }
    try {
      engine = open();
    } catch (again) {
      console.error((again as Error).message);
      process.exitCode = 1;
      return;
    }
  }
  const root = fs.realpathSync(path.resolve(dataDir));

  async function answer(request: Record<string, unknown>): Promise<Reply> {
    try {
      // Parsed as the HTTP server parses `req.url`: only the path and the query are used.
      const url = new URL(String(request.path), 'http://app');
      if (request.method === 'GET') return await get(engine, url, typeof request.range === 'string' ? { range: request.range } : {});
      if (request.method !== 'POST') return json(405, { error: 'Use GET or POST.' });
      let body: unknown = null;
      try { body = JSON.parse(typeof request.body === 'string' && request.body ? request.body : '{}'); } catch { /* refused below */ }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return json(400, { error: 'Invalid JSON request.' });
      return await post(engine, url, body as Body);
    } catch (error) {
      return errorReply(error);
    }
  }

  // Pending reverse mailbox RPCs sent from a `--remote` engine to the primary Mac engine over this stdio pipe.
  const MAILBOX_RPC_MS = 15_000;
  const pendingMailbox = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  let nextMailbox = 0;
  // The answers being made or sent, by id, so that the app's `{cancel}` stops one: one not yet made is dropped when it
  // is, and one being sent stops reading its file.
  const inflight = new Map<unknown, { cancelled: boolean; body: Readable | null }>();

  /**
   * One request, answered. Everything from the answer to its last line is made inside the `try`, so
   * that nothing it cannot carry ever ends the engine and every running turn with it: what fails before the head is
   * answered in words, with the refusal's status (500 where it has none), and what fails after it ends the answer with
   * its words.
   */
  async function handle(line: string): Promise<void> {
    let request: Record<string, unknown>;
    try {
      request = JSON.parse(line);
      if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('not an object');
    } catch {
      // The app writes every line itself; one that cannot be read has no id to answer.
      console.error('A line from the app could not be read:', line.slice(0, 200));
      return;
    }
    if ('cancel' in request) {
      const entry = inflight.get(request.cancel);
      if (entry) { entry.cancelled = true; entry.body?.destroy(); }
      return;
    }
    // Reverse mailbox RPC reply from the Mac engine (`src/remote.ts`, `handleMailbox`).
    if (remote && typeof request.mailboxReply === 'number') {
      const waiting = pendingMailbox.get(request.mailboxReply);
      if (waiting) {
        pendingMailbox.delete(request.mailboxReply);
        clearTimeout(waiting.timer);
        if (request.ok === true) waiting.resolve(request.data);
        else waiting.reject(new Error(typeof request.error === 'string' ? request.error : 'The primary machine refused the mailbox request.'));
      }
      return;
    }
    // The Mac's keepalive line every 5 s, which only keeps the host from its idle end.
    if (remote && !('method' in request)) return;
    const id = request.id ?? null;
    const entry = { cancelled: false, body: null as Readable | null };
    if (id !== null) inflight.set(id, entry);
    let started = false;
    try {
      const reply = await answer(request);
      if (reply.body instanceof Readable) entry.body = reply.body;
      if (entry.cancelled) { entry.body?.destroy(); return; }
      const headers = { ...SECURITY_HEADERS, ...reply.headers, ...(reply.type ? { 'Content-Type': reply.type } : {}) };
      const body = reply.body;
      if (typeof body === 'string' && body.length <= PIECE) return send({ id, status: reply.status, headers, body });
      if (Buffer.isBuffer(body) && body.length <= PIECE) return send({ id, status: reply.status, headers, body64: body.toString('base64') });
      const source = body instanceof Readable ? body : Readable.from(slices(Buffer.isBuffer(body) ? body : Buffer.from(body)));
      entry.body = source;
      send({ id, status: reply.status, headers, more: true });
      started = true;
      for await (const chunk of source as AsyncIterable<Buffer>) {
        if (!protocol(`${JSON.stringify({ id, piece64: chunk.toString('base64') })}\n`)) await new Promise(resolve => stdout.once('drain', resolve));
      }
      send({ id, end: true });
    } catch (error) {
      entry.body?.destroy();
      if (entry.cancelled) return;
      const words = (error as Error)?.message || String(error);
      console.error(`An answer to ${String(request.method)} ${String(request.path).split('?')[0]} failed:`, words);
      if (started) send({ id, end: true, error: words });
      else {
        const reply = errorReply(error);
        send({ id, status: reply.status, headers: { ...SECURITY_HEADERS, 'Content-Type': reply.type }, body: reply.body });
      }
    } finally {
      if (inflight.get(id) === entry) inflight.delete(id);
    }
  }

  // The app has gone (its input ended, or a write to it failed), or it asks the engine to end. Reading stops, every
  // running turn stops and its processes are waited for, so no agent is left; then the process exits once every line
  // written has gone out (`process.exit` alone would drop what the pipe has not taken: Node's `process.exit`
  // documentation). Where nothing reads the pipe any more (an app gone, an ssh channel that stalled), a line it has not
  // taken holds the process open for good, so it exits 3 s after its engine closed whatever the pipe has taken: by then
  // every process of its own has ended and the lock is let go. SIGTERM stays handled until the process exits, so that a
  // second one (two new engines there ending this one at once, `src/lock.ts`, `endStaleHolder`) cannot cut the shutdown
  // short and lose its turns' ends; what does not end in time is ended by SIGKILL. A second SIGINT (a terminal's ^C
  // again) finds no listener and ends the process at once.
  let closing = false;
  // On another machine, shut down 60 s after the last line from the Mac, armed once the engine is ready.
  let idle: NodeJS.Timeout | null = null;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    if (idle) clearTimeout(idle);
    engine.setRemoteMailboxBridge(null);
    for (const waiting of pendingMailbox.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(new Error('Connection to the primary machine closed.'));
    }
    pendingMailbox.clear();
    // A new engine there waits for this one to end rather than refusing (`src/lock.ts`, `endStaleHolder`).
    closingHolder(root);
    process.stdin.destroy();
    let code = 0;
    try {
      await engine.close();
    } catch (error) {
      console.error('Shutdown failed:', (error as Error)?.message ?? error);
      code = 1;
    }
    stdout.end(() => process.exit(code));
    setTimeout(() => process.exit(code), 3_000);
  };

  if (remote) {
    engine.setRemoteMailboxBridge({
      call<T = unknown>(request: RemoteMailboxRequest): Promise<T> {
        if (closing) return Promise.reject(new Error('Poly is shutting down.'));
        const id = ++nextMailbox;
        return new Promise<T>((resolve, reject) => {
          const timer = setTimeout(() => {
            pendingMailbox.delete(id);
            reject(new Error('The primary machine did not answer the mailbox request in time.'));
          }, MAILBOX_RPC_MS);
          timer.unref();
          pendingMailbox.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
          send({ mailbox: id, ...request });
        });
      },
    });
  }
  stdout.on('error', shutdown);
  engine.on(event => send({ event: event.type, data: JSON.stringify(event) }));
  // The lock is held and the engine is open: the app sends nothing before this.
  send({ event: 'ready', data: '{}' });
  if (remote) {
    idle = setTimeout(quiet, 60_000);
    removeOtherVersions();
  }
  eachLine(process.stdin, line => { heard(); handle(line).catch(error => console.error('A request could not be answered:', error)); });
  process.stdin.on('end', shutdown).on('error', shutdown);
  process.once('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  // Idle shutdown counts the lines that reached this engine, not only those it has handled. The timer is libuv's, which runs
  // before the input waiting in the pipe is read; so after a request that held the event loop past 60 s, it would end an
  // engine whose Mac had kept writing. The end therefore waits once for that input to be read (`setImmediate` runs after
  // it) and comes only if no line came; a line re-arms the timer. Herdr's bridge counts what its reader takes off the
  // link, on a thread of its own (`src/platform/remote_bridge.rs:29-55`, `:82-88`).
  let received = 0;
  let marked = 0;
  function heard(): void {
    received += 1;
    idle?.refresh();
    // At most once each 4 s: with the Mac's line every 5 s, a holder a Mac is using reads as heard within 9 s.
    if (remote && Date.now() - marked >= 4_000) {
      marked = Date.now();
      heardHolder(root);
    }
  }
  function quiet(): void {
    const before = received;
    setImmediate(() => { if (received === before) void shutdown(); });
  }
}

await main();
