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
import path from 'node:path';
import os from 'node:os';
import type * as Pty from 'node-pty';
import { PolyError, type EngineEvent, type TerminalInfo, type Terminals } from './contract.ts';
import { readJson, writeJson } from './log.ts';

// Terminal tabs kept across a restart of Poly: each open shell's tab is saved by its id, chat, name, folder and shell
// in `<data folder>/terminals.json`. After a restart, a chat's tabs are opened again with new shells in the same folders,
// under the same ids and names, so that the page's kept panes put each where it was (`public/core.js`, `panes`), when the
// chat's terminals are first asked for (`restore`), not at startup, so that Poly starts no shell before it is wanted. No
// process outlives Quit: what is kept is the tab, not the shell. A setup script's tab is not kept, so its script is
// not run again by itself.
declare module './contract.ts' {
  interface Terminals {
    /** Reopens the chat's tabs kept from before a restart (new shells with the same ids, names and folders), then returns
     *  the chat's terminals as `list` gives them. Asked where the page lists a chat's terminals. */
    restore(chatId: string): TerminalInfo[];
    /** How many of the chat's tabs kept from before a restart wait for `restore`, so that a chat used only
     *  for terminals stays listed while its tabs have not been opened again (`ChatSummary.terminals`). */
    keptCount(chatId: string): number;
  }
}
interface KeptTab { id: string; chat: string; title: string; cwd: string; shell: string | null }

const require = createRequire(import.meta.url);
// Output kept for each shell, how often output goes out, and how long a shell and its child processes are given to end.
const SCROLLBACK = 256 * 1024;
const FLUSH_MS = 8;
const STOP_GRACE_MS = 1500;
// Output is kept in pieces of about this size, so keeping the last 256 KB never copies all of it for each write.
const PIECE = 4096;

type TerminalEvent = Extract<EngineEvent, { type: 'terminal' | 'terminals' }>;
/** Output written at one size, as VS Code's `TerminalRecorder` keeps each entry's `cols`, `rows` and `data`. */
interface Piece { cols: number; rows: number; data: string }
interface Shell {
  id: string; chat: string; title: string; cwd: string; cols: number; rows: number;
  /**
   * The shell's program and its arguments, and its pseudo-terminal: null until it starts. `env`: extra variables this tab
   * adds to the environment, kept for its Restart (used by setup scripts; empty for any other tab).
   */
  program: string; args: string[]; env: Record<string, string>; pty: Pty.IPty | null;
  exited: number | null;
  /** Its output: the last SCROLLBACK characters and up to a piece more, and how many characters it has written. */
  pieces: Piece[]; kept: number; written: number;
  /** Output not sent yet, and the count it starts at. */
  pending: string; from: number; timer: NodeJS.Timeout | null;
  /** Settles when the shell has exited. */
  done: Promise<void>; settle: () => void;
  /** Its tab is open; a closed one sends nothing more. */
  open: boolean;
  /** The shell the user chose for it, else null (the login shell); a setup script's tab is not kept (`keep`). */
  chosen: string | null; script: boolean;
}

