// A CLI's own local HTTP server, started for a moment to ask it what its commands do not say (OpenCode 2.x has no
// `models --verbose`, and keeps its sign-ins in its database behind its API; OpenCode 1.x and Kilo name their default model
// only there): bound to 127.0.0.1 at a port of the system's choosing, with a password of Poly's that no one else is given,
// and ended with everything under it as soon as it has answered. It runs as the agent's own CLI, with the agent's own
// environment and data, so what it answers and does is what the CLI itself would.
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { killProcessGroup, killProcessTree } from './platform/index.ts';

/** How a CLI's own HTTP server is started and asked: OpenCode 2.x, OpenCode 1.x, Kilo. */
export interface ServerKind { args: string[]; user: string; passwords: string[]; userVariable: string; directory: (folder: string) => string }
export const SERVERS: Record<'opencode2' | 'opencode1' | 'kilo', ServerKind> = {
  // `opencode serve --stdio` prints `{"url":…}` and ends when its input closes (2.x `packages/cli/src/server-process.ts`);
  // basic auth `opencode` (`packages/server/src/process.ts`), its password `OPENCODE_PASSWORD`, legacy
  // `OPENCODE_SERVER_PASSWORD` (`packages/cli/src/env.ts`); a request's folder `location[directory]`
  // (`packages/server/src/location.ts`).
  opencode2: { args: ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'], user: 'opencode', passwords: ['OPENCODE_PASSWORD', 'OPENCODE_SERVER_PASSWORD'],
    userVariable: 'OPENCODE_SERVER_USERNAME', directory: folder => `location%5Bdirectory%5D=${encodeURIComponent(folder)}` },
  // 1.x `opencode serve` prints "opencode server listening on http://…" (`src/cli/cmd/serve.ts`), basic auth `opencode` /
  // `OPENCODE_SERVER_PASSWORD` (`src/server/auth.ts`), a request's folder `directory`; Kilo, its fork, the same as `kilo`.
  opencode1: { args: ['serve', '--hostname', '127.0.0.1', '--port', '0'], user: 'opencode', passwords: ['OPENCODE_SERVER_PASSWORD'],
    userVariable: 'OPENCODE_SERVER_USERNAME', directory: folder => `directory=${encodeURIComponent(folder)}` },
  kilo: { args: ['serve', '--hostname', '127.0.0.1', '--port', '0'], user: 'kilo', passwords: ['KILO_SERVER_PASSWORD'],
    userVariable: 'KILO_SERVER_USERNAME', directory: folder => `directory=${encodeURIComponent(folder)}` },
};

/**
 * The servers open now, by process id. Kilo's and OpenCode 1.x's outlive the process that began them, so Poly's end ends them:
 * each a group of its own (`detached`), as an npm install's launcher has the program under it.
 */
const running = new Set<number>();
process.on('exit', () => { for (const pid of running) killProcessGroup(pid, 'SIGKILL'); });
// A closed terminal ends `npm start` by this signal, which by itself runs no `exit`.
process.once('SIGHUP', () => { process.exit(129); });

/**
 * Starts the CLI's own server on 127.0.0.1 at a port of the system's choosing, with a new password of Poly's that no one
 * else is given, answers `read` with a way to ask it, then ends the server and everything under it at once. What it answers
 * is read field by field: a provider's settings, where its key may be, are never kept, logged or passed on, and a failed
 * request says only its status.
 */
