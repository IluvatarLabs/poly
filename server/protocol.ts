// Shared JSON-line request dispatch, >1 MiB streaming, cancellation, and version cleanup used by both
// `server/stdio.ts` (local Mac app pipe) and `server/remote-holder.ts` (persistent remote Unix socket host).
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { Engine } from '../src/index.ts';
import { PIECE } from './explorer.ts';
import { SECURITY_HEADERS, errorReply, get, json, post, type Body, type Reply, type RequestContext } from './routes.ts';

export interface InflightEntry {
  cancelled: boolean;
  body: Readable | null;
}

export interface SmallReplyFrame {
  status: number;
  headers: Record<string, string>;
  body?: string;
  body64?: string;
}

/** How much of a large answer's bytes one line carries: a click's answer waits behind at most one such line. */
const FRAME = 256 * 1024;

/** What a `LineWriter` writes to: the stream's own `write` (stdio.ts keeps the original of `process.stdout`'s), and the stream. */
interface LineSink {
  write(text: string): boolean;
  stream: NodeJS.WritableStream & { writableNeedDrain?: boolean; destroyed?: boolean; writable?: boolean };
}

/** A large answer's next line, and the producer waiting for it to be written (true) or dropped (false). */
interface Waiting {
  dropped: () => boolean;
  text: string;
  written: (taken: boolean) => void;
}

/**
 * The lines of one pipe or socket. Small lines (one-line answers, events, an answer's head) are written at once; the
 * pieces of large answers wait, one line per answer, and take turns, each written only once what the stream already
 * buffers has drained. So what is ahead of a click's answer is never more than one piece, however many images are sent.
 */
export class LineWriter {
  private readonly sink: LineSink;
  private readonly waiting: Waiting[] = [];
  private pumping = false;
  private gone = false;

  constructor(sink: LineSink) {
    this.sink = sink;
    sink.stream.on('drain', () => this.pump());
    const end = () => this.close();
    sink.stream.on('close', end);
    sink.stream.on('error', end);
  }

  /** A line that goes now, ahead of every piece still waiting. */
  line(text: string): void {
    if (!this.closed()) this.sink.write(text);
  }

  /**
   * One large answer's next line, after the other answers' waiting lines: resolves once written (true), or dropped
   * (false) when `dropped` says so (its asker gave up) or the stream has ended. Its producer pushes one line at a time.
   */
  piece(text: string, dropped: () => boolean): Promise<boolean> {
    return new Promise<boolean>(written => {
      if (this.closed() || dropped()) return written(false);
      this.waiting.push({ dropped, text, written });
      this.pump();
    });
  }

  private closed(): boolean {
    const { stream } = this.sink;
    return this.gone || stream.destroyed === true || stream.writable === false;
  }

  private close(): void {
    this.gone = true;
    for (const item of this.waiting.splice(0)) item.written(false);
  }

  /** Writes waiting lines in turn while the stream takes them without buffering past its high-water mark. */
  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.waiting.length) {
        if (this.closed()) return this.close();
        if (this.sink.stream.writableNeedDrain) return;
        const item = this.waiting.shift()!;
        if (item.dropped()) { item.written(false); continue; }
        this.sink.write(item.text);
        item.written(true);
      }
    } finally {
      this.pumping = false;
    }
  }
}

// ---- Slow requests and stalls ----------------------------------------------------------------------------------------
// One line in the engine's log (the Mac's `engine.log`, another machine's `holder.log`) for each request answered in
// over `SLOW_MS` and each time the event loop was held that long while requests were answered (`watchStalls`): the route
// and the time, never a query or a body. At most `SLOW_LINES` a minute; how many more there were is said with the next
// line.

const SLOW_MS = 200;
const SLOW_LINES = 20;
const TICK_MS = 100;
/** How long the event loop is still watched after the last request was answered (`watchStalls`). */
const TAIL_MS = 2_000;
let slowWindow = 0;
let slowCount = 0;
let slowUnsaid = 0;
/** The watch's tick, while it runs; the requests being answered or sent; when the last one was done. */
let ticker: NodeJS.Timeout | null = null;
let answering = 0;
let answered = 0;
let lastTick = 0;

function slowLine(words: string): void {
  const now = Date.now();
  if (now - slowWindow >= 60_000) {
    if (slowUnsaid) console.error(`${new Date(now).toISOString()} slow: ${slowUnsaid} more not logged in the minute before`);
    slowWindow = now;
    slowCount = 0;
    slowUnsaid = 0;
  }
  if (slowCount >= SLOW_LINES) { slowUnsaid += 1; return; }
  slowCount += 1;
  console.error(`${new Date(now).toISOString()} slow: ${words}`);
}

