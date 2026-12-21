// Fast, zero-port, strictly opt-in Computer & Browser Use (CUA) manager.
// Inspects local prerequisites (Chrome >= 144 for `--autoConnect`, `noca`, `lightpanda`, `agent-browser`, `playwright-cli`, `npx`), queries
// live TCC Accessibility / Screen Recording permissions and status/frames/controls from computer use's helper app,
// PolyCUA, over its Unix socket while computer use is on (`macos/PolyCUA/CuaHost.swift`, zero TCP ports), reads Codex's own effective `browser_use` / `computer_use` feature state
// (`experimentalFeature/list`) and toggles them in its config (`config/batchWrite`), registers/unregisters
// multi-harness stdio MCP presets (`poly-cua`, `lightpanda`, `chrome-devtools-mcp --autoConnect`, `@playwright/mcp`, `@steipete/peekaboo-mcp`) strictly
// through each CLI's own native MCP config (`claude mcp`, Codex `config/batchWrite`, `agy mcp`), and toggles NOCA's
// native agent skill (`noca agent-skill install|uninstall`) for Claude Code and Codex. Opens no ports and
// injects nothing into prompts.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolveBinary, withBinaryPath } from '../binaries.ts';
import { CodexClient } from '../codex.ts';
import {
  PolyError,
  type CuaCodexPolicy,
  type CuaPrerequisites,
  type CuaPresetId,
  type CuaPresetStatus,
  type CuaState,
} from '../contract.ts';
import { harnessAcp } from '../providers.ts';
import type { AcpMcpServer } from '../worker-types.ts';
import { acpMcpAgents, setAcpMcp } from './acp-mcp.ts';
import { callCuaSocket, CUA_HELPER_APP, CuaSocketError, cuaSocketPaths } from './cua-mcp.ts';
import { NOCA_CONTROLLER_ENV } from './noca-mcp.ts';
import type { CodexRunner, IntegrationInput, IntegrationPrograms } from './integrations.ts';
import {
  antigravityMcp,
  claudeMcp,
  mcp,
  readAntigravityMcpServers,
  readClaudeMcpServers,
  readConfig,
  userLayer,
  writeConfig,
  type NativeConfig,
} from './mcp.ts';
import { parse as parseToml } from 'smol-toml';

const execFileAsync = promisify(execFile);
/**
 * The script of one of Poly's Node MCP servers beside this file (`cua-mcp.ts`, `chats-mcp.ts`), as a CLI's MCP settings
 * are given it. The Mac app runs the engine from a snapshot of its checkout, which a later launch replaces and removes
 * (`macos/Poly/EngineSnapshot.swift`); its `current` link always names the one in use, so the path is given through it,
 * and a CLI's settings stay good after the snapshot goes.
 */
function mcpScript(name: string): string {
  const own = path.resolve(path.dirname(fileURLToPath(import.meta.url)), name);
  const root = path.resolve(path.dirname(own), '..', '..');
  const current = path.join(path.dirname(root), 'current');
  try {
    return fs.realpathSync(current) === fs.realpathSync(root) ? path.join(current, path.relative(root, own)) : own;
  } catch {
    return own;
  }
}
const CUA_MCP_SCRIPT = mcpScript('cua-mcp.ts');
const CHATS_MCP_SCRIPT = mcpScript('chats-mcp.ts');
const NOCA_MCP_SCRIPT = mcpScript('noca-mcp.ts');
/**
 * The Node a CLI starts Poly's own MCP servers with (`poly-cua`, `poly-chats`, `noca-controllers`) where PolyCUA's
 * binary is not there to serve them (`POLY_CUA_BINARY`): `node` on the CLI's PATH; or, where the engine runs from
 * inside the Mac app's release build (`Contents/Resources/engine`, `macos/Poly/Launch.swift` `bundled`) or a remote
 * SSH host's own engine (`~/.poly/engine/<version>`, `src/remote.ts`), Poly's own Node that runs this engine, since
 * that host may lack Node >= 22.6 on PATH.
 */
const ENGINE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const IS_BUNDLED_OR_REMOTE_ENGINE =
  /(?:[/\\][^/\\]+\.app[/\\]Contents[/\\]Resources[/\\]engine|[/\\]\.poly[/\\]engine[/\\][^/\\]+)$/.test(ENGINE_ROOT);
/**
 * When running from a remote host's `~/.poly/node/<ver>/bin/node`, prefer `~/.poly/node/current/bin/node` (maintained
 * by `removeOtherVersions()` in `server/protocol.ts`) so saved CLI MCP entries survive Node updates.
 */
function mcpNode(): string {
  if (!IS_BUNDLED_OR_REMOTE_ENGINE) return 'node';
  const exec = process.execPath;
  const binDir = path.dirname(exec);
  const nodeVerDir = path.dirname(binDir);
  const currentLink = path.join(path.dirname(nodeVerDir), 'current');
  try {
    if (fs.realpathSync(currentLink) === fs.realpathSync(nodeVerDir)) {
      return path.join(currentLink, path.basename(binDir), path.basename(exec));
    }
  } catch {
    /* Fall back to execPath when no `current` symlink exists yet. */
  }
  return exec;
}
const MCP_NODE = mcpNode();
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const safeDir = (cwd: string): string => {
  try {
    return fs.statSync(cwd).isDirectory() ? cwd : os.homedir();
  } catch {
    return os.homedir();
  }
};

export type ExtendedCuaPresetId = CuaPresetId | 'poly-cua';
export interface CuaPermissions {
  accessibility: boolean | null;
  screenRecording: boolean | null;
}
export interface ExtendedCuaPresetStatus extends Omit<CuaPresetStatus, 'id'> {
  id: ExtendedCuaPresetId;
  /**
   * `poly-cua` only: every installed CLI's settings were read, so an agent not shown on is known to be off, never a
   * CLI whose settings could not be read (which `agents` also shows as null). The helper quits on a reading only then.
   */
  allRead?: boolean;
  /** `poly-cua` only, added by the engine: why computer use's helper could not start, while it could not. */
  helperError?: string | null;
}
/**
 * Whether `poly-cua` is on, from the three CLIs' own MCP settings files alone: no Codex app-server, no Chrome check,
 * no helper asked (the engine's start, `cuaAction` `enabled`). Codex's user `config.toml`, where the preset is written.
 */
export interface PolyCuaReading {
  presets: Pick<ExtendedCuaPresetStatus, 'id' | 'installed' | 'allRead'>[];
}
export interface ExtendedCuaState extends Omit<CuaState, 'presets'> {
  permissions: CuaPermissions;
  presets: ExtendedCuaPresetStatus[];
  /** The ACP agents with `poly-cua` switched on, given it in their sessions' `mcpServers` (`acp-mcp.ts`); one absent is off. */
  acpAgents: string[];
}

