import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PolyError, type ProjectPorts } from './contract.ts';
import { keepGit } from './git.ts';

// A project's listening ports: the TCP sockets listening whose process works in the project's folder, with the process.
// Opens no socket. On Linux (another machine), Orca's scanLinuxProcPorts/readProcNet/mapLinuxInodesToPids, launching no
// process. On a Mac, Orca's `scanDarwinLsofPorts` and
// `loadDarwinProcessMetadata` (`src/main/ports/local-workspace-platform-port-scanner.ts`, `darwin-process-metadata.ts`):
// the system's `lsof` for the listening sockets (`-nP -iTCP -sTCP:LISTEN -F pcn`, with Orca's `-b -w` so that a dead
// network mount holds nothing), then for each process its working folder (`-a -p <pids> -d cwd -Fn`).
// `workers`: the engine's provider workers. The agent CLI each starts (Claude Code, Codex, an ACP agent) is its direct
// child, works in the chat's folder and may listen for its own use (Claude Code does, on 127.0.0.1): never the project's
// port, so left out; what that CLI starts in turn (a dev server an agent ran) is kept. The home folder, General's by
// default, is not read, nor a folder holding it (`/Users`, `/`): every process the person runs works under it, so each
// would count as its.
export async function projectPorts(folder: string, workers: ReadonlySet<number> = new Set()): Promise<ProjectPorts> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') throw new PolyError('unavailable', 'Port discovery requires a Mac or a Linux host with /proc.');
  const root = await fs.realpath(folder);
  const home = await fs.realpath(os.homedir()).catch(() => null);
  const fromRoot = home === null ? null : path.relative(root, home);
  if (fromRoot !== null && fromRoot !== '..' && !fromRoot.startsWith(`..${path.sep}`) && !path.isAbsolute(fromRoot)) {
    return { ports: [], warnings: ['Ports are not read in the home folder or a folder holding it: every program you run works under it.'], readAt: new Date().toISOString() };
  }
  if (process.platform === 'darwin') return macPorts(root, workers);
  const warnings = new Set<string>();
  const sockets = new Map<string, { address: string; port: number }>();
  const address = (hex: string): string => {
    const bytes = Buffer.from(hex, 'hex');
    if (os.endianness() === 'LE') for (let i = 0; i < bytes.length; i += 4) bytes.subarray(i, i + 4).reverse();
    return bytes.length === 4 ? [...bytes].join('.') : bytes.toString('hex').match(/.{4}/g)!.join(':');
  };
  for (const name of ['tcp', 'tcp6']) {
    let text: string;
    try { text = await fs.readFile(`/proc/net/${name}`, 'utf8'); } catch (error) {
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
  const ports: ProjectPorts['ports'] = [];
  for (const pid of (await fs.readdir('/proc')).filter(name => /^\d+$/.test(name))) {
    try {
      if (process.getuid && (await fs.stat(`/proc/${pid}`)).uid !== process.getuid()) continue;
      const cwd = await fs.readlink(`/proc/${pid}/cwd`);
      const relative = path.relative(root, cwd);
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
      // Its parent, the field after the name in `stat` (the name may hold spaces and brackets, so read after the last).
      if (workers.size) {
        const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
        if (workers.has(Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]))) continue;
      }
      const processName = (await fs.readFile(`/proc/${pid}/comm`, 'utf8')).trim();
      const seen = new Set<string>();
      for (const fd of await fs.readdir(`/proc/${pid}/fd`)) {
        let link: string;
        try { link = await fs.readlink(`/proc/${pid}/fd/${fd}`); } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
        const inode = /^socket:\[(\d+)\]$/.exec(link)?.[1];
        const socket = inode ? sockets.get(inode) : undefined;
        if (inode && socket && !seen.has(inode)) { seen.add(inode); ports.push({ ...socket, pid: Number(pid), process: processName, cwd }); }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ESRCH') continue; // Process ended during the snapshot.
      warnings.add(`Some process information could not be read (${code || (error as Error).message}). The list may be incomplete.`);
    }
  }
  return { ports: ports.sort((a, b) => a.port - b.port || a.pid - b.pid), warnings: [...warnings], readAt: new Date().toISOString() };
}

const LSOF = '/usr/sbin/lsof';
function lsof(args: string[]): Promise<{ stdout: string; failed: string | null }> {
  return new Promise(resolve => {
    const child = execFile(LSOF, ['-O', '-b', '-w', ...args], { timeout: 10_000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }, (error, stdout) => {
      // lsof exits 1 where it found nothing to list, which is no failure.
      resolve({ stdout: String(stdout ?? ''), failed: error && typeof error.code !== 'number' ? error.message : error && error.code !== 1 ? `lsof ended with ${error.code}.` : null });
    });
    keepGit(child);
  });
}
/** `host:port` as lsof names a socket (`*:3000`, `127.0.0.1:5173`, `[::1]:8080`), as Orca's `parseAddressWithPort` reads it. */
function addressAndPort(name: string): { address: string; port: number } | null {
  const match = /^(.*):(\d+)$/.exec(name.trim());
  if (!match) return null;
  const port = Number(match[2]);
  return port > 0 && port < 65536 ? { address: match[1].replace(/^\[(.*)\]$/, '$1') || '*', port } : null;
}
async function macPorts(folder: string, workers: ReadonlySet<number>): Promise<ProjectPorts> {
  const root = await fs.realpath(folder);
  const warnings = new Set<string>();
  // `R`, each process's parent, so that a provider worker's own CLI is left out (`projectPorts`).
  const listening = await lsof(['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcnR']);
  if (listening.failed) warnings.add(`Some listening ports could not be read (${listening.failed}). The list may be incomplete.`);
  const sockets: { pid: number; process: string; address: string; port: number }[] = [];
  let pid = 0;
  let name = '';
  let parent = 0;
  for (const line of listening.stdout.split('\n')) {
    const value = line.slice(1);
    if (line[0] === 'p') { pid = Number(value); name = ''; parent = 0; } else if (line[0] === 'c') name = value;
    else if (line[0] === 'R') parent = Number(value);
    else if (line[0] === 'n' && pid && !workers.has(parent)) {
      const at = addressAndPort(value);
      if (at && !sockets.some(item => item.pid === pid && item.port === at.port && item.address === at.address)) sockets.push({ pid, process: name, ...at });
    }
  }
  const pids = [...new Set(sockets.map(item => item.pid))];
  const cwds = new Map<number, string>();
  if (pids.length) {
    const found = await lsof(['-a', '-p', pids.join(','), '-d', 'cwd', '-Fn']);
    if (found.failed) warnings.add(`Some processes' folders could not be read (${found.failed}). The list may be incomplete.`);
    let at = 0;
    for (const line of found.stdout.split('\n')) {
      if (line[0] === 'p') at = Number(line.slice(1));
      else if (line[0] === 'n' && at) cwds.set(at, line.slice(1));
    }
  }
  const ports: ProjectPorts['ports'] = [];
  for (const socket of sockets) {
    const cwd = cwds.get(socket.pid);
    if (!cwd) continue;
    const relative = path.relative(root, cwd);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
    ports.push({ address: socket.address, port: socket.port, pid: socket.pid, process: socket.process, cwd });
  }
  return { ports: ports.sort((a, b) => a.port - b.port || a.pid - b.pid), warnings: [...warnings], readAt: new Date().toISOString() };
}