/**
 * Watches the event loop while a request is answered (`answerRequest`) or its answer sent in pieces (`writeReply`), and
 * for `TAIL_MS` after the last, for the work a request leaves running: a tick every `TICK_MS`. No tick runs in an idle
 * engine, which a timer would wake ten times a second. A hold delays the tick due during it, so the time between two
 * ticks is at least the hold and at most `TICK_MS` more: one over `SLOW_MS` is logged as that range, and no hold over
 * `SLOW_MS` that starts while the watch runs goes unseen. The price of no tick in an idle engine: a hold that starts
 * with no request near it is not seen, nor how long a request that came during it waited to be read (a request's time
 * is counted from when it is read). Returns what ends this request's part, once.
 */
function watchStalls(): () => void {
  answering += 1;
  if (!ticker) {
    lastTick = performance.now();
    ticker = setInterval(tick, TICK_MS).unref();
  }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    answering -= 1;
    answered = performance.now();
  };
}

function tick(): void {
  const now = performance.now();
  const between = now - lastTick;
  lastTick = now;
  if (between > SLOW_MS) slowLine(`event loop held ${Math.round(between - TICK_MS)} to ${Math.round(between)} ms`);
  if (answering === 0 && now - answered >= TAIL_MS && ticker) {
    clearInterval(ticker);
    ticker = null;
  }
}

// A body's bytes, a piece at a time.
export function* slices(bytes: Buffer): Generator<Buffer> {
  for (let at = 0; at < bytes.length; at += PIECE) yield bytes.subarray(at, at + PIECE);
}

/**
 * Dispatches one protocol request (`GET` or `POST`) against `engine` using the shared route table; one taking over
 * `SLOW_MS` is logged by its method and path, without its query or body.
 */
export async function answerRequest(engine: Engine, request: Record<string, unknown>): Promise<Reply> {
  const done = watchStalls();
  const started = performance.now();
  try {
    // Parsed as the HTTP server parses `req.url`: only the path and the query are used.
    const url = new URL(String(request.path), 'http://app');
    const context: RequestContext | undefined = request.remoteClient === true ? { remoteClient: { deviceId: 'forwarded' } } : undefined;
    if (request.method === 'GET') return await get(engine, url, typeof request.range === 'string' ? { range: request.range } : {}, context);
    if (request.method !== 'POST') return json(405, { error: 'Use GET or POST.' });
    let body: unknown = null;
    try { body = JSON.parse(typeof request.body === 'string' && request.body ? request.body : '{}'); } catch { /* refused below */ }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json(400, { error: 'Invalid JSON request.' });
    return await post(engine, url, body as Body, context);
  } catch (error) {
    return errorReply(error);
  } finally {
    const took = performance.now() - started;
    if (took > SLOW_MS) slowLine(`${String(request.method)} ${String(request.path).split('?')[0]} took ${Math.round(took)} ms`);
    done();
  }
}

/** Builds a single-frame reply payload when `reply` fits within `PIECE` bytes; returns null when streaming is required. */
export function smallReplyFrame(reply: Reply): SmallReplyFrame | null {
  const headers = { ...SECURITY_HEADERS, ...reply.headers, ...(reply.type ? { 'Content-Type': reply.type } : {}) };
  const body = reply.body;
  if (typeof body === 'string' && body.length <= PIECE) return { status: reply.status, headers, body };
  if (Buffer.isBuffer(body) && body.length <= PIECE) return { status: reply.status, headers, body64: body.toString('base64') };
  return null;
}

/** Formats an error thrown before a response head is sent into a protocol reply object. */
export function errorFrame(id: unknown, error: unknown): Record<string, unknown> {
  const reply = errorReply(error);
  return { id, status: reply.status, headers: { ...SECURITY_HEADERS, 'Content-Type': reply.type }, body: reply.body };
}

/**
 * Streams or sends one `Reply` to `writer`, supporting >1 MiB chunked transfer (`more` / `piece64` / `end`, a piece of at
 * most `FRAME` bytes a line, taking turns with other answers' pieces behind small lines: `LineWriter`), backpressure,
 * cooperative cancellation (`entry`), and clean error framing before or after the head.
 */
