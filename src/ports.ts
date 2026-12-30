import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ProjectPorts } from './contract.ts';
import { keepGit } from './git.ts';
import { listeningPorts } from './platform/index.ts';

// A project's listening ports: the TCP sockets listening whose process works in the project's folder, with the process.
// Opens no socket: `src/platform/index.ts` finds sockets and processes (`lsof` on macOS, `/proc` on Linux).
// `workers`: the engine's provider workers. The agent CLI each starts (Claude Code, Codex, an ACP agent) is its direct
// child, works in the chat's folder and may listen for its own use (Claude Code does, on 127.0.0.1): never the project's
// port, so left out; what that CLI starts in turn (a dev server an agent ran) is kept. The home folder, General's by
// default, is not read, nor a folder holding it (`/Users`, `/`): every process the person runs works under it, so each
// would count as its.
const portsInflight = new Map<string, Promise<ProjectPorts>>();
let homeCache: { raw: string; resolved: Promise<string | null> } | null = null;
function homeRealpath(): Promise<string | null> {
  const raw = os.homedir();
  if (!homeCache || homeCache.raw !== raw) homeCache = { raw, resolved: fs.realpath(raw).catch(() => null) };
  return homeCache.resolved;
}

export async function projectPorts(folder: string, workers: ReadonlySet<number> = new Set()): Promise<ProjectPorts> {
  const root = await fs.realpath(folder);
  const home = await homeRealpath();
  const fromRoot = home === null ? null : path.relative(root, home);
  if (fromRoot !== null && fromRoot !== '..' && !fromRoot.startsWith(`..${path.sep}`) && !path.isAbsolute(fromRoot)) {
    return { ports: [], warnings: ['Ports are not read in the home folder or a folder holding it: every program you run works under it.'], readAt: new Date().toISOString() };
  }
  const key = `${root}\0${[...workers].sort((a, b) => a - b).join(',')}`;
  const inflight = portsInflight.get(key);
  if (inflight) return inflight;
  const promise = listeningPorts(root, workers, { trackChild: keepGit })
    .finally(() => {
      if (portsInflight.get(key) === promise) portsInflight.delete(key);
    });
  portsInflight.set(key, promise);
  return promise;
}
