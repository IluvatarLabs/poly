// The HTTP server, the browser backup: it serves the GUI's files, answers each request from the table in
// `server/routes.ts` and turns the engine's events into Server-Sent Events. It holds no chat state. It binds 127.0.0.1
// only; remote use is a same-port `ssh -L`. Every request carries the token it prints at start. Start it
// as `node server/main.ts`; the agents inherit its environment. The Mac app does not use it: it reaches the
// same table over a pipe (`server/stdio.ts`) and opens no port by default (only an opt-in authenticated
// loopback listener on `127.0.0.1` while Settings › Remote Access is enabled).
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// The engine's modules come through Node's own compile cache, enabled before they are imported, as npm (`lib/cli.js`)
// and TypeScript (`lib/tsc.js`, "a shim which defers loading the real module until the compile cache is enabled") load
// theirs: a module already stripped of its types is read from the cache, and Node's type stripper, whose memory stays
// at the size of the largest file it has stripped, is not run for it. It never throws; a cache it cannot use is said.
import { constants, enableCompileCache } from 'node:module';
const cache = enableCompileCache();
if (cache.status === constants.compileCacheStatus.FAILED) console.error(`Poly: no module compile cache: ${cache.message}`);
const { openEngine } = await import('../src/index.ts');
const { createPolyHttpServer } = await import('./http-server.ts');
import type { Engine } from '../src/index.ts';

async function main(): Promise<void> {
  const port = Number(process.env.POLY_PORT || 4680);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('POLY_PORT must be a port number from 1 to 65535.');
  const dataDir = process.env.POLY_DATA || path.join(os.homedir(), '.poly');
  // Dropped files staged by the browser backup (`/api/files/stage`), kept private to this instance.
  const staged = path.join(dataDir, 'staged');
  // Made at each start: without it, any local process that sends the right `Host` and `X-Poly: 1` would pass, and with
  // terminals that is a shell.
  const token = randomBytes(32).toString('hex');
  let engine: Engine | null = null;
  let closing = false;

  const polyServer = createPolyHttpServer({
    mode: 'backup',
    port,
    token,
    stagedDir: staged,
  });

  // The port is bound before the engine opens, so a second start on the same port stops before it touches a log.
  try {
    await polyServer.listen(port, '127.0.0.1');
  } catch (error) {
    console.error(`Could not start: ${(error as Error).message}`);
    process.exitCode = 1;
    await polyServer.close();
    return;
  }

  // Clear any staged drops left from an earlier run before serving requests so they only live for one run.
  try { fs.rmSync(staged, { recursive: true, force: true }); } catch (error) { console.error(`Poly could not clear ${staged}: ${(error as Error).message}`); }
  try {
    engine = openEngine({ dataDir });
  } catch (error) {
    console.error(`Could not open ${dataDir}: ${(error as Error).message}`);
    process.exitCode = 1;
    await polyServer.close();
    return;
  }
  polyServer.attachEngine(engine);
  console.log(`Poly: http://127.0.0.1:${port}/?token=${token}\nData: ${dataDir}\nPress Ctrl+C to stop.`);

  // Requests stop, event streams end, every running turn stops, then the process exits. A second Ctrl+C finds no
  // listener and ends the process at once, as Node does by default.
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await polyServer.close();
    try { await engine?.close(); } catch (error) {
      console.error('Shutdown failed:', (error as Error)?.message ?? error);
      process.exitCode = 1;
    }
    process.exit();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch(error => { console.error((error as Error).message); process.exitCode = 1; });
