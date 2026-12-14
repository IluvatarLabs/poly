// An API key for the agents that carry providers of their own (OpenCode, Kilo, Pi), given to each through its own login
// command, so that it lands in the agent's own store, as the agent's own "connect a provider" puts it there:
// - OpenCode and Kilo: `<cli> auth login --provider <id>`, the key and a return on stdin, never in a command line (it saves
//   `{ type: 'api', key }` in its `auth.json`: OpenCode `cli/cmd/providers.ts` `Prompt.password` → `authSvc.set`; Kilo, its
//   fork, the same; both run without a terminal). Removed by its own `auth logout <id or name>`.
// - Pi: `pi auth login <id> --api-key`, which asks only in a terminal ("requires an interactive terminal"), so it runs in a
//   pseudo-terminal of Poly's that no one sees, the key typed at its "Enter … API key:", saved in `~/.pi/agent/auth.json`.
//   Removed by `pi auth logout <id>` (pi-coding-agent `src/cli/auth-command.ts`).
// - OpenCode 2.x, whose sign-ins live in its database behind its own server's API, and whose `auth login` takes a key only
//   from a terminal: that API, on a private server of its own for the moment (`cli-server.ts`), as its CLI calls it
//   (`packages/cli/src/commands/handlers/auth/login.ts`, `logout.ts`): `POST /api/integration/:id/connect/key` with the
//   key in the request's body, `DELETE /api/credential/:id`, `GET /api/integration` for what is connected and offered.
// Which providers an agent holds keys for is read from its own key-free list: OpenCode 1.x's and Kilo's `auth list` (names
// and kinds, never a key), OpenCode 2.x's integrations' connections (ids and kinds), Pi's providers of the models it lists
// (`acp-settings.ts`). Poly never reads an agent's `auth.json`.
// The providers offered: OpenRouter first, then the ones Poly's catalogue documents for the agent, by the agent's own
// ids (OpenCode's and Kilo's are models.dev's, as OpenCode's `auth login` lists them; Pi's as its `auth login` names
// them), and any id the person types: the agent's own login says where one is not its own ("Unknown provider").
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startOf } from '../agent-server.ts';
import { listIn, loaded, majorVersion, SERVERS, textOf, withServer } from '../cli-server.ts';
import { findCommand } from '../binaries.ts';
import { PolyError } from '../contract.ts';
import { childProcesses } from '../platform/index.ts';
import { ptys } from '../terminal.ts';

export const KEY_AGENTS = ['opencode', 'kilo', 'pi-acp'] as const;
export type KeyAgent = typeof KEY_AGENTS[number];
export const isKeyAgent = (id: unknown): id is KeyAgent => typeof id === 'string' && (KEY_AGENTS as readonly string[]).includes(id);

/**
 * A provider an agent's key window offers: its id in that agent, and its name there (`providerName`); `login`, where it
 * connects by the agent's own sign-in (an account, OAuth, a device code, a command) rather than, or besides, an API key:
 * Add a provider… runs the agent's own login in a terminal for it (`key` false where it takes no key at all).
 */
export interface OfferedProvider { id: string; name: string; login?: true; key?: false }
// models.dev's ids and names (OpenCode 1.19.6's cache of it, read 2026-12-09), the catalogue's makers for OpenCode and Kilo.
const MODELS_DEV: OfferedProvider[] = [
  { id: 'openrouter', name: 'OpenRouter' }, { id: 'opencode-go', name: 'OpenCode Go' },
  { id: 'zai-coding-plan', name: 'Z.AI Coding Plan' }, { id: 'zai', name: 'Z.AI' }, { id: 'deepseek', name: 'DeepSeek' },
  { id: 'kimi-code-plan-global', name: 'Kimi For Coding (kimi.ai)' }, { id: 'moonshotai', name: 'Moonshot AI' },
  { id: 'minimax-coding-plan', name: 'MiniMax Token Plan (minimax.io)' }, { id: 'minimax', name: 'MiniMax (minimax.io)' },
  { id: 'alibaba-coding-plan', name: 'Alibaba Coding Plan' }, { id: 'alibaba', name: 'Alibaba' }, { id: 'synthetic', name: 'Synthetic' },
];
const OFFERED: Record<KeyAgent, OfferedProvider[]> = {
  opencode: MODELS_DEV,
  kilo: MODELS_DEV,
  // Pi 1.8.0's own ids (`pi auth login <unknown>` lists them).
  'pi-acp': [
    { id: 'openrouter', name: 'OpenRouter' }, { id: 'opencode-go', name: 'OpenCode Go' }, { id: 'zai', name: 'Z.AI' },
    { id: 'deepseek', name: 'DeepSeek' }, { id: 'kimi-coding', name: 'Kimi Coding' }, { id: 'moonshotai', name: 'Moonshot AI' },
    { id: 'minimax', name: 'MiniMax' }, { id: 'qwen-token-plan', name: 'Qwen Token Plan' },
  ],
};
export const offeredProviders = (agent: KeyAgent): OfferedProvider[] => OFFERED[agent];
/** A provider's name as the agent's key window offers it, else its id. */
export const providerTitle = (agent: KeyAgent, id: string): string => providerName(agent, id, OFFERED[agent].find(item => item.id === id)?.name ?? id);

