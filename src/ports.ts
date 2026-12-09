import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PolyError, type ProjectPorts } from './contract.ts';
import { keepGit } from './git.ts';
import { listeningPorts } from './platform/index.ts';

// A project's listening ports: the TCP sockets listening whose process works in the project's folder, with the process.
// Opens no socket. Delegates OS-specific socket and process discovery to `src/platform/index.ts` (`lsof` on macOS,
// `/proc` on Linux, `netstat` + process metadata on Windows).
// `workers`: the engine's provider workers. The agent CLI each starts (Claude Code, Codex, an ACP agent) is its direct
// child, works in the chat's folder and may listen for its own use (Claude Code does, on 127.0.0.1): never the project's
// port, so left out; what that CLI starts in turn (a dev server an agent ran) is kept. The home folder, General's by
// default, is not read, nor a folder holding it (`/Users`, `/`): every process the person runs works under it, so each
// would count as its.
export async function projectPorts(folder: string, workers: ReadonlySet<number> = new Set()): Promise<ProjectPorts> {
  if (!['darwin', 'linux', 'win32'].includes(process.platform)) {
    throw new PolyError('unavailable', 'Port discovery is not supported on this operating system.');
  }
  const root = await fs.realpath(folder);
  const home = await fs.realpath(os.homedir()).catch(() => null);
  const fromRoot = home === null ? null : path.relative(root, home);
  if (fromRoot !== null && fromRoot !== '..' && !fromRoot.startsWith(`..${path.sep}`) && !path.isAbsolute(fromRoot)) {
    return { ports: [], warnings: ['Ports are not read in the home folder or a folder holding it: every program you run works under it.'], readAt: new Date().toISOString() };
  }
  return listeningPorts(root, workers, { trackChild: keepGit });
}
