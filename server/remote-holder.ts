// Persistent per-host remote engine daemon (`server/remote-holder.ts`).
// Keeps agent turns, terminals, and background tasks alive across SSH disconnects, laptop sleep, and Mac Poly Quit.
// Speaks the JSON-line protocol exclusively over a mode-0600 AF_UNIX socket authenticated by a 256-bit token file;
// opens zero TCP/UDP ports. Thin `server/remote-bridge.ts` processes attach over SSH stdio and detach freely.
import buffer from 'node:buffer';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Engine, RemoteMailboxRequest } from '../src/index.ts';
import type { InflightEntry, LineWriter as Writer, SmallReplyFrame } from './protocol.ts';

import { constants, enableCompileCache } from 'node:module';
const cache = enableCompileCache();
if (cache.status === constants.compileCacheStatus.FAILED) console.error(`Poly: no module compile cache: ${cache.message}`);
const { onDisk, writeFileAtomic } = await import('../src/log.ts');

/** `holder.log`'s cap, as the Mac's `engine.log` has (`macos/Poly/Engine.swift` `maxLogBytes`). */
const LOG_CAP = 10 * 1024 * 1024;
/** How much of it waits in memory at most while the disk takes none: past it, lines are left out. */
const LOG_HELD = 1024 * 1024;

/**
 * Keeps `file`, the log the bridge opened as this process's stderr (`remote-linger.ts` `spawnDetachedHolder`, the
 * bridge's path), without waiting for the disk (`log.ts` `onDisk`), and caps it as the Mac caps `engine.log`: lines that
 * would take it to `LOG_CAP` first move what it holds to the one backup beside it, `holder.1.log` (replacing the last),
 * and it starts again empty, so the lines of the run going on are in the two. Its stderr stays the same open file, written
 * to its end (opened to append), for every writer: these lines, Node's own last words on a crash, another holder refused at
 * its start; so it is copied and emptied, not renamed. Where stderr is not `file` (a holder started by hand), nothing is
 * changed. A copy that fails empties nothing.
 */
function keepLog(file: string): void {
  const same = (open: fs.Stats): boolean => {
    const named = fs.statSync(file, { throwIfNoEntry: false });
    return named?.dev === open.dev && named.ino === open.ino;
  };
  try { if (!same(fs.fstatSync(2))) return; } catch { return; }
  const [fstat, ftruncate, append] = [promisify(fs.fstat), promisify(fs.ftruncate), promisify(fs.writeFile)];
  let waiting: Buffer[] = [];
  let size = 0;
  let writing = false;
  const take = () => {
    const lines = Buffer.concat(waiting);
    waiting = [];
    size = 0;
    return lines;
  };
  const write = async () => {
    writing = true;
    while (size) {
      await onDisk(async () => {
        const open = await fstat(2);
        if (open.size && open.size + size >= LOG_CAP) try {
          // Removed or replaced by hand, its lines can no longer be read by name: emptied without a copy.
          if (same(open)) await fs.promises.copyFile(file, file.replace(/\.log$/, '.1.log'));
          await ftruncate(2, 0);
        } catch { /* Tried again with the next lines. */ }
        await append(2, take());
      }, () => true).catch(() => { /* No other place to say it. */ });
    }
    writing = false;
  };
  process.stderr.write = ((chunk: string | Uint8Array, encoding?: unknown, done?: unknown) => {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, typeof encoding === 'string' ? encoding as BufferEncoding : 'utf8') : Buffer.from(chunk);
    if (size < LOG_HELD) {
      waiting.push(bytes);
      size += bytes.length;
      if (!writing) void write();
    }
    const written = typeof encoding === 'function' ? encoding : done;
    if (typeof written === 'function') process.nextTick(written as () => void);
    return true;
  }) as typeof process.stderr.write;
  process.on('exit', () => { try { fs.writeSync(2, take()); } catch { /* As above. */ } });
}

// All diagnostics go to stderr (`holder.log`, capped). Protocol traffic runs strictly over the Unix domain socket.
keepLog(path.join(path.resolve(process.env.POLY_DATA || path.join(os.homedir(), '.poly')), 'holder.log'));
process.stdout.write = process.stderr.write.bind(process.stderr);