export interface CuaHostStatus {
  active: boolean;
  mode: 'browser' | 'desktop' | null;
  paused: boolean;
  pauseReason: string | null;
  target: string | null;
  lastAction: string | null;
  permissions: {
    accessibility: boolean | null;
    screenRecording: boolean | null;
  };
  startedAt: string | null;
  updatedAt: string | null;
  available: boolean;
  takenOver?: boolean;
  killed?: boolean;
  /** The process that last acted in this session and its parents, as the helper saw them (`CuaHost.ancestry`); null while idle. */
  driver: number[] | null;
}

export interface CuaHostSubscription {
  close(): void;
}

export interface CuaHostFrame {
  image: string | null;
  mime: 'image/jpeg' | 'image/png';
  width: number;
  height: number;
  target: string | null;
  action: string | null;
  at: string | null;
}

export type CuaControlAction = 'pause' | 'resume' | 'takeover' | 'kill' | 'open-permissions';
export interface CuaControlOptions {
  reason?: string;
  kind?: 'accessibility' | 'screenRecording';
  onlyIfKilled?: boolean;
}

const EMPTY_FRAME: CuaHostFrame = {
  image: null,
  mime: 'image/jpeg',
  width: 0,
  height: 0,
  target: null,
  action: null,
  at: null,
};

function normalizeHostStatus(raw: Record<string, unknown> | null): CuaHostStatus | null {
  if (!raw) return null;
  const perms = object(raw.permissions);
  const mode = raw.mode === 'browser' || raw.mode === 'desktop' ? raw.mode : null;
  return {
    active: raw.active === true,
    mode,
    paused: raw.paused === true,
    pauseReason: typeof raw.pauseReason === 'string' && raw.pauseReason ? raw.pauseReason : null,
    target: typeof raw.target === 'string' && raw.target ? raw.target : null,
    lastAction: typeof raw.lastAction === 'string' && raw.lastAction ? raw.lastAction : null,
    permissions: {
      accessibility: typeof perms.accessibility === 'boolean' ? perms.accessibility : null,
      screenRecording: typeof perms.screenRecording === 'boolean' ? perms.screenRecording : null,
    },
    startedAt: typeof raw.startedAt === 'string' && raw.startedAt ? raw.startedAt : null,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : null,
    available: true,
    takenOver: raw.takenOver === true,
    killed: raw.killed === true,
    driver: Array.isArray(raw.driver) ? raw.driver.filter((pid): pid is number => Number.isSafeInteger(pid) && pid > 1) : null,
  };
}

function normalizeHostFrame(raw: Record<string, unknown> | null): CuaHostFrame {
  if (!raw) return { ...EMPTY_FRAME };
  return {
    image: typeof raw.image === 'string' && raw.image ? raw.image : null,
    mime: raw.mime === 'image/png' ? 'image/png' : 'image/jpeg',
    width: typeof raw.width === 'number' && Number.isFinite(raw.width) ? raw.width : 0,
    height: typeof raw.height === 'number' && Number.isFinite(raw.height) ? raw.height : 0,
    target: typeof raw.target === 'string' && raw.target ? raw.target : null,
    action: typeof raw.action === 'string' && raw.action ? raw.action : null,
    at: typeof raw.at === 'string' && raw.at ? raw.at : null,
  };
}

/**
 * Fast Unix-socket query to the helper's `CuaHost` (default 500 ms timeout).
 * Returns `null` cleanly when computer use is off (no helper, socket or token) — never hangs or throws.
 */
export async function queryCuaHost<T = Record<string, unknown>>(
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = 500,
): Promise<T | null> {
  if (process.platform !== 'darwin' && !process.env.POLY_CUA_SOCK) return null;
  try {
    return await callCuaSocket<T>(method, params, timeoutMs);
  } catch {
    return null;
  }
}

/**
 * Subscribes to live CUA status push transitions over `cua.sock` (zero TCP ports, authenticated with `cua.token`).
 * Returns `null` cleanly when the helper's socket or token is absent.
 */
export function subscribeCuaHost(
  onStatus: (status: CuaHostStatus) => void,
  onClose?: () => void,
): CuaHostSubscription | null {
  if (process.platform !== 'darwin' && !process.env.POLY_CUA_SOCK) return null;
  const { socketPath, tokenPath } = cuaSocketPaths();
  let token: string;
  try {
    token = fs.readFileSync(tokenPath, 'utf8').trim();
  } catch {
    return null;
  }
  if (!token || !fs.existsSync(socketPath)) return null;

  let closed = false;
  let buffer = '';
  const socket = net.createConnection(socketPath);
  socket.unref?.();

  const cleanup = (notify: boolean) => {
    if (closed) return;
    closed = true;
    socket.removeAllListeners();
    socket.destroy();
    if (notify) onClose?.();
  };

  socket.setEncoding('utf8');
  socket.on('connect', () => {
    const line = `${JSON.stringify({ token, id: 1, method: 'subscribe', params: {} })}\n`;
    socket.write(line);
  });
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    let nl: number;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const raw = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as { event?: string; status?: Record<string, unknown>; error?: unknown };
        if (parsed.error) {
          cleanup(true);
          return;
        }
        if (parsed.event === 'cua' && parsed.status && typeof parsed.status === 'object') {
          const normalized = normalizeHostStatus(parsed.status);
          if (normalized) onStatus(normalized);
        }
      } catch {
        /* Ignore malformed frame. */
      }
    }
  });
  socket.on('error', () => cleanup(true));
  socket.on('end', () => cleanup(true));
  socket.on('close', () => cleanup(true));

  return {
    close() {
      cleanup(false);
    },
  };
}

/** Live CUA session & permission status from `CuaHost` (`GET /api/cua/status`). Returns `null` when offline. */
export async function cuaHostStatus(): Promise<CuaHostStatus | null> {
  const raw = await queryCuaHost<Record<string, unknown>>('state', {}, 500);
  return normalizeHostStatus(raw);
}

/** Latest scaled preview frame from `CuaHost` (`GET /api/cua/frame`). */
export async function cuaHostFrame(): Promise<CuaHostFrame> {
  const raw = await queryCuaHost<Record<string, unknown>>('frame', {}, 2_000);
  return normalizeHostFrame(raw);
}

/** What each control did, once the host confirms it. */
const CONTROL_DONE: Record<Exclude<CuaControlAction, 'open-permissions'>, string> = {
  pause: 'paused',
  resume: 'resumed',
  takeover: 'taken over',
  kill: 'stopped',
};
const CONTROL_TIMEOUT_MS = 1_500;

/**
 * Pause / Resume / Take Over / Kill Switch / Open System Settings Privacy pane (`POST /api/cua/control`). A control is the
 * host's state as it confirms it, or a `PolyError` that says what is known: that nothing reached the host, that the host
 * refused, or that no answer came, so whether it took effect is not known. It never reports a state the host did not.
 * `open-permissions` returns `null` when the host is offline (System Settings is then opened directly).
 */
