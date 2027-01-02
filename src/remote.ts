// Another machine of the user's, reached with the system's `ssh` and `scp`, found on the login shell's `PATH` as the
// CLIs are (`findCommand`), with the user's own SSH configuration, which `ssh` reads and Poly never does (nothing under
// `~/.ssh` is read). Every call adds seven options: `-o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15
// -o ServerAliveCountMax=4 -o ControlMaster=auto -o ControlPath=/tmp/poly-ssh-<uid>/<16 hex>-%C -o ControlPersist=600`,
// and every `ssh` (the copied sign-in command too) an eighth, `-o ClearAllForwardings=yes`, so that the `ssh` process
// forwards no port regardless of the user's own configuration for that host; `scp` sets that option itself
// (`man ssh_config`), so it takes the seven. Then `--`, then the host: no `-L`, `-R`, `-D`, `-A` or `-X`;
// `/tmp/poly-ssh-<uid>/` is mode 700 (`CONTROL_BASE`).
// On the machine Poly runs its own engine, `server/remote-holder.ts --remote <connection id>`, reached through a thin
// `server/remote-bridge.ts` on `ssh`'s input and output, both from `~/.poly/engine/<version>/`
// (the version is the first 12 hex of the SHA-256 of `package.json`, `package-lock.json`, `src/` and `server/`;
// installed by `scp`, with `node_modules` symlinked to `~/.poly/deps/<node>-<depsHash>/node_modules` cached by Node
// build + `package.json`/`package-lock.json` hash so code-only updates skip `npm ci`), with Poly's own Node.js,
// `~/.poly/node/node-v26.7.0-<build>/` (downloaded there from nodejs.org with `curl` or `wget`, checked against its
// pinned SHA-256, unpacked with `tar`; the machine's own Node.js, if any, is never used), started as
// `ssh … -- {host} 'exec "$SHELL" -lc "exec ~/.poly/node/<node>/bin/node
// ~/.poly/engine/<version>/server/remote-bridge.ts --remote <id> --version <version>"'`. Poly's Node.js is named by its
// path and put on no `PATH` the engine hands on: the login shell's environment reaches the user's CLIs as in a terminal.
// Only a cold dependency install runs `npm ci` with it first on `PATH`, so that `node-pty` is built for the Node.js
// that loads it, against its own headers (`npm_config_nodedir`, which node-gyp reads, `lib/node-gyp.js:124-157`,
// `lib/configure.js:56-59`), with npm's temporary cache inside the partial deps folder and removed once installed:
// nothing is written outside `~/.poly/` there.
// Its wire protocol matches the app's stdio pipe: a request goes as one line and its answer comes back as one; its
// events come as `{"event", "data"}` lines; a line that is not JSON goes to the log; its stderr goes to this engine's
// log with "[{name}]" before each line. This engine writes `{"ping":n}` to it every 5 s, and the bridge ends 60 s after
// the last bytes it received (paused during holder backpressure); the holder and its turns and terminals stay (`server/remote-holder.ts`).
// Merging answers across machines is `server/routes.ts`'s job; carrying them over SSH is this file's, paired with
// `server/remote-bridge.ts`.
//
// Design inspirations: the options, the private ControlPath, `scp` with the same, and the sign-in made once in a
// terminal over that ControlPath follow Herdr (`src/remote/attach.rs:1403-1462`, `:793-815`; `connecting-machines.mdx:14-16`).
// Which `ssh` words need a sign-in follow Herdr's `ssh_error_requires_authentication` (`attach.rs:745-760`), including
// a new host key, since `BatchMode=yes` refuses a key not yet known and the sign-in command asks for it; a key that
// changed is not, as Herdr has it. The retries follow Herdr's supervisor (`src/client/endpoint/supervisor.rs:11-17`,
// `:280-313`, `:563-570`): 0.5 s doubling to 120 s, the count starting over after a connection held 60 s, and 2 min,
// 5 min, then 10 min while it needs a sign-in (avoiding fail2ban lockouts, resetting on connect or manual retry). The time a command gets follows Herdr's 15 s for a background `ssh` command and 3 s for a control
// command (`attach.rs:35`, `:37`). Installing its own back end at the Mac's version where missing and carrying it on
// `ssh`'s standard input and output follows Zed (`crates/remote/src/transport/ssh.rs:571-704`, `:1018-1149`). The Node.js
// it runs on, pinned with its hashes, downloaded on the machine, checked before it is unpacked, and kept apart from the
// machine's own, follows Orca (`src/shared/node-runtime/node-runtime-pin.ts:77-134`;
// `remote-node-runtime-host-download.ts:45-105`; `orcad-remote-node-runtime.ts:148-185`), with `uname -sm` read as Orca
// reads it (`ssh-remote-platform.ts:9-38`); `curl`, else `wget`, with a 10 s connect timeout and one try, and a folder
// renamed into place once whole follow Zed (`ssh.rs:1151-1249`, `:1309-1342`). A problem that needs the user (the
// install) waits for Connect; the lock there held by another Poly is tried again by itself.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, type Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { findCommand } from './binaries.ts';
import { connectionArgs, type ConnectionOptions } from './final-machines/connections.ts';
import { commitDownloadTemp, resolveDownloadPlan, type DownloadOptions, type DownloadPlan } from './final-machines/downloads.ts';
import { eachLine, LineWriter } from './final-machines/lines.ts';
import { classifyRemoteRequest, needsSignIn, nodeBuild, scpTarget } from './final-machines/remote-policy.ts';
import { moveToTrash, sshControlSocketSupport } from './platform/index.ts';
import { withState } from './services/chat-state.ts';
import {
  PolyError, type Connection, type ConnectionLinger, type ConnectionState, type ConnectionStatus, type EngineEvent, 
  type RelayReply, type RemoteMailboxRequest, type Remotes, type SettingsPatch, type Reached,
} from './contract.ts';

export { commitDownloadTemp, resolveDownloadPlan, type DownloadOptions, type DownloadPlan };

// Files carried to and from a machine by the system's `scp`.
declare module './contract.ts' {
  interface Remotes {
    /** A file or folder of the machine copied locally by `scp` to `destination`, `folder`, or `~/Downloads`. */
    download(id: string, remotePath: string, options?: DownloadOptions): Promise<{ path: string }>;
    /** Files of this Mac dropped on a chat of the machine, copied there by `scp` into a folder of their own
     *  under its `~/.poly/drops/`, so that nothing there is written over; their paths there, for the message. */
    upload(id: string, localPaths: string[]): Promise<{ paths: string[]; dropDir?: string }>;
    /** Removes a temporary `~/.poly/drops/<uuid>` staging folder on the connected remote machine. */
    cleanupDrop(id: string, relativeDropDir: string): Promise<void>;
    /** A GET may carry the page's `Range` (`server/routes.ts`, `carried`). */
    request(id: string, request: { method: 'GET' | 'POST'; path: string; body?: string; range?: string }): Promise<RelayReply>;
  }
  interface RelayReply {
    /** The headers that machine's engine gave its answer. */
    headers?: Record<string, string>;
    /** An answer that engine sent in pieces (`server/stdio.ts`): its bytes as they come, `body` then empty. Whoever takes
     *  it reads it to its end or destroys it, which tells that engine to stop. */
    pieces?: Readable;
  }
}

/** The checkout this engine runs from: what is copied to another machine, and hashed for its version. */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCES = ['package.json', 'package-lock.json', 'src', 'server'];
/**
 * Poly's own Node.js on another machine, matching `package.json`'s `engines.node` (">=26.7"): one nodejs.org archive
 * per build, with its SHA-256 from `https://nodejs.org/dist/v26.7.0/SHASUMS256.txt`, pinned as Orca pins its runtime
 * (`src/shared/node-runtime/node-runtime-pin.ts:77-134`). Each needs glibc 2.28 or later on Linux and macOS 13.5 or
 * later (Node.js 26.7.0's `BUILDING.md:109-121`).
 */
const NODE_VERSION = '26.7.0';
const NODE_SHA256: Record<string, string> = {
  'linux-x64': 'bd6b6c31e377bad9ad579bed72e5bc11f4c879ac9452ad51d30e646ea3d828df',
  'linux-arm64': '925aa6157dd37542d0d7f2e28b7bf61e7b39284411210b0498bc3788db4aef68',
  'darwin-x64': 'f279d1ed28ce57f7788bf23435d2ad7fdd7438904ad5c4d8a1081a7cde3d4b96',
  'darwin-arm64': '7ee659a7768e641bbfd5360940660b8e8fd0052f77488f365562bac522fc15d4',
};
/** The folder of a build's Node.js under `~/.poly/node/`: the archive's own top folder, its version and build. */
const nodeName = (build: string) => `node-v${NODE_VERSION}-${build}`;
/** The folder of cached `node_modules` under `~/.poly/deps/`: Node build (ABI/arch for `node-pty`) + lockfile hash. */
const depsName = (build: string, hash: string) => `${nodeName(build)}-${hash}`;
const HEARTBEAT = 5_000;
/** An update that did not go in, for something only that machine's engine knows of (an open shell), is tried again after. */
const UPDATE_AGAIN = 600_000;
const CHECK_TIME = 15_000;
const DETACH_TIME = 1_500;
const WAKE_TICK_MS = 2_000;
const WAKE_JUMP_MS = 4_000;
const PONG_TIMEOUT_MS = 3_000;
const SETTINGS_SYNC_TIMEOUT_MS = 15_000;
const UNCACHEABLE_POST = /^\/api\/terminals\/[^/]+\/(?:write|resize)$/;
const REUSE_REQUEST_ID = /^\/api\/chats\/[^/]+\/(?:send|edit|answer)$/;
/**
 * Ending a machine (`end`): a detach (Quit, Disconnect) closes the bridge's input and gives it `DETACH_TIME`; a stop
 * (Remove) sends `{"control":"shutdown"}` and gives the holder `END_TIME` to stop its work; then its `ssh` `KILL_TIME`
 * after SIGTERM, and `ssh -O exit` `CONTROL_TIME`: 9 s at worst, all machines at once and beside this engine's own
 * end, inside the 15 s after which the app kills this engine (`macos/Poly/Engine.swift`, `stop`). The bridge there
 * needs none of it to end: once its input closes, or the master's going ends its session, it exits, and with a link
 * already dead it ends 60 s after the last line. The holder keeps the turns and terminals running until
 * `{"control":"shutdown"}`, 10 min after it is left detached and idle (`server/remote-holder.ts`), or its host stops it
 * (SIGTERM, e.g. a user manager that stops at logout without lingering, `server/remote-linger.ts`). The wait is for a
 * holder told to stop, which ends in the usual second, so that one turned off and on again is not refused by its own
 * lock ("In use").
 */
