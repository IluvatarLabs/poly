// Linux systemd detached spawning and logind linger monitoring for the persistent remote engine holder.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findCommand } from '../src/binaries.ts';

/**
 * `reason`: why the holder will not keep running where a command of the user's cannot change it: `kill-user-processes`,
 * it runs in the SSH login session (`spawnDetachedHolder`'s fallback) and logind ends that session's processes at logout,
 * which only an administrator can change (`KillUserProcesses`, `logind.conf(5)`). Absent otherwise.
 */
export interface LingerInfo {
  keepsRunning: boolean | null;
  user: string | null;
  reason?: 'kill-user-processes';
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

/** The user's own runtime folder, in memory, which no other user can open (`pam_systemd(8)`). */
const runtimeDir = (): string => `/run/user/${process.geteuid ? process.geteuid() : 0}`;
const systemdPrivateSocket = (): string => `${runtimeDir()}/systemd/private`;

/**
 * Whether logind ends this user's session processes at logout, decided as logind decides (`manager_shall_kill`,
 * `src/login/logind-core.c`): `KillExcludeUsers` (root when unset) spares, a non-empty `KillOnlyUsers` decides, else
 * `KillUserProcesses`. Null when unknown.
 */
async function logoutKills(user: string): Promise<boolean | null> {
  const busctl = findCommand('busctl');
  if (!busctl) return null;
  const res = await runCmd(busctl, ['--timeout=1', 'get-property', 'org.freedesktop.login1', '/org/freedesktop/login1', 'org.freedesktop.login1.Manager', 'KillUserProcesses', 'KillOnlyUsers', 'KillExcludeUsers'], 2_000);
  if (!res.ok) return null;
  const [kill = '', only = '', exclude = ''] = res.stdout.trim().split('\n').map(line => line.trim());
  const names = (line: string): string[] | null => /^as\s+\d+/.test(line) ? [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(match => match[1]) : null;
  const onlyUsers = names(only);
  const excludeUsers = names(exclude);
  if (!onlyUsers || !excludeUsers || !/^b\s+(?:true|false)\b/i.test(kill)) return null;
  if (excludeUsers.includes(user) || (!excludeUsers.length && user === 'root')) return false;
  if (onlyUsers.length) return onlyUsers.includes(user);
  return /^b\s+true\b/i.test(kill);
}

function userName(): string | null {
  try { return os.userInfo().username || null; } catch { return null; }
}

/** Where this process runs: a unit of the user's systemd manager, a logind login session's scope, or neither. */
function placement(): 'manager' | 'session' | null {
  let cgroup: string;
  try { cgroup = fs.readFileSync('/proc/self/cgroup', 'utf8'); } catch { return null; }
  if (/\/user@\d+\.service\//.test(cgroup)) return 'manager';
  if (/\/session-[^/\s]+\.scope\b/.test(cgroup)) return 'session';
  return null;
}

/**
 * Spawns the persistent remote holder detached from the SSH session, where logout leaves it running.
 * On Linux with a systemd user manager, where the bridge runs in a logind login session that logout does not kill
 * (`logoutKills`: Debian's and Ubuntu's default `KillUserProcesses=no`), as tmux runs and Claude Desktop's SSH helper:
 * `spawn(..., { detached: true })` + `unref()` in that session, whose scope logout abandons without killing it
 * (`logind.conf(5)`); a user manager without lingering would stop it 10 s after the last logout (`UserStopDelaySec=`).
 * Elsewhere on such hosts, as a unit of the user's systemd manager (`systemd-run --user --quiet --collect
 * --unit=poly-remote-<hash>`, `KillMode=process`), outside the session scope logout kills, which outlives the last logout
 * while lingering is on (`checkLinger`). Its environment, the login shell's, which can hold keys, goes in a mode-0600
 * `EnvironmentFile=` in the user's own runtime folder, never on a command line, which every user of the machine can read;
 * the manager reads the file before it starts the unit (`exec_spawn`, systemd 237 to 257), and it is then deleted.
 * (`--setenv=NAME`, the value left out, is systemd 250's: Ubuntu 22.04 has 249.) Other hosts, and where `systemd-run`
 * fails: the detached `spawn`. Its answer asks whether the holder started here still runs.
 */
export async function spawnDetachedHolder(
  nodePath: string,
  holderScript: string,
  args: string[],
  logPath: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<() => Promise<boolean>> {
  fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });

  const user = process.platform === 'linux' && placement() === 'session' ? userName() : null;
  if (process.platform === 'linux' && fs.existsSync(systemdPrivateSocket()) && !(user && await logoutKills(user) === false)) {
    const systemdRun = findCommand('systemd-run');
    if (systemdRun) {
      const hash = `${createHash('sha256').update(logPath).digest('hex').slice(0, 8)}-${randomBytes(3).toString('hex')}`;
      const unit = `poly-remote-${hash}`;
      const lines: string[] = [];
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined || SKIP_ENV.has(key)) continue;
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || /[\0\r\n]/.test(value)) continue;
        lines.push(`${key}="${value.replace(/["\\$`]/g, '\\$&')}"\n`);
      }
      const envFile = path.join(runtimeDir(), `${unit}.env`);
      let res: Awaited<ReturnType<typeof runCmd>>;
      try {
        fs.writeFileSync(envFile, lines.join(''), { mode: 0o600, flag: 'wx' });
        res = await runCmd(
          systemdRun,
          [
            '--user', '--quiet', '--collect',
            `--unit=${unit}`,
            '-p', 'KillMode=process',
            '-p', 'StandardOutput=null',
            '-p', `StandardError=append:${logPath}`,
            '-p', `EnvironmentFile=${envFile}`,
            '--', nodePath, holderScript, ...args,
          ],
          5_000,
          env,
        );
      } catch (error) {
        res = { ok: false, stdout: '', stderr: (error as Error).message };
      } finally {
        fs.rmSync(envFile, { force: true });
      }
      // A manager too slow to answer has not said that it ended.
      if (res.ok) return async () => !/^(?:inactive|failed|unknown)/.test((await runCmd('systemctl', ['--user', 'is-active', unit], 5_000, env)).stdout);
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
    return async () => child.exitCode === null && child.signalCode === null;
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
 * Checks whether Linux systemd-logind will keep this holder running after SSH logout, judged where it runs
 * (`spawnDetachedHolder`): in a login session's scope, unless logind kills the user's session processes
 * (`logoutKills`, then with `reason`); under the user's manager, while lingering is on; elsewhere, unknown (null). On non-Linux or hosts
 * without a systemd user manager, returns `{ keepsRunning: null, user: null }`. Under the manager, when `tryEnable` is
 * true and linger is off, performs one best-effort `loginctl --no-ask-password enable-linger`.
 */
export async function checkLinger(options: { tryEnable?: boolean } = {}): Promise<LingerInfo> {
  if (process.platform !== 'linux' || !fs.existsSync(systemdPrivateSocket())) {
    return { keepsRunning: null, user: null };
  }
  const user = userName();
  if (!user) return { keepsRunning: null, user: null };

  const where = placement();
  if (where === 'session') {
    // In the login session (where logout does not end it, or where `systemd-run` was missing or failed): lingering cannot
    // keep it there, only logind's own settings can, so where they end it the reason goes with the answer.
    const kills = await logoutKills(user);
    return kills ? { keepsRunning: false, user, reason: 'kill-user-processes' } : { keepsRunning: kills === null ? null : true, user };
  }
  if (where !== 'manager') return { keepsRunning: null, user };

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
    if (next.keepsRunning === latest.keepsRunning && next.user === latest.user && next.reason === latest.reason) return;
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
