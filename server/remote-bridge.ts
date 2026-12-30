// Thin SSH stdio bridge (`server/remote-bridge.ts`) attaching to the persistent `server/remote-holder.ts` daemon
// over a mode-0600 AF_UNIX socket. Opens zero TCP/UDP ports.
// On stdin EOF, stdout EPIPE, socket error, or 60 s idle watchdog expiry, ONLY this bridge exits — the persistent
// holder and its running turns/terminals remain alive on the remote host.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eachLine } from '../src/final-machines/lines.ts';
import { spawnDetachedHolder } from './remote-linger.ts';
import { argValue, BRIDGE_IDLE_MS, PROTOCOL_VERSION, remoteSocketPaths } from './remote-paths.ts';

// stdout carries protocol lines only; redirect all diagnostic writes to stderr.
const stdout = process.stdout;
const protocol = stdout.write.bind(stdout);
stdout.write = process.stderr.write.bind(process.stderr);

const HELLO_TIMEOUT_MS = 10_000;
const CONNECT_POLL_MS = 50;
const TOKEN_TIMEOUT_MS = 2_000;
const REPLACE_WAIT_MS = 5_000;
/** How long the holder has to answer on its socket before it is said to give no answer (`silent`), and Force restart ends it. */
const ANSWER_MS = 5_000;

interface ClientHello {
  lastBootId: string | null;
  lastEventId: number | null;
}

/**
 * The environment the account's shell gives a terminal (`-l -i`), printed between two marks by `env -0`, as the Mac app
 * reads this Mac's (`macos/Poly/Launch.swift`): what the person sets in `.bashrc` after its interactive test reaches
 * their CLIs here too. The bridge's own environment, its login shell's, where the shell does not answer in 10 s, and for
 * Poly's own variables, so that the holder works in the folder the bridge looks for it in (`POLY_DATA`).
 */
async function shellEnvironment(): Promise<NodeJS.ProcessEnv> {
  const shell = process.env.SHELL;
  if (!shell) return process.env;
  const [opening, closing] = [randomUUID(), randomUUID()];
  const printed = await new Promise<Buffer>(resolve => {
    const out: Buffer[] = [];
    // A session of its own: an interactive shell takes no terminal, and what it started ends with it at the timeout.
    const child = spawn(shell, ['-l', '-i', '-c', `printf %s ${opening}; /usr/bin/env -0; printf %s ${closing}`], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const done = () => { clearTimeout(timer); child.stdout.destroy(); resolve(Buffer.concat(out)); };
    const timer = setTimeout(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } done(); }, 10_000);
    child.stdout.on('data', chunk => out.push(chunk));
    child.on('error', done);
    child.on('exit', () => setTimeout(done, 50));
  });
  const text = printed.toString('utf8');
  const [start, end] = [text.indexOf(opening), text.lastIndexOf(closing)];
  if (start < 0 || end < start) {
    console.error(`Poly could not read the environment of ${shell} -l -i; the login shell's is used.`);
    return process.env;
  }
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const pair of text.slice(start + opening.length, end).split('\0')) {
    const at = pair.indexOf('=');
    if (at > 0 && !pair.startsWith('POLY_')) env[pair.slice(0, at)] = pair.slice(at + 1);
  }
  return env;
}

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function tryConnect(sockPath: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(sockPath);
    const onError = (error: NodeJS.ErrnoException) => {
      socket.removeListener('connect', onConnect);
      socket.destroy();
      reject(error);
    };
    const onConnect = () => {
      socket.removeListener('error', onError);
      resolve(socket);
    };
    socket.once('error', onError);
    socket.once('connect', onConnect);
  });
}

async function readToken(tokenPath: string): Promise<string> {
  const deadline = Date.now() + TOKEN_TIMEOUT_MS;
  for (;;) {
    try {
      const value = fs.readFileSync(tokenPath, 'utf8').trim();
      if (value) return value;
    } catch { /* holder may still be renaming token into place */ }
    if (Date.now() >= deadline) throw new Error(`Remote holder token at ${tokenPath} could not be read.`);
    await wait(CONNECT_POLL_MS);
  }
}

