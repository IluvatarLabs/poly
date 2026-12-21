// Live CUA Viewer state & frame service, and computer use's helper app, PolyCUA, while computer use is on.
// Delegates cleanly to the helper's Unix-socket bridge in `src/final-machines/cua.ts` when available,
// subscribes to instant push transitions over `cua.sock` (zero polling when idle, zero TCP ports),
// gracefully falls back when the helper is not running or on non-macOS, and emits `'cua'` SSE events on state changes.
// The helper is started through macOS's launcher (`open`), so it is no process's child, and only by this engine, in the
// Mac app, which names it (`POLY_CUA_APP`, `macos/Poly/Engine.swift`): when the person turns the `poly-cua` preset on for
// an agent, and at the engine's start or a reading of Settings while it is on (`follow`). It is told to quit when the
// preset is off for every agent, and it quits by itself when this engine ends (`macos/PolyCUA/PolyCUA.swift`).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  PolyError, type CuaControlAction, type CuaFrame, type CuaLiveStatus, type EngineEvent,
} from '../contract.ts';
import {
  cuaHostControl,
  cuaHostFrame,
  cuaHostStatus,
  EMPTY_CUA_FRAME,
  subscribeCuaHost,
  VALID_CUA_ACTIONS,
  type CuaHostStatus,
  type CuaHostSubscription,
} from '../final-machines/cua.ts';
import { callCuaSocket, CUA_HELPER_APP, cuaSocketPaths } from '../final-machines/cua-mcp.ts';
import { invalid } from './engine-types.ts';

const execFileAsync = promisify(execFile);

/**
 * PolyCUA.app inside the Mac app, as the app gives it; none in the backup (`npm start`) or on another machine. Taken out
 * of the environment as the computer-use modules load, before the engine starts any process, so that no agent or shell
 * inherits it (`cua-mcp.ts` `CUA_HELPER_APP`; `reader-pool.ts` passes it only to the `reader` child, which drops it on load).
 */
const HELPER_APP = CUA_HELPER_APP;

const DEFAULT_STATUS: CuaLiveStatus = {
  active: false,
  mode: null,
  paused: false,
  pauseReason: null,
  target: null,
  lastAction: null,
  startedAt: null,
  permissions: { accessibility: null, screenRecording: null },
  updatedAt: null,
  available: false,
  takenOver: false,
  killed: false,
  chat: null,
};

const offlineStatus = (): CuaLiveStatus => ({
  ...DEFAULT_STATUS,
  permissions: { accessibility: null, screenRecording: null },
});

/**
 * Converts a normalized `CuaHostStatus` from `cua.ts` into `CuaLiveStatus`, mapping `driver` PIDs to the owning chat id.
 */
function toLiveStatus(host: CuaHostStatus, chatOf: (pids: number[]) => string | null): CuaLiveStatus {
  const { driver, ...rest } = host;
  return {
    ...rest,
    takenOver: host.takenOver === true,
    killed: host.killed === true,
    chat: host.active && driver?.length ? chatOf(driver) : null,
  };
}

export class CuaStreamService {
  private readonly emit: (event: EngineEvent) => void;
  private readonly chatOf: (pids: number[]) => string | null;
  private lastStatus: CuaLiveStatus = offlineStatus();
  private lastStatusKey = JSON.stringify(offlineStatus());
  private lastFrameAt: string | null = null;
  private sub: CuaHostSubscription | null = null;
  private watcher: fs.FSWatcher | null = null;
  private watchedDir: string | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  /** The helper being started, while it is (`startHelper`). */
  private starting: Promise<void> | null = null;
  /** The number of the last reading begun (`reading`) and of the last one followed (`follow`). */
  private readings = 0;
  private followed = 0;
  /** Why the helper could not start, until it starts or computer use goes off; shown where the switch is. */
  private startFailure: string | null = null;

  constructor(emit: (event: EngineEvent) => void, chatOf: (pids: number[]) => string | null) {
    this.emit = emit;
    this.chatOf = chatOf;
    if (process.platform === 'darwin' || Boolean(process.env.POLY_CUA_SOCK)) {
      this.ensureSubscribed();
    }
  }