const END_TIME = 5_000;
const KILL_TIME = 1_000;
const CONTROL_TIME = 3_000;
/**
 * Where the control sockets go, as Herdr puts its own (`src/platform/unix_common.rs`, `shared_ssh_control_path` and
 * `validate_shared_ssh_dir`): `/tmp/poly-ssh-<uid>/`, by `/tmp`'s short name (on macOS it leads to `/private/tmp`, and
 * the system's temporary folder there is 48 bytes), so that the socket's path fits whatever the data folder's path:
 * `/tmp/poly-ssh-`, a uid of at most 10 digits, `/`, 16 hex, `-` and `%C`'s 40 hex make at most 82 bytes, within macOS's
 * 104 for a socket's path less the 18 Orca keeps for the temporary name OpenSSH listens on before it moves its socket
 * into place (`src/main/ssh/system-transport/ssh-control-socket.ts:25-27`). `/tmp` is used only while it is the
 * system's, root's with the sticky bit, and the folder only while it is a folder (not a link) of this account's, mode
 * 700, as Herdr checks them; else the connection says so and no `ssh` starts. Each data folder has its own sockets in
 * it, the first 16 hex of the SHA-256 of its path before `%C`, as Herdr names each by its namespace, so that one Poly's
 * `ssh -O exit` never ends a master another Poly, on other data, still uses.
 */
const FIRST_RETRY = 500;
const LAST_RETRY = 120_000;
const HELD = 60_000;
/** Stall/unreachable budget for `reach` and `restart`; active updates/restarts extend up to their ceilings. */
const RESTART_TIME = 60_000;
const FORCE_RESTART_TIME = 180_000;
const UPDATE_TIME = 600_000;
/** Upstream request chunking: large bodies split into 64 KiB pieces with at most 4 in flight (256 KiB). */
const UPLOAD_CHUNK = 64 * 1024;
const UPLOAD_WINDOW = 4;
/** How long after a link drops what is asked of the machine waits for it: as long as the page shows it as it was (`public/core.js`, `AWAY_AFTER`). */
const LINK_WAIT = 60_000;
const SIGN_IN_RETRIES = [120_000, 300_000, 600_000];
/** What is kept of a command's output: npm's last 40 lines go behind Details. */
const KEPT = 256 * 1024;
const TAIL = 40;

/** A value as a POSIX shell takes it: as it is where every character is plain, else in single quotes (Herdr's `shell_quote`). */
const quote = shellWord;
/** A command for the other machine, run by its account's login shell, as the Codex app starts its own there. */
const login = (script: string) => `exec "$SHELL" -lc ${shellWord(script, true)}`;