export async function cuaHostControl(action: CuaControlAction, opts: CuaControlOptions = {}): Promise<CuaHostStatus | null> {
  if (!['pause', 'resume', 'takeover', 'kill', 'open-permissions'].includes(action)) {
    throw new PolyError('invalid', 'Choose pause, resume, takeover, kill, or open-permissions.');
  }
  if (action === 'open-permissions') {
    const kind = opts.kind === 'screenRecording' ? 'screenRecording' : 'accessibility';
    const opened = await queryCuaHost<Record<string, unknown>>('openPermissions', { kind }, 1_500);
    if (!opened && process.platform === 'darwin') {
      const url =
        kind === 'screenRecording'
          ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
          : 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';
      try {
        await execFileAsync('/usr/bin/open', [url], { timeout: 3_000 });
      } catch {
        /* System Settings open failed in headless environment. */
      }
    }
    return cuaHostStatus();
  }
  const done = CONTROL_DONE[action];
  if (process.platform !== 'darwin' && !process.env.POLY_CUA_SOCK) {
    throw new PolyError('unavailable', `Computer use runs only in Poly's Mac app, so nothing was ${done}.`);
  }
  let raw: Record<string, unknown> | null;
  try {
    raw = await callCuaSocket<Record<string, unknown>>(
      'control',
      { action, ...(opts.reason ? { reason: opts.reason } : {}), ...(opts.onlyIfKilled ? { onlyIfKilled: true } : {}) },
      CONTROL_TIMEOUT_MS,
    );
  } catch (error) {
    if (!(error instanceof CuaSocketError)) throw error;
    const kind = error.kind;
    if (kind === 'refused') throw new PolyError('unavailable', error.message);
    if (kind === 'offline') {
      throw new PolyError('unavailable', `Computer use isn't running, so nothing was ${done}.`);
    }
    throw new PolyError(
      'unavailable',
      kind === 'timeout'
        ? `Poly's computer-use host did not answer within ${CONTROL_TIMEOUT_MS / 1000} s, so it is not known whether it was ${done}.`
        : `The connection to Poly's computer-use host broke before it answered, so it is not known whether it was ${done}.`,
    );
  }
  const status = normalizeHostStatus(raw && typeof raw === 'object' ? raw : null);
  if (!status) {
    throw new PolyError('unavailable', `Poly's computer-use host gave no state, so it is not known whether it was ${done}.`);
  }
  return status;
}

/**
 * PolyCUA's own binary, in the Mac app alone (`POLY_CUA_APP`), which serves both of Poly's own MCP servers to the agents:
 * computer use's (`--mcp`, `macos/PolyCUA/CuaMcp.swift`) and Message other chats' (`--chats-mcp`, `ChatsMcp.swift`).
 * About 11 MiB resident for each agent (3 MB its own footprint), where Node held 17-89 (15 idle computer-use bridges
 * measured at 523 MiB; an idle chats server at 79). Null in the browser backup and on other machines, which run the Node
 * servers, `cua-mcp.ts` and `chats-mcp.ts`, with the same tools and words.
 */
const POLY_CUA_BINARY = CUA_HELPER_APP ? path.join(CUA_HELPER_APP, 'Contents', 'MacOS', 'PolyCUA') : null;
/**
 * What a CLI starts for the `poly-cua` preset. Codex passes few variables to a server, so it is told the three that name
 * the data folder's socket (`cuaSocketPaths`); without them a test copy's agents would reach the Mac's own helper.
 */
const CUA_ENV = ['POLY_DATA', 'POLY_CUA_SOCK', 'POLY_CUA_TOKEN_FILE'];
const POLY_CUA_MCP = POLY_CUA_BINARY
  ? { command: POLY_CUA_BINARY, args: ['--mcp'], env_vars: CUA_ENV }
  : { command: MCP_NODE, args: [CUA_MCP_SCRIPT], env_vars: CUA_ENV };
/**
 * Message other chats' server (`chats.ts`), `poly-chats`, as a CLI's MCP settings name it. Codex passes a server few of
 * its own variables unless its entry names them; Claude Code and Antigravity pass all.
 */
const CHATS_ENV = ['POLY_CHAT', 'POLY_MAILBOX'];
export const POLY_CHATS = {
  serverName: 'poly-chats',
  mcpConfig: POLY_CUA_BINARY
    ? { command: POLY_CUA_BINARY, args: ['--chats-mcp'], env_vars: CHATS_ENV }
    : { command: MCP_NODE, args: [CHATS_MCP_SCRIPT], env_vars: CHATS_ENV },
};
/** `poly-cua` as an ACP session is given it (`mcpServers`), with the variables naming the data folder's socket that are set. */
export function cuaServer(): AcpMcpServer {
  return { name: MCP_PRESETS['poly-cua'].serverName, command: POLY_CUA_MCP.command, args: [...POLY_CUA_MCP.args],
    env: CUA_ENV.flatMap(name => (process.env[name] ? [{ name, value: process.env[name]! }] : [])) };
}

interface McpPresetSpec {
  id: 'poly-cua' | 'noca-controllers' | 'lightpanda' | 'chrome-devtools' | 'playwright-mcp' | 'peekaboo';
  name: string;
  target: 'browser' | 'desktop';
  description: string;
  tokenNote: string;
  serverName: string;
  /** `env_vars`: what Codex passes on to the server from its own environment (its default passes few); the others pass all. */
  mcpConfig: { command: string; args: string[]; env_vars?: string[] };
}

