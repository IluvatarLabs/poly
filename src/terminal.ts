// The chats' terminals: the user's login shell in a pseudo-terminal from node-pty, in the chat's
// folder, with the environment the engine was given (the login shell's, in the app) and the terminal
// variables Poly sets. Each shell's last 256 KB of output is kept here, so a page that draws a tab
// anew shows it as it was; output goes out in small batches; and a closed tab's shell ends with every
// process it started. The shells are the user's own, so no agent setting applies to them, and a chat
// keeps as many terminals as the user opens.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type * as Pty from 'node-pty';
import { PolyError, type EngineEvent, type TerminalInfo, type TerminalProgramStatus, type TerminalWait, type Terminals } from './contract.ts';
import { readJson, writeJson } from './log.ts';
import { childProcesses, defaultLoginShell, killProcessGroup, loginShellArgs, openInTerminalApp, registeredShells } from './platform/index.ts';

export type { TerminalProgramStatus, TerminalWait };

export type TerminalEvent = Extract<EngineEvent, { type: 'terminal' | 'terminals' | 'terminal-wait' | 'terminal-reset' }>;

// Terminal tabs kept across a restart of Poly: each open shell's tab is saved by its id, chat, name, folder, last
// observed working directory and shell in `<data folder>/terminals.json`. After a restart, a chat's tabs are opened
// again with new shells in their last observed folder (falling back to the start folder if gone), under the same ids
// and names, so that the page's kept panes put each where it was (`public/core.js`, `panes`), when the chat's terminals
// are first asked for (`restore`), not at startup, so that Poly starts no shell before it is wanted. No process
// outlives Quit: what is kept is the tab, not the shell. A setup script's tab is not kept, so its script is not run
// again by itself.
declare module './contract.ts' {
  interface Terminals {
    /** Reopens the chat's tabs kept from before a restart (new shells with the same ids, names and last folders), then returns
     *  the chat's terminals as `list` gives them. Asked where the page lists a chat's terminals. */
    restore(chatId: string): TerminalInfo[];
    /** How many of the chat's tabs kept from before a restart wait for `restore`, so that a chat used only
     *  for terminals stays listed while its tabs have not been opened again (`ChatSummary.terminals`). */
    keptCount(chatId: string): number;
  }
}
interface KeptTab { id: string; chat: string; title: string; cwd: string; lastCwd?: string; shell: string | null }

const require = createRequire(import.meta.url);
// Output kept for each shell, how often output goes out, flood backlog cap, and how long a shell and its child processes are given to end.
const SCROLLBACK = 256 * 1024;
const FLUSH_MS = 8;
const FLOOD_CAP = 4 * 1024 * 1024;
const RESET_COOLDOWN_MS = 100;
const CWD_REFRESH_MS = 5_000;
const PS_APP_REFRESH_MS = 2_000;
const FOREGROUND_CHECK_MS = 500;
const FOREGROUND_SETTLE_MS = 300;
const STOP_GRACE_MS = 1500;
// Output is kept in pieces of about this size, so keeping the last 256 KB never copies all of it for each write.
const PIECE = 4096;

