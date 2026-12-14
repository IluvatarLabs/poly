// Linux systemd detached spawning and logind linger monitoring for the persistent remote engine holder.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findCommand } from '../src/binaries.ts';

export interface LingerInfo {
  keepsRunning: boolean | null;
  user: string | null;
}

const UINT64_MAX = 18446744073709551615n;
const LINGER_POLL_MS = 60_000;
// Session-bound variables that should not be baked into a long-lived systemd transient unit.
const SKIP_ENV = new Set(['SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY', 'SHLVL', 'PWD', 'OLDPWD', '_']);

function runCmd(bin: string, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    execFile(bin, args, { timeout: timeoutMs, encoding: 'utf8', ...(env ? { env } : {}) }, (error, stdout, stderr) => {
      resolve({ ok: !error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

function systemdPrivateSocket(): string {
  const uid = process.geteuid ? process.geteuid() : 0;
  return `/run/user/${uid}/systemd/private`;
}

/** Whether this host is Linux with a live systemd user manager (`systemd-run --user` available). */
export function hasSystemdUserManager(): boolean {
  if (process.platform !== 'linux') return false;
  if (!fs.existsSync(systemdPrivateSocket())) return false;
  return Boolean(findCommand('systemd-run'));
}

/**
 * Spawns the persistent remote holder detached from the SSH session.
 * On Linux with a live systemd user manager, uses `systemd-run --user --quiet --collect --unit=poly-remote-<hash>`
 * with `KillMode=process` so `KillUserProcesses=yes` does not kill the holder on SSH logout, forwarding the login
 * shell's environment via `--setenv`. Falls back to `spawn(..., { detached: true })` + `unref()`.
 */
export async function spawnDetachedHolder(
  nodePath: string,
  holderScript: string,
  args: string[],
  logPath: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });

  if (process.platform === 'linux' && fs.existsSync(systemdPrivateSocket())) {
    const systemdRun = findCommand('systemd-run');
    if (systemdRun) {
      const hash = `${createHash('sha256').update(logPath).digest('hex').slice(0, 8)}-${randomBytes(3).toString('hex')}`;
      const setenvArgs: string[] = [];
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined || SKIP_ENV.has(key)) continue;
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || /[\0\r\n]/.test(value)) continue;
        setenvArgs.push(`--setenv=${key}=${value}`);
      }
      const res = await runCmd(
        systemdRun,
        [
          '--user', '--quiet', '--collect',
          `--unit=poly-remote-${hash}`,
          '-p', 'KillMode=process',
          '-p', 'StandardOutput=null',
          '-p', `StandardError=append:${logPath}`,
          ...setenvArgs,
          '--', nodePath, holderScript, ...args,
        ],
        5_000,
        env,
      );
      if (res.ok) return;
      console.error(`systemd-run failed (${res.stderr.trim() || 'unknown error'}); falling back to detached spawn.`);
    }
  }

  const logFd = fs.openSync(logPath, 'a', 0o600);
  try {
    const child = spawn(nodePath, [holderScript, ...args], {
      detached: true,
      stdio: ['ignore', 'ignore', logFd],
      env,
    });
    child.unref();
  } finally {
    fs.closeSync(logFd);
  }
}

async function isLingerOn(user: string): Promise<boolean | null> {
  const escaped = user.replace(/[^a-zA-Z0-9_.-]/g, ch => `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`);
  if (fs.existsSync(path.join('/var/lib/systemd/linger', escaped)) || fs.existsSync(path.join('/var/lib/systemd/linger', user))) {
    return true;
  }
  const loginctl = findCommand('loginctl');
  if (!loginctl) return null;
  const res = await runCmd(loginctl, ['show-user', '-p', 'Linger', '--value', '--', user], 2_000);
  if (!res.ok) return null;
  const value = res.stdout.trim().toLowerCase();
  if (value === 'yes') return true;
  if (value === 'no') return false;
  return null;
}

/**
 * Checks whether Linux systemd-logind will keep the user's background holder running after SSH logout.
 * On non-Linux or hosts without a systemd user manager, returns `{ keepsRunning: null, user: null }`.
 * When `tryEnable` is true and linger is off, performs one non-blocking best-effort `loginctl --no-ask-password enable-linger`.
 */
export async function checkLinger(options: { tryEnable?: boolean } = {}): Promise<LingerInfo> {
  if (process.platform !== 'linux' || !fs.existsSync(systemdPrivateSocket())) {
    return { keepsRunning: null, user: null };
  }
  let user: string;
  try { user = os.userInfo().username; } catch { return { keepsRunning: null, user: null }; }
  if (!user) return { keepsRunning: null, user: null };

  let linger = await isLingerOn(user);
  if (linger === true) return { keepsRunning: true, user };

  if (linger === false && options.tryEnable) {
    const loginctl = findCommand('loginctl');
    if (loginctl) {
      await runCmd(loginctl, ['--no-ask-password', 'enable-linger', '--', user], 3_000);
      linger = await isLingerOn(user);
      if (linger === true) return { keepsRunning: true, user };
    }
  }

  if (linger !== false) return { keepsRunning: null, user };

  const busctl = findCommand('busctl');
  if (!busctl) return { keepsRunning: null, user };

  const [delayRes, killRes] = await Promise.all([
    runCmd(busctl, ['--timeout=1', 'get-property', 'org.freedesktop.login1', '/org/freedesktop/login1', 'org.freedesktop.login1.Manager', 'UserStopDelayUSec'], 2_000),
    runCmd(busctl, ['--timeout=1', 'get-property', 'org.freedesktop.login1', '/org/freedesktop/login1', 'org.freedesktop.login1.Manager', 'KillUserProcesses'], 2_000),
  ]);

  if (killRes.ok && /^b\s+true\b/i.test(killRes.stdout.trim())) {
    return { keepsRunning: false, user };
  }
  const match = /^t\s+(\d+)\b/.exec(delayRes.stdout.trim());
  if (delayRes.ok && match) {
    try {
      const delay = BigInt(match[1]);
      if (delay < UINT64_MAX) return { keepsRunning: false, user };
    } catch { /* fall through to null */ }
  }
  return { keepsRunning: null, user };
}

/**
 * Starts an asynchronous initial linger check (never blocking holder startup/`ready`) and an unref'd 60 s poll
 * that invokes `onChange` whenever linger status changes so the UI warning clears once the user enables linger.
 */
export function startLingerMonitor(onChange: (linger: LingerInfo) => void): { current: () => LingerInfo; stop: () => void } {
  let latest: LingerInfo = { keepsRunning: null, user: null };
  let stopped = false;

  const update = (next: LingerInfo) => {
    if (stopped) return;
    if (next.keepsRunning === latest.keepsRunning && next.user === latest.user) return;
    latest = next;
    onChange(latest);
  };

  if (process.platform !== 'linux' || !fs.existsSync(systemdPrivateSocket())) {
    return { current: () => latest, stop: () => { stopped = true; } };
  }

  void checkLinger({ tryEnable: true }).then(update).catch(() => {});

  const timer = setInterval(() => {
    void checkLinger({ tryEnable: false }).then(update).catch(() => {});
  }, LINGER_POLL_MS);
  timer.unref();

  return {
    current: () => latest,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