const MCP_PRESETS: Record<McpPresetSpec['id'], McpPresetSpec> = {
  'poly-cua': {
    id: 'poly-cua',
    name: 'Poly Native macOS CUA',
    target: 'desktop',
    description: 'Desktop apps in the background, through Poly’s helper PolyCUA; Esc stops it',
    tokenNote: 'Background input · zero TCP ports · stdio MCP',
    serverName: 'poly-cua',
    mcpConfig: POLY_CUA_MCP,
  },
  'noca-controllers': {
    id: 'noca-controllers',
    name: 'NOCA Controllers MCP',
    target: 'desktop',
    description: 'Cross-OS desktop, browser, and terminal CUA over standalone NOCA HTTPS controllers (ports 8000–8002, no Docker required).',
    tokenNote: 'stdio MCP · Linux/Windows/macOS & remote targets · requires NOCA_SERVICE_AUTH_TOKEN_FILE',
    serverName: 'noca-controllers',
    mcpConfig: { command: MCP_NODE, args: [NOCA_MCP_SCRIPT], env_vars: [...NOCA_CONTROLLER_ENV] },
  },
  lightpanda: {
    id: 'lightpanda',
    name: 'Lightpanda MCP',
    target: 'browser',
    description: 'Fast Zig headless browser over stdio MCP (lightpanda mcp), low RAM with no Chrome overhead.',
    tokenNote: 'stdio MCP · fast headless · brew install lightpanda-io/browser/lightpanda',
    serverName: 'lightpanda',
    mcpConfig: { command: 'lightpanda', args: ['mcp'] },
  },
  'chrome-devtools': {
    id: 'chrome-devtools',
    name: 'Chrome DevTools (Live Chrome)',
    target: 'browser',
    description:
      'Connects to your live authenticated Google Chrome (144+) over stdio MCP via --autoConnect for logins, console, and network traces.',
    tokenNote: '~17k upfront MCP schema tokens · opt-in',
    serverName: 'chrome-devtools',
    mcpConfig: { command: 'npx', args: ['-y', 'chrome-devtools-mcp@latest', '--autoConnect'] },
  },
  // Headless, as a Mac would otherwise open a visible Chrome, and isolated,
  // since a persistent profile serves one browser at a time and Poly runs several chats in one folder (its README).
  'playwright-mcp': {
    id: 'playwright-mcp',
    name: 'Playwright MCP (Headless)',
    target: 'browser',
    description: 'Headless Chrome for each chat, its own clean profile, over stdio MCP; no sign-ins kept.',
    tokenNote: 'stdio MCP · opt-in · needs Google Chrome',
    serverName: 'playwright',
    mcpConfig: { command: 'npx', args: ['-y', '@playwright/mcp@latest', '--headless', '--isolated'] },
  },
  peekaboo: {
    id: 'peekaboo',
    name: 'Peekaboo (macOS Desktop)',
    target: 'desktop',
    description: 'Swift ScreenCaptureKit + AXUIElement macOS desktop automation over stdio MCP.',
    tokenNote: 'stdio MCP · requires macOS Accessibility & Screen Recording',
    serverName: 'peekaboo',
    mcpConfig: { command: 'npx', args: ['-y', '@steipete/peekaboo-mcp'] },
  },
};

const NOCA_INSTALL_COMMAND = 'curl -fsSL https://github.com/NVIDIA/NOCA/releases/latest/download/install.sh | sh';

/** Whether NOCA's native `noca-cli` skill is installed for Claude Code or Codex (`NOCA/internal/agentskill/installer.go`). */
function nocaSkillInstalled(agent: 'claude' | 'codex'): boolean {
  const folder = agent === 'claude' ? '.claude' : '.codex';
  try {
    return fs.statSync(path.join(os.homedir(), folder, 'skills', 'noca-cli', 'SKILL.md')).isFile();
  } catch {
    return false;
  }
}

/** Detects Google Chrome/Chromium and parses version (>= 144 supports native `--autoConnect`). */
async function detectChrome(): Promise<CuaPrerequisites['chrome']> {
  if (process.platform === 'linux') {
    const bin =
      resolveBinary('google-chrome')
      || resolveBinary('google-chrome-stable')
      || resolveBinary('chromium')
      || resolveBinary('chromium-browser');
    if (!bin) return { installed: false, version: null, autoConnect: false };
    let version: string | null = null;
    try {
      const { stdout } = await execFileAsync(bin, ['--version'], { timeout: 2000 });
      const match = /\b(\d+\.\d+(?:\.\d+)*)\b/.exec(stdout);
      if (match?.[1]) version = match[1];
    } catch {
      /* Chrome/Chromium binary exists, version unavailable. */
    }
    const major = version ? Number.parseInt(version.split('.')[0] ?? '', 10) : Number.NaN;
    return { installed: true, version, autoConnect: Number.isFinite(major) && major >= 144 };
  }
  if (process.platform !== 'darwin') return { installed: false, version: null, autoConnect: false };
  const candidates = [
    '/Applications/Google Chrome.app/Contents/Info.plist',
    path.join(os.homedir(), 'Applications', 'Google Chrome.app', 'Contents', 'Info.plist'),
  ];
  const plist = candidates.find(file => {
    try {
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  });
  if (!plist) return { installed: false, version: null, autoConnect: false };
  let version: string | null = null;
  try {
    const text = fs.readFileSync(plist, 'utf8');
    const match = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(text);
    if (match?.[1]?.trim()) version = match[1].trim();
  } catch {
    /* Fall back to PlistBuddy if unreadable as UTF-8. */
  }
  if (!version) {
    try {
      const { stdout } = await execFileAsync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', plist], {
        timeout: 3000,
      });
      if (stdout.trim()) version = stdout.trim();
    } catch {
      /* Chrome is installed, version unavailable. */
    }
  }
  const major = version ? Number.parseInt(version.split('.')[0] ?? '', 10) : Number.NaN;
  return { installed: true, version, autoConnect: Number.isFinite(major) && major >= 144 };
}

/** Pure local check (no network probe) for whether standalone NOCA controller credentials or binaries are present. */
function detectNocaControllers(): boolean {
  const tokenFile = process.env.NOCA_SERVICE_AUTH_TOKEN_FILE?.trim();
  if (tokenFile) {
    try {
      if (fs.statSync(tokenFile).isFile()) return true;
    } catch {
      /* Missing or unreadable token file. */
    }
  }
  return Boolean(
    resolveBinary('computer_controller')
    || resolveBinary('browser_controller')
    || resolveBinary('terminal_controller'),
  );
}

async function detectPrerequisites(): Promise<CuaPrerequisites> {
  const chrome = await detectChrome();
  return {
    chrome,
    noca: Boolean(resolveBinary('noca')),
    nocaControllers: detectNocaControllers(),
    lightpanda: Boolean(resolveBinary('lightpanda')),
    agentBrowser: Boolean(resolveBinary('agent-browser')),
    playwrightCli: Boolean(resolveBinary('playwright-cli')),
    npx: Boolean(resolveBinary('npx')),
  };
}

/** Poly's own MCP servers that PolyCUA's binary serves, and the Node script an entry of each names while it still runs Node. */
type OwnServer = 'poly-cua' | 'poly-chats';
const NODE_SCRIPTS: Record<OwnServer, RegExp> = {
  'poly-cua': /(?:^|[/\\])cua-mcp\.ts$/i,
  'poly-chats': /(?:^|[/\\])chats-mcp\.ts$/i,
};
const OWN_SERVERS = Object.keys(NODE_SCRIPTS) as OwnServer[];
/** True when the server's MCP entry still launches its Node script (`cua-mcp.ts`, `chats-mcp.ts`) instead of PolyCUA's binary. */
function launchesNode(name: OwnServer, cfg: Record<string, unknown>): boolean {
  const isScript = (value: unknown): boolean => typeof value === 'string' && NODE_SCRIPTS[name].test(value.trim());
  return isScript(cfg.command) || (Array.isArray(cfg.args) && cfg.args.some(isScript));
}
/** A server of a CLI's list that is the named one, on, and still run by Node. */
const onThroughNode = (name: OwnServer, server: { name: string; enabled?: boolean | null; config: Record<string, unknown> }): boolean =>
  server.name === name && server.enabled !== false && launchesNode(name, server.config);