/**
 * One name for each provider whichever agent runs on it (Agent · Provider · Model): a plan and pay-as-you-go are never the
 * same name. Where an agent's own name says less than which account it is, Poly's: OpenCode's and Kilo's `zai` is Z.AI's
 * pay-as-you-go API beside their `zai-coding-plan` ("Z.AI Coding Plan"); Pi's `zai` calls Z.AI's Coding Plan endpoint
 * (`api.z.ai/api/coding/paas/v4`, pi-mono `packages/ai/src/providers/zai.ts`); Pi's `kimi-coding` is its "Kimi For Coding"
 * (`packages/ai/src/providers/kimi-coding.ts`, `api.kimi.com/coding/v1`). OpenCode's and Kilo's `minimax-coding-plan` ("MiniMax
 * Token Plan (minimax.io)") is MiniMax's M Plan by MiniMax's own name: its OpenCode page has that provider take the M Plan
 * key at `api.minimax.io/anthropic/v1` (platform.minimax.io `docs/m-plan/opencode`), the key and address of the catalogue's
 * M Plan. Pi's `minimax` takes a pay-as-you-go key and an M Plan key alike, so it keeps its own name. The `opencode`
 * provider (models.dev's "OpenCode", which OpenCode's server answers) is "OpenCode Zen", the approved design's name and
 * Pi's own for it, so that it never reads "OpenCode · OpenCode" (OpenCode's page at opencode.ai/docs/zen, read
 * 2026-12-10, titles it "Console models"). models.dev's `xiaomi` ("Xiaomi", `api.xiaomimimo.com`) is the Xiaomi MiMo
 * Platform's pay-as-you-go API by Xiaomi's own name: MiMo Code's provider guide (github.com/XiaomiMiMo/MiMo-Code
 * `.bundle/mimocode-docs/reference/providers.md` at 044040f9) signs in to "Xiaomi MiMo Platform" and keeps its
 * pay-as-you-go keys under `xiaomi`, its Token Plan keys under `xiaomi-token-plan-*`, which keep models.dev's names
 * ("Xiaomi Token Plan (China)").
 */
const MINIMAX_PLAN = 'MiniMax M Plan';
const ZEN = 'OpenCode Zen';
const XIAOMI = 'Xiaomi MiMo Platform';
const NAMES: Record<string, Record<string, string>> = {
  opencode: { zai: 'Z.AI pay-as-you-go', 'minimax-coding-plan': MINIMAX_PLAN, opencode: ZEN, xiaomi: XIAOMI },
  kilo: { zai: 'Z.AI pay-as-you-go', 'minimax-coding-plan': MINIMAX_PLAN, opencode: ZEN, xiaomi: XIAOMI },
  'pi-acp': { zai: 'Z.AI Coding Plan', 'kimi-coding': 'Kimi For Coding', opencode: ZEN },
  'mimo-code': { zai: 'Z.AI pay-as-you-go', 'minimax-coding-plan': MINIMAX_PLAN, opencode: ZEN, xiaomi: XIAOMI },
};
export const providerName = (agent: string, id: string, own: string): string => NAMES[agent]?.[id] ?? own;

/**
 * Whose keys a provider's are in Poly's list (`keys.ts`): OpenRouter's are the catalogue's OpenRouter keys, one list with
 * Claude Code's and Codex's (one key page, https://openrouter.ai/keys); any other's, its id's, shared by the agents that
 * name it so.
 */
export const providerGroup = (provider: string): string => (provider === 'openrouter' ? 'openrouter https://openrouter.ai/keys' : `provider:${provider}`);
export const isProviderGroup = (group: string): boolean => group.startsWith('provider:');

