// Shared HTTP + SSE server used by both `server/main.ts` (`npm start` browser backup) and
// `src/services/remote-access.ts` (opt-in Mobile Remote Access listener for paired devices).
// Holds no chat state: delegates every API and static request to `server/routes.ts` and forwards
// `EngineEvent`s over Server-Sent Events with 15 s named `ping` keepalives.
import buffer from 'node:buffer';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Engine, EngineEvent } from '../src/index.ts';
import {
  isAllowedRemoteHost,
  matchesConfiguredHost,
  parseHostHeader,
  type ParsedHost,
  type RemoteAllowedHosts,
} from '../src/services/remote-access.ts';
import {
  SECURITY_HEADERS, errorReply, fail, get, isPageFile, json, post,
  type Body, type Reply, type RequestContext,
} from './routes.ts';

export { isAllowedRemoteHost, parseHostHeader, type ParsedHost, type RemoteAllowedHosts };

/** Maximum JSON body size for authenticated requests, matching Node's max string length (`server/stdio.ts` has none). */
export const BODY_LIMIT = buffer.constants.MAX_STRING_LENGTH;
/** Tighter JSON body cap for unauthenticated pairing claim & sign-out requests. */
const AUTH_BODY_LIMIT = 16 * 1024;
/** Maximum unsent bytes buffered on a single SSE stream before dropping it to cap engine memory. */
const SSE_BUFFER_LIMIT = 2 * 1024 * 1024;
const KEEPALIVE_MS = 15_000;
const COOKIE_NAME = 'poly_device';
const COOKIE_MAX_AGE = 31_536_000; // 1 year

export interface RemoteClaimPending {
  claimId: string;
  pollSecret: string;
  verifyCode: string;
  deviceName: string;
  hostName: string;
  expiresAt: string;
}

export type RemoteClaimPollResult =
  | { status: 'pending'; expiresAt: string }
  | { status: 'approved'; rawToken: string; device: { id: string; name: string } }
  | { status: 'denied' }
  | { status: 'expired' };

export interface RemoteHttpAuth {
  allowedHosts(): RemoteAllowedHosts;
  maybeRefreshTailscale?(): void;
  authenticateCookie(rawToken: string): { id: string; name: string } | null;
  claimPairing(body: Body, meta: { ip: string; userAgent: string }): RemoteClaimPending;
  pollPairing(body: Body, meta: { ip: string }): RemoteClaimPollResult;
  signOutDevice(deviceId: string): void;
}

export type PolyHttpServerOptions =
  | {
      mode: 'backup';
      port: number;
      token: string;
      stagedDir: string;
    }
  | {
      mode: 'remote';
      port: number;
      stagedDir: string;
      engine: Engine;
      remoteAuth: RemoteHttpAuth;
    };

export interface PolyHttpServer {
  readonly server: http.Server;
  listen(port: number, host: string): Promise<void>;
  attachEngine(engine: Engine): void;
  broadcastEvent(event: EngineEvent): void;
  disconnectDevice(deviceId: string): void;
  disconnectAll(): void;
  close(): Promise<void>;
}

interface TrackedStream {
  res: ServerResponse;
  deviceId: string | null;
}

interface TrackedConnection {
  req: IncomingMessage;
  res: ServerResponse;
  deviceId: string;
  controller: AbortController;
}

/**
 * Writes a transport-agnostic `Reply` to an HTTP `ServerResponse`.
 * Reply headers override default `SECURITY_HEADERS` (e.g. per-load CSP nonce on HTML or `Service-Worker-Allowed` on `sw.js`).
 */
export function sendReply(res: ServerResponse, reply: Reply): void {
  if (res.destroyed || res.writableEnded) {
    if (reply.body instanceof Readable) reply.body.destroy();
    return;
  }
  res.writeHead(reply.status, { ...reply.headers, ...(reply.type ? { 'Content-Type': reply.type } : {}) });
  if (reply.body instanceof Readable) {
    const stream = reply.body;
    pipeline(stream, res).catch(() => {
      stream.destroy();
      res.destroy();
    });
    return;
  }
  res.end(reply.body);
}