// ---- OSC 7501 (program status), OSC 133 (prompt marks), and OSC 7 (working directory) parser -------------------------
const OSC_STATES = new Set(['idle', 'working', 'done', 'blocked', 'error', 'clear']);
const OSC_KINDS = new Set(['permission', 'question', 'auth']);
const OSC_ID = /^[A-Za-z0-9_.+-]{1,32}(?:\/[A-Za-z0-9_.+-]{1,32}){0,7}$/;
const OSC_APP = /^[A-Za-z0-9_.+-]{1,32}$/;
const OSC_HIDDEN = /[\p{Cc}\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu;
const OSC7501_REPLY = '\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\';
const VT_QUERY_REPLY = /^\x1b(?:\[[?>=]?[0-9;]*[cRn]|\](?:1[012]|4|7501);)/;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

interface OscRecord {
  state: 'idle' | 'working' | 'done' | 'blocked' | 'error';
  kind?: 'permission' | 'question' | 'auth';
  app?: string;
  title?: string;
  msg?: string;
}

type OscParseState = 'ground' | 'esc' | 'code' | 'body' | 'body-esc' | 'skip' | 'skip-esc';
interface OscParser {
  state: OscParseState;
  code: string;
  body: string;
  bodyBytes: number;
}

function createOscParser(): OscParser {
  return { state: 'ground', code: '', body: '', bodyBytes: 0 };
}

function decodeBase64Text(value: string, maxEncoded: number, maxDecoded: number): string | null {
  if (value.length > maxEncoded || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return null;
  const body = value.replace(/=+$/, '');
  if (body.length % 4 === 1) return null;
  try {
    const raw = Buffer.from(body + '='.repeat((4 - (body.length % 4)) % 4), 'base64');
    if (raw.length > maxDecoded) return null;
    const text = UTF8_DECODER.decode(raw);
    return /[\u0000-\u001F\u007F-\u009F]/.test(text) ? null : text;
  } catch {
    return null;
  }
}

/** Feeds one PTY output chunk through the stateful OSC 7501 / 133 / 7 parser, handling arbitrary chunk splits. */
export function feedOsc(parser: OscParser, data: string, onOsc: (code: string, body: string) => void): void {
  const len = data.length;
  let i = 0;
  while (i < len) {
    if (parser.state === 'ground') {
      const esc = data.indexOf('\x1b', i);
      if (esc < 0) return;
      i = esc + 1;
      parser.state = 'esc';
      continue;
    }
    const ch = data[i++];
    switch (parser.state) {
      case 'esc':
        if (ch === ']') {
          parser.state = 'code';
          parser.code = '';
          parser.body = '';
          parser.bodyBytes = 0;
        } else if (ch !== '\x1b') {
          parser.state = 'ground';
        }
        break;
      case 'code':
        if (ch >= '0' && ch <= '9') {
          if (parser.code.length < 8) parser.code += ch;
          else parser.state = 'skip';
        } else if (ch === ';') {
          if (parser.code === '7501' || parser.code === '133' || parser.code === '7') {
            parser.state = 'body';
            parser.body = '';
            parser.bodyBytes = 0;
          } else {
            parser.state = 'skip';
          }
        } else if (ch === '\x07' || ch === '\x18' || ch === '\x1a') {
          parser.state = 'ground';
        } else if (ch === '\x1b') {
          parser.state = 'skip-esc';
        } else {
          parser.state = 'skip';
        }
        break;
      case 'body': {
        if (ch === '\x07') {
          const code = parser.code;
          const body = parser.body;
          parser.state = 'ground';
          parser.code = '';
          parser.body = '';
          parser.bodyBytes = 0;
          onOsc(code, body);
          break;
        }
        if (ch === '\x1b') {
          parser.state = 'body-esc';
          break;
        }
        if (ch === '\x18' || ch === '\x1a') {
          parser.state = 'ground';
          parser.code = '';
          parser.body = '';
          parser.bodyBytes = 0;
          break;
        }
        // Scan ahead to the next control byte to avoid per-character string concatenation on long bodies.
        let end = i;
        while (end < len) {
          const c = data.charCodeAt(end);
          if (c === 0x07 || c === 0x1b || c === 0x18 || c === 0x1a) break;
          end++;
        }
        const slice = data.slice(i - 1, end);
        i = end;
        parser.bodyBytes += Buffer.byteLength(slice);
        if (parser.bodyBytes > 4096) {
          parser.body = '';
          parser.bodyBytes = 0;
          parser.state = 'skip';
        } else {
          parser.body += slice;
        }
        break;
      }
      case 'body-esc':
        if (ch === '\\') {
          const code = parser.code;
          const body = parser.body;
          parser.state = 'ground';
          parser.code = '';
          parser.body = '';
          parser.bodyBytes = 0;
          onOsc(code, body);
        } else if (ch === ']') {
          parser.state = 'code';
          parser.code = '';
          parser.body = '';
          parser.bodyBytes = 0;
        } else if (ch === '\x1b') {
          parser.state = 'esc';
          parser.code = '';
          parser.body = '';
          parser.bodyBytes = 0;
        } else {
          parser.state = 'ground';
          parser.code = '';
          parser.body = '';
          parser.bodyBytes = 0;
        }
        break;
      case 'skip':
        if (ch === '\x07' || ch === '\x18' || ch === '\x1a') {
          parser.state = 'ground';
        } else if (ch === '\x1b') {
          parser.state = 'skip-esc';
        } else {
          while (i < len) {
            const c = data.charCodeAt(i);
            if (c === 0x07 || c === 0x1b || c === 0x18 || c === 0x1a) break;
            i++;
          }
        }
        break;
      case 'skip-esc':
        if (ch === '\\') {
          parser.state = 'ground';
        } else if (ch === ']') {
          parser.state = 'code';
          parser.code = '';
          parser.body = '';
          parser.bodyBytes = 0;
        } else if (ch === '\x1b') {
          parser.state = 'esc';
        } else {
          parser.state = 'ground';
        }
        break;
    }
  }
}

/** Applies one OSC 7501 payload to `records`. Returns `'query'` on `?`, `true` if `records` changed, else `false`. */
export function applyOsc7501(records: Map<string, OscRecord>, raw: string): 'query' | boolean {
  const body = String(raw);
  if (body.trim() === '?') return 'query';
  if (Buffer.byteLength(body) + 9 > 4096) return false;
  const pairs = new Map<string, string>();
  for (const part of body.split(':')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    const key = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (Buffer.byteLength(key) > 16) return false;
    if (!/^[a-z]+$/.test(key) || !/^[A-Za-z0-9_.,+/=-]*$/.test(value)) continue;
    pairs.set(key, value);
  }
  const state = pairs.get('state');
  if (!state || !OSC_STATES.has(state)) return false;
  const id = pairs.has('id') ? pairs.get('id')! : '';
  if (pairs.has('id') && (Buffer.byteLength(id) > 128 || !OSC_ID.test(id))) return false;
  if (state === 'clear') {
    if (!id) {
      if (!records.size) return false;
      records.clear();
      return true;
    }
    let removed = false;
    for (const key of [...records.keys()]) {
      if (key === id || key.startsWith(`${id}/`)) {
        records.delete(key);
        removed = true;
      }
    }
    return removed;
  }
  const record: OscRecord = { state: state as OscRecord['state'] };
  for (const [key, encoded, decoded] of [['title', 256, 192], ['msg', 2732, 2048]] as const) {
    if (!pairs.has(key)) continue;
    const text = decodeBase64Text(pairs.get(key)!, encoded, decoded);
    if (text === null) return false;
    record[key] = text;
  }
  const app = pairs.get('app');
  if (app && OSC_APP.test(app)) record.app = app;
  const kind = pairs.get('kind');
  if (state === 'blocked' && kind && OSC_KINDS.has(kind)) record.kind = kind as OscRecord['kind'];
  records.delete(id);
  records.set(id, record);
  if (records.size > 64) {
    const oldest = records.keys().next().value;
    if (oldest !== undefined) records.delete(oldest);
  }
  return true;
}

// Foreground CLI executable / wrapper aliases mapped to Poly's canonical agent mark IDs.
const AGENT_ALIASES: Record<string, string> = {
  claude: 'claude', 'claude-code': 'claude',
  codex: 'codex',
  agy: 'antigravity', antigravity: 'antigravity',
  opencode: 'opencode',
  kilo: 'kilo', kilocode: 'kilo',
  pi: 'pi-acp', 'pi-acp': 'pi-acp',
  kiro: 'kiro', 'kiro-cli': 'kiro',
  cursor: 'cursor', 'cursor-agent': 'cursor',
  copilot: 'github-copilot-cli', 'github-copilot-cli': 'github-copilot-cli',
  hermes: 'hermes',
  devin: 'devin',
  grok: 'grok', 'grok-build': 'grok',
  autohand: 'autohand',
  junie: 'junie',
  sigit: 'sigit',
  dsh: 'dsh',
  kimi: 'kimi-code', 'kimi-code': 'kimi-code', kimicodecli: 'kimi-code',
  qwen: 'qwen-code', 'qwen-code': 'qwen-code',
  mcode: 'minimax-code', 'minimax-code': 'minimax-code',
  qodercli: 'qoder', qoder: 'qoder',
  qoderclicn: 'qoder-cn', qodercn: 'qoder-cn', 'qoder-cn': 'qoder-cn',
  codebuddy: 'codebuddy-code', 'codebuddy-code': 'codebuddy-code',
  mimo: 'mimo-code', 'mimo-code': 'mimo-code',
  vibe: 'mistral-vibe', 'vibe-acp': 'mistral-vibe', 'mistral-vibe': 'mistral-vibe',
  goose: 'goose',
  droid: 'factory-droid', 'factory-droid': 'factory-droid',
  auggie: 'auggie',
  cline: 'cline',
  muse: 'muse-code', 'muse-code': 'muse-code',
  'command-code': 'command-code', commandcode: 'command-code', cmdc: 'command-code',
  poolside: 'poolside',
  omp: 'omp', 'oh-my-pi': 'omp',
  'gitlab-duo': 'gitlab-duo',
  cortex: 'cortex-code', 'cortex-code': 'cortex-code',
  freehand: 'freehand',
  'noca-agent': 'noca-agent',
  gemini: 'gemini',
  amp: 'amp',
};

const INTERPRETERS = new Set(['node', 'bun', 'deno', 'python', 'python3', 'ruby', 'npx', 'tsx', 'uv', 'env']);

function resolveAgentAlias(name: string | null | undefined): string | null {
  if (!name) return null;
  const clean = name.trim().toLowerCase().replace(/^-/, '').replace(/\.(?:exe|cmd|bat|mjs|cjs|js|ts|py)$/, '');
  return Object.hasOwn(AGENT_ALIASES, clean) ? AGENT_ALIASES[clean] : null;
}

function resolveAgentFromArgs(argsLine: string): string | null {
  const tokens = argsLine.trim().split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    if (token.startsWith('-')) continue;
    const base = path.basename(token);
    const direct = resolveAgentAlias(base);
    if (direct) return direct;
    // Generic script entry points like `.../claude-code/cli.js` or `.../codex/bin/main.js`.
    if (/^(?:cli|index|main|bin)\.(?:[cm]?js|ts|py)$/i.test(base)) {
      const parent = path.basename(path.dirname(token));
      const fromParent = resolveAgentAlias(parent);
      if (fromParent) return fromParent;
      const grand = path.basename(path.dirname(path.dirname(token)));
      const fromGrand = resolveAgentAlias(grand);
      if (fromGrand) return fromGrand;
    }
  }
  return null;
}

function parseOsc7Cwd(body: string): string | null {
  if (!body.startsWith('file://')) return null;
  let parsed: URL;
  try { parsed = new URL(body); } catch { return null; }
  if (parsed.protocol !== 'file:') return null;
  const host = parsed.hostname.toLowerCase();
  const local = os.hostname().toLowerCase();
  if (host && host !== 'localhost' && host !== local && host !== local.split('.')[0]) return null;
  let folder: string;
  try { folder = decodeURIComponent(parsed.pathname); } catch { return null; }
  if (!folder || !path.isAbsolute(folder)) return null;
  try {
    const real = fs.realpathSync(folder);
    return fs.statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/** Reads current working directories for live process PIDs using the same OS mechanism as `src/platform/index.ts`. */
async function readProcessCwds(pids: number[], timeoutMs = 1500): Promise<Map<number, string>> {
  const cwds = new Map<number, string>();
  const valid = [...new Set(pids.filter(pid => Number.isInteger(pid) && pid > 0))];
  if (!valid.length) return cwds;

  if (process.platform === 'darwin') {
    await new Promise<void>(resolve => {
      execFile('/usr/sbin/lsof', ['-O', '-b', '-w', '-a', '-p', valid.join(','), '-d', 'cwd', '-Fn'], {
        timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8',
      }, (_error, stdout) => {
        let current = 0;
        for (const line of String(stdout ?? '').split('\n')) {
          if (line[0] === 'p') current = Number(line.slice(1));
          else if (line[0] === 'n' && current) cwds.set(current, line.slice(1));
        }
        resolve();
      });
    });
    return cwds;
  }

  if (process.platform === 'linux') {
    await Promise.all(valid.map(async pid => {
      try {
        const folder = await fs.promises.readlink(`/proc/${pid}/cwd`);
        if (folder && path.isAbsolute(folder)) cwds.set(pid, folder);
      } catch { /* process exited or unreadable */ }
    }));
  }

  return cwds;
}

/** Detects a known AI agent running under an interpreter descendant of `rootPid` via `/bin/ps`. */
async function detectDescendantAgent(rootPid: number): Promise<string | null> {
  if (process.platform === 'win32' || !Number.isInteger(rootPid) || rootPid <= 0) return null;
  const psBin = fs.existsSync('/bin/ps') ? '/bin/ps' : 'ps';
  return new Promise(resolve => {
    execFile(psBin, ['-axo', 'pid=,ppid=,args='], { timeout: 1500, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (error, stdout) => {
      if (error) return resolve(null);
      const children = new Map<number, number[]>();
      const argsByPid = new Map<number, string>();
      for (const line of String(stdout ?? '').split('\n')) {
        const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
        if (!match) continue;
        const pid = Number(match[1]);
        const ppid = Number(match[2]);
        if (!pid || !ppid) continue;
        argsByPid.set(pid, match[3]);
        children.set(ppid, [...(children.get(ppid) ?? []), pid]);
      }
      const visited = new Set<number>([rootPid]);
      const queue = [...(children.get(rootPid) ?? [])];
      const ordered: number[] = [];
      for (let i = 0; i < queue.length; i++) {
        const pid = queue[i];
        if (visited.has(pid)) continue;
        visited.add(pid);
        ordered.push(pid);
        queue.push(...(children.get(pid) ?? []));
      }
      // Check deepest descendants first (the actual foreground agent under a shell/wrapper).
      for (let i = ordered.length - 1; i >= 0; i--) {
        const found = resolveAgentFromArgs(argsByPid.get(ordered[i]) ?? '');
        if (found) return resolve(found);
      }
      resolve(null);
    });
  });
}

/** Output written at one size, as VS Code's `TerminalRecorder` keeps each entry's `cols`, `rows` and `data`. */
interface Piece { cols: number; rows: number; data: string }
interface Shell {
  id: string; chat: string; title: string; cwd: string; lastCwd: string; cols: number; rows: number;
  /**
   * The shell's program and its arguments, and its pseudo-terminal: null until it starts. `env`: extra variables this tab
   * adds to the environment, kept for its Restart (used by setup scripts; empty for any other tab).
   */
  program: string; args: string[]; env: Record<string, string>; pty: Pty.IPty | null;
  exited: number | null;
  /** Its output: the last SCROLLBACK characters and up to a piece more, and how many characters it has written. */
  pieces: Piece[]; kept: number; written: number;
  /** Output not sent yet, its start offset, byte length, and flood-reset state. */
  pendingChunks: string[]; pendingBytes: number; from: number; timer: NodeJS.Timeout | null;
  resetPending: boolean; lastResetAt: number;
  /** Stateful OSC 7501/133/7 parser and active 7501 records for this shell. */
  osc: OscParser; records: Map<string, OscRecord>;
  /** On-demand cwd & interpreter foreground-agent detection throttle state. */
  cwdCheckedAt: number; cwdChecking: boolean;
  psApp: string | null; psCmd: string | null; psCheckedAt: number; psChecking: boolean;
  lastForegroundApp: string | null; fgCheckedAt: number; fgTimer: NodeJS.Timeout | null;
  /** Settles when the shell has exited. */
  done: Promise<void>; settle: () => void;
  /** Its tab is open; a closed one sends nothing more. */
  open: boolean;
  /** The shell the user chose for it, else null (the login shell); a setup script's tab is not kept (`keep`). */
  chosen: string | null; script: boolean;
}

let loaded: typeof Pty | null = null;
// node-pty loads when a first terminal opens. On POSIX, npm installs its helper without the execute bit, and no shell
// starts without it, so it is set here. Windows ConPTY uses its native DLL/agent directly without `spawn-helper`.
export function ptys(): typeof Pty {
  if (!loaded) {
    if (process.platform !== 'win32') {
      const helper = path.join(path.dirname(require.resolve('node-pty/package.json')), 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper');
      try {
        fs.accessSync(helper, fs.constants.X_OK);
      } catch {
        try { fs.chmodSync(helper, 0o755); } catch { /* A missing helper fails at the start, in node-pty's own words. */ }
      }
    }
    loaded = require('node-pty') as typeof Pty;
  }
  return loaded;
}

// The user's login shell, from the environment the engine was given.
function loginShell(): string {
  return defaultLoginShell();
}

// The system's registered shells, never an arbitrary executable from a page request.
export function terminalShells(): string[] {
  return registeredShells();
}

export async function openEditorCommand(script: string, app: string): Promise<void> {
  try {
    await openInTerminalApp(script, app);
  } catch (error) {
    const message = (error as Error).message || String(error);
    if (/Choose an installed|not found on PATH|not supported/i.test(message)) {
      throw new PolyError('unavailable', message);
    }
    throw error;
  }
}

// Every process a shell started, found before the shell ends, since its children are then adopted by launchd/init.
const descendants = (root: number): Promise<number[]> => childProcesses(root);
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

class ShellTerminals implements Terminals {
  private shells = new Map<string, Shell>();
  private listeners = new Set<(event: TerminalEvent) => void>();
  // Last emitted `terminal-wait` key per chat so `terminal-wait` fires only on transitions.
  private lastWait = new Map<string, string>();
  // Shells whose tab is closed and that are still being ended, with their chat; `endAll` and `endFor` wait for them too.
  private ending = new Map<Promise<void>, string>();
  private closing = false;

  /** The user closed a chat's last tab; not called when the engine ends a chat's shells itself. */
  private readonly lastClosed: (chatId: string) => void;
  /** Asked before a shell opens for a chat; throws to refuse it (for example, while the chat's worktree is being removed). */
  private readonly check: (chatId: string) => void;
  /**
   * Called on each change of a shell's `exited` (`TerminalInfo`), whether or not its tab is still open: its exit code at
   * its end, or null when a Restart runs it again. A setup script's end moves its turn, and the engine keeps both in the chat's log.
   */
  private readonly onExit: (id: string, chatId: string, code: number | null) => void;

  /** Where the tabs are kept, and those kept from the last run not opened again yet, by chat. */
  private readonly file: string | null;
  private readonly waiting = new Map<string, KeptTab[]>();

  constructor(lastClosed: (chatId: string) => void, check: (chatId: string) => void, onExit: (id: string, chatId: string, code: number | null) => void, dataDir: string | null = null) {
    this.lastClosed = lastClosed;
    this.check = check;
    this.onExit = onExit;
    this.file = dataDir ? path.join(dataDir, 'terminals.json') : null;
    const kept = this.file ? readJson(this.file) as { tabs?: unknown } | null : null;
    for (const tab of Array.isArray(kept?.tabs) ? kept.tabs as KeptTab[] : []) {
      if (!tab || typeof tab.id !== 'string' || typeof tab.chat !== 'string' || typeof tab.cwd !== 'string' || typeof tab.title !== 'string') continue;
      this.waiting.set(tab.chat, [...(this.waiting.get(tab.chat) ?? []), tab]);
    }
  }

  /** The open tabs and those still waiting to be opened again, written whole; skipped while Poly stops, so that the tabs
   *  its stop ends are the ones the next start opens. */
  private keep(): void {
    if (!this.file || this.closing) return;
    const open = [...this.shells.values()].filter(shell => !shell.script && shell.chat).map((shell): KeptTab => ({
      id: shell.id,
      chat: shell.chat,
      title: shell.title,
      cwd: shell.cwd,
      ...(shell.lastCwd && shell.lastCwd !== shell.cwd ? { lastCwd: shell.lastCwd } : {}),
      shell: shell.chosen,
    }));
    try { writeJson(this.file, { tabs: [...open, ...[...this.waiting.values()].flat()] }); }
    catch (error) { console.error('Poly could not keep the terminal tabs:', error); }
  }

  keptCount(chatId: string): number {
    return this.waiting.get(chatId)?.length ?? 0;
  }

  waitingFor(chatId: string): TerminalWait | null {
    const live = [...this.shells.values()].filter(shell => shell.chat === chatId && shell.exited === null);
    for (const target of ['blocked', 'error'] as const) {
      for (const shell of live) {
        for (const [key, record] of shell.records) {
          if (record.state !== target) continue;
          const oscApp = this.recordApp(shell, key) || this.recordApp(shell, '');
          const app = (oscApp ? (resolveAgentAlias(oscApp) ?? oscApp) : null) ?? this.foregroundApp(shell);
          const rawDetail = record.msg || record.title || '';
          const detail = rawDetail ? rawDetail.replace(OSC_HIDDEN, '').trim() || null : null;
          return {
            id: shell.id,
            kind: target === 'error' ? 'error' : (record.kind ?? 'blocked'),
            app,
            detail,
          };
        }
      }
    }
    return null;
  }

  restore(chatId: string): TerminalInfo[] {
    const tabs = this.waiting.get(chatId);
    if (tabs && !this.closing) {
      this.waiting.delete(chatId);
      for (const tab of tabs) {
        try {
          this.check(chatId);
          if (this.shells.has(tab.id)) continue;
          const startFolder = this.existingDir(tab.cwd);
          if (!startFolder) continue;
          const lastFolder = this.existingDir(tab.lastCwd);
          const folder = lastFolder ?? startFolder;
          const program = tab.shell && terminalShells().includes(tab.shell) ? tab.shell : loginShell();
          const shell = this.makeShell({
            id: tab.id,
            chat: chatId,
            title: tab.title,
            cwd: startFolder,
            lastCwd: folder,
            ...this.size(undefined, undefined),
            program,
            args: loginShellArgs(program),
            env: {},
            chosen: tab.shell && program === tab.shell ? tab.shell : null,
            script: false,
          });
          this.start(shell);
          this.shells.set(shell.id, shell);
        } catch (error) {
          // A folder gone, a chat whose worktree is being removed, a shell that cannot start: that tab is not opened again.
          console.error(`Poly did not open a terminal of chat ${chatId} again:`, (error as Error).message);
        }
      }
      this.keep();
      this.changed(chatId);
    }
    return this.list(chatId);
  }

  list(chatId: string): TerminalInfo[] {
    const list = [...this.shells.values()].filter(shell => shell.chat === chatId);
    this.scheduleCwdRefresh(list);
    return list.map(shell => this.view(shell));
  }

  info(id: string): TerminalInfo {
    const shell = this.get(id);
    this.scheduleCwdRefresh([shell]);
    return this.view(shell);
  }

  open(chatId: string, { cwd, cols, rows, command, script, env, title, shell: chosen }: { cwd: string; cols: number; rows: number; command?: string; script?: string; env?: Record<string, string>; title?: string; shell?: string }): TerminalInfo {
    if (this.closing) throw new PolyError('unavailable', 'Poly is stopping.');
    if (typeof chatId !== 'string' || !chatId) throw new PolyError('invalid', 'Name the chat the terminal is for.');
    if (command !== undefined && typeof command !== 'string') throw new PolyError('invalid', 'A command is text.');
    if (script !== undefined && (typeof script !== 'string' || !script.trim())) throw new PolyError('invalid', 'A script is text.');
    if (chosen !== undefined && (typeof chosen !== 'string' || (chosen !== '' && !terminalShells().includes(chosen)))) throw new PolyError('invalid', 'Choose an installed shell on this machine.');
    this.check(chatId);
    let folder: string;
    try { folder = fs.realpathSync(cwd); } catch { throw new PolyError('unavailable', `There is no folder at ${cwd}.`); }
    if (!fs.statSync(folder).isDirectory()) throw new PolyError('unavailable', `${cwd} is not a folder.`);
    // A setup script runs via Bash with `set -xeo pipefail`, matching the Codex app and Orca's Setup runner.
    const program = script === undefined ? chosen || loginShell() : 'bash';
    const shell = this.makeShell({
      id: randomUUID(),
      chat: chatId,
      title: title?.trim() || this.title(chatId),
      cwd: folder,
      lastCwd: folder,
      ...this.size(cols, rows),
      program,
      args: script === undefined ? loginShellArgs(program) : ['-c', `set -xeo pipefail\n${script}`],
      env: { ...env },
      chosen: script === undefined && chosen ? chosen : null,
      script: script !== undefined,
    });
    // A shell that cannot start throws, and no tab is kept for it.
    this.start(shell);
    this.shells.set(shell.id, shell);
    this.keep();
    // A project's action is typed into the shell as the user would type it, so the shell stays when it ends.
    if (command) shell.pty?.write(`${command}\r`);
    this.changed(chatId);
    return this.view(shell);
  }

  openHost({ cols, rows, command, title, shell: chosen }: { cols: number; rows: number; command?: string; title?: string; shell?: string }): TerminalInfo {
    if (this.closing) throw new PolyError('unavailable', 'Poly is stopping.');
    if (command !== undefined && typeof command !== 'string') throw new PolyError('invalid', 'A command is text.');
    if (chosen !== undefined && (typeof chosen !== 'string' || (chosen !== '' && !terminalShells().includes(chosen)))) throw new PolyError('invalid', 'Choose an installed shell on this machine.');
    let folder: string;
    const home = os.homedir();
    try { folder = fs.realpathSync(home); } catch { folder = home; }
    const program = chosen || loginShell();
    const shell = this.makeShell({
      id: randomUUID(),
      chat: '',
      title: title?.trim() || 'Sign in',
      cwd: folder,
      lastCwd: folder,
      ...this.size(cols, rows),
      program,
      args: loginShellArgs(program),
      env: {},
      chosen: chosen ? chosen : null,
      script: false,
    });
    this.start(shell);
    this.shells.set(shell.id, shell);
    if (command) shell.pty?.write(`${command}\r`);
    this.changed('');
    return this.view(shell);
  }

  write(id: string, data: string): void {
    const shell = this.get(id);
    if (typeof data !== 'string') throw new PolyError('invalid', 'Send what to type, as text.');
    if (!shell.pty || shell.exited !== null) throw new PolyError('idle', 'This shell has ended. Restart it to type again.');
    // User input clears finished/error OSC 7501 records (ignoring automated VT query responses).
    if (data && !VT_QUERY_REPLY.test(data)) {
      let dropped = false;
      for (const [key, record] of shell.records) {
        if (record.state === 'done' || record.state === 'error') {
          shell.records.delete(key);
          dropped = true;
        }
      }
      if (dropped) this.syncWait(shell.chat);
    }
    shell.pty.write(data);
    if (data && !VT_QUERY_REPLY.test(data)) this.scheduleForegroundCheck(shell);
  }

  resize(id: string, cols: number, rows: number): void {
    const shell = this.get(id);
    if (!Number.isInteger(cols) || !Number.isInteger(rows)) throw new PolyError('invalid', 'Give the terminal’s size in columns and rows.');
    Object.assign(shell, this.size(cols, rows));
    if (shell.pty && shell.exited === null) {
      try { shell.pty.resize(shell.cols, shell.rows); } catch { /* The shell is ending. */ }
    }
  }

  // The user's close of a tab. Its chat is told when it was the chat's last and the page asked that the chat go with it
  // (`removeChat`).
  close(id: string, removeChat = false): void {
    const chat = this.get(id).chat;
    this.end(id);
    if (removeChat && chat && !this.closing && ![...this.shells.values()].some(shell => shell.chat === chat)) this.lastClosed(chat);
  }

  // Stopping a turn held by its setup script ends the script as closing its tab would, while keeping the tab, its output
  // and its exit status with Restart.
  kill(id: string): void {
    const shell = this.get(id);
    this.stop(shell).catch(error => console.error(`A shell of chat ${shell.chat} did not end:`, error));
  }

  private end(id: string): Promise<void> {
    const shell = this.get(id);
    this.shells.delete(id);
    shell.open = false;
    this.keep();
    this.changed(shell.chat);
    this.syncWait(shell.chat);
    const ending: Promise<void> = this.stop(shell)
      .catch(error => console.error(`A shell of chat ${shell.chat} did not end:`, error))
      .finally(() => this.ending.delete(ending));
    this.ending.set(ending, shell.chat);
    return ending;
  }

  restart(id: string): TerminalInfo {
    const shell = this.get(id);
    if (this.closing) throw new PolyError('unavailable', 'Poly is stopping.');
    if (shell.pty && shell.exited === null) throw new PolyError('running', 'This shell is still running.');
    shell.records.clear();
    shell.osc = createOscParser();
    shell.resetPending = false;
    shell.pendingChunks = [];
    shell.pendingBytes = 0;
    shell.psApp = null;
    shell.psCmd = null;
    shell.lastForegroundApp = null;
    shell.fgCheckedAt = 0;
    if (shell.fgTimer) { clearTimeout(shell.fgTimer); shell.fgTimer = null; }
    // The new shell writes below the old one's output, which is kept; a setup script's tab runs its script again.
    this.start(shell);
    this.changed(shell.chat);
    this.syncWait(shell.chat);
    this.ran(shell, null);
    return this.view(shell);
  }

  rename(id: string, title: string): TerminalInfo {
    const shell = this.get(id);
    if (typeof title !== 'string' || !title.trim()) throw new PolyError('invalid', 'Name the terminal.');
    shell.title = title.trim();
    this.keep();
    this.changed(shell.chat);
    return this.view(shell);
  }

  // The last SCROLLBACK characters, as before, and the size each run of them was written at, a run being all that came
  // between two resizes (VS Code's `TerminalRecorder.generateReplayEvent`: one event of `cols`, `rows` and `data` each).
  snapshot(id: string): { data: string; seq: number; sizes: { cols: number; rows: number; length: number }[]; programStatus: TerminalProgramStatus | null } {
    const shell = this.get(id);
    const texts: string[] = [];
    const sizes: { cols: number; rows: number; length: number }[] = [];
    let skip = Math.max(0, shell.kept - SCROLLBACK);
    for (const piece of shell.pieces) {
      const data = piece.data.slice(skip);
      skip = Math.max(0, skip - piece.data.length);
      if (!data) continue;
      texts.push(data);
      const last = sizes.at(-1);
      if (last && last.cols === piece.cols && last.rows === piece.rows) last.length += data.length;
      else sizes.push({ cols: piece.cols, rows: piece.rows, length: data.length });
    }
    return { data: texts.join(''), seq: shell.written, sizes, programStatus: this.programStatusOf(shell) };
  }

  busy(chatId?: string): number {
    return [...this.shells.values()].filter(shell => (chatId === undefined || shell.chat === chatId) && this.running(shell) !== null).length;
  }

  liveCount(): number {
    return [...this.shells.values()].filter(shell => shell.pty !== null && shell.exited === null).length;
  }

  // Ends each of the chat's shells, and waits for those whose tabs were closed earlier, as `endAll` waits.
  async endFor(chatId: string): Promise<void> {
    // Its tabs kept from before a restart go too: the chat's shells were ended on purpose (deleted, archived, moved).
    if (this.waiting.delete(chatId)) this.keep();
    for (const shell of [...this.shells.values()]) if (shell.chat === chatId) this.end(shell.id);
    await Promise.all([...this.ending].filter(([, chat]) => chat === chatId).map(([ending]) => ending));
  }

  async endAll(): Promise<void> {
    // Capture each live shell's last working directory once before closing so Quit restores tabs in their last folder.
    await this.refreshCwds([...this.shells.values()].filter(shell => !shell.script));
    this.keep();
    this.closing = true;
    for (const shell of [...this.shells.values()]) this.end(shell.id);
    await Promise.all([...this.ending.keys()]);
  }

  on(listener: (event: Extract<EngineEvent, { type: 'terminal' | 'terminals' }>) => void): () => void;
  on(listener: (event: TerminalEvent) => void): () => void;
  on(listener: ((event: Extract<EngineEvent, { type: 'terminal' | 'terminals' }>) => void) | ((event: TerminalEvent) => void)): () => void {
    const wrapped = listener as (event: TerminalEvent) => void;
    this.listeners.add(wrapped);
    return () => { this.listeners.delete(wrapped); };
  }

  private makeShell(init: Pick<Shell, 'id' | 'chat' | 'title' | 'cwd' | 'lastCwd' | 'cols' | 'rows' | 'program' | 'args' | 'env' | 'chosen' | 'script'>): Shell {
    return {
      ...init,
      pty: null,
      exited: null,
      pieces: [],
      kept: 0,
      written: 0,
      pendingChunks: [],
      pendingBytes: 0,
      from: 0,
      timer: null,
      resetPending: false,
      lastResetAt: 0,
      osc: createOscParser(),
      records: new Map(),
      cwdCheckedAt: 0,
      cwdChecking: false,
      psApp: null,
      psCmd: null,
      psCheckedAt: 0,
      psChecking: false,
      lastForegroundApp: null,
      fgCheckedAt: 0,
      fgTimer: null,
      done: Promise.resolve(),
      settle: () => {},
      open: true,
    };
  }

  private existingDir(folder: string | null | undefined): string | null {
    if (!folder || typeof folder !== 'string') return null;
    try {
      const real = fs.realpathSync(folder);
      return fs.statSync(real).isDirectory() ? real : null;
    } catch {
      return null;
    }
  }

  private scheduleCwdRefresh(shells: Shell[]): void {
    if (this.closing) return;
    const now = Date.now();
    const due = shells.filter(shell => !shell.script && shell.pty && shell.exited === null && !shell.cwdChecking && now - shell.cwdCheckedAt >= CWD_REFRESH_MS);
    if (!due.length) return;
    for (const shell of due) { shell.cwdChecking = true; shell.cwdCheckedAt = now; }
    void this.refreshCwds(due)
      .then(changed => { if (changed) this.keep(); })
      .finally(() => { for (const shell of due) shell.cwdChecking = false; });
  }

  private async refreshCwds(shells: Shell[]): Promise<boolean> {
    const live = shells.filter(shell => shell.pty && shell.exited === null);
    if (!live.length) return false;
    const cwds = await readProcessCwds(live.map(shell => shell.pty!.pid));
    let changed = false;
    for (const shell of live) {
      if (!shell.pty || shell.exited !== null) continue;
      const seen = this.existingDir(cwds.get(shell.pty.pid));
      if (seen && seen !== shell.lastCwd) {
        shell.lastCwd = seen;
        changed = true;
      }
    }
    return changed;
  }

  private get(id: string): Shell {
    const shell = this.shells.get(id);
    if (!shell) throw new PolyError('not-found', 'There is no such terminal.');
    return shell;
  }

  private emit(event: TerminalEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private changed(chat: string): void {
    this.emit({ type: 'terminals', chat });
  }

  private syncWait(chat: string): void {
    if (!chat) return;
    const waiting = this.waitingFor(chat);
    const key = waiting ? JSON.stringify([waiting.id, waiting.kind, waiting.app, waiting.detail]) : '';
    if ((this.lastWait.get(chat) ?? '') === key) return;
    if (key) this.lastWait.set(chat, key);
    else this.lastWait.delete(chat);
    this.emit({ type: 'terminal-wait', chat, waiting });
  }

  private recordApp(shell: Shell, id: string): string | null {
    for (let key = id; ; key = key.includes('/') ? key.slice(0, key.lastIndexOf('/')) : '') {
      const app = shell.records.get(key)?.app;
      if (app || !key) return app ?? null;
    }
  }

  private programStatusOf(shell: Shell): TerminalProgramStatus | null {
    const entries = [...shell.records];
    const first = (state: OscRecord['state']) => entries.find(([, record]) => record.state === state);
    const lead = first('blocked') || first('working') || first('done') || first('error') || first('idle');
    if (!lead) return null;
    const [key, record] = lead;
    const oscApp = this.recordApp(shell, key) || this.recordApp(shell, '');
    const app = oscApp ? (resolveAgentAlias(oscApp) ?? oscApp) : null;
    const rawDetail = record.msg || record.title || '';
    const detail = rawDetail ? rawDetail.replace(OSC_HIDDEN, '').trim() || null : null;
    return {
      state: record.state,
      kind: record.state === 'blocked' ? (record.kind ?? null) : null,
      app,
      detail,
    };
  }

  private handleOsc(shell: Shell, code: string, body: string): void {
    if (code === '7501') {
      const outcome = applyOsc7501(shell.records, body);
      if (outcome === 'query') {
        if (shell.pty && shell.exited === null) {
          try { shell.pty.write(OSC7501_REPLY); } catch { /* The shell is ending. */ }
        }
        return;
      }
      if (outcome) this.syncWait(shell.chat);
      return;
    }
    if (code === '133') {
      const kind = body.split(';', 1)[0];
      if (kind === 'A') {
        let dropped = false;
        for (const [key, record] of shell.records) {
          if (record.state === 'working' || record.state === 'blocked' || record.state === 'idle') {
            shell.records.delete(key);
            dropped = true;
          }
        }
        if (dropped) this.syncWait(shell.chat);
      }
      if (kind === 'A' || kind === 'C' || kind === 'D') {
        this.syncForegroundApp(shell);
        if (kind === 'C') this.scheduleForegroundCheck(shell, true);
      }
      return;
    }
    if (code === '7' && !shell.script) {
      const folder = parseOsc7Cwd(body);
      if (folder && folder !== shell.lastCwd) {
        shell.lastCwd = folder;
        this.keep();
      }
    }
  }

  // "Terminal 1", "Terminal 2" and so on, as the Codex app names its tabs: the lowest number no tab of the chat has.
  private title(chatId: string): string {
    const taken = new Set([...this.shells.values()].filter(shell => shell.chat === chatId).map(shell => shell.title));
    let number = 1;
    while (taken.has(`Terminal ${number}`)) number++;
    return `Terminal ${number}`;
  }

  // Terminal dimension bounds and defaults.
  private size(cols: unknown, rows: unknown): { cols: number; rows: number } {
    const value = (input: unknown, fallback: number) => (Number.isInteger(input) ? Math.max(2, Math.min(1000, input as number)) : fallback);
    return { cols: value(cols, 100), rows: value(rows, 30) };
  }

  // A login shell, as a terminal window starts one, or a setup script's Bash (`open`).
  private start(shell: Shell): void {
    const spawnCwd = this.existingDir(shell.lastCwd) ?? this.existingDir(shell.cwd) ?? shell.cwd;
    let pty: Pty.IPty;
    try {
      pty = ptys().spawn(shell.program, shell.args, {
        name: 'xterm-256color', cols: shell.cols, rows: shell.rows, cwd: spawnCwd,
        // Standard terminal variables Poly adds to a terminal's environment, plus any per-tab variables for a setup script.
        env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'Poly', ...shell.env },
      });
    } catch (error) {
      throw new Error(`The shell could not start: ${(error as Error).message}`);
    }
    shell.lastCwd = spawnCwd;
    shell.pty = pty;
    shell.exited = null;
    shell.done = new Promise(resolve => { shell.settle = resolve; });
    pty.onData(data => { if (shell.pty === pty) this.output(shell, data); });
    // A shell ended by a signal reads as a shell reports it: 128 and the signal's number.
    pty.onExit(({ exitCode, signal: number }) => this.exited(shell, pty, number ? 128 + number : exitCode));
  }

  // Output after a resize starts a piece of the new size, as VS Code's recorder starts an entry at each resize
  // (`TerminalRecorder.handleResize`); the sizes stand beside the SCROLLBACK characters kept, two numbers to a piece.
  private output(shell: Shell, data: string): void {
    feedOsc(shell.osc, data, (code, body) => this.handleOsc(shell, code, body));
    const keptSlice = data.length > SCROLLBACK ? data.slice(-SCROLLBACK) : data;
    if (data.length > SCROLLBACK) {
      shell.pieces = [{ cols: shell.cols, rows: shell.rows, data: keptSlice }];
      shell.kept = keptSlice.length;
    } else {
      const last = shell.pieces.at(-1);
      if (last && last.data.length < PIECE && last.cols === shell.cols && last.rows === shell.rows) last.data += data;
      else shell.pieces.push({ cols: shell.cols, rows: shell.rows, data });
      shell.kept += data.length;
      while (shell.pieces.length > 1 && shell.kept - shell.pieces[0].data.length >= SCROLLBACK) shell.kept -= shell.pieces.shift()!.data.length;
    }
    const byteLen = Buffer.byteLength(data);
    if (!shell.resetPending) {
      if (!shell.pendingChunks.length) shell.from = shell.written;
      shell.pendingBytes += byteLen;
      if (shell.pendingBytes > FLOOD_CAP) {
        // Backlog exceeded the flood cap: drop queued raw chunks and let the client re-sync from the 256 KB ring buffer.
        shell.pendingChunks = [];
        shell.pendingBytes = 0;
        shell.resetPending = true;
      } else {
        shell.pendingChunks.push(data);
      }
    }
    shell.written += data.length;
    shell.timer ??= setTimeout(() => this.flush(shell), FLUSH_MS);
    this.scheduleForegroundCheck(shell);
  }

  // A `terminal` event's `seq` is the count its `data` starts at; a snapshot's is the count after all it holds.
  private flush(shell: Shell, force = false): void {
    if (shell.timer) clearTimeout(shell.timer);
    shell.timer = null;
    if (shell.resetPending) {
      const now = Date.now();
      const remaining = shell.lastResetAt > 0 ? RESET_COOLDOWN_MS - (now - shell.lastResetAt) : 0;
      if (!force && remaining > 0) {
        shell.timer = setTimeout(() => this.flush(shell), remaining);
        return;
      }
      shell.resetPending = false;
      shell.pendingChunks = [];
      shell.pendingBytes = 0;
      shell.lastResetAt = now;
      if (shell.open) this.emit({ type: 'terminal-reset', id: shell.id, chat: shell.chat, seq: shell.written });
      return;
    }
    if (!shell.pendingChunks.length) return;
    // If the shared stdout pipe is backed up beyond the flood cap, hold/collapse into a snapshot reset instead of piling on.
    if (!force && process.stdout.writableLength > FLOOD_CAP) {
      if (shell.pendingBytes > FLOOD_CAP) {
        shell.pendingChunks = [];
        shell.pendingBytes = 0;
        shell.resetPending = true;
      }
      shell.timer = setTimeout(() => this.flush(shell), FLUSH_MS);
      return;
    }
    const data = shell.pendingChunks.length === 1 ? shell.pendingChunks[0] : shell.pendingChunks.join('');
    shell.pendingChunks = [];
    shell.pendingBytes = 0;
    if (shell.open) this.emit({ type: 'terminal', id: shell.id, chat: shell.chat, seq: shell.from, data });
  }

  private exited(shell: Shell, pty: Pty.IPty, code: number): void {
    if (shell.pty !== pty || shell.exited !== null) return;
    this.flush(shell, true);
    shell.exited = code;
    for (const [key, record] of shell.records) {
      if (record.state === 'working' || record.state === 'blocked') shell.records.delete(key);
    }
    if (shell.fgTimer) { clearTimeout(shell.fgTimer); shell.fgTimer = null; }
    shell.psApp = null;
    shell.psCmd = null;
    shell.lastForegroundApp = null;
    shell.settle();
    if (shell.open) this.changed(shell.chat);
    this.syncWait(shell.chat);
    this.ran(shell, code);
  }

  private ran(shell: Shell, code: number | null): void {
    try { this.onExit(shell.id, shell.chat, code); } catch (error) { console.error(`Poly could not act on a shell of chat ${shell.chat} that ended or ran again:`, error); }
  }

  private view(shell: Shell): TerminalInfo {
    const running = this.running(shell);
    const foregroundApp = this.foregroundApp(shell, running);
    shell.lastForegroundApp = foregroundApp;
    return {
      id: shell.id,
      chat: shell.chat,
      title: shell.title,
      cwd: shell.cwd,
      lastCwd: shell.lastCwd,
      cols: shell.cols,
      rows: shell.rows,
      running,
      exited: shell.exited,
      programStatus: this.programStatusOf(shell),
      foregroundApp,
    };
  }

  // The command the shell runs now: its terminal's foreground process, read when asked and never polled. At its
  // prompt that is the shell itself.
  private running(shell: Shell): string | null {
    if (!shell.pty || shell.exited !== null) return null;
    let name: string;
    try { name = path.basename(shell.pty.process || ''); } catch { return null; }
    return name && name.replace(/^-/, '') !== path.basename(shell.program) ? name : null;
  }

  // Maps the foreground process (or an interpreter's child argv via `/bin/ps`) to a known agent mark id.
  private foregroundApp(shell: Shell, running: string | null = this.running(shell)): string | null {
    if (!running || !shell.pty || shell.exited !== null) {
      shell.psApp = null;
      shell.psCmd = null;
      return null;
    }
    const direct = resolveAgentAlias(running);
    if (direct) {
      shell.psApp = null;
      shell.psCmd = null;
      return direct;
    }
    const base = running.trim().toLowerCase().replace(/^-/, '').replace(/\.exe$/, '');
    if (!INTERPRETERS.has(base)) {
      shell.psApp = null;
      shell.psCmd = running;
      return null;
    }
    if (shell.psCmd !== running) {
      shell.psCmd = running;
      shell.psApp = null;
      shell.psCheckedAt = 0;
    }
    const now = Date.now();
    if (!shell.psChecking && now - shell.psCheckedAt >= PS_APP_REFRESH_MS) {
      shell.psChecking = true;
      shell.psCheckedAt = now;
      const pid = shell.pty.pid;
      const cmdAtCheck = running;
      void detectDescendantAgent(pid)
        .then(found => {
          if (shell.pty?.pid !== pid || shell.exited !== null || shell.psCmd !== cmdAtCheck) return;
          if (this.running(shell) !== cmdAtCheck) {
            shell.psChecking = false;
            this.syncForegroundApp(shell);
            return;
          }
          if (found !== shell.psApp) {
            shell.psApp = found;
            if (found !== shell.lastForegroundApp) {
              shell.lastForegroundApp = found;
              if (shell.open) this.changed(shell.chat);
            }
            this.syncWait(shell.chat);
          }
        })
        .finally(() => { shell.psChecking = false; });
    }
    return shell.psApp;
  }

  private syncForegroundApp(shell: Shell): void {
    if (!shell.open) return;
    shell.fgCheckedAt = Date.now();
    const app = this.foregroundApp(shell);
    if (app !== shell.lastForegroundApp) {
      shell.lastForegroundApp = app;
      this.changed(shell.chat);
      this.syncWait(shell.chat);
    }
  }

  private scheduleForegroundCheck(shell: Shell, settleOnly = false): void {
    if (!shell.open || !shell.pty || shell.exited !== null || shell.script) return;
    if (!settleOnly && Date.now() - shell.fgCheckedAt >= FOREGROUND_CHECK_MS) {
      this.syncForegroundApp(shell);
    }
    if (shell.fgTimer) clearTimeout(shell.fgTimer);
    shell.fgTimer = setTimeout(() => {
      shell.fgTimer = null;
      if (shell.open && shell.pty && shell.exited === null) this.syncForegroundApp(shell);
    }, FOREGROUND_SETTLE_MS);
    shell.fgTimer.unref?.();
  }

  // Ends a shell and everything it started: the shell gets the hang-up signal, as when a terminal window closes, and
  // what it started is asked to stop, then stopped. If the engine itself
  // dies, the kernel closes each terminal and its shell gets the same signal.
  private async stop(shell: Shell): Promise<void> {
    if (shell.timer) clearTimeout(shell.timer);
    shell.timer = null;
    if (shell.fgTimer) clearTimeout(shell.fgTimer);
    shell.fgTimer = null;
    const pty = shell.pty;
    if (!pty || shell.exited !== null) return;
    const started = await descendants(pty.pid);
    if (process.platform === 'win32') pty.kill();
    else pty.kill('SIGHUP');
    for (const pid of started) killProcessGroup(pid, 'SIGTERM');
    const ended = await Promise.race([shell.done.then(() => true), wait(STOP_GRACE_MS).then(() => false)]);
    const left = ended ? [] : await descendants(pty.pid);
    if (!ended) killProcessGroup(pty.pid, 'SIGKILL');
    for (const pid of new Set([...started, ...left])) killProcessGroup(pid, 'SIGKILL');
    await Promise.race([shell.done, wait(STOP_GRACE_MS)]);
  }
}

/**
 * The engine's shells. The data folder keeps the tabs across a restart (`terminals.json`), not the running shells. `lastClosed`
 * fires when the user closes a chat's last tab where the page asked that the chat go with it (`close`'s `removeChat`), so that
 * a chat made by its terminal and holding nothing goes with it. `check` is asked before a shell opens for a chat, and throws to
 * refuse it (for example, while the chat's worktree is being removed). `exited` hears each shell end with its code, and its
 * Restart with null, whether its tab is open or closed (used for setup scripts).
 */
export function openTerminals(options: {
  dataDir: string; lastClosed?: (chatId: string) => void; check?: (chatId: string) => void; exited?: (id: string, chatId: string, code: number | null) => void;
}): Terminals {
  return new ShellTerminals(options.lastClosed ?? (() => {}), options.check ?? (() => {}), options.exited ?? (() => {}), options.dataDir || null);
}