function fileSize(filePath: string): number {
  try { return fs.statSync(filePath).size; } catch { return 0; }
}

/** What the holder wrote to its log since it was `fromOffset` long; all of it where the holder has since capped it (`keepLog`). */
function readNewLogTail(logPath: string, fromOffset: number): string {
  try {
    const size = fs.statSync(logPath).size;
    const from = size < fromOffset ? 0 : fromOffset;
    if (size <= from) return '';
    const start = Math.max(from, size - 16_384);
    const fd = fs.openSync(logPath, 'r');
    try {
      const buf = Buffer.alloc(size - start);
      const read = fs.readSync(fd, buf, 0, buf.length, start);
      return buf.subarray(0, read).toString('utf8').trim();
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

async function waitForHolderReplace(sockPath: string): Promise<void> {
  const deadline = Date.now() + REPLACE_WAIT_MS;
  while (Date.now() < deadline) {
    if (!fs.existsSync(sockPath)) return;
    try {
      const probe = await tryConnect(sockPath);
      probe.destroy();
    } catch {
      return;
    }
    await wait(CONNECT_POLL_MS);
  }
}

/** The holder's `ready`, with the Poly version of its engine: read beside this one's, as an engine from before says only its folder. */
function withVersion(line: string, data: unknown): string {
  try {
    const info = JSON.parse(String(data)) as { engineVersion?: string; version?: string };
    const engines = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    info.version = (JSON.parse(fs.readFileSync(path.join(engines, path.basename(info.engineVersion!), 'package.json'), 'utf8')) as { version: string }).version;
    return JSON.stringify({ event: 'ready', data: JSON.stringify(info) });
  } catch { return line; }
}

async function main(): Promise<void> {
  const connectionId = argValue('--remote');
  if (!connectionId) {
    console.error('--remote takes the id of the connection this bridge runs for.');
    process.exit(2);
  }
  const engineVersion = argValue('--version') ?? '';
  const dataDir = process.env.POLY_DATA || path.join(os.homedir(), '.poly');
  fs.mkdirSync(path.resolve(dataDir), { recursive: true, mode: 0o700 });
  const paths = remoteSocketPaths(dataDir);
  const holderScript = path.join(path.dirname(fileURLToPath(import.meta.url)), 'remote-holder.ts');
  const logPath = path.join(path.resolve(dataDir), 'holder.log');

  let exiting = false;
  let activeSocket: net.Socket | null = null;
  let idleTimer: NodeJS.Timeout | null = null;
  let received = 0;
  let stdinPaused = false;
  let socketPaused = false;

  function exitBridge(code: number): never {
    if (exiting) process.exit(code);
    exiting = true;
    if (idleTimer) clearTimeout(idleTimer);
    if (activeSocket && !activeSocket.destroyed) activeSocket.destroy();
    process.exit(code);
  }

  function writeProtocol(sock: net.Socket, text: string): void {
    if (!protocol(text) && !socketPaused && !sock.destroyed) {
      socketPaused = true;
      sock.pause();
      const resume = () => {
        stdout.off('drain', resume);
        sock.off('close', resume);
        sock.off('error', resume);
        socketPaused = false;
        if (!sock.destroyed && !exiting) sock.resume();
      };
      stdout.once('drain', resume);
      sock.once('close', resume);
      sock.once('error', resume);
    }
  }

  function writeSocket(sock: net.Socket, text: string): void {
    if (sock.destroyed || !sock.writable) { exitBridge(0); return; }
    try {
      if (!sock.write(text) && !stdinPaused) {
        stdinPaused = true;
        pauseIdle();
        process.stdin.pause();
        const resume = () => {
          sock.off('drain', resume);
          sock.off('close', resume);
          sock.off('error', resume);
          stdinPaused = false;
          if (!exiting && !sock.destroyed && sock.writable) {
            if (attached) armIdle();
            process.stdin.resume();
          }
        };
        sock.once('drain', resume);
        sock.once('close', resume);
        sock.once('error', resume);
      }
    } catch {
      exitBridge(0);
    }
  }

  function resetIdle(): void {
    received += 1;
    if (idleTimer) idleTimer.refresh();
  }

  function pauseIdle(): void {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function armIdle(): void {
    pauseIdle();
    if (stdinPaused || exiting) return;
    idleTimer = setTimeout(() => {
      const before = received;
      setImmediate(() => {
        if (!stdinPaused && received === before) exitBridge(0);
      });
    }, BRIDGE_IDLE_MS);
  }

  stdout.on('error', () => exitBridge(0));
  process.stdin.on('end', () => {
    if (exiting) return;
    if (attached && activeSocket && !activeSocket.destroyed) {
      exiting = true;
      if (idleTimer) clearTimeout(idleTimer);
      const sock = activeSocket;
      const done = () => process.exit(0);
      sock.once('finish', done);
      sock.once('close', done);
      setTimeout(done, 250).unref();
      try { sock.end(); } catch { done(); }
      return;
    }
    exitBridge(0);
  });
  process.stdin.on('error', () => exitBridge(0));
  process.once('SIGINT', () => exitBridge(0));
  process.on('SIGTERM', () => exitBridge(0));

  // Read initial hello line from Mac client; buffer any subsequent stdin lines until socket attach completes.
  let helloReceived = false;
  let attached = false;
  const queuedStdin: string[] = [];
  let resolveHello!: (hello: ClientHello) => void;
  let rejectHello!: (error: Error) => void;
  const helloPromise = new Promise<ClientHello>((resolve, reject) => {
    resolveHello = resolve;
    rejectHello = reject;
  });

  const helloTimer = setTimeout(() => {
    if (!helloReceived) rejectHello(new Error('Timed out waiting for bridge hello on stdin.'));
  }, HELLO_TIMEOUT_MS);

  eachLine(process.stdin, line => {
    resetIdle();
    if (!helloReceived) {
      helloReceived = true;
      clearTimeout(helloTimer);
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.hello !== 1) {
          throw new Error('Expected {"hello":1,...} as the first line.');
        }
        resolveHello({
          lastBootId: typeof parsed.lastBootId === 'string' && parsed.lastBootId ? parsed.lastBootId : null,
          lastEventId: typeof parsed.lastEventId === 'number' && Number.isInteger(parsed.lastEventId) ? parsed.lastEventId : null,
        });
      } catch (error) {
        rejectHello(error instanceof Error ? error : new Error(String(error)));
      }
      return;
    }
    if (attached && activeSocket) {
      writeSocket(activeSocket, `${line}\n`);
    } else {
      queuedStdin.push(line);
    }
  });
  // Refresh the idle watchdog on raw stdin byte activity too, and pulse `{"rx":1}` while a large (>16 KB) single-line
  // upload is actively streaming in (so Mac never misclassifies a moving slow upload as a frozen host).
  let partialBytes = 0;
  let lastRxAt = 0;
  process.stdin.on('data', (chunk: Buffer | string) => {
    resetIdle();
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    const nl = buf.lastIndexOf(0x0a);
    partialBytes = nl === -1 ? partialBytes + buf.length : buf.length - nl - 1;
    if (attached && !stdinPaused && partialBytes >= 16_384 && Date.now() - lastRxAt >= 2_000) {
      lastRxAt = Date.now();
      protocol('{"rx":1}\n');
    }
  });

  let hello: ClientHello;
  try {
    hello = await helloPromise;
  } catch (error) {
    console.error((error as Error).message);
    exitBridge(1);
  }
  // Force restart: a holder that gives no answer here either ends, once, and the one started after it takes its place. One
  // that answers is attached to as on any connect, with everything it runs: only the link had failed.
  let mayEnd = process.argv.includes('--restart');
  const end = async (to?: string) => {
    mayEnd = false;
    await (await import('../src/lock.ts')).endHolder(path.resolve(dataDir), to);
  };
  // Update now: the holder of another version ends with all it runs, and this version's starts in its place.
  if (process.argv.includes('--update')) await end(engineVersion);

  async function connectOrSpawn(): Promise<net.Socket> {
    try {
      return await tryConnect(paths.sock);
    } catch (error) {
      if (mayEnd) {
        await end();
        return connectOrSpawn();
      }
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ECONNREFUSED') throw error;
    }

    const logOffset = fileSize(logPath);
    const runs = await spawnDetachedHolder(
      process.execPath,
      holderScript,
      ['--remote', connectionId!, '--version', engineVersion],
      logPath,
      await shellEnvironment(),
    );

    // It takes connections once its engine is open, however long its disk makes that: given up only once it has ended (asked
    // each second), as one does whose folder another Poly uses, and one that found another holder there, which takes them.
    for (let tries = 1, running = true; ; tries += 1) {
      try {
        return await tryConnect(paths.sock);
      } catch (error) {
        if (!running) throw new Error(readNewLogTail(logPath, logOffset) || (error as Error).message);
        if (tries % 20 === 0) running = await runs();
        await wait(CONNECT_POLL_MS);
      }
    }
  }

  // Attach loop: allows one clean `replace` cycle when the idle holder is running an older engine version, or one Force restart.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let socket: net.Socket;
    try {
      socket = await connectOrSpawn();
    } catch (error) {
      console.error((error as Error).message);
      exitBridge(1);
    }
    activeSocket = socket;
    socketPaused = false;

    let token: string;
    try {
      token = await readToken(paths.token);
    } catch (error) {
      console.error((error as Error).message);
      exitBridge(1);
    }

    const handshake = await new Promise<'attached' | 'replace' | 'silent'>((resolve, reject) => {
      let firstLine = true;
      setTimeout(() => {
        if (!firstLine) return;
        // Told to the Mac, whose Force restart asks first; the bridge waits on for a holder that is only slow.
        if (mayEnd) resolve('silent');
        else protocol(`${JSON.stringify({ event: 'silent' })}\n`);
      }, ANSWER_MS).unref();
      const fail = (error: Error) => {
        if (firstLine) {
          firstLine = false;
          reject(error);
        } else {
          exitBridge(0);
        }
      };
      socket.on('error', error => fail(error));
      socket.on('close', () => {
        if (firstLine) {
          firstLine = false;
          reject(new Error('Remote holder closed connection during handshake.'));
        } else {
          exitBridge(0);
        }
      });

      eachLine(socket, line => {
        if (firstLine) {
          firstLine = false;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(line);
            if (!msg || typeof msg !== 'object' || Array.isArray(msg)) throw new Error('invalid json');
          } catch {
            reject(new Error(`Unexpected response from remote holder: ${line.slice(0, 200)}`));
            return;
          }
          if (msg.bridgeAction === 'replace') {
            resolve('replace');
            return;
          }
          if (typeof msg.error === 'string') {
            reject(new Error(`Remote holder refused bridge: ${msg.error}`));
            return;
          }
          if (msg.event === 'refused') {
            protocol(`${line}\n`);
            try {
              const detail = JSON.parse(String(msg.data ?? '{}')) as { message?: unknown };
              if (typeof detail.message === 'string') console.error(detail.message);
            } catch { /* ignore */ }
            setTimeout(() => exitBridge(1), 500).unref();
            stdout.end(() => exitBridge(1));
            return;
          }
          writeProtocol(socket, `${msg.event === 'ready' ? withVersion(line, msg.data) : line}\n`);
          attached = true;
          armIdle();
          while (queuedStdin.length > 0) {
            const next = queuedStdin.shift()!;
            writeSocket(socket, `${next}\n`);
          }
          resolve('attached');
          return;
        }
        writeProtocol(socket, `${line}\n`);
      });

      socket.write(`${JSON.stringify({
        bridgeHello: 1,
        protocolVersion: PROTOCOL_VERSION,
        connectionId,
        engineVersion,
        token,
        lastBootId: hello.lastBootId,
        lastEventId: hello.lastEventId,
      })}\n`);
    }).catch(error => {
      console.error((error as Error).message);
      exitBridge(1);
    });

    if (handshake === 'attached') return;
    // Holder is shutting down for version replacement: wait for it to release the socket, then spawn our version. One that
    // gave no answer is ended, and ours started.
    activeSocket = null;
    socket.removeAllListeners();
    socket.destroy();
    if (handshake === 'silent') await end();
    else await waitForHolderReplace(paths.sock);
  }

  console.error('Remote holder replacement did not complete.');
  exitBridge(1);
}

await main();
