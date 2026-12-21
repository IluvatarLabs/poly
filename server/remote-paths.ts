// Socket/token path resolution and shared protocol limits for the persistent remote engine holder and thin SSH bridge.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sshControlSocketSupport } from '../src/platform/index.ts';

export const PROTOCOL_VERSION = 1;
export const BRIDGE_IDLE_MS = 60_000;
const parsedIdle = Number(process.env.POLY_REMOTE_IDLE_MS);
export const HOLDER_IDLE_MS = Number.isFinite(parsedIdle) && parsedIdle > 0 ? parsedIdle : 600_000;
export const MAX_REPLAY_EVENTS = 2_000;
export const MAX_REPLAY_BYTES = 4 * 1024 * 1024;
export const MAX_IDEMPOTENCY = 500;
export const IDEMPOTENCY_TTL_MS = 600_000;

export function argValue(flag: string, argv: readonly string[] = process.argv): string | undefined {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

export interface RemoteSocketPaths {
  dir: string;
  sock: string;
  token: string;
}

/**
 * Resolves `target` through symlinks even when the final directory has not yet been created, so bridge and holder
 * always hash the exact same canonical path (for example `/var/...` vs `/private/var/...` on macOS).
 */
function canonicalPath(target: string): string {
  const abs = path.resolve(target);
  try { return fs.realpathSync(abs); } catch { /* Walk up to deepest existing parent. */ }
  const tail: string[] = [];
  let cursor = abs;
  for (;;) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return abs;
    tail.unshift(path.basename(cursor));
    cursor = parent;
    try { return path.join(fs.realpathSync(cursor), ...tail); } catch { /* keep walking up */ }
  }
}

/**
 * Returns the Unix socket and auth token paths for a remote holder serving `dataDir`.
 * Uses `<dataDir>/remote.sock` when within the conservative 100-byte AF_UNIX sun_path budget; otherwise falls back
 * to `/tmp/poly-remote-<uid>/<sha256(canonicalDataDir)[0..16]>.{sock,token}` inside a validated mode-0700 directory.
 */
export function remoteSocketPaths(dataDir: string): RemoteSocketPaths {
  const resolved = canonicalPath(dataDir);
  const directSock = path.join(resolved, 'remote.sock');
  const directToken = path.join(resolved, 'remote.token');
  if (Buffer.byteLength(directSock) <= 100) {
    return { dir: resolved, sock: directSock, token: directToken };
  }
  const uid = process.geteuid ? process.geteuid() : 0;
  const sshControl = sshControlSocketSupport();
  const base = sshControl.baseDir || '/tmp';
  const dir = path.join(base, `poly-remote-${uid}`);
  sshControl.validateDir(dir, uid);
  const hash = createHash('sha256').update(resolved).digest('hex').slice(0, 16);
  return {
    dir,
    sock: path.join(dir, `${hash}.sock`),
    token: path.join(dir, `${hash}.token`),
  };
}