/** The same for Codex's effective `mcp_servers` table. */
const codexOnThroughNode = (name: OwnServer, servers: Record<string, unknown> | null): boolean =>
  Boolean(servers && Object.hasOwn(servers, name) && object(servers[name]).enabled !== false && launchesNode(name, object(servers[name])));

async function runWithCodex<T>(
  bin: string | null,
  cwd: string,
  withCodex: CodexRunner | undefined,
  fn: (client: CodexClient) => Promise<T>,
): Promise<T> {
  if (!bin) throw new PolyError('not-installed', 'Codex is not installed.');
  if (withCodex) {
    const wrapped = await withCodex(cwd, async client => ({ value: await fn(client) }));
    if (wrapped === null) throw new PolyError('not-installed', 'Codex is not installed.');
    return wrapped.value;
  }
  const client = new CodexClient({ bin, cwd, isolated: true });
  try {
    await client.initialize();
    return await fn(client);
  } finally {
    client.close();
  }
}

/**
 * Codex's own effective state of these features, as `codex features list` shows it: its app-server's
 * `experimentalFeature/list`, whose `enabled` includes each feature's default, where `config/read` holds only the keys a
 * config sets. It follows a `config/batchWrite` on the same app-server (measured on Codex 0.173 with a scratch
 * `CODEX_HOME`). Paged as `src/importer.ts` pages it.
 */
async function codexFeatureStates(client: CodexClient, names: readonly string[]): Promise<Map<string, boolean>> {
  const states = new Map<string, boolean>();
  let cursor: string | undefined;
  do {
    const page = await client.request<{ data: { name: string; enabled: boolean }[]; nextCursor?: string | null }>(
      'experimentalFeature/list',
      { limit: 100, ...(cursor ? { cursor } : {}) },
    );
    for (const feature of page.data) if (names.includes(feature.name)) states.set(feature.name, feature.enabled === true);
    cursor = page.nextCursor || undefined;
  } while (cursor);
  return states;
}

export async function readCodexState(
  bin: string | null,
  cwd: string,
  withCodex: CodexRunner | undefined,
): Promise<{ policy: CuaCodexPolicy; config: NativeConfig | null }> {
  if (!bin) return { policy: { browserUse: null, computerUse: null, available: false }, config: null };
  try {
    const { config, features } = await runWithCodex(bin, cwd, withCodex, async client => ({
      config: await readConfig(client, cwd),
      features: await codexFeatureStates(client, ['browser_use', 'computer_use']),
    }));
    return {
      config,
      policy: {
        browserUse: features.get('browser_use') ?? null,
        computerUse: features.get('computer_use') ?? null,
        available: true,
      },
    };
  } catch {
    return { policy: { browserUse: null, computerUse: null, available: false }, config: null };
  }
}

