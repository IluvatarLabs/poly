// OpenCode's and Kilo's `acp` start their CLI's own HTTP server on 127.0.0.1 (4096, else any free port) for their ACP side
// to call. With its password variable unset or empty that server answers any local caller, its `GET /provider` giving the
// provider keys stored with the CLI in plain text. Set, it asks HTTP basic auth of every caller (OpenCode's `cli.mdx:396,712`
// and `src/server/auth.ts`; Kilo's `contributing/architecture/cli-runtime.md:118`, which reads `KILO_SERVER_PASSWORD`
// alone). Their own ACP side sends it from OpenCode 1.14.34 ("fix(acp): pass server auth to internal client",
// anomalyco/opencode#25591, `7a503de60`) and Kilo 7.3.2 (Kilo-Org/kilocode `b7a7ecf44`, "kilo compat for v1.14.34");
// before those it does not, and their `session/new` fails with one set.
//
// So a process Poly starts where the agent's id, its program's name, a word of its arguments or a launcher's package says
// OpenCode or Kilo gets a password of its own, as Kilo's own VS Code extension gives each it starts ("random 32-byte hex
// password per spawn", `vscode-extension.md:45`), the user's own non-empty one kept. Then what the started process says
// of itself in its `initialize` answer (`agentInfo`, its name and version) decides, never a separate `--version` run (a
// version manager's shim or a launcher's local copy answers that for another program than the one the chat runs): an
// older OpenCode or Kilo is started once more without one, and one of those versions or later that started without one
// (a wrapper script of another name) once more with one, before any session request. One that names no version Poly can
// read (a snapshot's `0.0.0-…`, a build from source's `local`), or another agent, keeps how it started.
//
// MiMo Code (an OpenCode fork) does the same: `mimo acp` starts its server for its ACP side (`src/cli/cmd/acp.ts`), which
// answers any local caller (0.1.18: `GET /config/providers` 200 with none set). Its `MIMOCODE_SERVER_PASSWORD` locks it
// (401), but its ACP side sends no password to it, so its `session/new` then fails ("Internal error"; both seen
// 2026-12-10): it is never given one, and what it says of itself is kept as a too-old OpenCode's is, with no version yet
// that protects the keys (`minimum` empty), so Settings says so.
//
// The password goes to that process alone, in its environment: Poly never writes, logs, or sends it to the page.
// OpenCode hands its environment on to the commands its agent runs (`packages/opencode/src/tool/shell.ts`), so a model
// that runs `env` can read it, as from OpenCode's own desktop app, which puts it in its server's environment the same way
// (v1.19.6 `packages/desktop/src/main/sidecar.ts`, `prepareSidecarEnv`); it unlocks only that process's own local
// server, whose keys any program of the same user can already read from the CLI's own files. Kilo takes it out of its
// tools' environment.
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { ServerAuth } from './contract.ts';

export interface Cli { name: string; variable: string; minimum: string }
const OPENCODE: Cli = { name: 'OpenCode', variable: 'OPENCODE_SERVER_PASSWORD', minimum: '1.14.34' };
const KILO: Cli = { name: 'Kilo', variable: 'KILO_SERVER_PASSWORD', minimum: '7.3.2' };
/** Never given a password (above), so in neither map: only its `initialize` names it. */
const MIMO: Cli = { name: 'MiMo Code', variable: 'MIMOCODE_SERVER_PASSWORD', minimum: '' };
/** By Poly's agent id and by a program's name. `opencode2` is OpenCode 2's fallback command; `kilocode` is `@kilocode/cli`'s second name for `kilo`. */
const PROGRAMS = new Map([['opencode', OPENCODE], ['opencode2', OPENCODE], ['kilo', KILO], ['kilocode', KILO]]);
/** By the npm package a launcher runs (`npx -y opencode-ai acp`, `bunx`, `pnpm dlx`, `npx @kilocode/cli acp`). */
const PACKAGES = new Map([['opencode-ai', OPENCODE], ['@kilocode/cli', KILO]]);

