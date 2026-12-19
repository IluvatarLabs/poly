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
//   host → app   {"id": 9, "piece64": "<the next bytes, at most 256 KiB, in base64>"}   small lines and events go first
//   host → app   {"id": 9, "end": true}                    or, where reading failed after the head, with "error": "<words>"
//   app → host   {"id": 9, "method": "GET", "path": "/api/files/media?…", "range": "bytes=0-"}   the page's `Range`
//   app → host   {"cancel": 9}                             the page gave up: that answer stops, and nothing more comes
//   host → app   {"event": "chat", "data": "<the event, as JSON text>"}    what main.ts sends as a Server-Sent Event
//   host → app   {"event": "ready", "data": "{}"}                          once, when the engine is open
//
// `--remote <connection id>`: direct stdio mode (kept for backward compatibility when invoked directly; normal SSH
// connections use `server/remote-bridge.ts` + `server/remote-holder.ts`).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Engine, RemoteMailboxRequest } from '../src/index.ts';
import type { InflightEntry } from './protocol.ts';

// stdout carries protocol lines and nothing else. Whatever writes to stdout in JavaScript (`console.log`, `.info`,
// `.debug`, `.dir`, `.table`, `process.stdout.write`) calls the `write` of the one `process.stdout` object; from here on
// that `write` goes to stderr, and only `protocol`, the original, reaches stdout. The engine and everything it loads are
// imported after this line (the `import()` below; `import type` loads nothing), so not even a module that printed as it
// loaded gets through.
const stdout = process.stdout;
const protocol = stdout.write.bind(stdout);
stdout.write = process.stderr.write.bind(process.stderr);

// The engine's modules come through Node's own compile cache, as `server/main.ts` says, here and on another machine.
import { constants, enableCompileCache } from 'node:module';
const cache = enableCompileCache();
if (cache.status === constants.compileCacheStatus.FAILED) console.error(`Poly: no module compile cache: ${cache.message}`);
const { openEngine } = await import('../src/index.ts');
const { LineWriter, answerRequest, removeOtherVersions, writeReply } = await import('./protocol.ts');
const { eachLine } = await import('../src/final-machines/lines.ts');
const { FolderInUse, closing: closingHolder, endStaleHolder, heard: heardHolder } = await import('../src/lock.ts');

// Answers' pieces take turns behind small lines and events (`protocol.ts` `LineWriter`).
const writer = new LineWriter({ write: line => protocol(line), stream: stdout });

function send(message: Record<string, unknown>): void {
  writer.line(`${JSON.stringify(message)}\n`);
}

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

  // Pending reverse mailbox RPCs sent from a `--remote` engine to the primary Mac engine over this stdio pipe.
  const MAILBOX_RPC_MS = 15_000;
  const pendingMailbox = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  let nextMailbox = 0;
  // The answers being made or sent, by id, so that the app's `{cancel}` stops one.
  const inflight = new Map<unknown, InflightEntry>();

  async function handle(line: string): Promise<void> {
    let request: Record<string, unknown>;
    try {
      request = JSON.parse(line);
      if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('not an object');
    } catch {
      console.error('A line from the app could not be read:', line.slice(0, 200));
      return;
    }
    if ('cancel' in request) {
      const entry = inflight.get(request.cancel);
      if (entry) { entry.cancelled = true; entry.body?.destroy(); }
      return;
    }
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
    if (remote && !('method' in request)) return;
    const id = request.id ?? null;
    const entry: InflightEntry = { cancelled: false, body: null };
    if (id !== null) inflight.set(id, entry);
    try {
      const reply = await answerRequest(engine, request);
      await writeReply(writer, id, reply, entry, request);
    } finally {
      if (inflight.get(id) === entry) inflight.delete(id);
    }
  }

  let closing = false;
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
  send({ event: 'ready', data: '{}' });
  if (remote) {
    idle = setTimeout(quiet, 60_000);
    removeOtherVersions();
  }
  eachLine(process.stdin, line => { heard(); handle(line).catch(error => console.error('A request could not be answered:', error)); });
  process.stdin.on('end', shutdown).on('error', shutdown);
  process.once('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  let received = 0;
  let marked = 0;
  function heard(): void {
    received += 1;
    idle?.refresh();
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
