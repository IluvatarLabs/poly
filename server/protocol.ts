// Shared JSON-line request dispatch, >1 MiB streaming, cancellation, and version cleanup used by both
// `server/stdio.ts` (local Mac app pipe) and `server/remote-holder.ts` (persistent remote Unix socket host).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { Engine } from '../src/index.ts';
import { PIECE } from './explorer.ts';
import { SECURITY_HEADERS, errorReply, get, json, post, type Body, type Reply } from './routes.ts';

export interface ProtocolWriter {
  write(line: string): boolean;
  waitDrain(): Promise<void>;
}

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

// A body's bytes, a piece at a time.
export function* slices(bytes: Buffer): Generator<Buffer> {
  for (let at = 0; at < bytes.length; at += PIECE) yield bytes.subarray(at, at + PIECE);
}

/** Dispatches one protocol request (`GET` or `POST`) against `engine` using the shared route table. */
export async function answerRequest(engine: Engine, request: Record<string, unknown>): Promise<Reply> {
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
 * Streams or sends one `Reply` to `writer`, supporting >1 MiB chunked transfer (`more` / `piece64` / `end`),
 * drain backpressure, cooperative cancellation (`entry`), and clean error framing before or after the head.
 */
export async function writeReply(
  writer: ProtocolWriter,
  id: unknown,
  reply: Reply,
  entry: InflightEntry,
  request: Record<string, unknown>,
): Promise<void> {
  const send = (message: Record<string, unknown>) => { writer.write(`${JSON.stringify(message)}\n`); };
  let started = false;
  try {
    if (reply.body instanceof Readable) entry.body = reply.body;
    if (entry.cancelled) { entry.body?.destroy(); return; }
    const small = smallReplyFrame(reply);
    if (small) { send({ id, ...small }); return; }
    const headers = { ...SECURITY_HEADERS, ...reply.headers, ...(reply.type ? { 'Content-Type': reply.type } : {}) };
    const body = reply.body;
    const source = body instanceof Readable ? body : Readable.from(slices(Buffer.isBuffer(body) ? body : Buffer.from(body)));
    entry.body = source;
    send({ id, status: reply.status, headers, more: true });
    started = true;
    for await (const chunk of source as AsyncIterable<Buffer>) {
      if (entry.cancelled) { source.destroy(); return; }
      if (!writer.write(`${JSON.stringify({ id, piece64: chunk.toString('base64') })}\n`)) await writer.waitDrain();
    }
    if (!entry.cancelled) send({ id, end: true });
  } catch (error) {
    entry.body?.destroy();
    if (entry.cancelled) return;
    const words = (error as Error)?.message || String(error);
    console.error(`An answer to ${String(request.method)} ${String(request.path).split('?')[0]} failed:`, words);
    if (started) send({ id, end: true, error: words });
    else send(errorFrame(id, error));
  }
}

/**
 * Removes the folders under `~/.poly/engine/` except the one this engine runs from, and under `~/.poly/node/` except the
 * one of the Node.js it runs on (`<node>/bin/node`), once this engine holds the machine's lock, so nothing runs from them.
 * Each only where this host runs from such a folder: never beside a checkout, nor on a Node.js of the machine's own.
 */
export function removeOtherVersions(): void {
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