/**
 * Which of the two the agent is by its id, its program's name (`opencode.exe` too), or a word of its arguments: a
 * program (`env opencode acp`, `bash -lc 'opencode acp'`) or a launcher's package, pinned or not
 * (`--package=opencode-ai@1.14.0`); null for neither.
 */
function named(agent: string, bin: string, args: readonly string[]): Cli | null {
  const own = PROGRAMS.get(agent) ?? PROGRAMS.get(path.parse(bin).name.toLowerCase());
  if (own) return own;
  for (const word of args.flatMap(arg => arg.split(/\s+/))) {
    const spec = word.slice(word.indexOf('=') + 1);
    // A scoped name's own `@` is its first character.
    const at = spec.lastIndexOf('@');
    const cli = PACKAGES.get((at > 0 ? spec.slice(0, at) : spec).toLowerCase()) ?? PROGRAMS.get(path.parse(word).name.toLowerCase());
    if (cli) return cli;
  }
  return null;
}

/**
 * How an ACP agent's process starts: `env`, the engine's environment, as a CLI started in a terminal has it, with a new
 * password in `given`'s variable where Poly gives one; `named`, which of the two its command says it is.
 */
export interface Start { env: NodeJS.ProcessEnv; named: Cli | null; given: Cli | null }

function withPassword(cli: Cli | null, named: Cli | null): Start {
  const env = { ...process.env };
  // A non-empty value of the user's own is kept; an empty one is no password to either CLI.
  if (!cli || env[cli.variable]) return { env, named, given: null };
  env[cli.variable] = randomBytes(32).toString('hex');
  return { env, named, given: cli };
}

/** How the agent run as `bin` with `args` first starts: with a password where its command says OpenCode or Kilo. */
export function startOf(agent: string, bin: string, args: readonly string[]): Start {
  const cli = named(agent, bin, args);
  return withPassword(cli, cli);
}

/** `x.y.z` at least `minimum`; a pre-release of the same `x.y.z` is before it, as SemVer orders them. */
function atLeast(have: RegExpExecArray, minimum: string): boolean {
  const need = minimum.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (Number(have[i + 1]) !== need[i]) return Number(have[i + 1]) > need[i];
  return !have[4];
}

/**
 * What the process said of itself in its `initialize` answer (`agentInfo`), read as OpenCode or Kilo: null where it names
 * neither, or no release's version. Kilo before 7.2 calls itself OpenCode there, so that name is Kilo where the command
 * said Kilo.
 */
function reportOf(info: unknown, said: Cli | null): ServerAuth | null {
  const { name, version } = (info && typeof info === 'object' ? info : {}) as { name?: unknown; version?: unknown };
  if (typeof name !== 'string' || typeof version !== 'string') return null;
  const own = name.trim().toLowerCase();
  const cli = own === 'kilo' ? KILO : (own === 'opencode' || own === 'opencode2') ? (said === KILO ? KILO : OPENCODE) : own === 'mimocode' ? MIMO : null;
  const have = /^v?(\d+)\.(\d+)\.(\d+)(-\S+)?$/.exec(version.trim());
  if (!cli || !have || have.slice(1, 4).every(part => Number(part) === 0)) return null;
  return { name: cli.name, version: version.trim(), minimum: cli.minimum, on: Boolean(cli.minimum) && atLeast(have, cli.minimum) };
}

/**
 * After the process's `initialize`: `report`, what it said of itself as OpenCode or Kilo (null for neither, or no
 * version read); `again`, how to start it once more where that wants its local server's password otherwise than it
 * started (a password where its version's own ACP side sends one, none where it does not), else null.
 */
export function afterInitialize(info: unknown, start: Start): { report: ServerAuth | null; again: Start | null } {
  const report = reportOf(info, start.named);
  if (!report) return { report, again: null };
  const cli = report.name === KILO.name ? KILO : report.name === MIMO.name ? MIMO : OPENCODE;
  const wanted = report.on && !process.env[cli.variable] ? cli : null;
  return { report, again: wanted === start.given ? null : withPassword(wanted, start.named) };
}