/** A provider id as the agents take one: letters, digits, `.`, `_` and `-`. */
export function providerId(value: unknown): string {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(id)) throw new PolyError('invalid', 'Choose a provider, or type its id (letters, digits, dots, dashes).');
  return id;
}

/** The words a program said, its colours and cursor moves taken out, the key (where given) never among them. */
const plainWords = (text: string, key?: string): string => {
  const clean = text.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\r/g, '');
  return key ? clean.split(key).join('…') : clean;
};
/** The last line a failing program said, without its box-drawing marks or an "Error:" before it. */
const lastWords = (text: string, key: string): string => (plainWords(text, key).split('\n')
  .map(line => line.replace(/^[\s│┌└◇◆▲●■▪_]+/u, '').trim()).filter(line => line && !/^▪+_?$/u.test(line)).at(-1) ?? '').replace(/^Error:\s*/, '');

/** Ends a program and everything under it. */
async function endTree(pid: number | undefined): Promise<void> {
  if (!pid) return;
  const below = await childProcesses(pid).catch(() => [] as number[]);
  for (const one of [...below, pid]) { try { process.kill(one, 'SIGKILL'); } catch { /* Already gone. */ } }
}

/** A program run in the home folder with the agent's own environment: what it printed, and its exit code. */
function run(bin: string, args: string[], env: NodeJS.ProcessEnv, input: string | null, timeout: number): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: os.homedir(), env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let settled = false;
    const done = (value: { code: number | null; out: string } | Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (value instanceof Error) reject(value); else resolve(value);
    };
    const timer = setTimeout(() => { void endTree(child.pid); done({ code: null, out }); }, timeout);
    child.stdout.on('data', (chunk: Buffer) => { out = (out + chunk.toString('utf8')).slice(-16_000); });
    child.stderr.on('data', (chunk: Buffer) => { out = (out + chunk.toString('utf8')).slice(-16_000); });
    child.on('error', error => done(error));
    child.on('close', code => done({ code, out }));
    child.stdin.on('error', () => {});
    if (input !== null) child.stdin.write(input);
    child.stdin.end();
  });
}

/** Pi's own program beside pi-acp (its `PI_ACP_PI_COMMAND`, else `pi` beside it, else found), as `acp-settings.ts` runs it. */
function piProgram(acp: string, env: NodeJS.ProcessEnv): string {
  const beside = path.join(path.dirname(acp), 'pi');
  const bin = env.PI_ACP_PI_COMMAND || (fs.existsSync(beside) ? beside : findCommand('pi'));
  if (!bin) throw new PolyError('unavailable', 'Pi\'s own program, `pi`, was not found.');
  return bin;
}

/** `pi auth login <id> --api-key` in a pseudo-terminal no one sees, the key typed at its question; its own words on failure. */
function piLogin(bin: string, env: NodeJS.ProcessEnv, provider: string, key: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const term = ptys().spawn(bin, ['auth', 'login', provider, '--api-key'], { name: 'xterm-256color', cols: 120, rows: 30, cwd: os.homedir(), env: env as Record<string, string> });
    let out = '';
    let typed = false;
    let settled = false;
    const finish = (error: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { term.kill(); } catch { /* Ended. */ }
      if (error) reject(error); else resolve();
    };
    const timer = setTimeout(() => finish(new PolyError('unavailable', `Pi did not finish saving the key${out ? `: ${lastWords(out, key)}` : '.'}`)), 30_000);
    term.onData(chunk => {
      out = (out + chunk).slice(-8000);
      if (!typed && /API key:\s*$/i.test(plainWords(out))) {
        typed = true;
        term.write(`${key}\r`);
      }
    });
    term.onExit(({ exitCode }) => {
      if (exitCode === 0 && typed) finish(null);
      else finish(new PolyError('invalid', lastWords(out, key) || `Pi could not save the key (exit ${exitCode}).`));
    });
  });
}

/** The agent's program and environment, as its chats run it. */
export interface AgentProgram { id: KeyAgent; command: string; args: string[] }
export const envOf = (agent: AgentProgram): NodeJS.ProcessEnv => startOf(agent.id, agent.command, agent.args).env;

/** OpenCode 2.x, which keeps its sign-ins behind its own server's API (none of its commands take a key without a terminal). */
const behindApi = async (agent: AgentProgram, env: NodeJS.ProcessEnv): Promise<boolean> => agent.id === 'opencode' && (await majorVersion(agent.command, env) ?? 0) >= 2;