export async function writeReply(
  writer: LineWriter,
  id: unknown,
  reply: Reply,
  entry: InflightEntry,
  request: Record<string, unknown>,
): Promise<void> {
  const send = (message: Record<string, unknown>) => { writer.line(`${JSON.stringify(message)}\n`); };
  const dropped = () => entry.cancelled;
  const piece = (message: Record<string, unknown>) => writer.piece(`${JSON.stringify(message)}\n`, dropped);
  let started = false;
  let sent: (() => void) | null = null;
  try {
    if (reply.body instanceof Readable) entry.body = reply.body;
    if (entry.cancelled) { entry.body?.destroy(); return; }
    const small = smallReplyFrame(reply);
    if (small) { send({ id, ...small }); return; }
    const headers = { ...SECURITY_HEADERS, ...reply.headers, ...(reply.type ? { 'Content-Type': reply.type } : {}) };
    const body = reply.body;
    const source = body instanceof Readable ? body : Readable.from(slices(Buffer.isBuffer(body) ? body : Buffer.from(body)));
    entry.body = source;
    sent = watchStalls();
    send({ id, status: reply.status, headers, more: true });
    started = true;
    for await (const chunk of source as AsyncIterable<Buffer>) {
      for (let at = 0; at < chunk.length; at += FRAME) {
        if (!await piece({ id, piece64: chunk.subarray(at, at + FRAME).toString('base64') })) { source.destroy(); return; }
      }
    }
    if (!entry.cancelled) await piece({ id, end: true });
  } catch (error) {
    entry.body?.destroy();
    if (entry.cancelled) return;
    const words = (error as Error)?.message || String(error);
    console.error(`An answer to ${String(request.method)} ${String(request.path).split('?')[0]} failed:`, words);
    if (started) await piece({ id, end: true, error: words });
    else send(errorFrame(id, error));
  } finally {
    sent?.();
  }
}

const PARTIAL_GRACE_MS = 10 * 60_000;

/** Atomically points `<parent>/current` at `<targetName>` so saved MCP paths survive version cleanup. */
function pointCurrent(parent: string, targetName: string): void {
  const link = path.join(parent, 'current');
  const tmp = path.join(parent, `current.partial-${randomUUID().slice(0, 8)}`);
  try {
    fs.symlinkSync(targetName, tmp);
    fs.renameSync(tmp, link);
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

/**
 * Removes old folders under `~/.poly/engine/`, `~/.poly/node/`, and `~/.poly/deps/` except the ones this engine runs
 * from (`<engine>`, `<node>/bin/node`, and `<deps>/node_modules` when symlinked into `~/.poly/deps/`), once this engine
 * holds the machine's lock. Also keeps `~/.poly/engine/current` and `~/.poly/node/current` pointing at the active
 * version so saved CLI MCP entries stay valid across updates. Each runs only where this host lives under that folder
 * (never beside a checkout or on a system Node.js), and spares fresh `.partial*` directories from an in-flight install.
 */
export function removeOtherVersions(): void {
  let engine = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  try { engine = fs.realpathSync(engine); } catch {}
  let node: string;
  try { node = path.dirname(path.dirname(fs.realpathSync(process.execPath))); } catch { node = ''; }
  let deps: string;
  try { deps = path.dirname(fs.realpathSync(path.join(engine, 'node_modules'))); } catch { deps = ''; }
  const now = Date.now();
  for (const [folder, own] of [['engine', engine], ['node', node], ['deps', deps]]) {
    if (!own) continue;
    let parent: string;
    let names: string[];
    try {
      parent = fs.realpathSync(path.join(os.homedir(), '.poly', folder));
      names = fs.readdirSync(parent);
    } catch {
      continue;
    }
    if (path.dirname(own) !== parent) continue;
    const activeName = path.basename(own);
    if (folder === 'engine' || folder === 'node') pointCurrent(parent, activeName);
    for (const name of names) {
      if (name === activeName || ((folder === 'engine' || folder === 'node') && name === 'current')) continue;
      const target = path.join(parent, name);
      if (name.includes('.partial')) {
        if (!name.includes('.partial-rm-')) {
          try {
            if (now - fs.lstatSync(target).mtimeMs < PARTIAL_GRACE_MS) continue;
          } catch { continue; }
        }
        fs.promises.rm(target, { recursive: true, force: true })
          .catch(error => console.error(`An old version at ${target} could not be removed:`, (error as Error).message));
        continue;
      }
      // Move out of the live path atomically before background removal so an interrupted holder exit can never
      // leave a half-deleted `deps/`, `engine/`, or `node/` folder that a later probe mistakes for a valid install.
      const doomed = path.join(parent, `${name}.partial-rm-${randomUUID().slice(0, 8)}`);
      try {
        fs.renameSync(target, doomed);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          console.error(`An old version at ${target} could not be moved aside:`, (error as Error).message);
        }
        continue;
      }
      fs.promises.rm(doomed, { recursive: true, force: true })
        .catch(error => console.error(`An old version at ${doomed} could not be removed:`, (error as Error).message));
    }
  }
}