const { openEngine } = await import('../src/index.ts');
const { eachLine } = await import('../src/final-machines/lines.ts');
const { FolderInUse, closing: closingHolder, endStaleHolder, heard: heardHolder, isLiveHolder } = await import('../src/lock.ts');
const { LineWriter, answerRequest, errorFrame, removeOtherVersions, smallReplyFrame, writeReply } = await import('./protocol.ts');
const {
  argValue, HOLDER_IDLE_MS, IDEMPOTENCY_TTL_MS, MAX_IDEMPOTENCY, MAX_REPLAY_BYTES, MAX_REPLAY_EVENTS, PROTOCOL_VERSION,
  remoteSocketPaths,
} = await import('./remote-paths.ts');
const { startLingerMonitor } = await import('./remote-linger.ts');

const HELLO_TIMEOUT_MS = 10_000;
const FOREIGN_ACTIVE_MS = 20_000;
const IDLE_CHECK_MS = 15_000;
const MAILBOX_RPC_MS = 15_000;
const MAX_STAGED_BODY = Math.min(buffer.constants.MAX_STRING_LENGTH, 128 * 1024 * 1024);
const UNCACHEABLE_POST = /^\/api\/terminals\/[^/]+\/(?:write|resize)$/;

interface IncomingRequest {
  req: Record<string, unknown>;
  chunks: string[];
  bytes: number;
  tooLarge: boolean;
}

interface ReplayEntry {
  seq: number;
  line: string;
  bytes: number;
}

interface IdempotencyEntry {
  at: number;
  pending?: Promise<SmallReplyFrame | null>;
  reply?: SmallReplyFrame;
}

interface BridgeClient {
  socket: net.Socket;
  connectionId: string;
  lastHeardAt: number;
  inflight: Map<unknown, InflightEntry>;
  incoming: Map<unknown, IncomingRequest>;
  incomingBytes: number;
  writer: Writer;
}