/** OpenCode 2.x's integrations: id, name, its ways to connect, and its connections (credential ids and kinds, never a key). */
interface Integration { id: string; name: string; methods: string[]; connections: { id: string; method: string }[] }
function integrations(answer: unknown): Integration[] {
  return listIn(answer).flatMap(item => {
    const id = textOf(item.id);
    // Its MCP servers' are integrations too; only providers are offered (`login.ts` `loginChoices`, "MCP").
    if (!id || (item.metadata as { source?: unknown } | undefined)?.source === 'mcp') return [];
    const methods = (Array.isArray(item.methods) ? item.methods : []).map(method => textOf((method as { type?: unknown })?.type)).filter(Boolean);
    const connections = (Array.isArray(item.connections) ? item.connections : []).flatMap(raw => {
      const one = raw as { type?: unknown; id?: unknown; method?: unknown; name?: unknown };
      return one.type === 'credential' && typeof one.id === 'string' ? [{ id: one.id, method: textOf(one.method) }]
        : one.type === 'env' ? [{ id: '', method: 'env' }] : [];
    });
    return [{ id, name: textOf(item.name) || id, methods, connections }];
  });
}
const askApi = <T>(agent: AgentProgram, env: NodeJS.ProcessEnv, read: Parameters<typeof withServer<T>>[4]): Promise<T> =>
  withServer(SERVERS.opencode2, agent.command, env, os.homedir(), async get => { await loaded(get); return read(get); });

function offersFromIntegrations(agentId: KeyAgent, all: Integration[]): OfferedProvider[] {
  return all.filter(item => item.methods.some(method => method !== 'env')).map(item => ({
    id: item.id, name: providerName(agentId, item.id, item.name),
    ...(item.methods.some(method => method === 'oauth' || method === 'external' || method === 'command') ? { login: true as const } : {}),
    ...(item.methods.includes('key') ? {} : { key: false as const }),
  }));
}

function credentialsFromIntegrations(agentId: KeyAgent, all: Integration[]): { id?: string; name: string; kind: string }[] {
  return all.filter(item => item.connections.length)
    .map(item => ({ id: item.id, name: providerName(agentId, item.id, item.name), kind: item.connections.map(connection => connection.method).join(', ') }));
}

/**
 * The providers the agent's own login offers (OpenCode 2.x: every provider integration it lists, `login` where it connects
 * by an account or a command, `key` false where it takes no key), else the fixed list for the agent (`OFFERED`).
 */
export async function agentOffers(agent: AgentProgram): Promise<OfferedProvider[]> {
  const env = envOf(agent);
  if (!await behindApi(agent, env)) return offeredProviders(agent.id).map(item => ({ ...item, name: providerName(agent.id, item.id, item.name) }));
  const all = await askApi(agent, env, get => get('/api/integration')).then(integrations);
  return offersFromIntegrations(agent.id, all);
}

/**
 * Reads both connected credentials and offered providers in a single OpenCode 2.x server round-trip
 * (`GET /api/integration`), avoiding booting `opencode serve` twice per `GET /api/agent-keys/opencode`.
 * For OpenCode 1.x and Kilo, runs `auth list` once and returns the static offered list.
 */
export async function readAgentCredentialsAndOffers(agent: AgentProgram): Promise<{
  connected: { id?: string; name: string; kind: string }[];
  offered: OfferedProvider[];
}> {
  const env = envOf(agent);
  if (await behindApi(agent, env)) {
    const all = await askApi(agent, env, get => get('/api/integration')).then(integrations);
    return {
      connected: credentialsFromIntegrations(agent.id, all),
      offered: offersFromIntegrations(agent.id, all),
    };
  }
  const offered = offeredProviders(agent.id).map(item => ({ ...item, name: providerName(agent.id, item.id, item.name) }));
  const connected = await listedCredentials(agent);
  return { connected, offered };
}

/** The key given to the agent through its own login; throws in its own words where it refuses (an unknown provider). */
export async function loginKey(agent: AgentProgram, provider: string, key: string): Promise<void> {
  const env = envOf(agent);
  if (agent.id === 'pi-acp') return piLogin(piProgram(agent.command, env), env, provider, key);
  if (await behindApi(agent, env)) {
    await askApi(agent, env, get => get(`/api/integration/${encodeURIComponent(provider)}/connect/key`, 'POST', { key }))
      .catch(error => { throw new PolyError('invalid', plainWords((error as Error).message, key)); });
    return;
  }
  const done = await run(agent.command, ['auth', 'login', '--provider', provider], env, `${key}\r`, 30_000);
  if (done.code === 0) return;
  const name = agent.id === 'kilo' ? 'Kilo' : 'OpenCode';
  // One that asks which way to sign in (several methods) waits on a choice, not a key: its own terminal sign-in does that.
  if (done.code === null) throw new PolyError('unavailable', `${name} asked for more than an API key for ${provider}. Use Set up… to sign in in a terminal.`);
  throw new PolyError('invalid', lastWords(done.out, key) || `${name} could not save the key (exit ${done.code}).`);
}

