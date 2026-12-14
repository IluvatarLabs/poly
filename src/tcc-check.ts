// Zero-happy-path-cost macOS TCC (`Privacy_FilesAndFolders`) timeout diagnosis. Only invoked after an agent
// start, initialize, or resume request times out: checks whether the workspace lives inside a TCC-protected
// folder (`~/Documents`, `~/Desktop`, `~/Downloads`) or a non-boot external mount root (without `stat`ing wedged
// mounts) and probes `fs.promises.readdir` under a 750 ms timeout, deduped per path so wedged mounts cannot pile
// up libuv threadpool work.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PROBE_TIMEOUT_MS = 750;
const VOLUMES_ROOT = path.join(path.sep, 'Volumes');
const VOLUMES_PREFIX = `${VOLUMES_ROOT}${path.sep}`;
export const TCC_HINT = 'macOS may be blocking access to this folder. Check System Settings › Privacy & Security › Files and Folders and allow Poly (and your CLI/terminal).';

const inflightReads = new Map<string, Promise<boolean>>();

/**
 * Whether `resolved` (already absolute/normalized without `realpathSync`) lies under `~/Documents`, `~/Desktop`,
 * `~/Downloads`, or a non-boot external volume mount. Checks the mount entry with `readlinkSync` alone so a
 * wedged network/external volume is never `stat`'d.
 */
export function isTccProtectedPath(resolved: string, home: string = os.homedir()): boolean {
  const normalizedHome = path.resolve(home);
  for (const name of ['Documents', 'Desktop', 'Downloads']) {
    const dir = path.join(normalizedHome, name);
    if (resolved === dir || resolved.startsWith(`${dir}/`)) return true;
  }
  if (resolved.startsWith(VOLUMES_PREFIX)) {
    const mount = resolved.slice(VOLUMES_PREFIX.length).split('/')[0];
    if (!mount) return false;
    try {
      // macOS represents the boot volume under the volumes root as a symlink targeting `/`.
      if (fs.readlinkSync(path.join(VOLUMES_ROOT, mount)) === '/') return false;
    } catch {
      // Not a symlink (real mount directory) or unreadable entry: treat as a non-boot volume.
    }
    return true;
  }
  return false;
}

/** Whether an error represents a start/initialize/resume timeout. */
export function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if ((error as { timedOut?: unknown }).timedOut === true) return true;
  const message = (error as { message?: unknown }).message;
  return typeof message === 'string' && /did not answer|timed?\s*out|timeout|deadline/i.test(message);
}

function startReadProbe(resolved: string): Promise<boolean> {
  const existing = inflightReads.get(resolved);
  if (existing) return existing;
  const probe = fs.promises.readdir(resolved).then(
    () => false,
    (error: NodeJS.ErrnoException) => error?.code === 'EPERM' || error?.code === 'EACCES',
  );
  inflightReads.set(resolved, probe);
  void probe.finally(() => {
    if (inflightReads.get(resolved) === probe) inflightReads.delete(resolved);
  });
  return probe;
}

/**
 * Probes a workspace after a startup/initialize/resume timeout on macOS. Returns an actionable TCC hint when
 * reading the folder stalls past 750 ms or fails with `EPERM`/`EACCES`, otherwise null.
 */
export async function diagnoseTccTimeout(
  workspace: string,
  options: { platform?: string; home?: string; timeoutMs?: number } = {},
): Promise<string | null> {
  if ((options.platform ?? process.platform) !== 'darwin' || !workspace) return null;
  const resolved = path.resolve(workspace);
  if (!isTccProtectedPath(resolved, options.home ?? os.homedir())) return null;
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  const blocked = await Promise.race([
    startReadProbe(resolved),
    new Promise<boolean>(resolve => {
      timer = setTimeout(() => resolve(true), timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  return blocked ? TCC_HINT : null;
}

/** Appends the macOS TCC Files and Folders hint to a timeout error when the workspace probe stalls or is denied. */
export async function withTccTimeoutHint(error: unknown, workspace: string): Promise<Error> {
  const failure = error instanceof Error ? error : new Error(String(error));
  const hint = await diagnoseTccTimeout(workspace);
  if (!hint || failure.message.includes(hint)) return failure;
  return Object.assign(new Error(`${failure.message}\n${hint}`), failure);
}