/** Sends a structured error reply if headers have not been written; otherwise cuts the response cleanly. */
export function sendError(res: ServerResponse, error: unknown): void {
  if (res.destroyed) return;
  const reply = errorReply(error);
  if (res.headersSent) { res.destroy(); return; }
  sendReply(res, reply);
}

/** Reads a JSON object body up to `limit` bytes, decoding UTF-8 once after all chunks arrive. */
export async function readJsonBody(req: IncomingMessage, limit: number = BODY_LIMIT): Promise<Body> {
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

/** Stages an uploaded dropped file from a browser into `<stagedDir>/<uuid>/<basename>`. */
export async function handleFileStage(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  stagedDir: string,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted || res.destroyed) return;
  const name = path.basename(url.searchParams.get('name') || '');
  if (!name || name === '.' || name === '..' || name.includes('\0')) {
    return sendReply(res, json(400, { error: 'Name the dropped file.' }));
  }
  const dir = path.join(stagedDir, randomUUID());
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, name);
  try {
    await pipeline(req, fs.createWriteStream(file, { flags: 'wx', mode: 0o600 }), signal ? { signal } : {});
  } catch (error) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
    if (signal?.aborted || res.destroyed) return;
    throw error;
  }
  if (signal?.aborted || res.destroyed) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
    return;
  }
  return sendReply(res, json(200, { path: file }));
}

/** Returns true when a socket's `remoteAddress` is a local loopback address (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`). */
export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  const addr = remoteAddress.toLowerCase();
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function formatParsedHost(parsed: ParsedHost): string {
  const host = parsed.hostname.includes(':') ? `[${parsed.hostname}]` : parsed.hostname;
  return parsed.port ? `${host}:${parsed.port}` : host;
}

function isConfiguredHttpsHost(parsedHost: ParsedHost, allowed: RemoteAllowedHosts): boolean {
  return matchesConfiguredHost(parsedHost, allowed.tailscaleDns)
    || matchesConfiguredHost(parsedHost, allowed.tunnelHost);
}

function normalizeHostForScheme(hostname: string, port: string, protocol: string): string {
  const normalizedPort = (protocol === 'https:' && port === '443') || (protocol === 'http:' && port === '80') ? '' : port;
  return normalizedPort ? `${hostname}:${normalizedPort}` : hostname;
}

function isRequestHttps(req: IncomingMessage, parsedHost: ParsedHost, allowed: RemoteAllowedHosts): boolean {
  const encrypted = 'encrypted' in req.socket && Boolean((req.socket as { encrypted?: boolean }).encrypted);
  if (encrypted) return true;
  if (!isLoopbackAddress(req.socket.remoteAddress)) return false;
  if (isConfiguredHttpsHost(parsedHost, allowed)) return true;
  const rawProto = req.headers['x-forwarded-proto'];
  const headerValue = Array.isArray(rawProto) ? rawProto.join(',') : String(rawProto || '');
  const forwarded = headerValue.split(',').map(s => s.trim().toLowerCase()).filter(Boolean).at(-1);
  if (forwarded === 'https') return true;
  if (forwarded === 'http') return false;
  return false;
}

function isOriginValidForRemote(req: IncomingMessage, parsedHost: ParsedHost, allowed: RemoteAllowedHosts): boolean {
  const rawOrigin = req.headers.origin;
  if (!rawOrigin) return true;
  let originUrl: URL;
  try {
    originUrl = new URL(String(rawOrigin));
  } catch {
    return false;
  }
  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false;
  if (originUrl.username || originUrl.password || originUrl.pathname !== '/' || originUrl.search || originUrl.hash) {
    return false;
  }
  const expectedProto = isRequestHttps(req, parsedHost, allowed) ? 'https:' : 'http:';
  if (originUrl.protocol !== expectedProto) return false;
  const originHost = normalizeHostForScheme(originUrl.hostname.toLowerCase(), originUrl.port, originUrl.protocol);
  const reqHost = normalizeHostForScheme(parsedHost.hostname, parsedHost.port, originUrl.protocol);
  return originHost === reqHost;
}

