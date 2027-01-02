// OS abstraction seam for Poly's engine and server (macOS host + headless Linux SSH remote hosts).
// Covers file opening, revealing, trashing, port discovery, process-tree inspection, sleep prevention,
// shell discovery, and OpenSSH control socket support.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { outside } from '../log.ts';

const execFileAsync = promisify(execFile);

export interface ListeningPort {
  address: string;
  port: number;
  pid: number;
  process: string;
  cwd: string;
}

export interface PlatformPortsResult {
  ports: ListeningPort[];
  warnings: string[];
  readAt: string;
}

export interface TrashResult {
  trashed: boolean;
  reason?: string;
}

export interface AwakeGuard {
  readonly active: boolean;
  stop(): void;
}

export interface OpenExternalOptions {
  app?: string | null;
  args?: string[];
  textEditor?: boolean;
}

export interface SshControlSupport {
  readonly baseDir: string;
  validateDir(folder: string, uid: number): void;
  controlOptions(controlPath: string): string[];
}

export interface CleanupShellSpec {
  program: string;
  argsFor(script: string): string[];
}

export function isExecutableFile(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findInPath(name: string): string | null {
  return (process.env.PATH || '').split(path.delimiter).filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, name)).find(isExecutableFile) ?? null;
}

// ---- External open & reveal in file manager (macOS) -----------------------------------------------------------------

async function macOpen(args: string[], doing: string): Promise<void> {
  if (process.platform !== 'darwin') throw new Error(`${doing} is not supported on ${process.platform}.`);
  try {
    await execFileAsync('/usr/bin/open', args, { timeout: 10_000 });
  } catch (error) {
    throw new Error(String((error as { stderr?: unknown }).stderr ?? '').trim() || (error as Error).message);
  }
}

/** Opens a URL, file, or folder in the default handler or a named application on macOS (`/usr/bin/open`). */
export function openExternal(target: string, options: OpenExternalOptions = {}): Promise<void> {
  const app = options.app?.trim();
  return macOpen(options.textEditor ? ['-t', target] : app ? ['-a', app, ...(options.args ? ['--args', ...options.args] : []), target] : [target], 'Opening external items');
}

/** Reveals a file or folder in Finder on macOS (`/usr/bin/open -R`). */
export function revealInFileManager(target: string): Promise<void> {
  return macOpen(['-R', path.resolve(target)], 'Revealing files in a file manager');
}

// ---- Move to Trash --------------------------------------------------------------------------------------------------

/** The first free name for `name` in `dir`: itself where it is free (unless `copy`), else "name copy.ext", then "name copy
 *  2.ext", as Finder and VS Code (`explorer.incrementalNaming` "simple") name a copy; a folder keeps no extension. */
export function freeName(dir: string, name: string, copy: boolean, folder: boolean): string {
  const free = (candidate: string) => { try { fs.lstatSync(path.join(dir, candidate)); return false; } catch { return true; } };
  if (!copy && free(name)) return name;
  const extension = folder ? '' : path.extname(name);
  const stem = extension ? name.slice(0, -extension.length) : name;
  for (let count = 1; ; count++) {
    const candidate = `${stem} copy${count > 1 ? ` ${count}` : ''}${extension}`;
    if (free(candidate)) return candidate;
  }
}

/**
 * Moves a file or folder to the OS Trash without deleting permanently.
 * macOS: `/usr/bin/trash -s` (preserving Put Back metadata).
 * Linux: XDG Trash specification (`files/` + `.trashinfo`) on the same filesystem, falling back to `gio trash`.
 */