async function listCua(
  cwd: string,
  programs: IntegrationPrograms,
  withCodex?: CodexRunner,
): Promise<ExtendedCuaState> {
  const safeCwd = safeDir(cwd);
  const [prerequisites, codexState, hostPermissions] = await Promise.all([
    detectPrerequisites(),
    readCodexState(programs.codex, safeCwd, withCodex),
    queryCuaHost<{ accessibility?: boolean; screenRecording?: boolean }>('permissions', {}, 500),
  ]);
  const permissions: CuaPermissions = {
    accessibility: typeof hostPermissions?.accessibility === 'boolean' ? hostPermissions.accessibility : null,
    screenRecording: typeof hostPermissions?.screenRecording === 'boolean' ? hostPermissions.screenRecording : null,
  };
  const claudeRead = programs.claude ? readClaudeMcpServers(safeCwd) : null;
  const antigravityRead = programs.antigravity ? readAntigravityMcpServers() : null;
  const claudeServers = claudeRead?.servers ?? null;
  const antigravityServers = antigravityRead?.servers ?? null;
  const codexServers = codexState.config ? object(codexState.config.config.mcp_servers) : null;
  const allRead = (!claudeRead || claudeRead.warnings.length === 0)
    && (!antigravityRead || antigravityRead.warnings.length === 0)
    && (!programs.codex || codexServers !== null);

  const mcpAgents = (serverName: string): CuaPresetStatus['agents'] => ({
    claude: claudeServers === null ? null : claudeServers.some(server => server.name === serverName && server.enabled !== false),
    codex: codexServers === null ? null : Object.hasOwn(codexServers, serverName) && object(codexServers[serverName]).enabled !== false,
    antigravity:
      antigravityServers === null
        ? null
        : antigravityServers.some(server => server.name === serverName && server.enabled !== false),
  });
  const polyServer = MCP_PRESETS['poly-cua'].serverName;
  const polyCuaAgents = mcpAgents(polyServer);
  const nocaAgents: CuaPresetStatus['agents'] = {
    claude: programs.claude ? nocaSkillInstalled('claude') : null,
    codex: programs.codex ? nocaSkillInstalled('codex') : null,
    antigravity: null,
  };
  const nocaControllersAgents = mcpAgents(MCP_PRESETS['noca-controllers'].serverName);
  const lightpandaAgents = mcpAgents(MCP_PRESETS.lightpanda.serverName);
  const chromeAgents = mcpAgents(MCP_PRESETS['chrome-devtools'].serverName);
  const playwrightAgents = mcpAgents(MCP_PRESETS['playwright-mcp'].serverName);
  const peekabooAgents = mcpAgents(MCP_PRESETS.peekaboo.serverName);

  // In the Mac app, each CLI whose settings still run computer use's or Message other chats' server through Node, and
  // which of the two, for Settings' one switch to PolyCUA's binary (`upgrade-poly-cua`).
  const legacyAgents: ('claude' | 'codex' | 'antigravity')[] = [];
  const legacyServers = new Set<OwnServer>();
  // Each of those CLIs' own, for the switch where each CLI's Message other chats is turned on (Settings › Agents).
  const legacyByAgent: Partial<Record<'claude' | 'codex' | 'antigravity', OwnServer[]>> = {};
  if (CUA_HELPER_APP) {
    for (const agent of ['claude', 'codex', 'antigravity'] as const) {
      const through = OWN_SERVERS.filter(name => agent === 'codex'
        ? codexOnThroughNode(name, codexServers)
        : (agent === 'claude' ? claudeServers : antigravityServers)?.some(server => onThroughNode(name, server)));
      if (through.length) { legacyAgents.push(agent); legacyByAgent[agent] = through; }
      for (const name of through) legacyServers.add(name);
    }
  }

  const presets: ExtendedCuaPresetStatus[] = [
    {
      id: 'poly-cua',
      name: MCP_PRESETS['poly-cua'].name,
      target: MCP_PRESETS['poly-cua'].target,
      kind: 'mcp',
      platforms: ['darwin'],
      description: MCP_PRESETS['poly-cua'].description,
      tokenNote: MCP_PRESETS['poly-cua'].tokenNote,
      recommended: process.platform === 'darwin',
      ready: process.platform === 'darwin' && fs.existsSync(POLY_CUA_MCP.command === MCP_NODE ? CUA_MCP_SCRIPT : POLY_CUA_MCP.command),
      // On for an ACP agent too (`acp-mcp.json`), so the helper starts and stays for it alone (`cua-stream.ts` `follow`).
      installed: Object.values(polyCuaAgents).some(value => value === true) || acpMcpAgents('cua').length > 0,
      installCommand: null,
      serverName: polyServer,
      agents: polyCuaAgents,
      allRead,
      ...(legacyAgents.length ? { legacyAgents, legacyServers: OWN_SERVERS.filter(name => legacyServers.has(name)), legacyByAgent } : {}),
    },
    {
      id: 'noca',
      name: 'NOCA (VM & Multi-OS CUA)',
      target: 'desktop',
      kind: 'cli',
      skillAgents: true,
      description: 'NVIDIA Open Computer Agent CLI for isolated VMs and multi-OS desktop, browser, and terminal workflows.',
      tokenNote: 'CLI + native agent skill · 0 upfront MCP schema tokens · macOS & Linux',
      recommended: process.platform === 'linux',
      ready: prerequisites.noca,
      installed: Object.values(nocaAgents).some(value => value === true),
      installCommand: process.platform === 'win32' ? null : NOCA_INSTALL_COMMAND,
      serverName: null,
      agents: nocaAgents,
    },
    {
      id: 'noca-controllers',
      name: MCP_PRESETS['noca-controllers'].name,
      target: MCP_PRESETS['noca-controllers'].target,
      kind: 'mcp',
      description: MCP_PRESETS['noca-controllers'].description,
      tokenNote: MCP_PRESETS['noca-controllers'].tokenNote,
      recommended: process.platform === 'linux' || process.platform === 'win32',
      ready: fs.existsSync(NOCA_MCP_SCRIPT),
      installed: Object.values(nocaControllersAgents).some(value => value === true),
      installCommand: null,
      serverName: MCP_PRESETS['noca-controllers'].serverName,
      agents: nocaControllersAgents,
    },
    {
      id: 'lightpanda',
      name: MCP_PRESETS.lightpanda.name,
      target: MCP_PRESETS.lightpanda.target,
      kind: 'mcp',
      description: MCP_PRESETS.lightpanda.description,
      tokenNote: MCP_PRESETS.lightpanda.tokenNote,
      recommended: true,
      ready: prerequisites.lightpanda,
      installed: Object.values(lightpandaAgents).some(value => value === true),
      installCommand: 'brew install lightpanda-io/browser/lightpanda',
      serverName: MCP_PRESETS.lightpanda.serverName,
      agents: lightpandaAgents,
    },
    {
      id: 'agent-browser',
      name: 'agent-browser',
      target: 'browser',
      kind: 'cli',
      description: 'Fast Rust browser CLI with persistent Unix-socket daemon and compact interactive accessibility refs.',
      tokenNote: '0 upfront schema tokens · ~7k tokens / 10 steps',
      recommended: true,
      ready: prerequisites.agentBrowser,
      installed: prerequisites.agentBrowser,
      installCommand: 'npm i -g agent-browser',
      serverName: null,
      agents: { claude: null, codex: null, antigravity: null },
    },
    {
      id: 'chrome-devtools',
      name: MCP_PRESETS['chrome-devtools'].name,
      target: MCP_PRESETS['chrome-devtools'].target,
      kind: 'mcp',
      description: MCP_PRESETS['chrome-devtools'].description,
      tokenNote: MCP_PRESETS['chrome-devtools'].tokenNote,
      ready: prerequisites.npx && prerequisites.chrome.autoConnect,
      installed: Object.values(chromeAgents).some(value => value === true),
      installCommand: null,
      serverName: MCP_PRESETS['chrome-devtools'].serverName,
      agents: chromeAgents,
    },
    {
      id: 'playwright-cli',
      name: 'Playwright CLI',
      target: 'browser',
      kind: 'cli',
      description: 'Cross-browser Chromium, WebKit, and Firefox automation CLI with snapshots offloaded to local files.',
      tokenNote: '0 upfront schema tokens · ~27k tokens / 10 steps',
      ready: prerequisites.playwrightCli,
      installed: prerequisites.playwrightCli,
      installCommand: 'npm i -g @playwright/cli',
      serverName: null,
      agents: { claude: null, codex: null, antigravity: null },
    },
    {
      id: 'playwright-mcp',
      name: MCP_PRESETS['playwright-mcp'].name,
      target: MCP_PRESETS['playwright-mcp'].target,
      kind: 'mcp',
      description: MCP_PRESETS['playwright-mcp'].description,
      tokenNote: MCP_PRESETS['playwright-mcp'].tokenNote,
      ready: prerequisites.npx && prerequisites.chrome.installed,
      installed: Object.values(playwrightAgents).some(value => value === true),
      installCommand: null,
      serverName: MCP_PRESETS['playwright-mcp'].serverName,
      agents: playwrightAgents,
    },
    {
      id: 'peekaboo',
      name: MCP_PRESETS.peekaboo.name,
      target: MCP_PRESETS.peekaboo.target,
      kind: 'mcp',
      platforms: ['darwin'],
      description: MCP_PRESETS.peekaboo.description,
      tokenNote: MCP_PRESETS.peekaboo.tokenNote,
      ready: prerequisites.npx && process.platform === 'darwin',
      installed: Object.values(peekabooAgents).some(value => value === true),
      installCommand: null,
      serverName: MCP_PRESETS.peekaboo.serverName,
      agents: peekabooAgents,
    },
  ];

  return { platform: process.platform, prerequisites, permissions, codexPolicy: codexState.policy, presets, acpAgents: acpMcpAgents('cua') };
}