async function main(): Promise<void> {
  const remote = argValue('--remote');
  if (!remote) {
    console.error('--remote takes the id of the connection this engine runs for.');
    process.exitCode = 2;
    return;
  }
  const engineVersion = argValue('--version') ?? '';
  const dataDir = process.env.POLY_DATA || path.join(os.homedir(), '.poly');
  fs.mkdirSync(path.resolve(dataDir), { recursive: true, mode: 0o700 });
  const paths = remoteSocketPaths(dataDir);

  const open = () => openEngine({ dataDir, remote, holder: { socket: paths.sock, version: engineVersion } });
  let engine: Engine;
  try {
    engine = open();
  } catch (error) {
    if (!(error instanceof FolderInUse)) {
      console.error((error as Error).message);
      process.exitCode = 1;
      return;
    }
    if (await isLiveHolder(error.folder)) {
      // Another racing bridge already started a live holder for this folder: exit cleanly without spamming errors.
      process.exitCode = 0;
      return;
    }
    const held = await endStaleHolder(error.folder, remote);
    if (!held.freed) {
      if (await isLiveHolder(error.folder)) {
        process.exitCode = 0;
        return;
      }
      console.error(held.words);
      process.exitCode = 1;
      return;
    }
    console.error(held.words);
    try {
      engine = open();
    } catch (again) {
      if (again instanceof FolderInUse && await isLiveHolder(again.folder)) {
        process.exitCode = 0;
        return;
      }
      console.error((again as Error).message);
      process.exitCode = 1;
      return;
    }
  }

  const root = fs.realpathSync(path.resolve(dataDir));
  removeOtherVersions();

  // Write the 256-bit auth token atomically BEFORE binding the Unix socket so any connecting bridge finds it ready.
  const authToken = randomBytes(32).toString('hex');
  const authTokenBuf = Buffer.from(authToken, 'utf8');
  writeFileAtomic(paths.token, `${authToken}\n`, { mode: 0o600 });

  // Safe to unlink a stale socket file now that we exclusively hold `engine.lock`.
  fs.rmSync(paths.sock, { force: true });

  const bootId = randomUUID();
  let eventSeq = 0;
  const replay: ReplayEntry[] = [];
  let replayBytes = 0;
  let attaching = false;
  let attachQueue: ReplayEntry[] = [];

  const idempotency = new Map<string, IdempotencyEntry>();
  let activeIdempotentPosts = 0;
  const pendingMailbox = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  let nextMailbox = 0;

  let activeBridge: BridgeClient | null = null;
  let upgradePending = false;
  let closing = false;
  let idleTimer: NodeJS.Timeout | null = null;
  let markedHeard = 0;

  function markHeard(): void {
    const now = Date.now();
    if (now - markedHeard >= 4_000) {
      markedHeard = now;
      heardHolder(root);
    }
  }

  function liveChatTerminals(): number {
    const liveHostShells = engine.terminals.list('').filter(shell => shell.exited === null).length;
    return Math.max(0, engine.terminals.liveCount() - liveHostShells);
  }

  function isWorkActive(includeHostShells = true): boolean {
    if (activeIdempotentPosts > 0) return true;
    const r = engine.running();
    if (r.chats > 0 || r.background > 0) return true;
    if (includeHostShells) return r.terminals > 0 || engine.terminals.liveCount() > 0;
    return liveChatTerminals() > 0;
  }

  function clearIdleTimer(): void {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function checkIdle(): void {
    if (closing) return;
    if (activeBridge !== null || isWorkActive()) {
      clearIdleTimer();
      return;
    }
    if (upgradePending) {
      void shutdown('upgrade');
      return;
    }
    if (idleTimer === null) {
      idleTimer = setTimeout(() => {
        idleTimer = null;
        if (!closing && activeBridge === null && !isWorkActive()) {
          void shutdown('idle');
        }
      }, HOLDER_IDLE_MS);
    }
  }

  function rejectAllMailbox(message: string): void {
    for (const waiting of pendingMailbox.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(new Error(message));
    }
    pendingMailbox.clear();
  }

  function detachBridge(bridge: BridgeClient, destroySocket: boolean, { check = true }: { check?: boolean } = {}): void {
    if (activeBridge === bridge) {
      activeBridge = null;
      rejectAllMailbox('Connection to the primary machine is detached.');
      // Ephemeral Settings host shells (`chat: ''`) have no tab to reattach to; end them so they never pin the holder.
      void engine.terminals.endFor('');
    }
    // Cancel in-flight GET/stream replies for this bridge. In-flight POSTs with `cmdId` continue in the background.
    for (const entry of bridge.inflight.values()) {
      entry.cancelled = true;
      entry.body?.destroy();
    }
    bridge.inflight.clear();
    bridge.incoming.clear();
    bridge.incomingBytes = 0;
    if (destroySocket && !bridge.socket.destroyed) {
      bridge.socket.destroy();
    }
    if (check) checkIdle();
  }

  function pruneIdempotency(now: number): void {
    for (const [key, item] of idempotency) {
      if (now - item.at > IDEMPOTENCY_TTL_MS && !item.pending) idempotency.delete(key);
    }
    if (idempotency.size > MAX_IDEMPOTENCY) {
      for (const [key, item] of idempotency) {
        if (idempotency.size <= MAX_IDEMPOTENCY) break;
        if (!item.pending) idempotency.delete(key);
      }
    }
  }

  function sendToBridge(bridge: BridgeClient, message: Record<string, unknown>): void {
    if (activeBridge !== bridge || bridge.socket.destroyed || !bridge.socket.writable) return;
    try { bridge.writer.line(`${JSON.stringify(message)}\n`); } catch { /* handled on socket error/close */ }
  }

  async function handleBridgeLine(bridge: BridgeClient, line: string): Promise<void> {
    bridge.lastHeardAt = Date.now();
    markHeard();
    let request: Record<string, unknown>;
    try {
      request = JSON.parse(line);
      if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('not an object');
    } catch {
      console.error('A line from the bridge could not be read:', line.slice(0, 200));
      return;
    }

    if (request.control === 'shutdown') {
      void shutdown('control');
      return;
    }
    if ('ping' in request) {
      sendToBridge(bridge, { pong: request.ping });
      return;
    }
    if ('cancel' in request) {
      const staged = bridge.incoming.get(request.cancel);
      if (staged) {
        bridge.incomingBytes = Math.max(0, bridge.incomingBytes - staged.bytes);
        bridge.incoming.delete(request.cancel);
      }
      const entry = bridge.inflight.get(request.cancel);
      if (entry) {
        entry.cancelled = true;
        entry.body?.destroy();
      }
      return;
    }
    if (typeof request.mailboxReply === 'number') {
      const waiting = pendingMailbox.get(request.mailboxReply);
      if (waiting) {
        pendingMailbox.delete(request.mailboxReply);
        clearTimeout(waiting.timer);
        if (request.ok === true) waiting.resolve(request.data);
        else waiting.reject(new Error(typeof request.error === 'string' ? request.error : 'The primary machine refused the mailbox request.'));
      }
      return;
    }
    // Chunked upstream request frames are staged synchronously before any await so arrival order is preserved.
    if (request.more === true && 'method' in request && 'id' in request) {
      const prev = bridge.incoming.get(request.id);
      if (prev) bridge.incomingBytes = Math.max(0, bridge.incomingBytes - prev.bytes);
      bridge.incoming.set(request.id, { req: request, chunks: [], bytes: 0, tooLarge: false });
      return;
    }
    if (typeof request.piece === 'string' && 'id' in request) {
      const staged = bridge.incoming.get(request.id);
      if (staged && !staged.tooLarge) {
        const pieceBytes = Buffer.byteLength(request.piece, 'utf8');
        if (bridge.incomingBytes + pieceBytes > MAX_STAGED_BODY) {
          bridge.incomingBytes = Math.max(0, bridge.incomingBytes - staged.bytes);
          staged.chunks = [];
          staged.bytes = 0;
          staged.tooLarge = true;
        } else {
          staged.chunks.push(request.piece);
          staged.bytes += pieceBytes;
          bridge.incomingBytes += pieceBytes;
        }
      }
      // Acknowledge every piece immediately so the sender's upload window stays balanced even after cancel or overflow.
      sendToBridge(bridge, { ack: request.id });
      return;
    }
    if (request.end === true && 'id' in request) {
      const staged = bridge.incoming.get(request.id);
      if (!staged) return;
      bridge.incoming.delete(request.id);
      bridge.incomingBytes = Math.max(0, bridge.incomingBytes - staged.bytes);
      if (staged.tooLarge) {
        sendToBridge(bridge, {
          id: request.id,
          status: 413,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ error: 'Request body is too large.' }),
        });
        return;
      }
      const assembled: Record<string, unknown> = { ...staged.req, body: staged.chunks.join('') };
      delete assembled.more;
      request = assembled;
    }
    // Keepalive `{}` or control line with no method.
    if (!('method' in request)) return;

    const id = request.id ?? null;
    const method = request.method;
    const rawPath = String(request.path ?? '');
    const pathname = rawPath.split('?')[0];
    const cmdId = typeof request.cmdId === 'string' && request.cmdId ? request.cmdId : null;
    const useIdempotency = Boolean(cmdId && method === 'POST' && !UNCACHEABLE_POST.test(pathname));

    if (useIdempotency && cmdId) {
      const idemKey = `${request.remoteClient === true ? '1' : '0'}\0${pathname}\0${cmdId}`;
      const now = Date.now();
      pruneIdempotency(now);
      const existing = idempotency.get(idemKey);
      if (existing && (existing.pending || now - existing.at <= IDEMPOTENCY_TTL_MS)) {
        if (existing.reply) {
          sendToBridge(bridge, { id, ...existing.reply });
          return;
        }
        if (existing.pending) {
          const cached = await existing.pending;
          if (cached) {
            sendToBridge(bridge, { id, ...cached });
            return;
          }
          // In-flight POST returned an uncacheable >1 MiB/streaming reply; fall through to execute and stream.
        }
      }
      // Run the POST to completion even if this bridge disconnects before it settles.
      const record: IdempotencyEntry = { at: now };
      const streaming: { reply: Awaited<ReturnType<typeof answerRequest>> | null } = { reply: null };
      activeIdempotentPosts += 1;
      const work = (async (): Promise<SmallReplyFrame | null> => {
        try {
          const reply = await answerRequest(engine, request);
          const small = smallReplyFrame(reply);
          if (small) {
            // Cache only successful (2xx/3xx) outcomes so transient 4xx/5xx failures can be retried cleanly. A send's is not:
            // the engine tells one sent again itself, and sends again one its turn never took.
            if (reply.status >= 200 && reply.status < 400 && !pathname.endsWith('/send')) {
              record.reply = small;
              record.at = Date.now();
            }
            return small;
          }
          streaming.reply = reply;
          return null;
        } catch (error) {
          const frame = errorFrame(id, error);
          return {
            status: Number(frame.status) || 500,
            headers: (frame.headers as Record<string, string>) || {},
            body: typeof frame.body === 'string' ? frame.body : '',
          };
        } finally {
          activeIdempotentPosts -= 1;
          record.pending = undefined;
          if (!record.reply && idempotency.get(idemKey) === record) idempotency.delete(idemKey);
          checkIdle();
        }
      })();
      record.pending = work;
      idempotency.set(idemKey, record);
      pruneIdempotency(now);

      const small = await work;
      if (small) {
        sendToBridge(bridge, { id, ...small });
      } else if (streaming.reply) {
        const reply = streaming.reply;
        if (activeBridge !== bridge || bridge.socket.destroyed) {
          if (reply.body && typeof (reply.body as { destroy?: () => void }).destroy === 'function') {
            (reply.body as { destroy: () => void }).destroy();
          }
          return;
        }
        const entry: InflightEntry = { cancelled: false, body: null };
        if (id !== null) bridge.inflight.set(id, entry);
        try {
          await writeReply(bridge.writer, id, reply, entry, request);
        } finally {
          if (bridge.inflight.get(id) === entry) bridge.inflight.delete(id);
        }
      }
      return;
    }

    const entry: InflightEntry = { cancelled: false, body: null };
    if (id !== null) bridge.inflight.set(id, entry);
    try {
      let reply = await answerRequest(engine, request);
      if (method === 'GET' && pathname === '/api/running' && reply.status === 200 && typeof reply.body === 'string') {
        try {
          const counts = JSON.parse(reply.body) as Record<string, unknown>;
          reply = { ...reply, body: JSON.stringify({ ...counts, liveTerminals: liveChatTerminals() }) };
        } catch { /* keep original reply */ }
      }
      if (activeBridge !== bridge || bridge.socket.destroyed) {
        entry.cancelled = true;
        if (reply.body && typeof (reply.body as { destroy?: () => void }).destroy === 'function') {
          (reply.body as { destroy: () => void }).destroy();
        }
        return;
      }
      await writeReply(bridge.writer, id, reply, entry, request);
    } finally {
      if (bridge.inflight.get(id) === entry) bridge.inflight.delete(id);
      checkIdle();
    }
  }

  const lingerMonitor = startLingerMonitor(linger => {
    if (activeBridge && !activeBridge.socket.destroyed) {
      sendToBridge(activeBridge, { event: 'host-info', data: JSON.stringify({ linger }) });
    }
  });

  engine.setRemoteMailboxBridge({
    call<T = unknown>(request: RemoteMailboxRequest): Promise<T> {
      if (closing) return Promise.reject(new Error('Poly is shutting down.'));
      const bridge = activeBridge;
      if (!bridge || bridge.socket.destroyed || !bridge.socket.writable) {
        return Promise.reject(new Error('Connection to the primary machine is detached.'));
      }
      const id = ++nextMailbox;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingMailbox.delete(id);
          reject(new Error('The primary machine did not answer the mailbox request in time.'));
        }, MAILBOX_RPC_MS);
        timer.unref();
        pendingMailbox.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
        sendToBridge(bridge, { mailbox: id, ...request });
      });
    },
  });

  engine.on(event => {
    eventSeq += 1;
    const line = `${JSON.stringify({ event: event.type, eventId: eventSeq, data: JSON.stringify(event) })}\n`;
    const entry: ReplayEntry = { seq: eventSeq, line, bytes: Buffer.byteLength(line) };
    replay.push(entry);
    replayBytes += entry.bytes;
    while (replay.length > MAX_REPLAY_EVENTS || replayBytes > MAX_REPLAY_BYTES) {
      const dropped = replay.shift()!;
      replayBytes -= dropped.bytes;
    }
    if (attaching) {
      attachQueue.push(entry);
    } else if (activeBridge && !activeBridge.socket.destroyed && activeBridge.socket.writable) {
      try { activeBridge.socket.write(line); } catch { /* handled on socket error/close */ }
    }
    if (event.type === 'summary' || event.type === 'terminals' || event.type === 'chat') {
      checkIdle();
    }
  });

  function handleConnection(socket: net.Socket): void {
    if (closing) {
      socket.destroy();
      return;
    }
    let authed = false;
    let bridge: BridgeClient | null = null;
    const helloTimer = setTimeout(() => {
      if (!authed && !socket.destroyed) socket.destroy();
    }, HELLO_TIMEOUT_MS);
    helloTimer.unref();

    socket.on('error', () => {
      clearTimeout(helloTimer);
      if (bridge) detachBridge(bridge, false);
    });
    socket.on('close', () => {
      clearTimeout(helloTimer);
      if (bridge) detachBridge(bridge, false);
    });

    eachLine(socket, line => {
      if (!authed) {
        clearTimeout(helloTimer);
        let hello: Record<string, unknown>;
        try {
          hello = JSON.parse(line);
          if (!hello || typeof hello !== 'object' || Array.isArray(hello) || hello.bridgeHello !== 1) throw new Error('bad hello');
        } catch {
          socket.end(`${JSON.stringify({ error: 'invalid-hello' })}\n`);
          return;
        }

        // Constant-time token comparison.
        const given = Buffer.from(typeof hello.token === 'string' ? hello.token : '', 'utf8');
        if (given.length !== authTokenBuf.length || !timingSafeEqual(given, authTokenBuf)) {
          socket.end(`${JSON.stringify({ error: 'unauthorized' })}\n`);
          return;
        }

        const connId = typeof hello.connectionId === 'string' ? hello.connectionId : '';
        const bridgeVersion = typeof hello.engineVersion === 'string' ? hello.engineVersion : '';
        const protoVer = typeof hello.protocolVersion === 'number' ? hello.protocolVersion : 0;

        // Refuse a foreign machine while another machine's bridge is actively heard within 20 s.
        if (activeBridge && activeBridge.connectionId !== connId && Date.now() - activeBridge.lastHeardAt < FOREIGN_ACTIVE_MS) {
          socket.end(`${JSON.stringify({
            event: 'refused',
            data: JSON.stringify({
              code: 'in-use',
              message: `Another Poly is using ${root}: Poly on another computer is connected to it. This one connects once that one lets go.`,
            }),
          })}\n`);
          return;
        }

        // Handle engine version mismatch between newly installed bridge and running holder.
        // Ephemeral Settings host shells (`chat: ''`) end on bridge detach anyway, so only chat terminals and active
        // work hold back replacement.
        const mismatch = Boolean(bridgeVersion && engineVersion && bridgeVersion !== engineVersion);
        if (mismatch) {
          if (!isWorkActive(false)) {
            socket.end(`${JSON.stringify({ bridgeAction: 'replace' })}\n`);
            void shutdown('replace');
            return;
          }
          if (protoVer !== PROTOCOL_VERSION) {
            socket.end(`${JSON.stringify({
              event: 'refused',
              data: JSON.stringify({
                code: 'protocol-mismatch',
                message: `Remote holder protocol version ${PROTOCOL_VERSION} is incompatible with bridge version ${protoVer}.`,
              }),
            })}\n`);
            return;
          }
        }
        // An update waits for as long as the Poly connected is another version than this engine.
        upgradePending = mismatch;

        // Replace any existing bridge (same connectionId or stale foreign bridge) without triggering idle/upgrade shutdown.
        if (activeBridge) detachBridge(activeBridge, true, { check: false });

        authed = true;
        // Answers' pieces take turns behind small lines and events (`protocol.ts` `LineWriter`).
        const writer = new LineWriter({ write: text => (!socket.destroyed && socket.writable ? socket.write(text) : true), stream: socket });
        bridge = {
          socket,
          connectionId: connId,
          lastHeardAt: Date.now(),
          inflight: new Map(),
          incoming: new Map(),
          incomingBytes: 0,
          writer,
        };
        activeBridge = bridge;
        clearIdleTimer();
        markHeard();

        // Compute replay set and flush `ready` + replay + any live events monotonically.
        const lastBootId = typeof hello.lastBootId === 'string' && hello.lastBootId ? hello.lastBootId : null;
        const lastEventId = typeof hello.lastEventId === 'number' && Number.isInteger(hello.lastEventId) ? hello.lastEventId : null;
        let toReplay: ReplayEntry[] = [];
        let missed = false;

        if (lastBootId === bootId && lastEventId !== null) {
          if (lastEventId === eventSeq) {
            toReplay = [];
            missed = false;
          } else if (replay.length > 0 && lastEventId >= replay[0].seq - 1 && lastEventId < eventSeq) {
            toReplay = replay.filter(item => item.seq > lastEventId);
            missed = false;
          } else {
            missed = true;
          }
        } else if (lastBootId !== null && lastBootId !== bootId) {
          missed = true;
        }

        attaching = true;
        attachQueue = [];
        const readyPayload = {
          bootId,
          eventId: eventSeq,
          replayed: toReplay.length,
          missed,
          engineVersion,
          upgradePending,
          linger: lingerMonitor.current(),
          chunkedRequests: true,
        };
        let lastSentSeq = toReplay.length > 0 ? toReplay[toReplay.length - 1].seq : eventSeq;
        try {
          socket.write(`${JSON.stringify({ event: 'ready', data: JSON.stringify(readyPayload) })}\n`);
          for (const item of toReplay) socket.write(item.line);
          for (const queued of attachQueue) {
            if (queued.seq > lastSentSeq) {
              socket.write(queued.line);
              lastSentSeq = queued.seq;
            }
          }
        } catch { /* socket error/close handles cleanup */ }
        attachQueue = [];
        attaching = false;
        return;
      }

      if (bridge && activeBridge === bridge) {
        void handleBridgeLine(bridge, line).catch(error => console.error('A request could not be answered:', error));
      }
    });
  }

  const server = net.createServer(handleConnection);
  server.on('error', error => {
    console.error('Remote holder socket server failed:', error.message);
    void shutdown('server-error', 1);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(paths.sock, () => {
      server.off('error', reject);
      try { fs.chmodSync(paths.sock, 0o600); } catch (error) { console.error('Could not chmod holder socket:', (error as Error).message); }
      resolve();
    });
  });

  const idlePoll = setInterval(checkIdle, IDLE_CHECK_MS);
  idlePoll.unref();
  // Arm the idle timer right away in case the spawning bridge never attaches.
  checkIdle();

  async function shutdown(reason: string, exitCode = 0): Promise<void> {
    if (closing) return;
    closing = true;
    console.error(`Remote holder shutting down (${reason}).`);
    clearIdleTimer();
    clearInterval(idlePoll);
    lingerMonitor.stop();
    const marked = closingHolder(root);
    engine.setRemoteMailboxBridge(null);
    rejectAllMailbox('Poly is shutting down.');

    const current = activeBridge;
    activeBridge = null;
    const holdForControl = reason === 'control';
    if (current) {
      for (const entry of current.inflight.values()) {
        entry.cancelled = true;
        entry.body?.destroy();
      }
      current.inflight.clear();
      current.incoming.clear();
      current.incomingBytes = 0;
      if (!holdForControl) {
        try { current.socket.end(); } catch { /* ignore */ }
      }
    }

    if (holdForControl) {
      // Stop accepting new bridge connections immediately, while keeping the control bridge open until `engine.close()`
      // finishes so the Mac's `stop: true` wait actually waits for turns and terminals to stop.
      server.close();
    } else {
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        setTimeout(resolve, 500).unref();
      });
    }

    // Unlink socket and token BEFORE `engine.close()` releases `engine.lock`, so we can never unlink a replacement
    // holder's newly bound socket/token.
    await Promise.all([marked, ...[paths.sock, paths.token].map(file => fs.promises.rm(file, { force: true }))]);

    let code = exitCode;
    try {
      await engine.close();
    } catch (error) {
      console.error('Shutdown failed:', (error as Error)?.message ?? error);
      code = 1;
    }
    if (holdForControl && current && !current.socket.destroyed) {
      await new Promise<void>(resolve => {
        const done = () => resolve();
        current.socket.once('close', done);
        current.socket.once('finish', done);
        setTimeout(done, 250).unref();
        try { current.socket.end(); } catch { done(); }
      });
    }
    process.exit(code);
  }

  process.once('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
}

await main();