export async function moveToTrash(target: string, trackChild: (child: ChildProcess) => void): Promise<TrashResult> {
  const by = async (program: string, args: string[]): Promise<TrashResult> => {
    const call = execFileAsync(program, args, { timeout: 60_000, encoding: 'utf8' });
    trackChild(call.child);
    try {
      await call;
      return { trashed: true };
    } catch (error) {
      const said = (error as { stderr?: string }).stderr?.trim();
      return { trashed: false, reason: /NSCocoaErrorDomain Code=\d+ "([^"]+)"/.exec(said ?? '')?.[1] ?? (said || (error as Error).message) };
    }
  };
  if (process.platform === 'darwin') return by('/usr/bin/trash', ['-s', target]);
  const root = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'Trash');
  const files = path.join(root, 'files'), info = path.join(root, 'info');
  const { mkdir, rename, writeFile } = fs.promises;
  // In one act, so that two of one name moved at once take two names.
  const moved = await outside(async () => {
    try {
      await mkdir(files, { recursive: true, mode: 0o700 });
      await mkdir(info, { recursive: true, mode: 0o700 });
      if (fs.statSync(files).dev !== fs.lstatSync(target).dev) return false;
    } catch { return false; /* No Trash of the account's own here. */ }
    const name = freeName(files, path.basename(target), false, false);
    const stamp = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
    await writeFile(path.join(info, `${name}.trashinfo`), `[Trash Info]\nPath=${encodeURI(path.resolve(target))}\nDeletionDate=${stamp}\n`, { flag: 'wx', mode: 0o600 });
    await rename(target, path.join(files, name));
    return true;
  });
  if (moved) return { trashed: true };
  const gio = findInPath('gio');
  return gio ? by(gio, ['trash', target]) : { trashed: false, reason: 'It is on a disk with no Trash Poly can move it to.' };
}

// ---- Listening TCP ports & process working directories --------------------------------------------------------------

const DARWIN_LSOF = '/usr/sbin/lsof';
const LSOF_TIMEOUT_MS = 30_000;
const LSOF_MAX_BUFFER = 8 * 1024 * 1024;
const LSOF_KILL_GRACE_MS = 1_000;

export function runLsof(
  args: string[],
  options: { timeoutMs?: number; trackChild?: (child: ChildProcess) => void } = {},
): Promise<{ stdout: string; failed: string | null }> {
  return new Promise(resolve => {
    const timeoutMs = options.timeoutMs ?? LSOF_TIMEOUT_MS;
    const child = spawn(DARWIN_LSOF, ['-O', '-b', '-w', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    options.trackChild?.(child);

    const chunks: Buffer[] = [];
    let bytes = 0;
    let timedOut = false;
    let overflowed = false;
    let spawnError: Error | null = null;
    let settled = false;
    let killTimer: NodeJS.Timeout | null = null;

    const terminate = () => {
      if (killTimer || child.exitCode !== null || child.signalCode !== null) return;
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }, LSOF_KILL_GRACE_MS);
      killTimer.unref();
    };

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          terminate();
        }, timeoutMs)
      : null;
    timer?.unref();

    child.stdout.on('data', (chunk: Buffer) => {
      if (overflowed) return;
      if (bytes + chunk.length > LSOF_MAX_BUFFER) {
        const room = LSOF_MAX_BUFFER - bytes;
        if (room > 0) {
          chunks.push(chunk.subarray(0, room));
          bytes += room;
        }
        overflowed = true;
        terminate();
        return;
      }
      chunks.push(chunk);
      bytes += chunk.length;
    });
    // Drain stderr so a verbose warning never fills the pipe buffer and stalls lsof.
    child.stderr.resume();

    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      let stdout = Buffer.concat(chunks, bytes).toString('utf8');
      if (timedOut || overflowed) {
        const lastNewline = stdout.lastIndexOf('\n');
        stdout = lastNewline >= 0 ? stdout.slice(0, lastNewline + 1) : '';
      }
      // lsof exits 1 when it finds no matching descriptors, which is not a failure.
      const failed = spawnError ? spawnError.message
        : timedOut ? `lsof timed out after ${timeoutMs} ms.`
        : overflowed ? `lsof output exceeded ${LSOF_MAX_BUFFER} bytes.`
        : signal ? `lsof ended with ${signal}.`
        : code !== null && code !== 0 && code !== 1 ? `lsof ended with ${code}.`
        : null;
      resolve({ stdout, failed });
    };

    child.on('error', error => {
      spawnError = error;
      finish(null, null);
    });
    child.on('close', (code, signal) => finish(code, signal));
  });
}

