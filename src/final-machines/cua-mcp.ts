#!/usr/bin/env node
// Standalone zero-port stdio MCP server + CLI bridge for Poly's native macOS computer use, which runs in
// its helper app, PolyCUA (`macos/PolyCUA/`), while computer use is on. Connects exclusively over the helper's local `0600`
// Unix domain socket of its data folder (`cuaSocketPaths`; `~/Library/Caches/Poly/cua.sock` for `~/.poly`) using the
// bearer token the helper writes beside it at each start. Opens zero TCP ports and uses only Node built-ins.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { POLY_VERSION } from '../version.ts';

export interface CuaSocketPaths {
  socketPath: string;
  tokenPath: string;
}

/**
 * The socket and token of the data folder: `POLY_DATA`, else `~/.poly`, as the engine reads it (`server/stdio.ts`),
 * made absolute by `path.resolve`. The default folder keeps `cua.sock` and `cua.token`; any other gets its own pair, named
 * by the first 16 hex digits of the SHA-256 of its path, so that a second instance of Poly on another data folder
 * never reaches or takes the primary instance's. Both stay in `~/Library/Caches/Poly`, since a socket's path is limited to 104
 * bytes. `POLY_CUA_SOCK` and `POLY_CUA_TOKEN_FILE` override either. The engine gives the helper both paths as it starts it
 * (`src/services/cua-stream.ts`), and an agent's bridge, a child of the engine's agents, reads the same.
 */
export function cuaSocketPaths(): CuaSocketPaths {
  const home = os.homedir();
  const ownData = path.resolve(home, '.poly');
  const data = path.resolve(process.env.POLY_DATA || ownData);
  const stem = data === ownData ? 'cua' : `cua-${createHash('sha256').update(data).digest('hex').slice(0, 16)}`;
  const cache = path.join(home, 'Library', 'Caches', 'Poly');
  return {
    socketPath: process.env.POLY_CUA_SOCK || path.join(cache, `${stem}.sock`),
    tokenPath: process.env.POLY_CUA_TOKEN_FILE || path.join(cache, `${stem}.token`),
  };
}

/**
 * Why a request to the host failed, so that a caller says what is true: `offline`, nothing reached the host (no token,
 * no socket, no one listening); `timeout`, the request was sent and no answer came in time; `refused`, the host answered
 * with an error, which is its message; `broken`, the connection broke or the answer could not be read.
 */
export type CuaSocketErrorKind = 'offline' | 'timeout' | 'refused' | 'broken';
export class CuaSocketError extends Error {
  kind: CuaSocketErrorKind;
  constructor(kind: CuaSocketErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

let requestSeq = 0;
/**
 * What a caller is told while no helper listens. This bridge runs only where the person turned computer use on for its
 * agent, so "off" alone would often be false: the helper also runs only in Poly's Mac app, while it is open, and may
 * have failed to start, which Settings says where the switch is.
 */
const OFF = "Poly's computer-use helper, PolyCUA, is not running: it runs only while Poly's Mac app is open with computer use "
  + "on (Settings › General › Computer & Browser Use), which says why if it could not start.";

/**
 * Sends one authenticated newline-delimited JSON-RPC request to the helper's Unix domain socket.
 * Rejects cleanly when computer use is off (no helper, socket or token), or the request times out.
 */
export function callCuaSocket<T = Record<string, unknown>>(
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = 15_000,
): Promise<T> {
  const { socketPath, tokenPath } = cuaSocketPaths();
  let token: string;
  try {
    token = fs.readFileSync(tokenPath, 'utf8').trim();
  } catch {
    return Promise.reject(new CuaSocketError('offline', OFF));
  }
  if (!token) {
    return Promise.reject(new CuaSocketError('offline', OFF));
  }
  if (!fs.existsSync(socketPath)) {
    return Promise.reject(new CuaSocketError('offline', OFF));
  }

  const id = ++requestSeq;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let connected = false;
    let buffer = '';
    const socket = net.createConnection(socketPath);
    const finish = (err: CuaSocketError | null, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      if (err) reject(err);
      else resolve(value as T);
    };
    const timer = setTimeout(() => {
      finish(new CuaSocketError('timeout', `Poly CUA request "${method}" timed out after ${timeoutMs} ms.`));
    }, timeoutMs);
    timer.unref?.();

    socket.setEncoding('utf8');
    socket.on('connect', () => {
      connected = true;
      const line = `${JSON.stringify({ token, id, method, params })}\n`;
      socket.write(line);
    });
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const raw = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!raw) continue;
        let parsed: { id?: unknown; result?: unknown; error?: { code?: number; message?: string } };
        try {
          parsed = JSON.parse(raw) as { id?: unknown; result?: unknown; error?: { code?: number; message?: string } };
        } catch {
          finish(new CuaSocketError('broken', 'Poly CUA host returned malformed JSON.'));
          return;
        }
        if (parsed.error) {
          finish(new CuaSocketError('refused', parsed.error.message || 'Poly CUA host refused the request.'));
          return;
        }
        finish(null, parsed.result as T);
        return;
      }
    });
    // Before the connection is made nothing has reached the host; after it, the request may have.
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (!connected) {
        finish(new CuaSocketError('offline', error.code === 'ENOENT' || error.code === 'ECONNREFUSED'
          ? OFF
          : `Poly CUA socket error: ${error.message}`));
      } else {
        finish(new CuaSocketError('broken', `Poly CUA socket error: ${error.message}`));
      }
    });
    socket.on('end', () => {
      if (!settled) finish(new CuaSocketError('broken', 'Poly CUA host closed the connection before replying.'));
    });
  });
}

