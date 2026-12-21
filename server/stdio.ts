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
import os from 'node:os';
import path from 'node:path';
import type { Engine } from '../src/index.ts';
import type { InflightEntry } from './protocol.ts';

// stdout carries protocol lines and nothing else. Whatever writes to stdout in JavaScript (`console.log`, `.info`,
// `.debug`, `.dir`, `.table`, `process.stdout.write`) calls the `write` of the one `process.stdout` object; from here on
// that `write` goes to stderr, and only `protocol`, the original, reaches stdout. The engine and everything it loads are
// imported after this line (the `import()` below; `import type` loads nothing), so not even a module that printed as it
// loaded gets through.
const stdout = process.stdout;
const protocol = stdout.write.bind(stdout);
stdout.write = process.stderr.write.bind(process.stderr);

// The engine's modules come through Node's own compile cache, as `server/main.ts` says.
import { constants, enableCompileCache } from 'node:module';
const cache = enableCompileCache();
if (cache.status === constants.compileCacheStatus.FAILED) console.error(`Poly: no module compile cache: ${cache.message}`);
const { openEngine } = await import('../src/index.ts');
const { LineWriter, answerRequest, writeReply } = await import('./protocol.ts');
const { eachLine } = await import('../src/final-machines/lines.ts');

// Answers' pieces take turns behind small lines and events (`protocol.ts` `LineWriter`).
const writer = new LineWriter({ write: line => protocol(line), stream: stdout });

function send(message: Record<string, unknown>): void {
  writer.line(`${JSON.stringify(message)}\n`);
}

async function main(): Promise<void> {
  const dataDir = process.env.POLY_DATA || path.join(os.homedir(), '.poly');
  let engine: Engine;
  try {
    engine = openEngine({ dataDir });
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
    return;
  }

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
  const shutdown = async () => {
    if (closing) return;
    closing = true;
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

  stdout.on('error', shutdown);
  engine.on(event => send({ event: event.type, data: JSON.stringify(event) }));
  send({ event: 'ready', data: '{}' });
  eachLine(process.stdin, line => { handle(line).catch(error => console.error('A request could not be answered:', error)); });
  process.stdin.on('end', shutdown).on('error', shutdown);
  process.once('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

await main();
