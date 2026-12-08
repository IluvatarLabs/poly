// The HTTP server, the browser backup: it serves the GUI's files, answers each request from the table in
// `server/routes.ts` and turns the engine's events into Server-Sent Events. It holds no chat state. It binds 127.0.0.1
// only; remote use is a same-port `ssh -L`. Every request carries the token it prints at start. Start it
// as `node server/main.ts`; the agents inherit its environment. The Mac app does not use it: it reaches the
// same table over a pipe (`server/stdio.ts`), and needs no token, since it opens no port.
import buffer from 'node:buffer';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
// The engine's modules come through Node's own compile cache, enabled before they are imported, as npm (`lib/cli.js`)
// and TypeScript (`lib/tsc.js`, "a shim which defers loading the real module until the compile cache is enabled") load
// theirs: a module already stripped of its types is read from the cache, and Node's type stripper, whose memory stays
// at the size of the largest file it has stripped, is not run for it. It never throws; a cache it cannot use is said.
import { constants, enableCompileCache } from 'node:module';
const cache = enableCompileCache();
if (cache.status === constants.compileCacheStatus.FAILED) console.error(`Poly: no module compile cache: ${cache.message}`);
const { openEngine } = await import('../src/index.ts');
const { SECURITY_HEADERS, errorReply, fail, get, isPageFile, json, post } = await import('./routes.ts');
import type { Engine } from '../src/index.ts';
import type { Body, Reply } from './routes.ts';

// A request's JSON is bounded by the runtime alone, so that the backup refuses nothing the Mac app's pipe
// (`server/stdio.ts`, which has none) or the CLI takes (allowing files of any size to be saved): the
// longest string Node can make, past which a body cannot be read as one text at all.
const BODY_LIMIT = buffer.constants.MAX_STRING_LENGTH;

// A reply's own headers go over the ones set for every reply (Node's `writeHead` documentation: its headers take
// precedence over those of `setHeader`), so the page's policy with its nonce replaces the plain one. A body streamed
// from disk is piped at the pace the browser consumes it; one the browser gave up on, or whose reading
// failed, is cut off, its file closed with its stream.
function send(res: ServerResponse, reply: Reply): void {
  res.writeHead(reply.status, { ...reply.headers, ...(reply.type ? { 'Content-Type': reply.type } : {}) });
  if (reply.body instanceof Readable) {
    pipeline(reply.body, res).catch(() => res.destroy());
    return;
  }
  res.end(reply.body);
}
// A response already under way cannot carry an error, so it is cut off rather than ended as if it succeeded.
function sendError(res: ServerResponse, error: unknown): void {
  const reply = errorReply(error);
  if (res.headersSent) { res.destroy(); return; }
  send(res, reply);
}

// A JSON object of at most `limit` bytes, decoded once at the end so a multi-byte character split across chunks survives.
async function readBody(req: IncomingMessage, limit: number): Promise<Body> {
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) fail('Send JSON content.', 415);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) fail('Request is too large.', 413);
    chunks.push(chunk);
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { fail('Invalid JSON request.', 400); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('Invalid JSON request.', 400);
  return value as Body;
}