/** The agent's own logout of a provider (by id, or for OpenCode and Kilo by the name their list gives). */
export async function logoutKey(agent: AgentProgram, provider: string): Promise<void> {
  const env = envOf(agent);
  if (await behindApi(agent, env)) {
    await askApi(agent, env, async get => {
      const found = integrations(await get('/api/integration')).find(item => item.id === provider || item.name === provider);
      const held = found?.connections.filter(connection => connection.id) ?? [];
      if (!held.length) throw new PolyError('invalid', `OpenCode holds no sign-in for ${provider}.`);
      for (const connection of held) await get(`/api/credential/${encodeURIComponent(connection.id)}`, 'DELETE');
    });
    return;
  }
  const bin = agent.id === 'pi-acp' ? piProgram(agent.command, env) : agent.command;
  const done = await run(bin, ['auth', 'logout', provider], env, null, 30_000);
  if (done.code !== 0) throw new PolyError('invalid', lastWords(done.out, '') || `Could not remove ${provider} (exit ${done.code ?? 'timed out'}).`);
}

/**
 * The providers OpenCode or Kilo holds a credential for, by their `auth list` (`ProvidersListCommand`: "<name> <kind>"
 * lines between "Credentials <path>" and "<n> credentials"; never a key). Pi's come from its model list instead.
 */
export async function listedCredentials(agent: AgentProgram): Promise<{ id?: string; name: string; kind: string }[]> {
  const env = envOf(agent);
  if (await behindApi(agent, env)) {
    return credentialsFromIntegrations(agent.id, await askApi(agent, env, get => get('/api/integration')).then(integrations));
  }
  const done = await run(agent.command, ['auth', 'list'], env, null, 30_000);
  if (done.code !== 0) throw new PolyError('unavailable', lastWords(done.out, '') || 'Its credentials could not be listed.');
  const lines = plainWords(done.out).split('\n');
  const from = lines.findIndex(line => /Credentials\s/.test(line));
  const to = lines.findIndex((line, at) => at > from && /\d+ credentials?\b/.test(line));
  return lines.slice(from + 1, to < 0 ? undefined : to).map(line => /●\s+(.+?)\s+(\S+)\s*$/u.exec(line))
    .filter((match): match is RegExpExecArray => Boolean(match)).map(match => ({ name: match[1], kind: match[2] }));
}

/**
 * The HTTP status an OpenCode, Kilo or Pi turn's refusal names, read from the words these agents give it over ACP (no status
 * of their own there), never from a number or word elsewhere in a message:
 * - 401: ACP's `authRequired` (-32000, "Authentication required: …"), which OpenCode 2.x sends for a provider's
 *   `Authentication` refusal (`cli/src/acp/translate.ts` `failure`, `error.ts` `toRequestError`), OpenCode 1.x and Kilo
 *   for `ProviderAuthError` (`acp/service.ts`), pi-acp for a refused prompt (`auth-required.ts`); OpenCode 1.x's and
 *   Kilo's own words for a provider's 401 begin with its status text, "Unauthorized" (`provider/error.ts` `message`, after
 *   ACP's "Internal error: "); a provider's own: an invalid or incorrect API key, OpenRouter's "User not found".
 * - 403: those words' "Forbidden" at their start, as for 401.
 * - 402: payment required, insufficient credits or balance.
 * Null for none, which moves no key unless the turn read a limit (`keys.ts` `keyFault`).
 */
export function acpStatus(message: string): number | null {
  const said = message.trim().replace(/^Internal error:\s*/i, '');
  if (/^Authentication required\b|^Unauthori[sz]ed\b|invalid[ _-]?(?:x-)?(?:api[ _-]?)?key\b|incorrect api key|api key (?:is )?(?:invalid|not valid)|user not found/i.test(said)) return 401;
  if (/\b402\b|payment required|insufficient (?:credits|balance)/i.test(said)) return 402;
  return /^Forbidden\b/i.test(said) ? 403 : null;
}