const lines = (text: string) => text.split(/\r?\n/).map(line => line.trimEnd()).filter(Boolean);
const lastLine = (text: string): string | null => lines(text).at(-1) ?? null;
/** POSIX shell-word formatter, shared by remote launch and resume commands. */
export function shellWord(value: string, always = false): string {
  return !always && /^[A-Za-z0-9@%_+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}
const tail = (text: string): string | null => lines(text).slice(-TAIL).join('\n') || null;

/**
 * The user, host name and port `ssh` would connect `host` with, from the user's configuration, as `ssh -G` prints
 * them, which connects to nothing; Zed asks `ssh -G` the same (`crates/remote/src/transport/ssh.rs:731-766`). Run when
 * adding a connection, with `BatchMode=yes` and `ClearAllForwardings=yes` (other options apply to live connections,
 * which this is not). Null where `ssh` is not found or cannot say.
 */
export function destination(host: string, options: ConnectionOptions = {}): Promise<string | null> {
  const ssh = findCommand('ssh');
  if (!ssh) return Promise.resolve(null);
  return new Promise(resolve => {
    execFile(ssh, [...connectionArgs(options), '-o', 'BatchMode=yes', '-o', 'ClearAllForwardings=yes', '-G', '--', host], { timeout: CONTROL_TIME }, (error, out) => {
      const value = (key: string) => lines(String(out)).find(line => line.startsWith(`${key} `))?.slice(key.length + 1);
      const [user, name, port] = ['user', 'hostname', 'port'].map(value);
      resolve(!error && user && name && port ? `${user}@${name}:${port}` : null);
    });
  });
}

/** The first 12 hex of the SHA-256 of the files the engine runs from, each with its path and size. */
function engineVersion(): string {
  const files: string[] = [];
  const walk = (relative: string) => {
    const stat = fs.lstatSync(path.join(ROOT, relative));
    if (stat.isDirectory()) for (const name of fs.readdirSync(path.join(ROOT, relative))) walk(path.posix.join(relative, name));
    else if (stat.isFile()) files.push(relative);
  };
  for (const source of SOURCES) walk(source);
  const hash = createHash('sha256');
  for (const file of files.sort()) {
    const data = fs.readFileSync(path.join(ROOT, file));
    hash.update(`${file}\0${data.length}\0`);
    hash.update(data);
  }
  return hash.digest('hex').slice(0, 12);
}

/** The first 12 hex of the SHA-256 of the production dependency graph (`package.json` + `package-lock.json`, ignoring
 *  Poly's own `"version"` bumps and `devDependencies`), keying `~/.poly/deps/` across code-only and release updates. */
function depsVersion(): string {
  const rawPkg = fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8');
  const rawLock = fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8');
  const pkg = JSON.parse(rawPkg) as Record<string, unknown>;
  const lock = JSON.parse(rawLock) as { lockfileVersion?: unknown; packages?: Record<string, Record<string, unknown>> };
  if (!lock.packages || typeof lock.packages !== 'object') {
    return createHash('sha256').update(rawPkg).update('\0').update(rawLock).digest('hex').slice(0, 12);
  }
  const prodPackages = Object.entries(lock.packages)
    .filter(([key, entry]) => key !== '' && !entry.dev && !entry.devOptional)
    .sort(([a], [b]) => a.localeCompare(b));
  return createHash('sha256').update(JSON.stringify({
    dependencies: pkg.dependencies ?? null,
    optionalDependencies: pkg.optionalDependencies ?? null,
    bundledDependencies: pkg.bundledDependencies ?? null,
    overrides: pkg.overrides ?? null,
    lockfileVersion: lock.lockfileVersion ?? null,
    packages: prodPackages,
  })).digest('hex').slice(0, 12);
}

interface Ran { code: number | null; out: string; err: string; all: string; late: boolean }

interface Machine {
  conn: Connection;
  state: ConnectionState;
  line: string | null;
  details: string | null;
  /** It has been Connected since it was turned on: a failure reads Reconnecting… and is tried again. */
  held: boolean;
  attempts: number;
  signInAttempts: number;
  readyAt: number;
  /** When its link last dropped. */
  droppedAt: number;
  timer: NodeJS.Timeout | null;
  /** Counts each attempt and each end: an attempt, or a process of one, from before the last of them changes nothing. */
  turn: number;
  busy: boolean;
  /** The check, the copy or the install now running. */
  step: ChildProcess | null;
  /** The `ssh` carrying the thin `remote-bridge.ts` attached to this machine's persistent holder. */
  engine: ChildProcess | null;
  writer: LineWriter | null;
  chunkedRequests: boolean;
  uploadInFlight: number;
  heartbeat: NodeJS.Timeout | null;
  pongTimer: NodeJS.Timeout | null;
  /** The last ping not answered yet; whether any byte came since the last beat; the beats running with a ping out and none. */
  pendingPing: number | null; heard: boolean; missedPongs: number;
  pending: Map<number, { resolve: (reply: RelayReply) => void; reject: (error: Error) => void; method: 'GET' | 'POST'; written: boolean }>;
  inflightGets: Map<string, Promise<RelayReply>>;
  /** The reads that end with no progress for `limit` ms: `since`, when each was asked or last got on (`connected`'s beat). */
  waits: Map<number, { limit: number; beats: number; end: () => void }>;
  /** The answers coming in pieces, by their ids: a file's bytes as a stream, JSON gathered whole. */
  streams: Map<number, PassThrough | { chunks: Buffer[]; done: (error: Error | null) => void }>;
  next: number;
  /** The chats whose turn runs there, as its engine last said. */
  running: Set<string>;
  /** Force restart: the next bridge ends the holder there if it gives no answer on its own socket; Update now: if it is another version (`restart`). */
  restart: false | '--restart' | '--update';
  restartSeq: number;
  restartToken: number;
  /** The bridge there is up, and the holder has given it no answer (`remote-bridge.ts`, `silent`). */
  silent: boolean;
  /** An `ssh` was started for it in this run, so a control master may stand in `/tmp/poly-ssh-<uid>/`. */
  mastered: boolean;
  /** Its home folder, as the last check read it; the copies to and from it now running. */
  home: string | null; transfers: Set<ChildProcess>;
  /** Remote holder session resume tracking (`bootId`, last seen `eventId`) and host metadata. */
  bootId: string | null; lastEventId: number; linger: ConnectionLinger | null; upgradePending: boolean;
  /** The Poly version its engine runs, as its bridge read it. */
  version: string | null; updateAt: number;
  /** Settings writes are serialized so an older save can never arrive after a newer one. */
  settingsSync: Promise<void>; settingsApplied: SettingsPatch | null;
}

// Answers that can name a chat or a terminal this engine has not heard of: the project list, a project's chats and a
// new one, History's chats and a continue, search, and a chat's terminals (for `machineOf`). A chat's own records are
// not read for it: the chat was routed there by its machine already.
const NAMING = /^\/api\/(projects|compare|history\/(chats|continue|open)|search|chats\/[^/]+\/terminals|terminals)(\/|$)/;

/**
 * This engine's remote machines (`Remotes`, `src/contract.ts`). `dataDir` names the control sockets (`CONTROL_BASE`).
 * With `remote` (this engine runs on another machine itself) it connects to none, whatever it is given. Each connection
 * `on` connects in the background when `update` gives it, and again by itself after a drop (0.5 s, doubling to 120 s,
 * the count starting over after 60 s held; 2 min, 5 min, then 10 min while it needs a sign-in); each connect runs the check, installs
 * Poly's Node.js and the engine where missing, starts the engine, then gives it the `settings` fields. It learns which
 * machine holds each chat and terminal from what each engine answers and sends (`machineOf`), adds `connection` to each
 * `usage` event it passes on, and sends a `connection` event at each change of state.
 */
export function openRemotes(options: { dataDir: string; remote: string | null }): Remotes {
  const sshControl = sshControlSocketSupport();
  const uid = process.geteuid!();
  const sshDir = path.join(sshControl.baseDir, `poly-ssh-${uid}`);
  // Hex, `-` and `%C` only: nothing `ssh` reads as a token or quotes.
  const controlPath = `${sshDir}/${createHash('sha256').update(path.resolve(options.dataDir)).digest('hex').slice(0, 16)}-%C`;
  const OPTIONS = [
    '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4',
    ...sshControl.controlOptions(controlPath),
  ];
  // Every `ssh` Poly starts forwards no port, whatever the user's configuration says for that host:
  // OpenSSH's own option clears them. `scp` sets it by itself (`man ssh_config`, ClearAllForwardings), so it is not given there.
  const SSH_OPTIONS = [...OPTIONS, '-o', 'ClearAllForwardings=yes'];
  /** The command the user runs once in a terminal; its connection then serves Poly's next try. */
  const signIn = (conn: Connection) => {
    const control = ` -o ControlMaster=auto -o ControlPersist=600 -o ControlPath='${controlPath.replace(/'/g, `'\\''`)}'`;
    return `ssh -f -N ${connectionArgs(conn).map(word => quote(word)).join(' ')}${control} -o ClearAllForwardings=yes -- ${quote(conn.host)}`;
  };

  const machines = new Map<string, Machine>();
  let order: string[] = [];
  const endings = new Map<string, Promise<void>>();
  // Which machine holds each chat and terminal, kept for the launch as the list's last chats are (`server/routes.ts`,
  // `lastListed`), a removed connection's too, so that every chat the list shows is placed, after Undo as before.
  const chats = new Map<string, string>();
  const terminals = new Map<string, string>();
  const terminalChats = new Map<string, string>();
  /** The shells Settings opened on a machine an update waits for: how much each has written, and since when no more. */
  const hostShells = new Map<string, { seq: number; at: number }>();
  const compareGroups = new Map<string, string>();
  const listeners = new Set<(event: EngineEvent) => void>();
  const watchers = new Set<() => void>();
  let mailboxHandler: ((connectionId: string, request: RemoteMailboxRequest) => Promise<unknown>) | null = null;
  let fields: SettingsPatch | null = null;
  let version: string | null = null;
  let depsHash: string | null = null;
  let closed = false;
  let pingSeq = 0;

  function emit(event: EngineEvent): void {
    for (const listener of [...listeners]) {
      try { listener(event); } catch (error) { console.error('A Poly listener failed:', error); }
    }
  }
  const status = (m: Machine): ConnectionStatus => ({
    ...m.conn,
    state: m.state,
    line: m.line,
    details: m.details,
    signIn: signIn(m.conn),
    ...(m.linger !== null ? { linger: m.linger } : {}),
    ...(m.upgradePending ? { upgradePending: true } : {}),
    ...(m.version !== null ? { version: m.version } : {}),
    ...(m.silent ? { silent: true } : {}),
  });
  const poke = () => {
    for (const watch of [...watchers]) watch();
  };
  const changed = (m: Machine) => {
    emit({ type: 'connection', status: status(m) });
    poke();
  };
  function set(m: Machine, state: ConnectionState, line: string | null = null, details: string | null = null): void {
    if (m.state === state && m.line === line && m.details === details) return;
    if (m.state === 'connected' && state === 'reconnecting') m.droppedAt = performance.now();
    m.state = state;
    m.line = line;
    m.details = details;
    changed(m);
  }
  const notConnected = (m: Machine) => new PolyError('unavailable', `${m.conn.name} is not connected.`);
  /** Resolves once a machine whose link just dropped is Connected again; at once for any other, and at `LINK_WAIT`. */
  function linked(m: Machine): Promise<void> {
    const left = m.droppedAt + LINK_WAIT - performance.now();
    if (m.state !== 'reconnecting' || left <= 0) return Promise.resolve();
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); listeners.delete(look); resolve(); };
      const look = () => { if (m.state !== 'reconnecting') done(); };
      const timer = setTimeout(done, left);
      listeners.add(look);
    });
  }
  /** A machine that is Connected, for a copy to or from it; refused as a request to it is refused. */
  function connectedMachine(id: string): Machine {
    const m = machines.get(id);
    if (!m) throw new PolyError('not-found', 'No such connection.');
    if (m.state !== 'connected' || !m.engine) throw notConnected(m);
    return m;
  }

  function machine(conn: Connection): Machine {
    return {
      conn: { ...conn }, state: 'off', line: null, details: null, held: false, attempts: 0, signInAttempts: 0, readyAt: 0, droppedAt: -Infinity, timer: null, turn: 0,
      busy: false, step: null, engine: null, writer: null, chunkedRequests: false, uploadInFlight: 0, heartbeat: null, pongTimer: null, pendingPing: null, heard: false, missedPongs: 0, pending: new Map(), inflightGets: new Map(), waits: new Map(), streams: new Map(), next: 0, running: new Set(), restart: false, restartSeq: 0, restartToken: 0, silent: false, mastered: false,
      home: null, transfers: new Set(), bootId: null, lastEventId: 0, linger: null, upgradePending: false, version: null, updateAt: 0,
      settingsSync: Promise.resolve(), settingsApplied: null,
    };
  }

  /** One command for the machine, its output kept; `time` ends it, as Herdr bounds a background `ssh` command. With
   *  `transfer`, a copy beside the connection's own steps, ended with the connection all the same (`end`). */
  function run(m: Machine, file: string, args: string[], { cwd, time, transfer = false }: { cwd?: string; time?: number; transfer?: boolean } = {}): Promise<Ran> {
    return new Promise(resolve => {
      const ran: Ran = { code: null, out: '', err: '', all: '', late: false };
      const child = spawn(file, [...connectionArgs(m.conn), ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
      if (transfer) { m.transfers.add(child); child.once('close', () => m.transfers.delete(child)); } else m.step = child;
      m.mastered = true;
      child.stdout.setEncoding('utf8').on('data', (text: string) => { ran.out = (ran.out + text).slice(-KEPT); ran.all = (ran.all + text).slice(-KEPT); });
      child.stderr.setEncoding('utf8').on('data', (text: string) => { ran.err = (ran.err + text).slice(-KEPT); ran.all = (ran.all + text).slice(-KEPT); });
      const timer = time ? setTimeout(() => { ran.late = true; child.kill('SIGTERM'); }, time) : null;
      let settled = false;
      const settle = (code: number | null) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (m.step === child) m.step = null;
        ran.code = code;
        resolve(ran);
      };
      child.on('error', error => { ran.err += `${error.message}\n`; settle(null); });
      child.on('close', code => settle(code));
    });
  }

  /** `ssh -O exit` on the machine's control master, once its engine has ended. */
  function exitMaster(m: Machine): Promise<void> {
    const ssh = findCommand('ssh');
    if (!ssh || !m.mastered) return Promise.resolve();
    m.mastered = false;
    return new Promise(resolve => {
      const child = spawn(ssh, [...connectionArgs(m.conn), ...SSH_OPTIONS, '-O', 'exit', '--', m.conn.host], { stdio: 'ignore' });
      // Bounded by its own timer, not by its `close`, which a wedged `ssh` might never give.
      const timer = setTimeout(() => { child.kill('SIGTERM'); resolve(); }, CONTROL_TIME);
      const done = () => { clearTimeout(timer); resolve(); };
      child.on('error', done);
      child.on('close', done);
    });
  }

  function stopHeartbeat(m: Machine): void {
    if (m.heartbeat) clearInterval(m.heartbeat);
    m.heartbeat = null; m.pendingPing = null; m.missedPongs = 0; m.heard = false;
  }
  function clearPongTimer(m: Machine): void {
    if (m.pongTimer) clearTimeout(m.pongTimer);
    m.pongTimer = null;
  }
  function refusePending(m: Machine): void {
    const unavailable = notConnected(m);
    for (const entry of m.pending.values()) {
      if (entry.method === 'POST' && entry.written) {
        entry.reject(new PolyError('uncertain', `The connection to ${m.conn.name} dropped before Poly received the answer. Retry to safely check or resend.`));
      } else {
        entry.reject(unavailable);
      }
    }
    m.pending.clear();
    m.inflightGets.clear();
    // An answer cut off with its link fails where it is read, never ends as if it were whole.
    const streams = [...m.streams.values()];
    m.streams.clear();
    for (const stream of streams) if (stream instanceof PassThrough) stream.destroy(unavailable); else stream.done(unavailable);
  }

  function execSsh(ssh: string, args: string[], timeoutMs: number): Promise<{ code: number | null; out: string }> {
    return new Promise(resolve => {
      execFile(ssh, args, { timeout: timeoutMs, encoding: 'utf8' }, (error, stdout) => {
        const code = !error ? 0 : typeof error.code === 'number' ? error.code : null;
        resolve({ code, out: String(stdout ?? '') });
      });
    });
  }

  /**
   * Detects and retires a dead/wedged shared OpenSSH ControlMaster socket before reconnecting (Herdr 5-step flow):
   * 1) `ssh -G` resolves the concrete `ControlPath`; 2) verify it lives inside Poly's mode-0700 `sshDir`;
   * 3) hardlink the socket inode into a private `0700` pin directory; 4) probe the master through the pin alias;
   * 5) if the master probe fails and a fresh non-multiplexed probe succeeds (same inode), stop the dead master.
   */
  async function retireDeadMaster(m: Machine, ssh: string): Promise<void> {
    let dirReal: string;
    try { dirReal = fs.realpathSync(sshDir); } catch { return; }
    const resolved = await execSsh(ssh, [...connectionArgs(m.conn), ...SSH_OPTIONS, '-G', '--', m.conn.host], CONTROL_TIME);
    if (resolved.code !== 0) return;
    const sockPath = lines(resolved.out).find(line => line.startsWith('controlpath '))?.slice('controlpath '.length).trim();
    if (!sockPath || sockPath === 'none') return;
    let origStat: fs.Stats;
    try {
      origStat = fs.lstatSync(sockPath);
      if (!origStat.isSocket()) return;
      if (fs.realpathSync(path.dirname(sockPath)) !== dirReal) return;
    } catch {
      return;
    }

    let pinDir: string;
    try {
      pinDir = fs.mkdtempSync(path.join(sshDir, '.pin-'));
      fs.chmodSync(pinDir, 0o700);
    } catch {
      return;
    }
    const pinPath = path.join(pinDir, 's');
    try {
      fs.linkSync(sockPath, pinPath);
      const sameInode = (): boolean => {
        try {
          const cur = fs.lstatSync(sockPath);
          return cur.isSocket() && cur.dev === origStat.dev && cur.ino === origStat.ino;
        } catch {
          return false;
        }
      };
      const masterProbe = await execSsh(ssh, [
        ...connectionArgs(m.conn), '-S', pinPath, '-o', 'ControlMaster=no', '-o', 'ProxyCommand=false',
        '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ClearAllForwardings=yes', '-T', '--', m.conn.host, 'exit',
      ], CHECK_TIME);
      if (masterProbe.code === 0 || !sameInode()) return;

      const freshProbe = await execSsh(ssh, [
        ...connectionArgs(m.conn), '-o', 'ControlPath=none', '-o', 'ControlMaster=no',
        '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ClearAllForwardings=yes', '-T', '--', m.conn.host, 'exit',
      ], CHECK_TIME);
      if (freshProbe.code !== 0 || !sameInode()) return;

      await execSsh(ssh, [
        ...connectionArgs(m.conn), '-S', pinPath, '-o', 'ControlMaster=no', '-O', 'stop', '--', m.conn.host,
      ], CONTROL_TIME);
    } catch {
      /* Socket disappeared or changed concurrently; proceed with normal connect. */
    } finally {
      fs.rmSync(pinDir, { recursive: true, force: true });
    }
  }

  /**
   * Detaches the SSH bridge (leaving the persistent remote holder alive) or, when `stop` is true, sends
   * `{"control":"shutdown"}` first so the remote holder stops its running work cleanly, then exits the control master.
   */
  async function end(m: Machine, { stop = false }: { stop?: boolean } = {}): Promise<void> {
    m.turn++;
    m.busy = false;
    if (m.timer) clearTimeout(m.timer);
    m.timer = null;
    m.silent = false;
    m.restart = false;
    m.restartToken = 0;
    stopHeartbeat(m);
    clearPongTimer(m);
    const step = m.step;
    step?.kill('SIGTERM');
    m.step = null;
    for (const copy of m.transfers) copy.kill('SIGTERM');
    const prevWriter = m.writer;
    m.writer = null;
    m.chunkedRequests = false;
    m.uploadInFlight = 0;
    prevWriter?.close();
    refusePending(m);
    m.running.clear();
    if (stop) {
      m.bootId = null;
      m.lastEventId = 0;
      m.linger = null;
      m.upgradePending = false;
    }
    const child = m.engine;
    m.engine = null;
    poke();
    if (child && child.exitCode === null && child.signalCode === null) {
      const gone = new Promise<void>(resolve => child.once('close', () => resolve()));
      const wait = (time: number) => new Promise<boolean>(resolve => { const timer = setTimeout(() => resolve(false), time); void gone.then(() => { clearTimeout(timer); resolve(true); }); });
      if (stop) {
        if (child.stdin?.writable) {
          try { child.stdin.write('{"control":"shutdown"}\n'); } catch { /* ignore */ }
        }
        if (!await wait(END_TIME)) {
          child.stdin?.end();
          child.kill('SIGTERM');
          await wait(KILL_TIME);
        }
      } else {
        child.stdin?.end();
        if (!await wait(DETACH_TIME)) {
          child.kill('SIGTERM');
          await wait(KILL_TIME);
        }
      }
    }
    // The `ssh` ended above is waited for, as Zed waits for the one it kills (`crates/remote/src/transport/ssh.rs:434-435`):
    // a master it was setting up listens on its ControlPath before it goes to the background, so once that `ssh` has gone,
    // `ssh -O exit` reaches any master it left.
    if (step && step.exitCode === null && step.signalCode === null) {
      await new Promise<void>(resolve => { const timer = setTimeout(resolve, KILL_TIME); step.once('exit', () => { clearTimeout(timer); resolve(); }); });
    }
    await exitMaster(m);
  }
  function ending(m: Machine, stop = false): void {
    const id = m.conn.id;
    const done: Promise<void> = end(m, { stop }).catch(error => console.error(`[${m.conn.name}] Ending its connection failed:`, error))
      .finally(() => { if (endings.get(id) === done) endings.delete(id); });
    endings.set(id, done);
  }

  /** The next try, on Herdr's ladder; a connection that held 60 s starts the count again. */
  function retry(m: Machine, delay?: number): void {
    if (closed || !m.conn.on) return;
    if (delay === undefined) {
      m.attempts += 1;
      delay = Math.min(FIRST_RETRY * 2 ** Math.min(m.attempts - 1, 8), LAST_RETRY);
    }
    if (m.timer) clearTimeout(m.timer);
    m.timer = setTimeout(() => { m.timer = null; void attempt(m, null); }, delay);
    m.timer.unref();
  }

  /** An `ssh` that did not get through, or a shell there that did not run: sign-in if needed, else Can't connect, or Reconnecting while held. */
  function unreached(m: Machine, ran: Ran): void {
    const words = ran.err;
    if (needsSignIn(words)) {
      const delay = SIGN_IN_RETRIES[Math.min(m.signInAttempts, SIGN_IN_RETRIES.length - 1)];
      m.signInAttempts += 1;
      set(m, 'sign-in', null, tail(words));
      retry(m, delay);
      return;
    }
    const line = lastLine(words) ?? (ran.late ? `${m.conn.host} did not answer in ${CHECK_TIME / 1000} s.` : `ssh ended with ${ran.code ?? 'a signal'}.`);
    if (m.held) set(m, 'reconnecting', null, tail(words) ?? line);
    else set(m, 'cannot-connect', line, tail(words) ?? line);
    retry(m);
  }

  /** Runs the check, installs Poly's Node.js and this version of the engine where missing, then starts the engine. */
  async function attempt(m: Machine, show: ConnectionState | null): Promise<void> {
    if (closed || options.remote !== null || !m.conn.on || m.busy || m.engine) return;
    const turn = ++m.turn;
    const stale = () => closed || m.turn !== turn;
    m.busy = true;
    if (m.timer) clearTimeout(m.timer);
    m.timer = null;
    if (show) set(m, show);
    try {
      await endings.get(m.conn.id);
      if (stale()) return;
      const host = m.conn.host;
      const ssh = findCommand('ssh');
      if (!ssh) {
        set(m, 'cannot-connect', 'ssh is not on the login shell’s PATH.');
        return;
      }
      // Made again at each connect: the system may clear `/tmp`, and OpenSSH cannot listen in a folder that is gone.
      sshControl.validateDir(sshDir, uid);
      // Retire any dead shared SSH master socket (e.g. after laptop sleep or network switch) before probing.
      await retireDeadMaster(m, ssh);
      if (stale()) return;
      // Taken at the first connect, which for a connection kept on is the engine's start: so no Mac with no connection
      // reads its files for it, and the files copied are the ones the version names.
      version ??= engineVersion();
      depsHash ??= depsVersion();
      const folder = `~/.poly/engine/${version}`;
      // One round trip: the home, the system and processor, which of Poly's Node.js builds and whether this engine
      // (with an intact `node_modules` directory or symlink target) are there, and which download tool. The machine's
      // own `node` is not asked about: it is never used.
      const nodes = Object.keys(NODE_SHA256).map(build => `test -d ~/.poly/node/${nodeName(build)} && echo "POLY-NODE ${build}"`);
      const check = await run(m, ssh, [...SSH_OPTIONS, '--', host, login([
        'echo "POLY-HOME $HOME"', 'echo POLY-SYSTEM', 'uname -sm', ...nodes,
        `test -f ${folder}/server/remote-bridge.ts && test -d ${folder}/node_modules && echo POLY-INSTALLED`,
        'command -v curl >/dev/null && echo POLY-CURL', 'command -v wget >/dev/null && echo POLY-WGET', 'echo POLY-DONE',
      ].join('; '))], { time: CHECK_TIME });
      if (stale()) return;
      const said = lines(check.out);
      if (check.code !== 0 || !said.includes('POLY-DONE')) return unreached(m, check);
      const after = (marker: string) => { const at = said.indexOf(marker); const next = at >= 0 ? said[at + 1] : undefined; return next && !next.startsWith('POLY-') ? next : null; };
      const home = said.find(line => line.startsWith('POLY-HOME '))?.slice('POLY-HOME '.length) ?? '';
      const system = after('POLY-SYSTEM');
      m.home = home || null;
      const build = nodeBuild(system);
      // A system or processor nodejs.org has no build of the four for: said in plain words, and nothing is installed.
      if (!build) return set(m, 'needs-node', `Poly has no Node.js for ${system ?? 'this system'}.`, null);
      const name = nodeName(build);
      const there = said.includes(`POLY-NODE ${build}`);
      const installed = said.includes('POLY-INSTALLED');
      if (!there || !installed) set(m, 'installing');
      if (!there) {
        // One command over the same `ssh`: the archive downloaded into a `.partial` folder, its SHA-256 checked
        // before anything is unpacked, unpacked there, and the folder renamed into place only once whole, so an
        // interrupted download leaves nothing a later check takes for Poly's Node.js (Zed's order, `ssh.rs:1018-1149`).
        const url = `https://nodejs.org/dist/v${NODE_VERSION}/${name}.tar.gz`;
        const fetch = said.includes('POLY-CURL') ? `curl -fsSL --connect-timeout 10 -o node.tar.gz ${url}`
          : said.includes('POLY-WGET') ? `wget -nv --connect-timeout=10 --tries=1 -O node.tar.gz ${url}` : null;
        if (!fetch) return set(m, 'install-failed', null, `Neither curl nor wget is on the login shell’s PATH on ${m.conn.name}.`);
        const sum = build.startsWith('darwin') ? 'shasum -a 256' : 'sha256sum';
        const download = await run(m, ssh, [...SSH_OPTIONS, '--', host, login(
          `mkdir -p ~/.poly/node && cd ~/.poly/node && rm -rf ${name}.partial && mkdir ${name}.partial && cd ${name}.partial && ${fetch} && echo "${NODE_SHA256[build]}  node.tar.gz" | ${sum} -c - && tar --strip-components 1 -xzf node.tar.gz && rm node.tar.gz && cd .. && mv ${name}.partial ${name}`,
        )]);
        if (stale()) return;
        if (download.code === 255) return unreached(m, download);
        if (download.code !== 0) return set(m, 'install-failed', null, tail(download.all));
      }
      if (!installed) {
        const partialTag = randomUUID().slice(0, 8);
        const partialName = `${version}.partial-${partialTag}`;
        const partial = `$HOME/.poly/engine/${partialName}`;
        const engineDir = `$HOME/.poly/engine/${version}`;
        const deps = depsName(build, depsHash);
        const depsPartialName = `${deps}.partial-${partialTag}`;
        const depsPartial = `$HOME/.poly/deps/${depsPartialName}`;
        const depsDir = `$HOME/.poly/deps/${deps}`;
        const prepare = await run(m, ssh, [...SSH_OPTIONS, '--', host, login(`rm -rf "${partial}" && mkdir -p "${partial}"`)]);
        if (stale()) return;
        if (prepare.code === 255) return unreached(m, prepare);
        if (prepare.code !== 0) return set(m, 'install-failed', null, tail(prepare.all));
        const scp = findCommand('scp');
        if (!scp) return set(m, 'install-failed', null, 'scp is not on the login shell’s PATH.');
        const copy = await run(m, scp, ['-r', ...OPTIONS, '--', ...SOURCES, scpTarget(host, home, `.poly/engine/${partialName}/`)], { cwd: ROOT });
        if (stale()) return;
        if (copy.code !== 0) return set(m, 'install-failed', null, tail(copy.all));
        // Dependencies live in `~/.poly/deps/<node>-<depsHash>/node_modules` and are symlinked into each engine version
        // so code-only updates skip `npm ci`. On a cold deps miss, Poly's Node.js leads `PATH` here and nowhere else,
        // with its own npm named by path, so `node-pty` builds for the Node.js that loads it against its own headers
        // (`npm_config_nodedir`); npm's temp cache stays inside the partial deps folder and is deleted once installed.
        const own = `$HOME/.poly/node/${name}`;
        const installScript = [
          'set -e',
          `if [ ! -d "${depsDir}/node_modules" ]; then`,
          `  rm -rf "${depsPartial}" && mkdir -p "${depsPartial}"`,
          `  cp "${partial}/package.json" "${partial}/package-lock.json" "${depsPartial}/"`,
          `  if ! (cd "${depsPartial}" && PATH="${own}/bin:$PATH" npm_config_nodedir="${own}" npm_config_cache="${depsPartial}/.npm" "${own}/bin/npm" ci --omit=dev --omit=peer --no-audit --no-fund); then`,
          `    rm -rf "${depsPartial}" "${partial}"; exit 1`,
          '  fi',
          `  rm -rf "${depsPartial}/.npm"`,
          `  if [ ! -d "${depsDir}/node_modules" ]; then`,
          `    mv "${depsPartial}" "${depsDir}" 2>/dev/null || true`,
          `    if [ ! -d "${depsDir}/node_modules" ]; then`,
          `      if [ -d "${depsDir}/${depsPartialName}/node_modules" ]; then`,
          `        mv "${depsDir}/${depsPartialName}" "${depsPartial}"`,
          '      fi',
          `      if [ ! -d "${depsDir}/node_modules" ] && { [ -e "${depsDir}" ] || [ -L "${depsDir}" ]; }; then`,
          `        mv "${depsDir}" "${depsDir}.partial-broken-${partialTag}" 2>/dev/null || rm -rf "${depsDir}"`,
          `        rm -rf "${depsDir}.partial-broken-${partialTag}"`,
          '      fi',
          `      mv "${depsPartial}" "${depsDir}" || test -d "${depsDir}/node_modules"`,
          '    fi',
          '  fi',
          `  rm -rf "${depsDir}/${depsPartialName}" "${depsPartial}"`,
          `  test -d "${depsDir}/node_modules"`,
          'fi',
          `ln -s "../../deps/${deps}/node_modules" "${partial}/node_modules"`,
          `if [ ! -f "${engineDir}/server/remote-bridge.ts" ] || [ ! -d "${engineDir}/node_modules" ]; then`,
          `  mv "${partial}" "${engineDir}" 2>/dev/null || true`,
          `  if [ ! -f "${engineDir}/server/remote-bridge.ts" ] || [ ! -d "${engineDir}/node_modules" ]; then`,
          `    if [ -f "${engineDir}/${partialName}/server/remote-bridge.ts" ]; then`,
          `      mv "${engineDir}/${partialName}" "${partial}"`,
          '    fi',
          `    if { [ ! -f "${engineDir}/server/remote-bridge.ts" ] || [ ! -d "${engineDir}/node_modules" ]; } && { [ -e "${engineDir}" ] || [ -L "${engineDir}" ]; }; then`,
          `      mv "${engineDir}" "${engineDir}.partial-broken-${partialTag}" 2>/dev/null || rm -rf "${engineDir}"`,
          `      rm -rf "${engineDir}.partial-broken-${partialTag}"`,
          '    fi',
          `    mv "${partial}" "${engineDir}" || { test -f "${engineDir}/server/remote-bridge.ts" && test -d "${engineDir}/node_modules"; }`,
          '  fi',
          'fi',
          `rm -rf "${engineDir}/${partialName}" "${partial}"`,
          `test -f "${engineDir}/server/remote-bridge.ts" && test -d "${engineDir}/node_modules"`,
        ].join('\n');
        const install = await run(m, ssh, [...SSH_OPTIONS, '--', host, login(installScript)]);
        if (stale()) return;
        if (install.code === 255 && !install.out) return unreached(m, install);
        if (install.code !== 0) return set(m, 'install-failed', null, tail(install.all));
      }
      await start(m, ssh, `~/.poly/node/${name}/bin/node`, `${folder}/server/remote-bridge.ts`, version);
    } catch (error) {
      if (!stale()) set(m, 'cannot-connect', (error as Error).message, null);
    } finally {
      if (m.turn === turn) {
        m.busy = false;
        poke();
      }
    }
  }

  /**
   * Starts the thin remote bridge on `ssh`'s input and output with Poly's Node.js named by path (`node`), sends the
   * resume `hello` immediately, and resolves once the holder answers `ready` or the link closes.
   */
  function start(m: Machine, ssh: string, node: string, script: string, engineVer: string): Promise<void> {
    return new Promise(resolve => {
      const name = m.conn.name;
      const restartFlag = m.restart;
      const restartToken = m.restartToken;
      const child = spawn(
        ssh,
        [...connectionArgs(m.conn), ...SSH_OPTIONS, '--', m.conn.host, login(`exec ${node} ${script} --remote ${quote(m.conn.id)} --version ${quote(engineVer)}${restartFlag ? ` ${restartFlag}` : ''}`)],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );
      const writer = new LineWriter({
        write: text => (!child.stdin.destroyed && child.stdin.writable ? child.stdin.write(text) : true),
        stream: child.stdin,
        canWritePiece: () => m.uploadInFlight < UPLOAD_WINDOW,
      });
      m.engine = child;
      m.writer = writer;
      m.chunkedRequests = false;
      m.uploadInFlight = 0;
      m.silent = false; m.pendingPing = null; m.missedPongs = 0; m.heard = false;
      m.settingsApplied = null;
      m.mastered = true;
      poke();
      let ready = false;
      let refusedInUse = false;
      let said = '';
      // A write after the bridge there has gone fails; its end is heard on `close`.
      child.stdin.on('error', () => {});
      // Immediately send bridge resume hello so the remote holder can replay missed events or attach cleanly.
      try {
        writer.line(`${JSON.stringify({ hello: 1, lastBootId: m.bootId, lastEventId: m.lastEventId })}\n`);
      } catch { /* handled on close */ }
      // Any byte says the link moves: on a slow one a pong waits its turn behind a file on its way.
      child.stdout.on('data', (chunk: Buffer) => {
        if (m.engine !== child) return;
        clearPongTimer(m);
        m.heard = true;
        // More of a long line: whatever is asked waits behind it, or is it.
        if (!chunk.includes(10)) for (const wait of m.waits.values()) wait.beats = wait.limit;
      });
      eachLine(child.stdout, line => {
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(line);
          if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('not an object');
        } catch {
          console.error(`[${name}] ${line}`);
          return;
        }
        if (m.engine !== child) return;
        // `rx` is the bridge's own, while an upload comes in: a machine not responding responds once its engine speaks.
        // What was read of it meanwhile may have been given up (`server/routes.ts` `projectList`): the list is read again.
        if (ready && m.silent && !('rx' in message)) { m.silent = false; changed(m); emit({ type: 'index' }); }
        if ('ack' in message) {
          if (m.uploadInFlight > 0) m.uploadInFlight -= 1;
          m.writer?.pump();
          return;
        }
        if ('pong' in message) {
          if (message.pong === m.pendingPing) m.pendingPing = null;
          return;
        }
        if (typeof message.event === 'string') {
          if (typeof message.eventId === 'number' && Number.isInteger(message.eventId)) {
            m.lastEventId = message.eventId;
          }
          if (message.event === 'ready') {
            ready = true;
            if (m.restartToken === restartToken) m.restart = false;
            m.silent = false;
            let info: Record<string, unknown> = {};
            try { info = JSON.parse(String(message.data ?? '{}')) as Record<string, unknown>; } catch { info = {}; }
            const nextBootId = typeof info.bootId === 'string' && info.bootId ? info.bootId : null;
            const nextEventId = typeof info.eventId === 'number' && Number.isInteger(info.eventId) ? info.eventId : null;
            const replayed = typeof info.replayed === 'number' ? info.replayed : 0;
            const missed = info.missed === true;
            const sameBoot = Boolean(nextBootId && nextBootId === m.bootId);
            if (nextBootId) m.bootId = nextBootId;
            if (nextEventId !== null && (!sameBoot || missed || replayed === 0)) m.lastEventId = nextEventId;
            m.linger = info.linger && typeof info.linger === 'object' ? info.linger as ConnectionLinger : null;
            m.upgradePending = info.upgradePending === true;
            m.chunkedRequests = info.chunkedRequests === true;
            m.version = typeof info.version === 'string' ? info.version : null;
            connected(m);
            if (missed) {
              for (const [termId, connId] of terminals) {
                if (connId === m.conn.id) {
                  emit({ type: 'terminal-reset', id: termId, chat: terminalChats.get(termId) ?? '', seq: 0 });
                }
              }
              emit({ type: 'index' });
            }
            resolve();
            return;
          }
          if (message.event === 'silent') {
            m.silent = true;
            changed(m);
            return;
          }
          if (message.event === 'refused') {
            try {
              const info = JSON.parse(String(message.data ?? '{}')) as { code?: unknown; message?: unknown };
              if (info.code === 'in-use') refusedInUse = true;
              if (typeof info.message === 'string') said = `${said}${info.message}\n`.slice(-KEPT);
            } catch { /* ignore */ }
            return;
          }
          if (message.event === 'host-info') {
            try {
              const info = JSON.parse(String(message.data ?? '{}')) as { linger?: ConnectionLinger | null; upgradePending?: boolean };
              if ('linger' in info) m.linger = info.linger ?? null;
              if (typeof info.upgradePending === 'boolean') m.upgradePending = info.upgradePending;
              changed(m);
            } catch { /* ignore */ }
            return;
          }
          let event: EngineEvent;
          try { event = JSON.parse(String(message.data)); } catch { return; }
          passOn(m, event);
          return;
        }
        if (typeof message.mailbox === 'number') {
          handleMailbox(m, child, message);
          return;
        }
        if (typeof message.id === 'number') answered(m, message);
      });
      eachLine(child.stderr, line => {
        console.error(`[${name}] ${line}`);
        said = `${said}${line}\n`.slice(-KEPT);
      });
      let gone = false;
      const close = (code: number | null) => {
        if (gone) return;
        gone = true;
        resolve();
        if (m.engine !== child) return;
        m.engine = null;
        const prevWriter = m.writer;
        m.writer = null;
        m.chunkedRequests = false;
        m.uploadInFlight = 0;
        prevWriter?.close();
        m.silent = false;
        stopHeartbeat(m);
        clearPongTimer(m);
        refusePending(m);
        m.running.clear();
        poke();
        if (ready) return dropped(m);
        if (refusedInUse || said.includes('Another Poly is using')) {
          set(m, m.held ? 'reconnecting' : 'in-use', null, tail(said));
          retry(m);
          return;
        }
        unreached(m, { code, out: '', err: said, all: said, late: false });
      };
      child.on('error', error => { said += `${error.message}\n`; close(null); });
      child.on('close', code => close(code));
    });
  }

  /** Drops the link, or a connect under way, and makes it again at once. */
  function relink(m: Machine): void {
    const link = m.engine;
    m.engine = null;
    const prevWriter = m.writer;
    m.writer = null;
    m.chunkedRequests = false;
    m.uploadInFlight = 0;
    prevWriter?.close();
    m.turn++;
    m.busy = false;
    m.step?.kill('SIGTERM');
    m.step = null;
    m.silent = false;
    stopHeartbeat(m);
    clearPongTimer(m);
    refusePending(m);
    m.running.clear();
    try { link?.kill('SIGKILL'); } catch { /* already gone */ }
    m.attempts = 0;
    set(m, 'reconnecting');
    poke();
    void attempt(m, 'reconnecting');
  }

  /**
   * Puts in the update that waits there for running work (`upgradePending`), once none runs: made anew, the link finds
   * the old engine idle, and that one gives way (`server/remote-holder.ts`, `bridgeAction: 'replace'`).
   */
  async function updateWhenIdle(m: Machine): Promise<void> {
    const link = m.engine;
    const quiet = () => m.state === 'connected' && m.engine === link && !m.running.size && !m.pending.size && !m.streams.size;
    if (!m.upgradePending || performance.now() < m.updateAt || !quiet()) return;
    const { status: code, body } = await send(m, { method: 'GET', path: '/api/running' }, HEARTBEAT);
    if (code !== 200) return;
    let counts: Record<string, number>;
    try { counts = JSON.parse(String(body)) as Record<string, number>; } catch { return; }
    if (Object.values(counts).some(Boolean)) return;
    // Live chat terminals pin the holder (checked here as well for older holders without `liveTerminals` in
    // `/api/running`), and a Settings host shell (an install, a sign-in) ends with the link (`server/remote-holder.ts`,
    // `detachBridge`), whose piped installer `/api/running` misses: wait until chat shells exit and Settings shells are
    // closed or have written nothing for a while (their window went with a reload of the page).
    for (const [id, chat] of terminalChats) {
      if (terminals.get(id) !== m.conn.id) continue;
      const shell = await send(m, { method: 'GET', path: `/api/terminals/${encodeURIComponent(id)}` }, HEARTBEAT);
      if (shell.status === 404) {
        terminals.delete(id);
        terminalChats.delete(id);
        hostShells.delete(id);
        continue;
      }
      if (shell.status !== 200) return;
      let parsed: { info?: { exited?: number | null }; seq?: number };
      try { parsed = JSON.parse(String(shell.body)) as { info?: { exited?: number | null }; seq?: number }; } catch { return; }
      if (chat) {
        if (parsed.info?.exited === null) return;
        continue;
      }
      const seq = typeof parsed.seq === 'number' ? parsed.seq : -1;
      const last = hostShells.get(id);
      if (last?.seq !== seq) hostShells.set(id, { seq, at: performance.now() });
      if (last?.seq !== seq || performance.now() - last.at < UPDATE_AGAIN) return;
    }
    if (!quiet()) return;
    m.updateAt = performance.now() + UPDATE_AGAIN;
    relink(m);
  }

  /** 2 s jump watch (sleep/wake): 3 s pong watchdog retires dead SSH masters; wakes machines on backoff within <= 2 s. */
  let lastWakeTick = Date.now();
  function onWake(): void {
    if (closed) return;
    for (const m of machines.values()) {
      if (m.state === 'connected' && m.engine) {
        if (m.pongTimer) continue;
        const deadChild = m.engine;
        const seq = ++pingSeq;
        try { m.writer?.line(`${JSON.stringify({ ping: seq })}\n`); } catch { /* timer handles disconnect */ }
        m.pongTimer = setTimeout(() => {
          m.pongTimer = null;
          if (closed || !m.conn.on || m.engine !== deadChild) return;
          relink(m);
        }, PONG_TIMEOUT_MS);
        m.pongTimer.unref();
      } else if (m.conn.on && m.timer && m.state !== 'sign-in' && !m.busy && !m.engine) {
        clearTimeout(m.timer);
        m.attempts = 0;
        const delay = 250 + Math.floor(Math.random() * 500);
        m.timer = setTimeout(() => { m.timer = null; void attempt(m, null); }, delay);
        m.timer.unref();
      }
    }
  }
  const wakeWatch = options.remote === null
    ? setInterval(() => {
        const now = Date.now();
        const jumped = now - lastWakeTick > WAKE_JUMP_MS;
        lastWakeTick = now;
        if (jumped) onWake();
      }, WAKE_TICK_MS)
    : null;
  wakeWatch?.unref();

  const SETTINGS_SYNC_LINE = 'Harness settings could not sync.';
  /** Ready there: start the heartbeat, copy settings, then report Connected (with a warning if the copy failed). */
  function connected(m: Machine): void {
    m.readyAt = performance.now();
    m.held = true;
    m.signInAttempts = 0;
    m.busy = false;
    poke();
    stopHeartbeat(m);
    m.heartbeat = setInterval(() => {
      const late = m.pendingPing !== null;
      const heard = m.heard;
      m.heard = false;
      m.missedPongs = heard || !late ? 0 : m.missedPongs + 1;
      // A copy by `scp` shares the link and can hold every other byte back for a while.
      const silent = m.missedPongs >= (m.transfers.size ? 6 : 2);
      if (silent && !m.silent) { m.silent = true; changed(m); }
      // A read's limit is counted in beats on which the link was not full. All comes in one stream: a file, or a reply half
      // come, brings bytes and holds the pong back.
      if (!late || !(heard || (m.transfers.size && !silent))) for (const wait of [...m.waits.values()]) if (--wait.beats < 0) wait.end();
      const seq = ++pingSeq; m.pendingPing ??= seq;
      try { m.writer?.line(`${JSON.stringify({ ping: seq })}\n`); } catch { /* handled on close */ }
      if (!m.silent) updateWhenIdle(m).catch(() => { /* The link dropped or the answer was late: the next beat asks again. */ });
    }, HEARTBEAT);
    m.heartbeat.unref();
    const bridge = m.engine;
    const turn = m.turn;
    if (!fields) {
      if (m.engine === bridge && m.turn === turn) set(m, 'connected');
      return;
    }
    void giveSettings(m).then(
      () => {
        if (m.engine === bridge && m.turn === turn) set(m, 'connected');
      },
      error => {
        if (m.engine !== bridge || m.turn !== turn) return;
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[${m.conn.name}] ${SETTINGS_SYNC_LINE} ${message}`);
        set(m, 'connected', SETTINGS_SYNC_LINE, message);
      },
    );
  }

  /** The link is gone, and that machine's engine with it; Poly tries again by itself. */
  function dropped(m: Machine): void {
    if (performance.now() - m.readyAt >= HELD) m.attempts = 0;
    set(m, 'reconnecting');
    retry(m);
  }

  /** Answers a reverse mailbox RPC sent by a connected `--remote` engine over the existing SSH stdio pipe. */
  function handleMailbox(m: Machine, child: ChildProcess, message: Record<string, unknown>): void {
    const reqId = message.mailbox as number;
    const reply = (payload: { ok: true; data: unknown } | { ok: false; error: string }) => {
      if (m.engine !== child || child.killed || child.exitCode !== null) return;
      try { m.writer?.line(`${JSON.stringify({ mailboxReply: reqId, ...payload })}\n`); } catch { /* link closed */ }
    };
    if (!mailboxHandler) {
      reply({ ok: false, error: 'Cross-machine mailbox is not available.' });
      return;
    }
    const op = message.op;
    let req: RemoteMailboxRequest;
    if (op === 'list') {
      req = { op: 'list' };
    } else if ((op === 'read' || op === 'title') && typeof message.target === 'string' && message.target.trim()) {
      req = { op, target: message.target };
    } else if (op === 'send') {
      const sender = message.sender && typeof message.sender === 'object' ? message.sender as Record<string, unknown> : null;
      const access = sender?.access && typeof sender.access === 'object' ? sender.access as Record<string, unknown> : null;
      const validLevel = access && (access.level === null
        || (typeof access.level === 'number' && Number.isInteger(access.level) && access.level >= 0 && access.level <= 3));
      if (
        !sender
        || typeof sender.id !== 'string' || !sender.id.trim()
        || typeof sender.title !== 'string'
        || typeof sender.agent !== 'string' || !sender.agent.trim()
        || (sender.machine !== undefined && typeof sender.machine !== 'string')
        || !access || !validLevel || typeof access.key !== 'string'
        || typeof message.target !== 'string' || !message.target.trim()
        || typeof message.text !== 'string' || !message.text.trim()
        || typeof message.hop !== 'number' || !Number.isInteger(message.hop) || message.hop < 1
      ) {
        reply({ ok: false, error: 'Malformed mailbox request.' });
        return;
      }
      req = {
        op: 'send',
        sender: {
          id: sender.id,
          title: sender.title,
          agent: sender.agent,
          ...(typeof sender.machine === 'string' && sender.machine ? { machine: sender.machine } : {}),
          access: { level: access.level as number | null, key: access.key },
        },
        target: message.target,
        text: message.text,
        hop: message.hop,
      };
    } else {
      reply({ ok: false, error: 'Malformed mailbox request.' });
      return;
    }
    void mailboxHandler(m.conn.id, req).then(
      data => reply({ ok: true, data }),
      error => reply({ ok: false, error: error instanceof Error ? error.message : String(error) }),
    );
  }

  function send(m: Machine, request: { method: 'GET' | 'POST'; path: string; body?: string; range?: string; remoteClient?: boolean }, timeoutMs = 0): Promise<RelayReply> {
    const child = m.engine;
    const writer = m.writer;
    const stdin = child?.stdin;
    if (!child || !writer || !stdin || stdin.destroyed || !stdin.writable) return Promise.reject(notConnected(m));
    const id = ++m.next;
    const pathname = request.path.split('?')[0];
    let cmdId: string | undefined;
    if (request.method === 'POST' && !UNCACHEABLE_POST.test(pathname)) {
      if (REUSE_REQUEST_ID.test(pathname) && typeof request.body === 'string' && request.body) {
        try {
          const parsed = JSON.parse(request.body) as { requestId?: unknown };
          if (typeof parsed?.requestId === 'string' && parsed.requestId) cmdId = parsed.requestId;
        } catch { /* fallback to generated cmdId */ }
      }
      cmdId ??= randomUUID();
    }
    const answer = new Promise<RelayReply>((resolve, reject) => {
      const entry = { resolve, reject, method: request.method, written: false };
      m.pending.set(id, entry);
      const chunked = m.chunkedRequests && typeof request.body === 'string' && request.body.length > UPLOAD_CHUNK;
      try {
        if (chunked) {
          writer.line(`${JSON.stringify({
            id,
            method: request.method,
            path: request.path,
            ...(request.range !== undefined ? { range: request.range } : {}),
            ...(request.remoteClient ? { remoteClient: true } : {}),
            ...(cmdId ? { cmdId } : {}),
            more: true,
          })}\n`);
          const body = request.body!;
          const dropped = () => m.engine !== child || m.pending.get(id) !== entry;
          void (async () => {
            let offset = 0;
            while (offset < body.length) {
              if (dropped()) return;
              let end = Math.min(offset + UPLOAD_CHUNK, body.length);
              if (end < body.length) {
                const code = body.charCodeAt(end - 1);
                if (code >= 0xD800 && code <= 0xDBFF) end -= 1;
              }
              const piece = body.slice(offset, end);
              offset = end;
              const taken = await writer.piece(`${JSON.stringify({ id, piece })}\n`, dropped, () => {
                if (m.engine === child) m.uploadInFlight += 1;
              });
              if (!taken) return;
            }
            await writer.piece(`${JSON.stringify({ id, end: true })}\n`, dropped, () => {
              entry.written = true;
            });
          })();
        } else {
          writer.line(`${JSON.stringify({
            id,
            method: request.method,
            path: request.path,
            ...(request.body !== undefined ? { body: request.body } : {}),
            ...(request.range !== undefined ? { range: request.range } : {}),
            ...(request.remoteClient ? { remoteClient: true } : {}),
            ...(cmdId ? { cmdId } : {}),
          })}\n`);
          entry.written = true;
        }
      } catch {
        m.pending.delete(id);
        reject(notConnected(m));
      }
      if (timeoutMs > 0) {
        const limit = Math.ceil(timeoutMs / HEARTBEAT);
        m.waits.set(id, { limit, beats: limit, end: () => {
          const pending = m.pending.get(id) === entry;
          const stream = !pending ? m.streams.get(id) : undefined;
          if (!pending && (!stream || stream instanceof PassThrough)) return;
          if (pending) m.pending.delete(id);
          else m.streams.delete(id);
          try { m.writer?.line(`${JSON.stringify({ cancel: id })}\n`); m.writer?.pump(); } catch { /* The timeout is reported below. */ }
          reject(new PolyError('unavailable', `${m.conn.name} did not answer in ${timeoutMs / 1000} s.`));
        } });
      }
    });
    return answer.finally(() => m.waits.delete(id)).then(reply => {
      const where = request.path.split('?')[0];
      if (typeof reply.body === 'string' && reply.status < 300 && reply.type.startsWith('application/json') && NAMING.test(where)) {
        try { learn(m, JSON.parse(reply.body), 0); } catch { /* Not JSON after all: nothing to learn. */ }
      }
      if (request.method === 'GET' && reply.status === 200) {
        const chatMatch = /^\/api\/chats\/([^/]+)$/.exec(where);
        if (chatMatch) {
          try {
            const chatId = decodeURIComponent(chatMatch[1]);
            if (chatId && !chats.has(chatId)) chats.set(chatId, m.conn.id);
          } catch { /* ignore malformed segment */ }
        }
      }
      return reply;
    });
  }

  function settingsError(reply: RelayReply): Error | null {
    if (reply.status < 300) return null;
    let said = '';
    try {
      const parsed = JSON.parse(String(reply.body)) as { error?: unknown };
      if (typeof parsed.error === 'string') said = parsed.error;
    } catch { /* Use the bounded raw answer below. */ }
    return new Error(said || `Its engine answered ${reply.status}: ${String(reply.body).slice(0, 300)}`);
  }

  /** Sends the latest desired settings in order. A change while one request runs is sent before this queue item ends. */
  function giveSettings(m: Machine): Promise<void> {
    const run = m.settingsSync.catch(() => {}).then(async () => {
      while (fields && m.settingsApplied !== fields) {
        const wanted = fields;
        const reply = await send(m, { method: 'POST', path: '/api/settings', body: JSON.stringify(wanted) }, SETTINGS_SYNC_TIMEOUT_MS);
        const failure = settingsError(reply);
        if (failure) throw failure;
        m.settingsApplied = wanted;
      }
    });
    // A failed request is reported by its caller. The next save or reconnect must still be able to use this queue.
    m.settingsSync = run.catch(() => {});
    return run;
  }

  function answered(m: Machine, message: Record<string, unknown>): void {
    const id = message.id as number;
    // Streamed reply: `more` on its head, then `piece64` lines, then `end` (with `error` where its reading failed).
    // A file's bytes are relayed as they come into the stream its reply carries, which holds what its reader has not
    // taken yet: this machine's lines are never paused for one reader, so its chats' events and other answers keep
    // coming, and a media file comes in parts of at most 8 MiB (`server/routes.ts`, `media`), so a paused movie holds
    // no more than one here. A JSON answer, which this engine reads itself (`learn`, `server/routes.ts` `answerOf`), is
    // gathered whole.
    const wait = m.waits.get(id);
    if (wait) wait.beats = wait.limit;
    const stream = m.streams.get(id);
    if (stream) {
      if (typeof message.piece64 === 'string') {
        const piece = Buffer.from(message.piece64, 'base64');
        if (stream instanceof PassThrough) stream.write(piece);
        else stream.chunks.push(piece);
      } else if (message.end === true) {
        m.streams.delete(id);
        const failed = typeof message.error === 'string' ? new Error(message.error) : null;
        if (!(stream instanceof PassThrough)) stream.done(failed);
        else if (failed) stream.destroy(failed);
        else stream.end();
      }
      return;
    }
    const waiting = m.pending.get(id);
    if (!waiting) return;
    m.pending.delete(id);
    const given = (message.headers && typeof message.headers === 'object' ? message.headers : {}) as Record<string, unknown>;
    const headers = Object.fromEntries(Object.entries(given).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    const type = headers['Content-Type'] ?? '';
    const status = typeof message.status === 'number' ? message.status : 500;
    if (message.more === true && type.startsWith('application/json')) {
      const chunks: Buffer[] = [];
      m.streams.set(id, { chunks, done: error => (error ? waiting.reject(error) : waiting.resolve({ status, type, headers, body: Buffer.concat(chunks).toString('utf8') })) });
      return;
    }
    if (message.more === true) {
      const pieces = new PassThrough();
      m.streams.set(id, pieces);
      // Destroyed before its end (the page gave up): that engine stops reading the file (`{cancel}`), and what it still
      // sends is dropped.
      pieces.on('close', () => {
        if (m.streams.get(id) !== pieces) return;
        m.streams.delete(id);
        m.writer?.line(`${JSON.stringify({ cancel: id })}\n`);
        m.writer?.pump();
      });
      waiting.resolve({ status, type, headers, body: '', pieces });
      return;
    }
    const body = typeof message.body64 === 'string' ? Buffer.from(message.body64, 'base64') : typeof message.body === 'string' ? message.body : '';
    waiting.resolve({ status, type, headers, body });
  }

  /** Records the chats and terminals an answer names, and whether each chat's turn runs. */
  function learn(m: Machine, value: unknown, depth: number): void {
    if (depth > 3 || !value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) learn(m, item, depth + 1);
      return;
    }
    const item = value as Record<string, unknown>;
    const id = m.conn.id;
    if (typeof item.id === 'string' && typeof item.chat === 'string' && typeof item.cols === 'number') {
      terminals.set(item.id, id);
      terminalChats.set(item.id, item.chat);
      if (item.chat) chats.set(item.chat, id);
    } else if (typeof item.id === 'string' && typeof item.project === 'string') {
      chats.set(item.id, id);
      if (item.status === 'running') m.running.add(item.id);
      else if (item.status === 'idle') m.running.delete(item.id);
    } else if (typeof item.chat === 'string' && typeof item.project === 'string') {
      chats.set(item.chat, id);
    }
    if (item.compare && typeof item.compare === 'object' && !Array.isArray(item.compare)) {
      const group = (item.compare as Record<string, unknown>).group;
      if (typeof group === 'string' && group) compareGroups.set(group, id);
    }
    if (typeof item.group === 'string' && item.group && (Array.isArray(item.chats) || Array.isArray(item.peers))) {
      compareGroups.set(item.group, id);
    }
    if (Array.isArray(item.chats)) learn(m, item.chats, depth + 1);
  }

  /** An event of that machine's engine, passed on as it sent it, tagging `usage` with its connection. */
  function passOn(m: Machine, event: EngineEvent): void {
    if (!event || typeof event !== 'object' || typeof event.type !== 'string') return;
    const id = m.conn.id;
    if ((event.type === 'chat' || event.type === 'terminals' || event.type === 'terminal-wait') && event.chat) chats.set(event.chat, id);
    else if (event.type === 'terminal' || event.type === 'terminal-reset' || event.type === 'terminal-resized') {
      terminals.set(event.id, id);
      terminalChats.set(event.id, event.chat);
      if (event.chat) chats.set(event.chat, id);
    } else if (event.type === 'summary') {
      learn(m, event.summary, 0);
      event = { ...event, summary: withState(event.summary) };
    }
    emit(event.type === 'usage' || event.type === 'agent-lists' ? { ...event, connection: id } : event);
  }

  return {
    // An engine that runs as another machine's has no machines of its own to list.
    list: () => options.remote !== null ? [] : order.flatMap(id => { const m = machines.get(id); return m ? [status(m)] : []; }),

    update(connections, updateOptions) {
      if (closed) return;
      const stopIds = updateOptions?.stop;
      order = connections.map(conn => conn.id);
      const kept = new Set(order);
      for (const [id, m] of machines) {
        if (kept.has(id)) continue;
        machines.delete(id);
        ending(m, stopIds?.has(id) === true);
      }
      for (const conn of connections) {
        const m = machines.get(conn.id);
        if (!m) {
          const added = machine(conn);
          machines.set(conn.id, added);
          // An engine that runs as another machine's connects to none and tells of none.
          if (options.remote !== null) continue;
          if (!conn.on) changed(added);
          else void attempt(added, 'connecting');
          continue;
        }
        const was = m.conn;
        m.conn = { ...conn };
        if (options.remote !== null) continue;
        if (was.on && !conn.on) {
          ending(m, stopIds?.has(conn.id) === true);
          m.held = false;
          m.attempts = 0;
          m.signInAttempts = 0;
          m.linger = null;
          m.upgradePending = false;
          set(m, 'off');
        } else if (conn.on && (!was.on || was.host !== conn.host || (was.port ?? null) !== (conn.port ?? null) || (was.identityFile ?? null) !== (conn.identityFile ?? null))) {
          if (was.on) {
            ending(m, false);
            m.bootId = null;
            m.lastEventId = 0;
            m.linger = null;
            m.upgradePending = false;
          }
          m.held = false;
          m.attempts = 0;
          m.signInAttempts = 0;
          void attempt(m, 'connecting');
        } else if (was.name !== conn.name || was.color !== conn.color) {
          changed(m);
        }
      }
    },

    connect(id) {
      const m = machines.get(id);
      if (!m) throw new PolyError('not-found', 'No such connection.');
      if (m.state === 'connected' || m.busy) return;
      m.attempts = 0;
      m.signInAttempts = 0;
      void attempt(m, m.held ? 'reconnecting' : 'connecting');
    },

    reach(id) {
      const m = machines.get(id);
      if (!m) return Promise.reject(new PolyError('not-found', 'No such connection.'));
      if (!m.conn.on) return Promise.reject(notConnected(m));
      return new Promise(resolve => {
        const done = (answer: Reached) => { clearTimeout(timer); listeners.delete(look); resolve(answer); };
        const away = () => done({ poly: 'away', why: m.details ? lastLine(m.details) : m.line });
        // Read once the step that told it is over: a connect that failed holds no link and is not under way.
        const look = () => { setImmediate(() => {
          if (m.state === 'connected') done({ poly: 'answers' });
          else if (m.silent) done({ poly: 'silent' });
          else if (!m.busy && !m.engine) away();
        }); };
        const timer = setTimeout(away, RESTART_TIME);
        relink(m);
        listeners.add(look);
      });
    },

    restart(id, { update = false } = {}) {
      const m = machines.get(id);
      if (!m) return Promise.reject(new PolyError('not-found', 'No such connection.'));
      if (!m.conn.on) return Promise.reject(notConnected(m));
      return new Promise((resolve, reject) => {
        let settled = false;
        let stallRemaining = RESTART_TIME;
        let stallStartedAt: number | null = null;
        let stallTimer: NodeJS.Timeout | null = null;
        const token = ++m.restartSeq;
        const done = (settle: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(ceilingTimer);
          if (stallTimer) clearTimeout(stallTimer);
          watchers.delete(look);
          if (m.restartToken === token && !(m.restart === '--update' && m.state === 'installing' && m.busy)) {
            m.restart = false;
          }
          settle();
        };
        const failed = () => done(() => reject(new PolyError('unavailable', `${m.conn.name} is not connected${m.details ? `: ${lastLine(m.details)}` : '.'}`)));
        const syncStall = () => {
          if (settled) return;
          const active = (m.state === 'installing' && m.busy) || (m.engine !== null && !m.silent);
          if (active) {
            if (stallTimer) {
              clearTimeout(stallTimer);
              stallTimer = null;
              if (stallStartedAt !== null) {
                stallRemaining = Math.max(0, stallRemaining - (performance.now() - stallStartedAt));
                stallStartedAt = null;
              }
            }
            if (m.attempts === 0) stallRemaining = RESTART_TIME;
          } else if (!stallTimer) {
            if (stallRemaining <= 0) { failed(); return; }
            stallStartedAt = performance.now();
            stallTimer = setTimeout(failed, stallRemaining);
            stallTimer.unref();
          }
        };
        const was = m.bootId;
        const look = () => {
          if (settled) return;
          if (m.state === 'connected') {
            done(() => resolve({ restarted: update ? !m.upgradePending : m.bootId !== was }));
          } else if (closed || !machines.has(id) || !['connecting', 'reconnecting', 'installing', 'cannot-connect'].includes(m.state)) {
            failed();
          } else {
            syncStall();
          }
        };
        const ceilingTimer = setTimeout(failed, update ? UPDATE_TIME : FORCE_RESTART_TIME);
        ceilingTimer.unref();
        m.restart = update ? '--update' : '--restart';
        m.restartToken = token;
        relink(m);
        watchers.add(look);
        syncStall();
      });
    },

    async settings(given) {
      fields = structuredClone(given);
      const wanted = fields;
      const active = [...machines.values()].filter(m => m.state === 'connected' && m.engine);
      const settled = await Promise.allSettled(active.map(m => giveSettings(m)));
      // A newer live save owns the connection warning and its response. Its queued write has already followed this one.
      if (fields !== wanted) return [];
      const warnings: string[] = [];
      settled.forEach((result, index) => {
        const m = active[index];
        if (result.status === 'fulfilled') {
          if (m.state === 'connected' && m.line === SETTINGS_SYNC_LINE) set(m, 'connected');
          return;
        }
        const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
        warnings.push(`${m.conn.name}: ${message}`);
        if (m.state === 'connected') set(m, 'connected', SETTINGS_SYNC_LINE, message);
      });
      return warnings;
    },

    async request(id: string, { waits = false, ...request }: { method: 'GET' | 'POST'; path: string; body?: string; range?: string; remoteClient?: boolean; waits?: boolean }) {
      const m = machines.get(id);
      if (!m) throw new PolyError('not-found', 'No such connection.');
      const { timeoutMs, coalesceKey } = classifyRemoteRequest(request);
      for (;;) {
        if (waits) await linked(m);
        if (m.state !== 'connected' || !m.engine) throw notConnected(m);
        try {
          // A read asked after a change's answer joins none asked before it.
          if (!coalesceKey) return await send(m, request, timeoutMs).finally(() => { if (request.method === 'POST') m.inflightGets.clear(); });
          const existing = m.inflightGets.get(coalesceKey);
          if (existing) return await existing;
          const promise = send(m, request, timeoutMs);
          m.inflightGets.set(coalesceKey, promise);
          try { return await promise; } finally { if (m.inflightGets.get(coalesceKey) === promise) m.inflightGets.delete(coalesceKey); }
        } catch (error) {
          // A read the drop cut off is asked again; what changes something there is not (`refusePending`, `uncertain`).
          if (!waits || request.method !== 'GET' || (m.state as ConnectionState) !== 'reconnecting') throw error;
        }
      }
    },

    machineOf({ chat, terminal, group }) {
      return (terminal ? terminals.get(terminal) : undefined)
        ?? (chat ? chats.get(chat) : undefined)
        ?? (group ? compareGroups.get(group) : undefined)
        ?? null;
    },

    chatOfTerminal(terminalId: string) {
      return terminalChats.has(terminalId) ? (terminalChats.get(terminalId) ?? '') : null;
    },

    turns: () => [...machines.values()].reduce((count, m) => count + (m.state === 'connected' ? m.running.size : 0), 0),

    setMailboxHandler(handler) {
      mailboxHandler = handler;
    },

    async download(id, remotePath, downloadOptions) {
      const m = connectedMachine(id);
      const plan = resolveDownloadPlan(remotePath, downloadOptions);
      const scp = findCommand('scp');
      if (!scp) throw new PolyError('unavailable', 'scp is not on the login shell’s PATH.');
      const dir = plan.mode === 'destination' ? plan.parent : plan.folder;
      fs.mkdirSync(dir, { recursive: true });
      const tmp = path.join(dir, `.poly-download-${randomUUID()}`);
      const cleanRemote = remotePath.length > 1 ? remotePath.replace(/\/+$/, '') : remotePath;
      const copied = await run(m, scp, ['-r', ...OPTIONS, '--', scpTarget(m.conn.host, '', cleanRemote), tmp], { time: 30 * 60_000, transfer: true });
      if (copied.code !== 0) {
        fs.rmSync(tmp, { recursive: true, force: true });
        throw new Error(lastLine(copied.err) ?? `scp ended with ${copied.code ?? 'a signal'}.`);
      }
      const saved = await commitDownloadTemp(tmp, plan, target => moveToTrash(target, child => {
        m.transfers.add(child);
        child.once('close', () => m.transfers.delete(child));
      }));
      return { path: saved };
    },

    async upload(id, localPaths) {
      const m = connectedMachine(id);
      if (!Array.isArray(localPaths) || !localPaths.length || localPaths.some(file => typeof file !== 'string' || !path.isAbsolute(file) || !fs.existsSync(file))) {
        throw new PolyError('invalid', 'Drop files of this Mac, by their full paths.');
      }
      const scp = findCommand('scp');
      const ssh = findCommand('ssh');
      if (!scp || !ssh) throw new PolyError('unavailable', 'ssh and scp are not on the login shell’s PATH.');
      if (!m.home) throw new PolyError('unavailable', `${m.conn.name}'s home folder is not known yet. Connect again.`);
      const relative = `.poly/drops/${randomUUID()}`;
      const made = await run(m, ssh, [...SSH_OPTIONS, '--', m.conn.host, login(`mkdir -p ${relative}`)], { time: CHECK_TIME, transfer: true });
      if (made.code !== 0) throw new Error(lastLine(made.err) ?? `ssh ended with ${made.code ?? 'a signal'}.`);
      const copied = await run(m, scp, ['-r', ...OPTIONS, '--', ...localPaths, scpTarget(m.conn.host, m.home, `${relative}/`)], { time: 30 * 60_000, transfer: true });
      if (copied.code !== 0) {
        await run(m, ssh, [...SSH_OPTIONS, '--', m.conn.host, login(`rm -rf -- "$HOME/${relative}"`)], { time: CHECK_TIME, transfer: true }).catch(() => {});
        throw new Error(lastLine(copied.err) ?? `scp ended with ${copied.code ?? 'a signal'}.`);
      }
      return { paths: localPaths.map(file => path.posix.join(m.home!, relative, path.basename(file))), dropDir: relative };
    },

    async cleanupDrop(id, relativeDropDir) {
      if (typeof relativeDropDir !== 'string' || !/^\.poly\/drops\/[0-9a-f-]+$/i.test(relativeDropDir)) {
        throw new PolyError('invalid', 'Invalid remote drop directory.');
      }
      const m = machines.get(id);
      if (!m || m.state !== 'connected' || !m.engine) return;
      const ssh = findCommand('ssh');
      if (!ssh) return;
      try {
        await run(m, ssh, [...SSH_OPTIONS, '--', m.conn.host, login(`rm -rf -- "$HOME/${relativeDropDir}"`)], { time: CHECK_TIME, transfer: true });
      } catch {
        /* Ignore cleanup errors if the staging directory is already gone or the connection dropped. */
      }
    },

    on(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },

    async close() {
      closed = true;
      poke();
      if (wakeWatch) clearInterval(wakeWatch);
      // Detach bridges cleanly on Poly Quit without shutting down remote holders; wait for any already-ending machines.
      const all = [...machines.values()].filter(m => !endings.has(m.conn.id));
      await Promise.all([...all.map(m => end(m, { stop: false }).catch(error => console.error(`[${m.conn.name}] Ending its connection failed:`, error))), ...endings.values()]);
    },
  };
}