let loaded: typeof Pty | null = null;
// node-pty loads when a first terminal opens. npm installs its macOS helper without the execute bit, and no shell starts
// without it, so it is set here.
function ptys(): typeof Pty {
  if (!loaded) {
    const helper = path.join(path.dirname(require.resolve('node-pty/package.json')), 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper');
    try {
      fs.accessSync(helper, fs.constants.X_OK);
    } catch {
      try { fs.chmodSync(helper, 0o755); } catch { /* A missing helper fails at the start, in node-pty's own words. */ }
    }
    loaded = require('node-pty') as typeof Pty;
  }
  return loaded;
}

// The user's login shell, from the environment the engine was given.
function loginShell(): string {
  const shell = process.env.SHELL;
  return shell && path.isAbsolute(shell) && fs.existsSync(shell) ? shell : fs.existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/sh';
}

// The system's registered shells, never an arbitrary executable from a page request.
export function terminalShells(): string[] {
  const registered = fs.readFileSync('/etc/shells', 'utf8').split('\n').map(line => line.trim()).filter(line => line.startsWith('/'));
  return [...new Set([loginShell(), ...registered])].filter(file => {
    try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
  });
}

export async function openEditorCommand(script: string, app: string): Promise<void> {
  const paths: Record<string, string[]> = { Terminal: ['/System/Applications/Utilities/Terminal.app'], iTerm: ['/Applications/iTerm.app', '/Applications/iTerm2.app', path.join(os.homedir(), 'Applications/iTerm.app')] };
  if (process.platform !== 'darwin' || !paths[app]?.some(file => fs.existsSync(file))) throw new PolyError('unavailable', 'Choose an installed Terminal or iTerm2 on this Mac.');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-editor-'));
  const file = path.join(directory, 'Open.command');
  try {
    fs.writeFileSync(file, '#!/bin/sh\nrm -f -- "$0"\nrmdir -- "$(dirname -- "$0")"\n' + script + '\n', { mode: 0o700 });
    await new Promise<void>((resolve, reject) => execFile('/usr/bin/open', ['-a', app, file], { timeout: 10000 }, error => error ? reject(error) : resolve()));
  } catch (error) { fs.rmSync(directory, { recursive: true, force: true }); throw error; }
}

// Every process a shell started, found before the shell ends, since its children are then adopted by launchd.
function descendants(root: number): Promise<number[]> {
  return new Promise(resolve => execFile('/bin/ps', ['-axo', 'pid=,ppid='], { maxBuffer: 4 * 1024 * 1024, timeout: 2000 }, (error, stdout) => {
    if (error) return resolve([]);
    const children = new Map<number, number[]>();
    for (const line of String(stdout).trim().split('\n')) {
      const [pid, ppid] = line.trim().split(/\s+/).map(Number);
      if (pid && ppid) children.set(ppid, [...(children.get(ppid) ?? []), pid]);
    }
    const found = new Set<number>();
    const queue = [...(children.get(root) ?? [])];
    for (let next = 0; next < queue.length; next++) {
      if (found.has(queue[next])) continue;
      found.add(queue[next]);
      queue.push(...(children.get(queue[next]) ?? []));
    }
    resolve([...found]);
  }));
}
const signal = (pid: number, kind: NodeJS.Signals) => {
  try { process.kill(pid, kind); } catch { /* It has gone already. */ }
};
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

class ShellTerminals implements Terminals {
  private shells = new Map<string, Shell>();
  private listeners = new Set<(event: TerminalEvent) => void>();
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
    const open = [...this.shells.values()].filter(shell => !shell.script).map((shell): KeptTab => ({ id: shell.id, chat: shell.chat, title: shell.title, cwd: shell.cwd, shell: shell.chosen }));
    try { writeJson(this.file, { tabs: [...open, ...[...this.waiting.values()].flat()] }); }
    catch (error) { console.error('Poly could not keep the terminal tabs:', error); }
  }

  keptCount(chatId: string): number {
    return this.waiting.get(chatId)?.length ?? 0;
  }

  restore(chatId: string): TerminalInfo[] {
    const tabs = this.waiting.get(chatId);
    if (tabs && !this.closing) {
      this.waiting.delete(chatId);
      for (const tab of tabs) {
        try {
          this.check(chatId);
          const folder = fs.realpathSync(tab.cwd);
          if (!fs.statSync(folder).isDirectory() || this.shells.has(tab.id)) continue;
          const program = tab.shell && terminalShells().includes(tab.shell) ? tab.shell : loginShell();
          const shell: Shell = {
            id: tab.id, chat: chatId, title: tab.title, cwd: folder, ...this.size(undefined, undefined), program, args: ['-l'], env: {}, pty: null,
            exited: null, pieces: [], kept: 0, written: 0, pending: '', from: 0, timer: null, done: Promise.resolve(), settle: () => {}, open: true,
            chosen: tab.shell && program === tab.shell ? tab.shell : null, script: false,
          };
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
    return [...this.shells.values()].filter(shell => shell.chat === chatId).map(shell => this.view(shell));
  }

  info(id: string): TerminalInfo {
    return this.view(this.get(id));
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
    const shell: Shell = {
      id: randomUUID(), chat: chatId, title: title?.trim() || this.title(chatId), cwd: folder, ...this.size(cols, rows),
      program: script === undefined ? chosen || loginShell() : 'bash', args: script === undefined ? ['-l'] : ['-c', `set -xeo pipefail\n${script}`],
      env: { ...env }, pty: null, exited: null, pieces: [], kept: 0, written: 0, pending: '', from: 0, timer: null,
      done: Promise.resolve(), settle: () => {}, open: true, chosen: script === undefined && chosen ? chosen : null, script: script !== undefined,
    };
    // A shell that cannot start throws, and no tab is kept for it.
    this.start(shell);
    this.shells.set(shell.id, shell);
    this.keep();
    // A project's action is typed into the shell as the user would type it, so the shell stays when it ends.
    if (command) shell.pty?.write(`${command}\r`);
    this.changed(chatId);
    return this.view(shell);
  }

  write(id: string, data: string): void {
    const shell = this.get(id);
    if (typeof data !== 'string') throw new PolyError('invalid', 'Send what to type, as text.');
    if (!shell.pty || shell.exited !== null) throw new PolyError('idle', 'This shell has ended. Restart it to type again.');
    shell.pty.write(data);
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
    if (removeChat && !this.closing && ![...this.shells.values()].some(shell => shell.chat === chat)) this.lastClosed(chat);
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
    // The new shell writes below the old one's output, which is kept; a setup script's tab runs its script again.
    this.start(shell);
    this.changed(shell.chat);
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
  snapshot(id: string): { data: string; seq: number; sizes: { cols: number; rows: number; length: number }[] } {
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
    return { data: texts.join(''), seq: shell.written, sizes };
  }

  busy(chatId?: string): number {
    return [...this.shells.values()].filter(shell => (chatId === undefined || shell.chat === chatId) && this.running(shell) !== null).length;
  }

  // Ends each of the chat's shells, and waits for those whose tabs were closed earlier, as `endAll` waits.
  async endFor(chatId: string): Promise<void> {
    // Its tabs kept from before a restart go too: the chat's shells were ended on purpose (deleted, archived, moved).
    if (this.waiting.delete(chatId)) this.keep();
    for (const shell of [...this.shells.values()]) if (shell.chat === chatId) this.end(shell.id);
    await Promise.all([...this.ending].filter(([, chat]) => chat === chatId).map(([ending]) => ending));
  }

  async endAll(): Promise<void> {
    this.closing = true;
    for (const shell of [...this.shells.values()]) this.end(shell.id);
    await Promise.all([...this.ending.keys()]);
  }

  on(listener: (event: TerminalEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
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
    let pty: Pty.IPty;
    try {
      pty = ptys().spawn(shell.program, shell.args, {
        name: 'xterm-256color', cols: shell.cols, rows: shell.rows, cwd: shell.cwd,
        // Standard terminal variables Poly adds to a terminal's environment, plus any per-tab variables for a setup script.
        env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'Poly', ...shell.env },
      });
    } catch (error) {
      throw new Error(`The shell could not start: ${(error as Error).message}`);
    }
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
    const last = shell.pieces.at(-1);
    if (last && last.data.length < PIECE && last.cols === shell.cols && last.rows === shell.rows) last.data += data;
    else shell.pieces.push({ cols: shell.cols, rows: shell.rows, data });
    shell.kept += data.length;
    while (shell.pieces.length > 1 && shell.kept - shell.pieces[0].data.length >= SCROLLBACK) shell.kept -= shell.pieces.shift()!.data.length;
    if (!shell.pending) shell.from = shell.written;
    shell.pending += data;
    shell.written += data.length;
    shell.timer ??= setTimeout(() => this.flush(shell), FLUSH_MS);
  }

  // A `terminal` event's `seq` is the count its `data` starts at; a snapshot's is the count after all it holds.
  private flush(shell: Shell): void {
    if (shell.timer) clearTimeout(shell.timer);
    shell.timer = null;
    if (!shell.pending) return;
    const data = shell.pending;
    shell.pending = '';
    if (shell.open) this.emit({ type: 'terminal', id: shell.id, chat: shell.chat, seq: shell.from, data });
  }

  private exited(shell: Shell, pty: Pty.IPty, code: number): void {
    if (shell.pty !== pty || shell.exited !== null) return;
    this.flush(shell);
    shell.exited = code;
    shell.settle();
    if (shell.open) this.changed(shell.chat);
    this.ran(shell, code);
  }

  private ran(shell: Shell, code: number | null): void {
    try { this.onExit(shell.id, shell.chat, code); } catch (error) { console.error(`Poly could not act on a shell of chat ${shell.chat} that ended or ran again:`, error); }
  }

  private view(shell: Shell): TerminalInfo {
    return { id: shell.id, chat: shell.chat, title: shell.title, cwd: shell.cwd, cols: shell.cols, rows: shell.rows, running: this.running(shell), exited: shell.exited };
  }

  // The command the shell runs now: its terminal's foreground process, read when asked and never polled. At its
  // prompt that is the shell itself.
  private running(shell: Shell): string | null {
    if (!shell.pty || shell.exited !== null) return null;
    let name: string;
    try { name = path.basename(shell.pty.process || ''); } catch { return null; }
    return name && name.replace(/^-/, '') !== path.basename(shell.program) ? name : null;
  }

  // Ends a shell and everything it started: the shell gets the hang-up signal, as when a terminal window closes, and
  // what it started is asked to stop, then stopped. If the engine itself
  // dies, the kernel closes each terminal and its shell gets the same signal.
  private async stop(shell: Shell): Promise<void> {
    if (shell.timer) clearTimeout(shell.timer);
    shell.timer = null;
    const pty = shell.pty;
    if (!pty || shell.exited !== null) return;
    const started = await descendants(pty.pid);
    pty.kill('SIGHUP');
    for (const pid of started) { signal(-pid, 'SIGTERM'); signal(pid, 'SIGTERM'); }
    const ended = await Promise.race([shell.done.then(() => true), wait(STOP_GRACE_MS).then(() => false)]);
    const left = ended ? [] : await descendants(pty.pid);
    if (!ended) { signal(-pty.pid, 'SIGKILL'); signal(pty.pid, 'SIGKILL'); }
    for (const pid of new Set([...started, ...left])) { signal(-pid, 'SIGKILL'); signal(pid, 'SIGKILL'); }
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
