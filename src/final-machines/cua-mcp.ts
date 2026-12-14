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

/**
 * The helper app the Mac app names (`POLY_CUA_APP`, `macos/Poly/Engine.swift`), on this Mac alone; null in the browser
 * backup and on other machines. Read once here, the first of the computer-use modules to load, and dropped from the
 * environment so that no child inherits it (`cua.ts`, the `poly-cua` preset; `services/cua-stream.ts`, the helper).
 */
export const CUA_HELPER_APP = process.platform === 'darwin' ? process.env.POLY_CUA_APP || null : null;
delete process.env.POLY_CUA_APP;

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

/** The tools, word for word those of PolyCUA's own MCP server (`macos/PolyCUA/CuaMcp.swift`); change both together. */
const MCP_TOOLS = [
  {
    name: 'cua_apps',
    description: 'List running macOS apps and their windows that computer use may act on (password and security apps are left out).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'cua_snapshot',
    description:
      "Read an app's window as a compact accessibility tree: one line per control with an @eN ref that stays the same across snapshots while the control does. Attached sheets and dialogs (including file open/save panels) are included automatically.",
    inputSchema: {
      type: 'object',
      properties: {
        pid: { type: 'integer', description: "The app's process ID (from cua_apps)." },
        bundleId: { type: 'string', description: "The app's bundle ID, e.g. com.apple.finder." },
        windowId: { type: 'integer', description: 'Specific window ID (from cua_apps) to snapshot instead of the focused window.' },
        query: { type: 'string', description: 'Case-insensitive substring filter on control role, title, value, or placeholder.' },
        rootRef: { type: 'string', description: 'A ref from a previous cua_snapshot (e.g. @e12) to scope the tree walk to that subtree.' },
        includeScreenshot: { type: 'boolean', description: 'Also return a scaled JPEG of the window (default false).' },
        boxes: {
          type: 'boolean',
          description: "Add each control's (x,y wxh) in screen points, for actions at coordinates (default false).",
        },
        maxElements: { type: 'integer', description: 'Most controls to list (20-500, default 250).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cua_act',
    description:
      "Act on a macOS app in the background by default, without taking the pointer or focus. On a ref, prefer press (AXPress) and setValue (sets a field's value). Set foreground: true if a dialog or webview ignores background input (macOS file open/save panels automatically use foreground delivery when needed, then restore pointer and focus). Shortcuts that quit an app, log out, lock the screen, open Force Quit or empty the Trash are refused.",
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        pid: { type: 'integer', description: "The app's process ID." },
        bundleId: { type: 'string', description: "The app's bundle ID." },
        windowId: { type: 'integer', description: 'Specific window ID to target when acting without a ref.' },
        action: {
          type: 'string',
          enum: ['click', 'doubleClick', 'rightClick', 'press', 'setValue', 'type', 'key', 'scroll', 'drag', 'wait', 'launchApp'],
        },
        ref: { type: 'string', description: 'A ref from cua_snapshot, e.g. @e1; press and setValue need one.' },
        x: { type: 'number', description: 'Screen X in points, without a ref.' },
        y: { type: 'number', description: 'Screen Y in points, without a ref.' },
        toRef: { type: 'string', description: 'Destination ref from cua_snapshot for drag.' },
        toX: { type: 'number', description: 'Destination screen X in points for drag.' },
        toY: { type: 'number', description: 'Destination screen Y in points for drag.' },
        value: { type: 'string', description: 'The value for setValue.' },
        text: { type: 'string', description: 'Text for type, or substring to wait for in wait.' },
        key: { type: 'string', description: 'The key for key: return, tab, escape, space, delete, arrows, a-z, 0-9, f1-f12.' },
        modifiers: { type: 'array', items: { type: 'string' }, description: 'Modifiers for key: command, shift, option, control.' },
        deltaY: { type: 'integer', description: 'Lines to scroll; negative scrolls down.' },
        deltaX: { type: 'integer', description: 'Lines to scroll sideways.' },
        foreground: {
          type: 'boolean',
          description: 'Briefly activate the target window and send foreground HID input, then restore pointer and prior focus (default false; auto-enabled for macOS file dialogs).',
        },
        timeoutMs: { type: 'integer', description: 'Maximum wait time in milliseconds for wait (100-30000, default 5000).' },
        windowTitle: { type: 'string', description: 'Window title substring to wait for in wait.' },
        enabled: { type: 'boolean', description: "For wait with ref, wait until that control's enabled state matches this boolean." },
        appName: { type: 'string', description: 'Application name (e.g. TextEdit) for launchApp when bundleId is not given.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cua_status',
    description:
      "Computer use's state (active, paused, taken over, stopped) and its Accessibility and Screen Recording permissions.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
] as const;

function writeJsonRpc(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
}

async function callMcpTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  try {
    if (name === 'cua_apps') {
      const result = await callCuaSocket('apps', {}, 5_000);
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    }
    if (name === 'cua_status') {
      // `driver`, the processes that last acted (the engine's, to name the chat acting, `cua-stream.ts`), is not the agent's.
      const { driver: _driver, ...result } = await callCuaSocket('state', {}, 3_000);
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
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
      // The helper's own lines (`CuaEngine.snapshot` `text`): the window, then one line per control.
      const text = typeof result.text === 'string' ? result.text : JSON.stringify(summary);
      const content: Record<string, unknown>[] = [{ type: 'text', text }];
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
      const timeoutMs = args.action === 'wait'
        ? Math.max(15_000, Math.min(35_000, (Number(args.timeoutMs) || 5_000) + 5_000))
        : 15_000;
      const result = await callCuaSocket('act', args, timeoutMs);
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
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
    const timeoutMs = method === 'act' && params.action === 'wait'
      ? Math.max(15_000, Math.min(35_000, (Number(params.timeoutMs) || 5_000) + 5_000))
      : 15_000;
    const result = await callCuaSocket(method, params, timeoutMs);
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