function parseCookie(header: string | undefined, name: string): string | null {
  if (!header || typeof header !== 'string') return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    if (key !== name) continue;
    return part.slice(eq + 1).trim() || null;
  }
  return null;
}

function buildDeviceCookie(value: string, maxAge: number, secure: boolean): string {
  return `${COOKIE_NAME}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

function clientIpOf(req: IncomingMessage, parsedHost: ParsedHost, allowed: RemoteAllowedHosts): string {
  const remoteAddr = req.socket.remoteAddress || '';
  if (isLoopbackAddress(remoteAddr) && isConfiguredHttpsHost(parsedHost, allowed)) {
    const rawXff = req.headers['x-forwarded-for'];
    const headerValue = Array.isArray(rawXff) ? rawXff.join(',') : (typeof rawXff === 'string' ? rawXff : '');
    if (headerValue) {
      const parts = headerValue.split(',').map(part => part.trim()).filter(Boolean);
      const rightmost = parts.at(-1);
      if (rightmost) return rightmost.slice(0, 128);
    }
  }
  return (remoteAddr || 'unknown').slice(0, 128);
}

export function createPolyHttpServer(options: PolyHttpServerOptions): PolyHttpServer {
  let engine: Engine | null = options.mode === 'remote' ? options.engine : null;
  let unsubscribeEngine: (() => void) | null = null;
  let closing = false;
  let started = false;
  let closePromise: Promise<void> | null = null;
  const streams = new Set<TrackedStream>();
  const deviceConnections = new Map<string, Set<TrackedConnection>>();

  const sseBufferedBytes = (res: ServerResponse): number =>
    Math.max(res.writableLength, res.socket?.writableLength ?? 0);

  const destroyStream = (entry: TrackedStream) => {
    streams.delete(entry);
    try { entry.res.socket?.destroy(); } catch { /* ignore */ }
    try { entry.res.destroy(); } catch { /* ignore */ }
  };

  const trackDeviceConnection = (deviceId: string, req: IncomingMessage, res: ServerResponse): TrackedConnection => {
    const conn: TrackedConnection = { req, res, deviceId, controller: new AbortController() };
    let bucket = deviceConnections.get(deviceId);
    if (!bucket) {
      bucket = new Set();
      deviceConnections.set(deviceId, bucket);
    }
    bucket.add(conn);
    const untrack = () => {
      const set = deviceConnections.get(deviceId);
      if (!set) return;
      set.delete(conn);
      if (set.size === 0) deviceConnections.delete(deviceId);
    };
    res.once('close', untrack);
    res.once('error', untrack);
    return conn;
  };

  const destroyConnection = (conn: TrackedConnection) => {
    const set = deviceConnections.get(conn.deviceId);
    if (set) {
      set.delete(conn);
      if (set.size === 0) deviceConnections.delete(conn.deviceId);
    }
    if (!conn.controller.signal.aborted) {
      try { conn.controller.abort(); } catch { /* ignore */ }
    }
    try { conn.res.socket?.destroy(); } catch { /* ignore */ }
    try { conn.req.socket?.destroy(); } catch { /* ignore */ }
    try { conn.req.destroy(); } catch { /* ignore */ }
    try { conn.res.destroy(); } catch { /* ignore */ }
  };

  const broadcastRaw = (text: string) => {
    for (const entry of [...streams]) {
      const { res } = entry;
      if (res.writableEnded || res.destroyed || res.socket?.destroyed) {
        streams.delete(entry);
        continue;
      }
      if (sseBufferedBytes(res) > SSE_BUFFER_LIMIT) {
        destroyStream(entry);
        continue;
      }
      try {
        res.write(text);
        if (sseBufferedBytes(res) > SSE_BUFFER_LIMIT) {
          destroyStream(entry);
        }
      } catch {
        destroyStream(entry);
      }
    }
  };

  const broadcastEvent = (event: EngineEvent) => {
    if (options.mode === 'remote') {
      if (event.type === 'cua' || event.type === 'speech') return;
      if (
        (event.type === 'terminal' || event.type === 'terminals' || event.type === 'terminal-reset' || event.type === 'terminal-wait')
        && !event.chat
      ) return;
      if (event.type === 'connection') {
        const s = event.status;
        const sanitized = {
          type: 'connection',
          status: {
            id: s.id,
            name: s.name,
            state: s.state,
            on: s.on,
            ...(s.color ? { color: s.color } : {}),
          },
        };
        broadcastRaw(`event: connection\ndata: ${JSON.stringify(sanitized)}\n\n`);
        return;
      }
    }
    broadcastRaw(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  };

  const keepalive = setInterval(() => broadcastRaw('event: ping\ndata: {}\n\n'), KEEPALIVE_MS);
  keepalive.unref();

  const attachEngine = (next: Engine) => {
    unsubscribeEngine?.();
    engine = next;
    unsubscribeEngine = next.on(broadcastEvent);
  };

  if (options.mode === 'remote') {
    attachEngine(options.engine);
  }

  function openSse(req: IncomingMessage, res: ServerResponse, deviceId: string | null): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const tracked: TrackedStream = { res, deviceId };
    streams.add(tracked);
    const drop = () => { streams.delete(tracked); };
    req.on('close', drop);
    res.on('close', drop);
    res.on('error', drop);
    try {
      res.write('event: ready\ndata: {}\n\n');
      if (sseBufferedBytes(res) > SSE_BUFFER_LIMIT) {
        destroyStream(tracked);
      }
    } catch {
      destroyStream(tracked);
    }
  }

  async function routeBackup(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (options.mode !== 'backup') return;
    const poly = engine;
    if (closing || !poly) return sendReply(res, json(503, { error: closing ? 'Poly is stopping.' : 'Poly is starting.' }));
    const hosts = [`127.0.0.1:${options.port}`, `localhost:${options.port}`];
    const matchedHost = hosts.find(host => host === String(req.headers.host));
    if (!matchedHost) return sendReply(res, json(403, { error: 'Only localhost is allowed.' }));
    if (req.headers.origin && !hosts.some(host => req.headers.origin === `http://${host}`)) {
      return sendReply(res, json(403, { error: 'Cross-origin requests are not allowed.' }));
    }
    if (req.method !== 'GET' && req.headers['x-poly'] !== '1') {
      return sendReply(res, json(403, { error: 'Missing local application header.' }));
    }
    let url: URL;
    try {
      url = new URL(req.url || '/', `http://${matchedHost}`);
    } catch {
      return sendReply(res, json(400, { error: 'Invalid request URL.' }));
    }
    const addressed = req.method === 'GET' && url.searchParams.get('token') === options.token;
    if (!isPageFile(url.pathname) && req.headers['x-poly-token'] !== options.token && !addressed) {
      return sendReply(res, json(403, { error: 'Open Poly at the address it printed, with its token.' }));
    }
    if (req.method === 'GET') {
      if (url.pathname === '/api/events') {
        openSse(req, res, null);
        return;
      }
      const reply = await get(poly, url, typeof req.headers.range === 'string' ? { range: req.headers.range } : {});
      return sendReply(res, reply);
    }
    if (req.method !== 'POST') return sendReply(res, json(405, { error: 'Use GET or POST.' }));
    if (url.pathname === '/api/files/stage') return handleFileStage(req, res, url, options.stagedDir);
    const body = await readJsonBody(req, BODY_LIMIT);
    if (closing) return sendReply(res, json(503, { error: 'Poly is stopping.' }));
    return sendReply(res, await post(poly, url, body));
  }

  async function routeRemote(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (options.mode !== 'remote') return;
    const poly = engine;
    if (closing || !poly) return sendReply(res, json(503, { error: closing ? 'Poly is stopping.' : 'Poly is starting.' }));

    const isLoopback = isLoopbackAddress(req.socket.remoteAddress);
    const parsedHost = parseHostHeader(String(req.headers.host || ''));
    if (isLoopback && parsedHost && parsedHost.hostname.endsWith('.ts.net')) {
      options.remoteAuth.maybeRefreshTailscale?.();
    }
    const allowed = options.remoteAuth.allowedHosts();
    if (!isLoopback || !parsedHost || !isAllowedRemoteHost(parsedHost, allowed, { isLoopback })) {
      return sendReply(res, json(403, { error: 'Host not allowed.' }));
    }
    if (!isOriginValidForRemote(req, parsedHost, allowed)) {
      return sendReply(res, json(403, { error: 'Cross-origin requests are not allowed.' }));
    }
    if (req.method !== 'GET' && req.method !== 'POST') {
      return sendReply(res, json(405, { error: 'Use GET or POST.' }));
    }
    if (req.method !== 'GET' && req.headers['x-poly'] !== '1') {
      return sendReply(res, json(403, { error: 'Missing local application header.' }));
    }

    const httpsReq = isRequestHttps(req, parsedHost, allowed);
    let url: URL;
    try {
      url = new URL(req.url || '/', `${httpsReq ? 'https' : 'http'}://${formatParsedHost(parsedHost)}`);
    } catch {
      return sendReply(res, json(400, { error: 'Invalid request URL.' }));
    }
    const pathname = url.pathname;
    const asked = typeof req.headers.range === 'string' ? { range: req.headers.range } : {};

    // Public unauthenticated assets, pairing page, pairing claim, and SAS confirmation poll endpoints.
    if (req.method === 'GET' && (isPageFile(pathname) || pathname === '/pair' || pathname === '/favicon.ico')) {
      return sendReply(res, await get(poly, url, asked));
    }
    if (req.method === 'POST' && pathname === '/api/remote-access/claim') {
      const body = await readJsonBody(req, AUTH_BODY_LIMIT);
      if (closing) return sendReply(res, json(503, { error: 'Poly is stopping.' }));
      const pending = options.remoteAuth.claimPairing(body, {
        ip: clientIpOf(req, parsedHost, allowed),
        userAgent: String(req.headers['user-agent'] || ''),
      });
      return sendReply(res, json(202, {
        ok: true,
        status: 'pending',
        claimId: pending.claimId,
        pollSecret: pending.pollSecret,
        verifyCode: pending.verifyCode,
        deviceName: pending.deviceName,
        hostName: pending.hostName,
        expiresAt: pending.expiresAt,
      }));
    }
    if (req.method === 'POST' && pathname === '/api/remote-access/claim/poll') {
      const body = await readJsonBody(req, AUTH_BODY_LIMIT);
      if (closing) return sendReply(res, json(503, { error: 'Poly is stopping.' }));
      const polled = options.remoteAuth.pollPairing(body, {
        ip: clientIpOf(req, parsedHost, allowed),
      });
      if (polled.status === 'pending') {
        return sendReply(res, json(200, { status: 'pending', expiresAt: polled.expiresAt }));
      }
      if (polled.status === 'approved') {
        const reply = json(200, { ok: true, status: 'approved', device: polled.device });
        return sendReply(res, {
          ...reply,
          headers: { ...reply.headers, 'Set-Cookie': buildDeviceCookie(polled.rawToken, COOKIE_MAX_AGE, httpsReq) },
        });
      }
      if (polled.status === 'denied') {
        return sendReply(res, json(403, { status: 'denied', error: 'Pairing was denied on your Mac.' }));
      }
      return sendReply(res, json(410, { status: 'expired', error: 'Pairing confirmation expired. Generate a new code in Poly on your Mac.' }));
    }

    // All remaining endpoints require a valid HttpOnly paired-device cookie.
    const rawToken = parseCookie(req.headers.cookie, COOKIE_NAME);
    const device = rawToken ? options.remoteAuth.authenticateCookie(rawToken) : null;
    if (!device) {
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const chat = url.searchParams.get('chat');
        const location = chat ? `/pair?chat=${encodeURIComponent(chat)}` : '/pair';
        return sendReply(res, { status: 302, type: '', body: '', headers: { Location: location } });
      }
      return sendReply(res, json(401, { error: 'Pair this device from Poly on your Mac.' }));
    }

    if (req.method === 'POST' && pathname === '/api/remote-access/sign-out') {
      if (req.headers['content-type']) await readJsonBody(req, AUTH_BODY_LIMIT);
      else req.resume();
      options.remoteAuth.signOutDevice(device.id);
      const reply = json(200, { ok: true });
      return sendReply(res, {
        ...reply,
        headers: { ...reply.headers, 'Set-Cookie': buildDeviceCookie('', 0, httpsReq) },
      });
    }

    const conn = trackDeviceConnection(device.id, req, res);
    const context: RequestContext = { remoteClient: { deviceId: device.id } };
    if (req.method === 'GET') {
      if (pathname === '/api/events') {
        openSse(req, res, device.id);
        return;
      }
      const reply = await get(poly, url, asked, context);
      if (conn.controller.signal.aborted || res.destroyed) {
        if (reply.body instanceof Readable) reply.body.destroy();
        return;
      }
      return sendReply(res, reply);
    }

    if (pathname === '/api/files/stage') return handleFileStage(req, res, url, options.stagedDir, conn.controller.signal);
    const body = await readJsonBody(req, BODY_LIMIT);
    if (conn.controller.signal.aborted || res.destroyed) return;
    if (closing) return sendReply(res, json(503, { error: 'Poly is stopping.' }));
    // A device may be revoked while the request body streams in. Dispatch only while it is still paired.
    if (!rawToken || !options.remoteAuth.authenticateCookie(rawToken)) {
      return sendReply(res, json(401, { error: 'Pair this device from Poly on your Mac.' }));
    }
    const reply = await post(poly, url, body, context);
    if (conn.controller.signal.aborted || res.destroyed) {
      if (reply.body instanceof Readable) reply.body.destroy();
      return;
    }
    return sendReply(res, reply);
  }

  const server = http.createServer((req, res) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    const run = options.mode === 'backup' ? routeBackup(req, res) : routeRemote(req, res);
    run.catch(error => sendError(res, error));
  });

  const disconnectDevice = (deviceId: string) => {
    for (const entry of [...streams]) {
      if (entry.deviceId !== deviceId) continue;
      destroyStream(entry);
    }
    const active = deviceConnections.get(deviceId);
    if (active) {
      for (const conn of [...active]) destroyConnection(conn);
      deviceConnections.delete(deviceId);
    }
  };

  const disconnectAll = () => {
    for (const entry of [...streams]) destroyStream(entry);
    for (const bucket of [...deviceConnections.values()]) {
      for (const conn of [...bucket]) destroyConnection(conn);
    }
    deviceConnections.clear();
  };

  const listen = (port: number, host: string): Promise<void> => new Promise((resolve, reject) => {
    const bindHost = options.mode === 'remote' ? '127.0.0.1' : host;
    const onError = (error: Error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      started = true;
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, bindHost);
  });

  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closing = true;
    clearInterval(keepalive);
    unsubscribeEngine?.();
    unsubscribeEngine = null;
    disconnectAll();
    if (!started && !server.listening) {
      closePromise = Promise.resolve();
      return closePromise;
    }
    closePromise = new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    return closePromise;
  };

  return {
    server,
    listen,
    attachEngine,
    broadcastEvent,
    disconnectDevice,
    disconnectAll,
    close,
  };
}