export async function withServer<T>(kind: ServerKind, bin: string, env: NodeJS.ProcessEnv, folder: string,
  read: (get: (route: string, method?: 'GET' | 'POST' | 'DELETE', body?: unknown) => Promise<unknown>) => Promise<T>): Promise<T> {
  const password = randomBytes(32).toString('hex');
  const own: NodeJS.ProcessEnv = { ...env };
  for (const name of kind.passwords) own[name] = password;
  delete own[kind.userVariable];
  const child = spawn(bin, kind.args, { cwd: os.homedir(), env: own, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  if (child.pid) running.add(child.pid);
  const named = `\`${path.basename(bin)} ${kind.args.join(' ')}\``;
  let said = '';
  child.stderr.on('data', (chunk: Buffer) => { said = (said + chunk.toString('utf8')).slice(-4000); });
  child.stdin.on('error', () => {});
  const end = async () => {
    try { child.stdin.end(); } catch { /* Already closed. */ }
    await killProcessTree(child.pid);
    if (child.pid) { killProcessGroup(child.pid, 'SIGKILL'); running.delete(child.pid); }
    // Gone before the reading is said done, so nothing it writes as it ends is taken for a change of the user's (`stampOf`).
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>(resolve => { child.once('exit', () => resolve()); setTimeout(resolve, 2000).unref(); });
    }
  };
  try {
    const address = await new Promise<string>((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error(`${named} did not say where it listens in 30 s.`)), 30_000);
      child.stdout.on('data', (chunk: Buffer) => {
        out = (out + chunk.toString('utf8')).slice(-8000);
        const found = /http:\/\/127\.0\.0\.1:(\d+)/.exec(out);
        if (found) { clearTimeout(timer); resolve(`http://127.0.0.1:${found[1]}`); }
      });
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('close', code => { clearTimeout(timer); reject(new Error(said.trim() || `${named} ended with ${code}.`)); });
    });
    const authorization = `Basic ${Buffer.from(`${kind.user}:${password}`).toString('base64')}`;
    // Localhost HTTP via `node:http` (not global `fetch`), avoiding undici's WASM parser and its ~15 MB native RSS cost.
    const request = (url: string, method: 'GET' | 'POST' | 'DELETE', headers: Record<string, string>, payload: string | undefined) =>
      new Promise<{ status: number; text: string }>((resolve, reject) => {
        const req = http.request(url, { method, headers, signal: AbortSignal.timeout(20_000), agent: false }, res => {
          text(res).then(said => resolve({ status: res.statusCode ?? 0, text: said }),
            () => reject(new Error('The server closed the connection before it had answered.')));
        });
        req.on('error', reject);
        req.end(payload);
      });
    // A refusal says its status and the server's own `message` where it gives one; nothing else of an answer is said.
    const get = async (route: string, method: 'GET' | 'POST' | 'DELETE' = 'GET', body?: unknown): Promise<unknown> => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const answer = await request(
        `${address}${route}${route.includes('?') ? '&' : '?'}${kind.directory(folder)}`,
        method,
        { authorization, accept: 'application/json', ...(payload ? { 'content-type': 'application/json' } : {}) },
        payload,
      );
      const parse = () => { try { return JSON.parse(answer.text); } catch { return null; } };
      if (answer.status < 200 || answer.status >= 300) {
        const said = (parse() as { message?: unknown } | null)?.message;
        throw new Error(typeof said === 'string' && said.trim() ? said.trim() : `${named} answered ${route.split('?')[0]} with ${answer.status}.`);
      }
      return answer.status === 204 ? null : parse();
    };
    return await read(get);
  } finally {
    await end();
  }
}

/** A list in a 2.x answer's envelope (`{ location, data }`), else []. */
export const listIn = (answer: unknown): Record<string, unknown>[] => {
  const data = (answer as { data?: unknown } | null)?.data;
  return Array.isArray(data) ? data.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object') : [];
};
export const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Each program's major version by its path and modification time, so that an update is read again. */
const majors = new Map<string, Promise<number | null>>();
/**
 * OpenCode's major version as its own `--version` prints it ("opencode v2.5.1"), null where it prints none Poly can read:
 * 2.x keeps its sign-ins and models behind its server's API, 1.x in its commands.
 */
export function majorVersion(bin: string, env: NodeJS.ProcessEnv): Promise<number | null> {
  let stamp = '';
  try { stamp = String(fs.statSync(bin).mtimeMs); } catch { /* Read as it is. */ }
  const key = `${bin}\0${stamp}`;
  let known = majors.get(key);
  if (!known) {
    known = new Promise(resolve => {
      execFile(bin, ['--version'], { cwd: os.homedir(), env, timeout: 15_000, maxBuffer: 65_536 }, (error, stdout) => {
        const found = /(\d+)\.\d+\.\d+/.exec(String(stdout ?? ''));
        resolve(error || !found ? null : Number(found[1]));
      });
    });
    majors.set(key, known);
  }
  return known;
}

/**
 * Waits for OpenCode 2.x's catalogue: its server answers before its plugins have loaded its providers, models and
 * integrations (empty lists until then), so `GET /api/plugin` is asked until it lists any, as its own CLI does
 * (`packages/cli/src/services/plugin-startup.ts`).
 */
export async function loaded(get: (route: string) => Promise<unknown>): Promise<void> {
  for (const started = Date.now(); !listIn(await get('/api/plugin')).length;) {
    if (Date.now() - started > 30_000) throw new Error('OpenCode did not load its providers in 30 s.');
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}