// ---- MCP stdio JSON-RPC 2.0 server ----------------------------------------------------------------------------------

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const MCP_TOOLS = [
  {
    name: 'cua_apps',
    description:
      'List running macOS desktop applications and visible windows available for background automation. Credential managers and security apps are excluded by default.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'cua_snapshot',
    description:
      'Capture a compact macOS accessibility tree with deterministic @e1 element refs (and optional JPEG preview) for a target app by pid or bundleId.',
    inputSchema: {
      type: 'object',
      properties: {
        pid: { type: 'integer', description: 'Target application process ID (from cua_apps).' },
        bundleId: { type: 'string', description: 'Target application bundle ID (e.g. com.apple.finder).' },
        includeScreenshot: {
          type: 'boolean',
          description: 'Include a scaled JPEG window preview (default false to keep token cost low).',
        },
        maxElements: {
          type: 'integer',
          description: 'Maximum interactive accessibility elements to return (20-500, default 250).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cua_act',
    description:
      'Perform a background non-focus-stealing desktop action (click, doubleClick, rightClick, type, key, scroll) against a macOS app via CGEvent postToPid without stealing your cursor or window focus.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        pid: { type: 'integer', description: 'Target application process ID.' },
        bundleId: { type: 'string', description: 'Target application bundle ID.' },
        action: {
          type: 'string',
          enum: ['click', 'doubleClick', 'rightClick', 'type', 'key', 'scroll'],
          description: 'Action to execute.',
        },
        ref: { type: 'string', description: 'Element ref from cua_snapshot (e.g. @e1).' },
        x: { type: 'number', description: 'Screen X coordinate in points when not targeting a ref.' },
        y: { type: 'number', description: 'Screen Y coordinate in points when not targeting a ref.' },
        text: { type: 'string', description: 'Unicode text to type when action is "type".' },
        key: { type: 'string', description: 'Key name (return, tab, escape, space, a-z, f1-f12) when action is "key".' },
        modifiers: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional modifiers for key chords: command, shift, option, control.',
        },
        deltaY: { type: 'integer', description: 'Vertical scroll lines when action is "scroll" (negative scrolls down).' },
        deltaX: { type: 'integer', description: 'Horizontal scroll lines when action is "scroll".' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cua_status',
    description:
      'Read live Poly macOS CUA session state (active, paused, human takeover, kill switch) and Accessibility / Screen Recording permission status.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
] as const;

function writeJsonRpc(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
}

async function callMcpTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  try {
    if (name === 'cua_apps') {
      const result = await callCuaSocket('apps', {}, 5_000);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
    if (name === 'cua_status') {
      // `driver`, the processes that last acted (the engine's, to name the chat acting, `cua-stream.ts`), is not the agent's.
      const { driver: _driver, ...result } = await callCuaSocket('state', {}, 3_000);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
    if (name === 'cua_snapshot') {
      const params: Record<string, unknown> = {
        ...args,
        includeScreenshot: args.includeScreenshot === true,
      };
      const result = await callCuaSocket<Record<string, unknown>>('snapshot', params, 15_000);
      const screenshot = typeof result.screenshot === 'string' && result.screenshot ? result.screenshot : null;
      const summary = { ...result };
      delete summary.screenshot;
      const content: Record<string, unknown>[] = [{ type: 'text', text: JSON.stringify(summary, null, 2) }];
      if (screenshot) {
        content.push({
          type: 'image',
          data: screenshot,
          mimeType: typeof result.screenshotMime === 'string' ? result.screenshotMime : 'image/jpeg',
        });
      }
      return { content };
    }
    if (name === 'cua_act') {
      const result = await callCuaSocket('act', args, 15_000);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
    return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
  } catch (error) {
    return {
      isError: true,
      content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
    };
  }
}

async function handleMcpRequest(msg: JsonRpcRequest): Promise<void> {
  const id = msg.id;
  const method = msg.method;
  if (!method) return;
  // Notifications carry no id and expect no response.
  if (id === undefined) return;

  if (method === 'initialize') {
    const requestedVersion =
      typeof msg.params?.protocolVersion === 'string' && msg.params.protocolVersion
        ? msg.params.protocolVersion
        : '2024-11-05';
    writeJsonRpc({
      id,
      result: {
        protocolVersion: requestedVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'poly-cua', version: POLY_VERSION },
      },
    });
    return;
  }
  if (method === 'ping') {
    writeJsonRpc({ id, result: {} });
    return;
  }
  if (method === 'tools/list') {
    writeJsonRpc({ id, result: { tools: MCP_TOOLS } });
    return;
  }
  if (method === 'tools/call') {
    const name = typeof msg.params?.name === 'string' ? msg.params.name : '';
    const args =
      msg.params?.arguments && typeof msg.params.arguments === 'object' && !Array.isArray(msg.params.arguments)
        ? (msg.params.arguments as Record<string, unknown>)
        : {};
    const result = await callMcpTool(name, args);
    writeJsonRpc({ id, result });
    return;
  }
  writeJsonRpc({ id, error: { code: -32601, message: `Method not found: ${method}` } });
}

function runMcpServer(): void {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      writeJsonRpc({ id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    void handleMcpRequest(parsed).catch(err => {
      if (parsed.id !== undefined) {
        writeJsonRpc({
          id: parsed.id,
          error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
        });
      }
    });
  });
}

async function runCli(args: string[]): Promise<void> {
  const method = args[0];
  if (!method || method === '-h' || method === '--help') {
    process.stdout.write(
      'Usage: node src/final-machines/cua-mcp.ts --cli <method> [jsonParams]\n' +
        'Methods: permissions, openPermissions, apps, snapshot, act, state, frame, control\n',
    );
    process.exit(method ? 0 : 1);
  }
  let params: Record<string, unknown> = {};
  if (args[1]) {
    try {
      const parsed = JSON.parse(args[1]) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Params must be a JSON object.');
      }
      params = parsed as Record<string, unknown>;
    } catch (error) {
      process.stderr.write(`Invalid JSON params: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    }
  }
  try {
    const result = await callCuaSocket(method, params, 15_000);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}

// Node names the main module by its real path, and the script is given through the snapshot's `current` link (`cua.ts`).
const isMain = Boolean(process.argv[1]) && (() => {
  try { return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();
if (isMain) {
  const cliIdx = process.argv.indexOf('--cli');
  if (cliIdx >= 0) {
    void runCli(process.argv.slice(cliIdx + 1));
  } else {
    runMcpServer();
  }
}