export async function applyPresetToHarness(
  harness: 'claude' | 'codex' | 'antigravity',
  spec: Pick<McpPresetSpec, 'serverName' | 'mcpConfig'>,
  enabled: boolean,
  cwd: string,
  programs: IntegrationPrograms,
  withCodex?: CodexRunner,
): Promise<void> {
  if (harness === 'claude') {
    if (!programs.claude) throw new PolyError('not-installed', 'Claude Code is not installed.');
    if (enabled) {
      await claudeMcp(programs.claude, cwd, {
        kind: 'mcp',
        agent: 'claude',
        action: 'save',
        name: spec.serverName,
        scope: 'user',
        value: spec.mcpConfig,
      });
    } else {
      const existing = readClaudeMcpServers(cwd).servers.filter(server => server.name === spec.serverName);
      for (const entry of existing) {
        await claudeMcp(programs.claude, cwd, {
          kind: 'mcp',
          agent: 'claude',
          action: 'remove',
          name: spec.serverName,
          ...(entry.scope ? { scope: entry.scope } : {}),
        });
      }
    }
    return;
  }
  if (harness === 'codex') {
    await runWithCodex(programs.codex, cwd, withCodex, async client => {
      if (enabled) {
        await mcp(client, cwd, {
          kind: 'mcp',
          agent: 'codex',
          action: 'save',
          name: spec.serverName,
          value: spec.mcpConfig,
        });
        return;
      }
      const config = await readConfig(client, cwd);
      const own = object(userLayer(config)?.config.mcp_servers);
      const effective = object(config.config.mcp_servers);
      if (Object.hasOwn(own, spec.serverName)) {
        await mcp(client, cwd, { kind: 'mcp', agent: 'codex', action: 'remove', name: spec.serverName });
      } else if (Object.hasOwn(effective, spec.serverName)) {
        await mcp(client, cwd, { kind: 'mcp', agent: 'codex', action: 'toggle', name: spec.serverName, enabled: false });
      }
    });
    return;
  }
  if (!programs.antigravity) throw new PolyError('not-installed', 'Antigravity is not installed.');
  if (enabled) {
    await antigravityMcp(programs.antigravity, cwd, {
      kind: 'mcp',
      agent: 'antigravity',
      action: 'save',
      name: spec.serverName,
      value: spec.mcpConfig,
    });
    const after = readAntigravityMcpServers().servers.find(server => server.name === spec.serverName);
    if (after && after.enabled === false) {
      await antigravityMcp(programs.antigravity, cwd, {
        kind: 'mcp',
        agent: 'antigravity',
        action: 'toggle',
        name: spec.serverName,
        enabled: true,
      });
    }
  } else {
    const exists = readAntigravityMcpServers().servers.some(server => server.name === spec.serverName);
    if (exists) {
      await antigravityMcp(programs.antigravity, cwd, {
        kind: 'mcp',
        agent: 'antigravity',
        action: 'remove',
        name: spec.serverName,
      });
    }
  }
}

/** `PolyCuaReading`: whether `poly-cua` is on for any agent, from the three CLIs' MCP settings files alone. */
function polyCuaEnabled(cwd: string, programs: IntegrationPrograms): PolyCuaReading {
  const name = MCP_PRESETS['poly-cua'].serverName;
  const on = (servers: { name: string; enabled?: boolean | null }[]) =>
    servers.some(server => server.name === name && server.enabled !== false);
  let installed = false;
  let allRead = true;
  if (programs.claude) {
    const read = readClaudeMcpServers(cwd);
    installed ||= on(read.servers);
    allRead &&= read.warnings.length === 0;
  }
  if (programs.antigravity) {
    const read = readAntigravityMcpServers();
    installed ||= on(read.servers);
    allRead &&= read.warnings.length === 0;
  }
  if (programs.codex) {
    const file = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml');
    try {
      const servers = object(object(parseToml(fs.readFileSync(file, 'utf8'))).mcp_servers);
      installed ||= Object.hasOwn(servers, name) && object(servers[name]).enabled !== false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') allRead = false;
    }
  }
  return { presets: [{ id: 'poly-cua', installed, allRead }] };
}