/** Reads current working directories for live process PIDs (`/usr/sbin/lsof` on macOS, `/proc/<pid>/cwd` on Linux). */
export async function readProcessCwds(pids: number[], options: { timeoutMs?: number; trackChild?: (child: ChildProcess) => void } = {}): Promise<{ cwds: Map<number, string>; failed: string | null }> {
  const cwds = new Map<number, string>();
  const valid = [...new Set(pids.filter(pid => Number.isInteger(pid) && pid > 0))];
  if (!valid.length) return { cwds, failed: null };

  if (process.platform === 'darwin') {
    const found = await runLsof(['-nP', '-l', '-a', '-p', valid.join(','), '-d', 'cwd', '-Fn'], {
      timeoutMs: options.timeoutMs,
      trackChild: options.trackChild,
    });
    let at = 0;
    for (const line of found.stdout.split('\n')) {
      if (line[0] === 'p') at = Number(line.slice(1));
      else if (line[0] === 'n' && at) cwds.set(at, line.slice(1));
    }
    return { cwds, failed: found.failed };
  }

  if (process.platform === 'linux') {
    await Promise.all(valid.map(async pid => {
      try {
        const folder = await fs.promises.readlink(`/proc/${pid}/cwd`);
        if (folder && path.isAbsolute(folder)) cwds.set(pid, folder);
      } catch { /* process exited or unreadable */ }
    }));
  }

  return { cwds, failed: null };
}

function parseAddressAndPort(name: string): { address: string; port: number } | null {
  const match = /^(.*):(\d+)$/.exec(name.trim());
  if (!match) return null;
  const port = Number(match[2]);
  return port > 0 && port < 65536 ? { address: match[1].replace(/^\[(.*)\]$/, '$1') || '*', port } : null;
}

async function darwinListeningPorts(root: string, workers: ReadonlySet<number>, trackChild?: (child: ChildProcess) => void): Promise<PlatformPortsResult> {
  const warnings = new Set<string>();
  const uid = process.getuid?.();
  const listening = await runLsof(
    uid !== undefined
      ? ['-nP', '-l', '-a', '-u', String(uid), '-iTCP', '-sTCP:LISTEN', '-F', 'pcnR']
      : ['-nP', '-l', '-iTCP', '-sTCP:LISTEN', '-F', 'pcnR'],
    { trackChild },
  );
  if (listening.failed) warnings.add(`Some listening ports could not be read (${listening.failed}). The list may be incomplete.`);
  const sockets: { pid: number; process: string; address: string; port: number }[] = [];
  let pid = 0;
  let name = '';
  let parent = 0;
  for (const line of listening.stdout.split('\n')) {
    const value = line.slice(1);
    if (line[0] === 'p') { pid = Number(value); name = ''; parent = 0; }
    else if (line[0] === 'c') name = value;
    else if (line[0] === 'R') parent = Number(value);
    else if (line[0] === 'n' && pid && !workers.has(parent)) {
      const at = parseAddressAndPort(value);
      if (at && !sockets.some(item => item.pid === pid && item.port === at.port && item.address === at.address)) {
        sockets.push({ pid, process: name, ...at });
      }
    }
  }
  const pids = [...new Set(sockets.map(item => item.pid))];
  const { cwds, failed } = await readProcessCwds(pids, { trackChild });
  if (failed) warnings.add(`Some processes' folders could not be read (${failed}). The list may be incomplete.`);
  const ports: ListeningPort[] = [];
  for (const socket of sockets) {
    const cwd = cwds.get(socket.pid);
    if (!cwd) continue;
    const relative = path.relative(root, cwd);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
    ports.push({ address: socket.address, port: socket.port, pid: socket.pid, process: socket.process, cwd });
  }
  return { ports: ports.sort((a, b) => a.port - b.port || a.pid - b.pid), warnings: [...warnings], readAt: new Date().toISOString() };
}

