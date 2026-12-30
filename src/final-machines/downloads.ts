// Remote SSH download destination validation, symlink-safe CLI session-store checks, and atomic temp-sibling commit.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inSessionStore } from '../../server/explorer.ts';
import { PolyError } from '../contract.ts';

export interface DownloadOptions {
  /** Exact local destination path (replaces an existing item only after `scp` succeeds, trashing the old one first). */
  destination?: string;
  /** Local directory to save into under a free name (`name.ext`, `name (1).ext`, ...). Defaults to `~/Downloads`. */
  folder?: string;
}

export type DownloadPlan =
  | { mode: 'destination'; destination: string; parent: string }
  | { mode: 'folder'; folder: string; base: string };

const expandHomePath = (value: string): string => (value === '~' ? os.homedir() : value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value);
const foldPath = (value: string): string => (process.platform === 'darwin' ? value.toLowerCase() : value);

/** Resolves `target` through symlinks via its nearest existing ancestor (following broken leaf symlinks too). */
function realpathNearest(target: string, depth = 0): string {
  const resolved = path.resolve(target);
  if (depth > 20) return resolved;
  const tail: string[] = [];
  let cursor = resolved;
  for (;;) {
    try {
      const real = fs.realpathSync(cursor);
      return tail.length ? path.join(real, ...tail) : real;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        try {
          if (fs.lstatSync(cursor).isSymbolicLink()) {
            const linked = path.resolve(path.dirname(cursor), fs.readlinkSync(cursor));
            const realLinked = realpathNearest(linked, depth + 1);
            return tail.length ? path.join(realLinked, ...tail) : realLinked;
          }
        } catch { /* cursor does not exist */ }
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      tail.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

/** Validates remote download destination/folder options (including symlink-safe CLI session-store checks). */
export function resolveDownloadPlan(remotePath: string, options?: DownloadOptions): DownloadPlan {
  if (typeof remotePath !== 'string' || !remotePath.startsWith('/') || remotePath.includes('\0')) {
    throw new PolyError('invalid', 'Name the file by its full path there.');
  }
  const hasDest = options?.destination !== undefined;
  const hasFolder = options?.folder !== undefined;
  if (hasDest && hasFolder) {
    throw new PolyError('invalid', 'Choose either a destination path or a download folder, not both.');
  }
  if (hasDest) {
    const raw = options!.destination;
    if (typeof raw !== 'string' || !raw || raw.includes('\0')) {
      throw new PolyError('invalid', 'Name the destination by its full path.');
    }
    const expanded = expandHomePath(raw);
    if (!path.isAbsolute(expanded)) throw new PolyError('invalid', 'Name the destination by its full path.');
    const resolved = path.resolve(expanded);
    const real = realpathNearest(resolved);
    const home = path.resolve(os.homedir());
    const homeReal = realpathNearest(home);
    if (
      resolved === '/' || real === '/'
      || foldPath(resolved) === foldPath(home) || foldPath(real) === foldPath(home)
      || foldPath(resolved) === foldPath(homeReal) || foldPath(real) === foldPath(homeReal)
    ) {
      throw new PolyError('invalid', 'Choose a specific file or folder path, not the root or home folder.');
    }
    if (inSessionStore(resolved) || inSessionStore(real)) {
      throw new PolyError('invalid', 'That destination is in a CLI’s own session store, which Poly does not change.');
    }
    const parent = path.dirname(resolved);
    try {
      if (!fs.statSync(parent).isDirectory()) {
        throw new PolyError('invalid', 'The destination’s parent path is not a folder.');
      }
    } catch (error) {
      if (error instanceof PolyError) throw error;
    }
    return { mode: 'destination', destination: resolved, parent };
  }
  let folder: string;
  if (hasFolder) {
    const raw = options!.folder;
    if (typeof raw !== 'string' || !raw || raw.includes('\0')) {
      throw new PolyError('invalid', 'Name the download folder by its full path.');
    }
    const expanded = expandHomePath(raw);
    if (!path.isAbsolute(expanded)) throw new PolyError('invalid', 'Name the download folder by its full path.');
    const resolved = path.resolve(expanded);
    const real = realpathNearest(resolved);
    if (inSessionStore(resolved) || inSessionStore(real)) {
      throw new PolyError('invalid', 'That download folder is in a CLI’s own session store, which Poly does not change.');
    }
    let exists = false;
    try { fs.lstatSync(resolved); exists = true; } catch { exists = false; }
    if (exists) {
      let isDir = false;
      try { isDir = fs.statSync(resolved).isDirectory(); } catch { isDir = false; }
      if (!isDir) throw new PolyError('invalid', 'The download folder must be a directory.');
    }
    folder = resolved;
  } else {
    folder = path.join(os.homedir(), 'Downloads');
    if (inSessionStore(folder) || inSessionStore(realpathNearest(folder))) {
      throw new PolyError('invalid', 'That download folder is in a CLI’s own session store, which Poly does not change.');
    }
  }
  const cleanRemote = remotePath.length > 1 ? remotePath.replace(/\/+$/, '') : remotePath;
  const rawBase = path.posix.basename(cleanRemote);
  const base = !rawBase || rawBase === '/' || rawBase === '.' || rawBase === '..' ? 'download' : rawBase;
  const file = path.join(folder, base);
  if (inSessionStore(file) || inSessionStore(realpathNearest(file))) {
    throw new PolyError('invalid', 'That destination is in a CLI’s own session store, which Poly does not change.');
  }
  return { mode: 'folder', folder, base };
}

/** Moves a completed temp sibling download into place, trashing any replaced target first and cleaning up on failure. */
export async function commitDownloadTemp(
  tmp: string,
  plan: DownloadPlan,
  trash: (target: string) => Promise<{ trashed: boolean; reason?: string }>,
): Promise<string> {
  try {
    if (plan.mode === 'destination') {
      let exists = false;
      try { fs.lstatSync(plan.destination); exists = true; } catch { exists = false; }
      if (exists) {
        const moved = await trash(plan.destination);
        if (!moved.trashed) {
          throw new Error(moved.reason ? `Could not replace existing item: ${moved.reason}` : 'Could not move the existing item to the Trash.');
        }
      }
      fs.renameSync(tmp, plan.destination);
      return plan.destination;
    }
    const isDir = fs.lstatSync(tmp).isDirectory();
    const extension = isDir ? '' : path.extname(plan.base);
    const stem = extension ? plan.base.slice(0, -extension.length) : plan.base;
    const occupied = (candidate: string) => {
      try { fs.lstatSync(candidate); return true; } catch { return false; }
    };
    let target = path.join(plan.folder, plan.base);
    for (let count = 1; occupied(target); count++) target = path.join(plan.folder, `${stem} (${count})${extension}`);
    fs.renameSync(tmp, target);
    return target;
  } catch (error) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw error;
  }
}