export async function cuaAction(
  cwd: string,
  input: IntegrationInput,
  programs: IntegrationPrograms,
  withCodex?: CodexRunner,
): Promise<ExtendedCuaState | PolyCuaReading> {
  const safeCwd = safeDir(cwd);
  if (input.action === 'list') return listCua(safeCwd, programs, withCodex);
  if (input.action === 'enabled') return polyCuaEnabled(safeCwd, programs);

  if (input.action === 'open-permissions') {
    const kind = input.key === 'screenRecording' || input.name === 'screenRecording' ? 'screenRecording' : 'accessibility';
    await cuaHostControl('open-permissions', { kind });
    return listCua(safeCwd, programs, withCodex);
  }

  if (input.action === 'toggle-preset') {
    const presetId = (input.preset ?? input.name ?? '') as ExtendedCuaPresetId;
    if (presetId === 'agent-browser' || presetId === 'playwright-cli') {
      throw new PolyError('invalid', 'Install CLI presets from a terminal tab rather than registering an MCP server.');
    }
    if (presetId === 'noca') {
      if (typeof input.enabled !== 'boolean') throw new PolyError('invalid', 'Choose Enable or Disable.');
      const target = (input.agent as string | undefined) ?? 'all';
      if (!['claude', 'codex', 'all'].includes(target)) {
        throw new PolyError('invalid', 'NOCA’s native skill installer supports Claude Code and Codex.');
      }
      const nocaBin = resolveBinary('noca');
      if (!nocaBin) {
        throw new PolyError(
          'not-installed',
          process.platform === 'win32'
            ? 'NOCA CLI is not installed on PATH.'
            : `NOCA CLI is not installed. Run: ${NOCA_INSTALL_COMMAND}`,
        );
      }
      const targets: ('claude' | 'codex')[] =
        target === 'all'
          ? (['claude', 'codex'] as const).filter(agent => Boolean(programs[agent]))
          : [target as 'claude' | 'codex'];
      if (!targets.length) throw new PolyError('not-installed', 'No supported CLI harness is installed.');
      const subcommand = input.enabled ? 'install' : 'uninstall';
      const errors: string[] = [];
      for (const harness of targets) {
        if (!programs[harness]) {
          const err = new PolyError('not-installed', `${harness === 'claude' ? 'Claude Code' : 'Codex'} is not installed.`);
          if (target !== 'all') throw err;
          errors.push(`${harness}: ${err.message}`);
          continue;
        }
        try {
          await execFileAsync(nocaBin, ['agent-skill', subcommand, '--agent', harness], {
            timeout: 15_000,
            env: withBinaryPath(nocaBin),
          });
        } catch (error) {
          const out = error as { stderr?: string; stdout?: string; message?: string };
          const detail = out.stderr?.trim() || out.stdout?.trim() || (error as Error).message;
          const err = new PolyError('unavailable', `NOCA skill ${subcommand} failed: ${detail}`);
          if (target !== 'all') throw err;
          errors.push(`${harness}: ${err.message}`);
        }
      }
      if (errors.length) throw new PolyError('unavailable', errors.join(' · '));
      return listCua(safeCwd, programs, withCodex);
    }
    if (!Object.hasOwn(MCP_PRESETS, presetId)) {
      throw new PolyError('invalid', 'Choose poly-cua, noca, noca-controllers, lightpanda, chrome-devtools, playwright-mcp, or peekaboo.');
    }
    if (typeof input.enabled !== 'boolean') throw new PolyError('invalid', 'Choose Enable or Disable.');
    const target = (input.agent as string | undefined) ?? 'all';
    // An ACP agent takes `poly-cua` in its sessions' own `mcpServers`, its switch kept in the data folder (`acp-mcp.ts`).
    if (!['claude', 'codex', 'antigravity', 'all'].includes(target)) {
      if (presetId !== 'poly-cua' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(target)) throw new PolyError('invalid', 'Choose Claude Code, Codex, Antigravity, or All.');
      if (input.enabled && harnessAcp(target).clientMcp === false) throw new PolyError('invalid', `${target === 'pi-acp' ? 'Pi' : 'This agent'} takes no MCP servers from Poly, so it cannot use computer use.`);
      setAcpMcp('cua', target, input.enabled);
      return listCua(safeCwd, programs, withCodex);
    }
    let spec: Pick<McpPresetSpec, 'serverName' | 'mcpConfig'> = MCP_PRESETS[presetId as McpPresetSpec['id']];
    if (presetId === 'noca-controllers') {
      // Resolve `current` symlinks dynamically so remote SSH hosts pick up `~/.poly/{engine,node}/current`
      // created by `removeOtherVersions()` after module load.
      spec = {
        serverName: 'noca-controllers',
        mcpConfig: { command: mcpNode(), args: [mcpScript('noca-mcp.ts')], env_vars: [...NOCA_CONTROLLER_ENV] },
      };
    }
    if (presetId === 'lightpanda' && input.enabled) {
      const bin = resolveBinary('lightpanda');
      if (!bin) {
        throw new PolyError('not-installed', 'Lightpanda is not installed. Run: brew install lightpanda-io/browser/lightpanda');
      }
      spec = { serverName: 'lightpanda', mcpConfig: { command: bin, args: ['mcp'] } };
    }
    const targets: ('claude' | 'codex' | 'antigravity')[] =
      target === 'all'
        ? (['claude', 'codex', 'antigravity'] as const).filter(agent => Boolean(programs[agent]))
        : [target as 'claude' | 'codex' | 'antigravity'];
    if (!targets.length) throw new PolyError('not-installed', 'No supported CLI harness is installed.');
    const errors: string[] = [];
    for (const harness of targets) {
      try {
        await applyPresetToHarness(harness, spec, input.enabled, safeCwd, programs, withCodex);
      } catch (error) {
        if (target !== 'all') throw error;
        errors.push(`${harness}: ${(error as Error).message}`);
      }
    }
    if (errors.length) throw new PolyError('unavailable', errors.join(' · '));
    return listCua(safeCwd, programs, withCodex);
  }

  if (input.action === 'upgrade-poly-cua') {
    if (!CUA_HELPER_APP) {
      throw new PolyError('unavailable', 'Native PolyCUA is available only in Poly’s Mac app.');
    }
    const requested = input.agent;
    if (requested !== undefined && requested !== 'all' && !['claude', 'codex', 'antigravity'].includes(requested)) {
      throw new PolyError('invalid', 'Choose Claude Code, Codex, Antigravity, or All.');
    }
    const single = requested && requested !== 'all' ? (requested as 'claude' | 'codex' | 'antigravity') : null;
    // Every entry of computer use's or Message other chats' server that still runs Node, rewritten to PolyCUA's binary by
    // the CLI's own means, each in the place it was found: Claude Code's in its own scope.
    const specs: Record<OwnServer, Pick<McpPresetSpec, 'serverName' | 'mcpConfig'>> = { 'poly-cua': MCP_PRESETS['poly-cua'], 'poly-chats': POLY_CHATS };
    const upgrades = async (harness: 'claude' | 'codex' | 'antigravity'): Promise<(() => Promise<void>)[]> => {
      if (harness === 'claude') {
        const claude = programs.claude;
        if (!claude) return [];
        const servers = readClaudeMcpServers(safeCwd).servers;
        return OWN_SERVERS.flatMap(name => [...new Set(servers.filter(server => onThroughNode(name, server)).map(server => server.scope || 'user'))]
          .map(scope => () => (scope === 'user'
            ? applyPresetToHarness('claude', specs[name], true, safeCwd, programs, withCodex)
            : claudeMcp(claude, safeCwd, { kind: 'mcp', agent: 'claude', action: 'save', name, scope, value: specs[name].mcpConfig }).then(() => undefined))));
      }
      if (harness === 'codex') {
        if (!programs.codex) return [];
        const codexState = await readCodexState(programs.codex, safeCwd, withCodex);
        const servers = codexState.config ? object(codexState.config.config.mcp_servers) : null;
        return OWN_SERVERS.filter(name => codexOnThroughNode(name, servers))
          .map(name => () => applyPresetToHarness('codex', specs[name], true, safeCwd, programs, withCodex));
      }
      if (!programs.antigravity) return [];
      const servers = readAntigravityMcpServers().servers;
      return OWN_SERVERS.filter(name => servers.some(server => onThroughNode(name, server)))
        .map(name => () => applyPresetToHarness('antigravity', specs[name], true, safeCwd, programs, withCodex));
    };
    if (single) {
      for (const upgrade of await upgrades(single)) await upgrade();
      return listCua(safeCwd, programs, withCodex);
    }
    const errors: string[] = [];
    for (const harness of ['claude', 'codex', 'antigravity'] as const) {
      for (const upgrade of await upgrades(harness)) {
        try {
          await upgrade();
        } catch (error) {
          errors.push(`${harness}: ${(error as Error).message}`);
        }
      }
    }
    if (errors.length) throw new PolyError('unavailable', errors.join(' · '));
    return listCua(safeCwd, programs, withCodex);
  }

  if (input.action === 'codex-policy') {
    const key = input.key ?? input.name;
    if (key !== 'browser_use' && key !== 'computer_use') {
      throw new PolyError('invalid', 'Choose browser_use or computer_use.');
    }
    if (typeof input.enabled !== 'boolean') throw new PolyError('invalid', 'Choose Enabled or Disabled.');
    await runWithCodex(programs.codex, safeCwd, withCodex, async client => {
      const config = await readConfig(client, safeCwd);
      await writeConfig(client, config, [{ keyPath: `features.${key}`, value: input.enabled, mergeStrategy: 'replace' }]);
    });
    return listCua(safeCwd, programs, withCodex);
  }

  throw new PolyError('invalid', 'Choose list, enabled, toggle-preset, upgrade-poly-cua, codex-policy, or open-permissions.');
}