async function linuxListeningPorts(root: string, workers: ReadonlySet<number>): Promise<PlatformPortsResult> {
  const warnings = new Set<string>();
  const sockets = new Map<string, { address: string; port: number }>();
  const address = (hex: string): string => {
    const bytes = Buffer.from(hex, 'hex');
    if (os.endianness() === 'LE') for (let i = 0; i < bytes.length; i += 4) bytes.subarray(i, i + 4).reverse();
    return bytes.length === 4 ? [...bytes].join('.') : bytes.toString('hex').match(/.{4}/g)!.join(':');
  };
  for (const name of ['tcp', 'tcp6']) {
    let text: string;
    try { text = await fs.promises.readFile(`/proc/net/${name}`, 'utf8'); } catch (error) {
      if (name === 'tcp6' && (error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for (const line of text.trim().split('\n').slice(1)) {
      const parts = line.trim().split(/\s+/);
      if (parts[3] !== '0A' || parts[9] === '0') continue;
      const [hex, port] = parts[1].split(':');
      if (!/^(?:[\da-f]{8}|[\da-f]{32})$/i.test(hex) || !/^[\da-f]{4}$/i.test(port)) continue;
      sockets.set(parts[9], { address: address(hex), port: parseInt(port, 16) });
    }
  }
  const ports: ListeningPort[] = [];
  for (const pid of (await fs.promises.readdir('/proc')).filter(name => /^\d+$/.test(name))) {
    try {
      if (process.getuid && (await fs.promises.stat(`/proc/${pid}`)).uid !== process.getuid()) continue;
      const cwd = await fs.promises.readlink(`/proc/${pid}/cwd`);
      const relative = path.relative(root, cwd);
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
      if (workers.size) {
        const stat = await fs.promises.readFile(`/proc/${pid}/stat`, 'utf8');
        if (workers.has(Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]))) continue;
      }
      const processName = (await fs.promises.readFile(`/proc/${pid}/comm`, 'utf8')).trim();
      const seen = new Set<string>();
      for (const fd of await fs.promises.readdir(`/proc/${pid}/fd`)) {
        let link: string;
        try { link = await fs.promises.readlink(`/proc/${pid}/fd/${fd}`); } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
        const inode = /^socket:\[(\d+)\]$/.exec(link)?.[1];
        const socket = inode ? sockets.get(inode) : undefined;
        if (inode && socket && !seen.has(inode)) {
          seen.add(inode);
          ports.push({ ...socket, pid: Number(pid), process: processName, cwd });
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ESRCH') continue;
      warnings.add(`Some process information could not be read (${code || (error as Error).message}). The list may be incomplete.`);
    }
  }
  return { ports: ports.sort((a, b) => a.port - b.port || a.pid - b.pid), warnings: [...warnings], readAt: new Date().toISOString() };
}

/**
 * Discovers listening TCP sockets whose process belongs to `rootFolder` (excluding direct children of `workers`).
 * Expects `rootFolder` to already be resolved via `fs.realpath`.
 */
export async function listeningPorts(
  rootFolder: string,
  workers: ReadonlySet<number> = new Set(),
  options: { trackChild?: (child: ChildProcess) => void } = {},
): Promise<PlatformPortsResult> {
  if (process.platform === 'darwin') return darwinListeningPorts(rootFolder, workers, options.trackChild);
  if (process.platform === 'linux') return linuxListeningPorts(rootFolder, workers);
  throw new Error(`Port discovery is not supported on ${process.platform}.`);
}

// ---- Process tree inspection & teardown -----------------------------------------------------------------------------

function bfsDescendants(children: Map<number, number[]>, root: number): number[] {
  const found = new Set<number>([root]);
  const ordered: number[] = [];
  const queue = [...(children.get(root) ?? [])];
  for (let next = 0; next < queue.length; next++) {
    const pid = queue[next];
    if (found.has(pid)) continue;
    found.add(pid);
    ordered.push(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return ordered;
}

async function linuxProcDescendants(root: number): Promise<number[]> {
  const children = new Map<number, number[]>();
  let entries: string[];
  try { entries = await fs.promises.readdir('/proc'); } catch { return []; }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = await fs.promises.readFile(`/proc/${entry}/stat`, 'utf8');
      const pid = Number(entry);
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      if (pid && ppid) children.set(ppid, [...(children.get(ppid) ?? []), pid]);
    } catch { /* Process exited during scan. */ }
  }
  return bfsDescendants(children, root);
}

const psBinary = (): string => (fs.existsSync('/bin/ps') ? '/bin/ps' : 'ps');

/** Returns all descendant PIDs of `rootPid` via BFS before terminating a shell or process tree. */
export async function childProcesses(rootPid: number): Promise<number[]> {
  const fromPs = await new Promise<number[] | null>(resolve => {
    execFile(psBinary(), ['-axo', 'pid=,ppid='], { maxBuffer: 4 * 1024 * 1024, timeout: 2_000, encoding: 'utf8' }, (error, stdout) => {
      if (error) return resolve(null);
      const children = new Map<number, number[]>();
      for (const line of String(stdout).trim().split('\n')) {
        const [pid, ppid] = line.trim().split(/\s+/).map(Number);
        if (pid && ppid) children.set(ppid, [...(children.get(ppid) ?? []), pid]);
      }
      resolve(bfsDescendants(children, rootPid));
    });
  });
  if (fromPs !== null) return fromPs;
  return process.platform === 'linux' ? linuxProcDescendants(rootPid) : [];
}

/** Returns command lines of all descendant processes of `rootPid` in BFS order (shallowest to deepest) via `ps`. */
export async function descendantCommands(rootPid: number, timeoutMs: number): Promise<string[]> {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return [];
  return new Promise(resolve => {
    execFile(psBinary(), ['-axo', 'pid=,ppid=,args='], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (error, stdout) => {
      if (error) return resolve([]);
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
      resolve(bfsDescendants(children, rootPid).map(pid => argsByPid.get(pid) ?? ''));
    });
  });
}

/** Ends `pid` and every descendant process under it with SIGKILL (listing descendants before signalling). */
export async function killProcessTree(pid: number | undefined): Promise<void> {
  if (!pid) return;
  const below = await childProcesses(pid).catch(() => [] as number[]);
  for (const one of [...below, pid]) {
    try { process.kill(one, 'SIGKILL'); } catch { /* Already gone. */ }
  }
}

/**
 * Ends a child run with pipes, with every descendant under it, and closes the pipes: a process it left behind (its parent
 * gone, so no longer under it) can hold them open, and what waits for the child's output would wait for that process.
 */
export async function endChild(child: ChildProcess): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) await killProcessTree(child.pid);
  child.stdout?.destroy();
  child.stderr?.destroy();
}

/** Sends a termination signal to a POSIX process and its process group. */
export function killProcessGroup(pid: number, kind: NodeJS.Signals = 'SIGTERM'): void {
  if (!pid || pid <= 0) return;
  try { process.kill(-pid, kind); } catch { /* Process group already gone. */ }
  try { process.kill(pid, kind); } catch { /* Process already gone. */ }
}

// ---- Idle sleep prevention ------------------------------------------------------------------------------------------

/**
 * Prevents system idle sleep while active, tied to the engine process lifecycle so an engine crash or SIGKILL never
 * orphans the inhibitor; null where the machine has none.
 * macOS: `/usr/bin/caffeinate -i -w <pid>`.
 * Linux: `systemd-inhibit --what=idle --who=Poly --why=... --mode=block cat` with piped stdin (EOF on engine exit).
 */
export function keepAwake(reason: string): AwakeGuard | null {
  let child: ChildProcess | null = null;
  if (process.platform === 'darwin') child = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
  else {
    const inhibit = findInPath('systemd-inhibit');
    if (!inhibit) return null;
    child = spawn(inhibit, ['--what=idle', '--who=Poly', `--why=${reason}`, '--mode=block', 'cat'], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin?.on('error', () => {});
  }
  const owned = child;
  owned.on('error', error => console.error('Poly could not keep the machine awake:', error.message));
  owned.on('exit', () => { child = null; });
  return {
    get active() { return child !== null; },
    stop() {
      child = null;
      owned.stdin?.end();
      owned.kill('SIGTERM');
    },
  };
}

// ---- Shells, external terminal launch (macOS) -----------------------------------------------------------------------

/** Default interactive login shell for the host OS. */
export function defaultLoginShell(): string {
  const shell = process.env.SHELL;
  if (shell && path.isAbsolute(shell) && fs.existsSync(shell)) return shell;
  if (fs.existsSync('/bin/zsh')) return '/bin/zsh';
  if (fs.existsSync('/bin/bash')) return '/bin/bash';
  return '/bin/sh';
}

/** Arguments passed to start an interactive login shell. */
export function loginShellArgs(_program: string): string[] {
  return ['-l'];
}

/** Installed shells offered to the user, validated on disk rather than accepting arbitrary paths. */
export function registeredShells(): string[] {
  let registered: string[] = [];
  try {
    registered = fs.readFileSync('/etc/shells', 'utf8')
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.startsWith('/'));
  } catch {
    // Minimal Linux containers may lack /etc/shells; fall back to standard POSIX shells.
    registered = ['/bin/zsh', '/bin/bash', '/usr/bin/zsh', '/usr/bin/bash', '/bin/sh'];
  }
  return [...new Set([defaultLoginShell(), ...registered])].filter(file => isExecutableFile(file));
}

/** Shell command specification for running project cleanup scripts. */
export function cleanupShell(): CleanupShellSpec {
  const bash = fs.existsSync('/bin/bash') ? '/bin/bash' : (findInPath('bash') || '/bin/sh');
  return { program: bash, argsFor: script => ['-lc', script] };
}

/** Opens a temporary shell script in macOS Terminal.app or iTerm2. */
export async function openInTerminalApp(script: string, app: string): Promise<void> {
  if (process.platform !== 'darwin') {
    throw new Error(`Opening an external terminal editor is not supported on ${process.platform}.`);
  }
  const paths: Record<string, string[]> = {
    Terminal: ['/System/Applications/Utilities/Terminal.app'],
    iTerm: ['/Applications/iTerm.app', '/Applications/iTerm2.app', path.join(os.homedir(), 'Applications/iTerm.app')],
  };
  if (!paths[app]?.some(file => fs.existsSync(file))) {
    throw new Error('Choose an installed Terminal or iTerm2 on this Mac.');
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-editor-'));
  const file = path.join(directory, 'Open.command');
  try {
    fs.writeFileSync(file, '#!/bin/sh\nrm -f -- "$0"\nrmdir -- "$(dirname -- "$0")"\n' + script + '\n', { mode: 0o700 });
    await execFileAsync('/usr/bin/open', ['-a', app, file], { timeout: 10_000 });
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

// ---- OpenSSH ControlMaster / ControlPath support --------------------------------------------------------------------

const POSIX_CONTROL_BASE = '/tmp';

/** OpenSSH multiplexed control socket capability for macOS & Linux: validates sticky-bit `/tmp` and mode-0700 socket dir. */
export function sshControlSocketSupport(): SshControlSupport {
  return {
    baseDir: POSIX_CONTROL_BASE,
    validateDir(folder: string, uid: number): void {
      const base = fs.lstatSync(fs.realpathSync(POSIX_CONTROL_BASE));
      if (!base.isDirectory() || base.uid !== 0 || !(base.mode & 0o1000)) {
        throw new Error(`${POSIX_CONTROL_BASE} is not the system’s shared temporary folder, so ssh’s control socket can’t go there.`);
      }
      try {
        fs.mkdirSync(folder, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const own = fs.lstatSync(folder);
      if (!own.isDirectory() || own.uid !== uid || (own.mode & 0o7777) !== 0o700) {
        throw new Error(`${folder} is not a folder of this account’s alone (mode 700), so ssh’s control socket can’t go there.`);
      }
    },
    controlOptions(controlPath: string): string[] {
      return ['-o', 'ControlMaster=auto', '-o', `ControlPath=${controlPath}`, '-o', 'ControlPersist=600'];
    },
  };
}