  private scheduleConnect(delayMs = 150): void {
    if (this.closed || this.sub) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.ensureSubscribed();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private ensureWatcher(): void {
    if (this.closed) return;
    const { socketPath, tokenPath } = cuaSocketPaths();
    const socketDir = path.dirname(socketPath);
    const targetDir = fs.existsSync(socketDir) ? socketDir : path.dirname(socketDir);
    if (this.watcher && this.watchedDir === targetDir) return;
    this.watcher?.close();
    this.watcher = null;
    this.watchedDir = null;
    if (!fs.existsSync(targetDir)) return;
    const sockBase = path.basename(socketPath);
    const tokenBase = path.basename(tokenPath);
    const dirBase = path.basename(socketDir);
    try {
      const watcher = fs.watch(targetDir, (_event, filename) => {
        if (this.closed) return;
        const name = typeof filename === 'string' ? filename : '';
        if (targetDir !== socketDir) {
          if (!name || name === dirBase) {
            this.ensureWatcher();
            this.scheduleConnect(150);
          }
          return;
        }
        if (!name || name === sockBase || name === tokenBase) {
          this.scheduleConnect(150);
        }
      });
      watcher.on('error', () => {
        if (this.watcher === watcher) {
          this.watcher.close();
          this.watcher = null;
          this.watchedDir = null;
        }
      });
      watcher.unref?.();
      this.watcher = watcher;
      this.watchedDir = targetDir;
    } catch {
      /* Socket directory is not watchable; callers still connect lazily on status/control. */
    }
  }

  private ensureSubscribed(): void {
    if (this.closed || this.sub) return;
    if (process.platform !== 'darwin' && !process.env.POLY_CUA_SOCK) return;
    this.ensureWatcher();
    // Live once the helper has pushed its first status. A live connection that drops is tried once more, as a helper
    // may be replacing its socket; one that never went live (a stale socket a crashed helper left) is not retried: the
    // folder watch connects again when a helper binds a new socket (`ensureWatcher`), so nothing polls a dead socket.
    let live = false;
    const handle = subscribeCuaHost(
      pushed => {
        if (this.closed) return;
        live = true;
        this.publish(toLiveStatus(pushed, this.chatOf));
      },
      () => {
        if (this.sub === handle) this.sub = null;
        if (this.closed) return;
        this.publish(offlineStatus());
        this.ensureWatcher();
        if (live && fs.existsSync(cuaSocketPaths().socketPath)) this.scheduleConnect(500);
      },
    );
    if (handle) {
      if (this.closed) handle.close();
      else this.sub = handle;
    }
  }

  /** Whether this engine can start computer use's helper: in the Mac app, on this Mac. */
  get helper(): boolean { return Boolean(HELPER_APP); }

  /** Numbers a reading of computer use as it begins, so that `follow` passes over one a later reading overtook. */
  reading(): number { return ++this.readings; }

  /** The answer of a computer-use reading or switch, with why the helper could not start, where it could not. */
  withStartFailure<T>(state: T): T {
    const presets = (state as { presets?: { id?: unknown; helperError?: string | null }[] } | null)?.presets;
    const preset = Array.isArray(presets) ? presets.find(item => item?.id === 'poly-cua') : undefined;
    if (preset) preset.helperError = this.startFailure;
    return state;
  }

  /**
   * The helper made to follow the `poly-cua` preset as reading `seq` of it found it (`cua.ts`, `listCua`, `enabled`):
   * computer use is on while the preset is on for any agent. On, the helper is started where none of this engine's
   * answers; `act` is the person's own switch, `'on'` or `'off'`, or none for a reading. Only the person's turning it on
   * has the helper ask macOS for the permissions it lacks (`--ask`), so that macOS asks then, never in the middle of a
   * task; never the engine's start, which no one chose at that moment: computer use is on in the CLIs' own settings, so
   * every Poly on the Mac, a test copy's or a debug build's among them, would ask on each launch. Off for every agent,
   * the helper quits: at the person's switch, or at a reading that read every installed CLI's settings (`allRead`), never
   * at one where a CLI's settings could not be read, which would end computer use under an agent using it. A reading
   * begun before one already followed is passed over, so a stale one never undoes a later switch.
   */
  async follow(state: unknown, act: 'on' | 'off' | null, seq: number): Promise<void> {
    if (!HELPER_APP || this.closed || seq < this.followed) return;
    this.followed = seq;
    const presets = (state as { presets?: { id?: unknown; installed?: unknown; allRead?: unknown }[] } | null)?.presets;
    const preset = Array.isArray(presets) ? presets.find(item => item?.id === 'poly-cua') : undefined;
    if (!preset) return;
    if (preset.installed === true) {
      await this.startHelper(act === 'on');
    } else if (act === 'off' || preset.allRead === true) {
      this.startFailure = null;
      await this.quitHelper();
    }
  }

  /** The engine the helper listening on this data folder's socket answers to; null where none answers. */
  private async helperEngine(): Promise<number | null> {
    try {
      const hello = await callCuaSocket<{ engine?: unknown }>('hello', {}, 1_000);
      return typeof hello?.engine === 'number' ? hello.engine : null;
    } catch {
      return null;
    }
  }

  /** Waits, up to `ms`, until `done` holds. */
  private async until(done: () => Promise<boolean>, ms: number): Promise<boolean> {
    const end = Date.now() + ms;
    for (;;) {
      if (await done()) return true;
      if (Date.now() >= end || this.closed) return false;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  private startHelper(ask: boolean): Promise<void> {
    // One start at a time in this engine: a second reading while the first helper binds its socket starts no second
    // helper. A second helper started all the same (as after a start that outran its 10 s) finds the first holding the
    // socket's lock and quits (`CuaHost.start`).
    this.starting ??= (async () => {
      const answering = await this.helperEngine();
      if (answering === process.pid) {
        this.startFailure = null;
        return;
      }
      if (answering !== null) {
        // A helper whose engine has ended and which has not yet quit: it goes, and this engine's takes its place.
        await callCuaSocket('quit', {}, 1_500).catch(() => {});
        await this.until(async () => (await this.helperEngine()) === null, 3_000);
      }
      const { socketPath, tokenPath } = cuaSocketPaths();
      await execFileAsync('/usr/bin/open', [
        '-g', '-n', HELPER_APP!, '--args',
        '--socket', socketPath, '--token', tokenPath, '--engine', String(process.pid), ...(ask ? ['--ask'] : []),
      ], { timeout: 10_000 });
      if (!(await this.until(async () => (await this.helperEngine()) === process.pid, 10_000))) {
        throw new Error('it did not start listening within 10 s');
      }
      this.startFailure = null;
      void this.ensureSubscribed();
    })().catch(error => {
      const reason = (error as Error).message;
      this.startFailure = `Poly's computer-use helper, PolyCUA, could not start: ${reason}.`;
      console.error('Poly could not start computer use\'s helper:', reason);
    }).finally(() => { this.starting = null; });
    return this.starting;
  }

  private async quitHelper(): Promise<void> {
    await this.starting;
    try {
      await callCuaSocket('quit', {}, 1_500);
    } catch {
      /* None was running. */
    }
  }

  close(): void {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.sub?.close();
    this.sub = null;
    this.watcher?.close();
    this.watcher = null;
    this.watchedDir = null;
  }

  private publish(next: CuaLiveStatus, frame?: CuaFrame | null, force = false): CuaLiveStatus {
    const key = JSON.stringify(next);
    const changed = force || key !== this.lastStatusKey || (frame !== undefined && frame !== null && frame.at !== this.lastFrameAt);
    this.lastStatus = next;
    this.lastStatusKey = key;
    if (frame?.at) this.lastFrameAt = frame.at;
    if (changed) this.emit({ type: 'cua', status: next, ...(frame !== undefined ? { frame } : {}) });
    return next;
  }

  async status(): Promise<CuaLiveStatus> {
    if (process.platform !== 'darwin' && !process.env.POLY_CUA_SOCK) {
      return this.publish(offlineStatus());
    }
    this.ensureSubscribed();
    try {
      const live = await cuaHostStatus();
      if (!live) return this.publish(offlineStatus());
      return this.publish(toLiveStatus(live, this.chatOf));
    } catch {
      return this.publish(offlineStatus());
    }
  }

  async frame(): Promise<CuaFrame> {
    if (process.platform !== 'darwin' && !process.env.POLY_CUA_SOCK) return { ...EMPTY_CUA_FRAME };
    try {
      const next = await cuaHostFrame();
      if (next.at && next.at !== this.lastFrameAt) {
        this.lastFrameAt = next.at;
        this.emit({ type: 'cua', status: this.lastStatus, frame: next });
      }
      return next;
    } catch {
      return { ...EMPTY_CUA_FRAME };
    }
  }

  async control(
    action: CuaControlAction,
    opts?: { kind?: 'accessibility' | 'screenRecording'; reason?: string },
  ): Promise<CuaLiveStatus> {
    if (typeof action !== 'string' || !VALID_CUA_ACTIONS.has(action as CuaControlAction)) {
      throw invalid('Choose pause, resume, takeover, kill, or open-permissions.');
    }
    if (action === 'open-permissions') {
      if (opts?.kind !== 'accessibility' && opts?.kind !== 'screenRecording') {
        throw invalid('Choose accessibility or screenRecording.');
      }
    }
    const reason = typeof opts?.reason === 'string' ? opts.reason.trim().slice(0, 500) || undefined : undefined;
    const controlOpts = {
      ...(opts?.kind ? { kind: opts.kind } : {}),
      ...(reason ? { reason } : {}),
    };
    this.ensureSubscribed();
    if (action === 'open-permissions') {
      if (process.platform === 'darwin' || Boolean(process.env.POLY_CUA_SOCK)) {
        const result = await cuaHostControl(action, controlOpts);
        if (result) return this.publish(toLiveStatus(result, this.chatOf), undefined, true);
        return this.status();
      }
      throw new PolyError('unavailable', 'macOS privacy settings are available only on a Mac.');
    }
    const result = await cuaHostControl(action, controlOpts);
    if (!result) throw new PolyError('unavailable', "Poly's computer-use host gave no state, so nothing is known to have changed.");
    return this.publish(toLiveStatus(result, this.chatOf), undefined, true);
  }

  /**
   * Clears a stale `killed` stop flag ("Stopped by user" / "Stopped by Esc kill switch") when the user starts a new
   * turn in Poly. Atomic in `CuaEngine` via `onlyIfKilled: true` so manual Pause or Human Takeover stays untouched,
   * and still gated by `LOCAL_PEERPID` so agents cannot un-kill themselves.
   */
  async clearKilledForUserTurn(): Promise<void> {
    if (this.closed) return;
    if (!this.lastStatus.killed && !this.lastStatus.active && !this.sub) return;
    try {
      const result = await cuaHostControl('resume', { onlyIfKilled: true });
      if (result) this.publish(toLiveStatus(result, this.chatOf), undefined, true);
    } catch {
      // Helper offline or unavailable: never block a user message over a CUA socket error.
    }
  }
}