function main(): void {
  const port = Number(process.env.POLY_PORT || 4680);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('POLY_PORT must be a port number from 1 to 65535.');
  const dataDir = process.env.POLY_DATA || path.join(os.homedir(), '.poly');
  // Dropped files staged by the browser backup (`/api/files/stage`), kept private to this instance.
  const staged = path.join(dataDir, 'staged');
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  // Made at each start, as Codeshi's desktop app makes the token its server asks for (`desktop/main.mjs:70` at
  // `f6fdf9c`). Without it, any local process that sends the right `Host` and `X-Poly: 1` would pass, and with
  // terminals that is a shell.
  const token = randomBytes(32).toString('hex');
  let engine: Engine | null = null;
  let closing = false;

  const streams = new Set<ServerResponse>();
  // A stream that has ended or is ending (at a stop, `shutdown` ends each before the engine's last events, a terminal's
  // end among them), or whose browser has gone, takes nothing more: a write after its end is an `error` event with no
  // listener, which would end the process.
  const broadcast = (text: string) => {
    for (const stream of streams) if (!stream.writableEnded && !stream.destroyed) stream.write(text);
  };
  const keepalive = setInterval(() => broadcast(': keepalive\n\n'), 15000);
  keepalive.unref();

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const poly = engine;
    if (closing || !poly) return send(res, json(503, { error: closing ? 'Poly is stopping.' : 'Poly is starting.' }));
    if (!hosts.includes(String(req.headers.host))) return send(res, json(403, { error: 'Only localhost is allowed.' }));
    if (req.headers.origin && !hosts.some(host => req.headers.origin === `http://${host}`)) return send(res, json(403, { error: 'Cross-origin requests are not allowed.' }));
    if (req.method !== 'GET' && req.headers['x-poly'] !== '1') return send(res, json(403, { error: 'Missing local application header.' }));
    const url = new URL(req.url || '/', `http://${req.headers.host}`);
    // The token comes as `X-Poly-Token`, or as `?token=` in the address of a GET: the page itself, its event stream, and
    // the bytes an `<img>` or a frame asks for, none of which can carry a header. The page's own files are served
    // without it, as Codeshi's server serves its page's files before it asks for its token (`src/server.mjs:220-233` at
    // `f6fdf9c`): the browser fetches its scripts and styles with no header of the page's either, and they hold nothing
    // the token guards.
    const addressed = req.method === 'GET' && url.searchParams.get('token') === token;
    if (!isPageFile(url.pathname) && req.headers['x-poly-token'] !== token && !addressed) {
      return send(res, json(403, { error: 'Open Poly at the address it printed, with its token.' }));
    }
    if (req.method === 'GET') {
      if (url.pathname === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        res.write('event: ready\ndata: {}\n\n');
        streams.add(res);
        req.on('close', () => streams.delete(res));
        return;
      }
      const reply = await get(poly, url, typeof req.headers.range === 'string' ? { range: req.headers.range } : {});
      return send(res, reply);
    }
    if (req.method !== 'POST') return send(res, json(405, { error: 'Use GET or POST.' }));
    // A file dropped on the browser backup's message box (browsers provide bytes rather than a path), staged where
    // the Mac app's drop of a path needs no copy: its bytes, as they come, in a folder of their own under the data folder
    // (`staged/<uuid>/`); its path then goes into the message as a dropped file's path does. It stays while this backup
    // runs, as the file a drop in the Mac app names stays for the turns that read it again, and goes at its next start.
    if (url.pathname === '/api/files/stage') {
      const name = path.basename(url.searchParams.get('name') || '');
      if (!name || name === '.' || name === '..' || name.includes('\0')) return send(res, json(400, { error: 'Name the dropped file.' }));
      const dir = path.join(staged, randomUUID());
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, name);
      await pipeline(req, fs.createWriteStream(file, { flags: 'wx' }));
      return send(res, json(200, { path: file }));
    }
    const body = await readBody(req, BODY_LIMIT);
    if (closing) return send(res, json(503, { error: 'Poly is stopping.' }));
    return send(res, await post(poly, url, body));
  }

  const server = http.createServer((req, res) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    route(req, res).catch(error => sendError(res, error));
  });
  // The port is bound before the engine opens, so a second start on the same port stops before it touches a log.
  server.once('error', error => {
    console.error(`Could not start: ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => {
    // Clear any staged drops left from an earlier run before serving requests so they only live for one run.
    try { fs.rmSync(staged, { recursive: true, force: true }); } catch (error) { console.error(`Poly could not clear ${staged}: ${(error as Error).message}`); }
    try {
      engine = openEngine({ dataDir });
    } catch (error) {
      console.error(`Could not open ${dataDir}: ${(error as Error).message}`);
      process.exitCode = 1;
      server.close();
      return;
    }
    engine.on(event => broadcast(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
    console.log(`Poly: http://127.0.0.1:${port}/?token=${token}\nData: ${dataDir}\nPress Ctrl+C to stop.`);
  });

  // Requests stop, event streams end, every running turn stops, then the process exits. A second Ctrl+C finds no
  // listener and ends the process at once, as Node does by default.
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    server.close();
    clearInterval(keepalive);
    for (const stream of streams) stream.end();
    try { await engine?.close(); } catch (error) {
      console.error('Shutdown failed:', (error as Error)?.message ?? error);
      process.exitCode = 1;
    }
    process.exit();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

try { main(); } catch (error) { console.error((error as Error).message); process.exitCode = 1; }
