// What stays on the Mac: the one list of what a paired device is refused, and of what is left out of the answers it is
// sent. `routes.ts` asks it before a paired device's request
// does anything or goes to an SSH host, whose engine asks it again (the mark goes with the request, `protocol.ts`). What is
// not named here is a paired device's as it is the Mac's. The page's half is `core.js` `offers`.
import { object } from '../src/final-machines/mcp.ts';
import type { Settings } from '../src/index.ts';
import type { Body } from './routes.ts';

export const KEPT_ON_MAC = 'This action is only available in Poly on your Mac.';

// Each route and all below it, whatever its method.
const ROUTES = [
  // Pairing and the Remote Access settings. A claim is answered before any device is known (`http-server.ts`).
  '/api/remote-access', '/api/push/test',
  // API keys.
  '/api/provider-keys', '/api/agent-keys', '/api/speech/keys',
  // Acts on the Mac's own screen, by its own pickers or into its own Downloads.
  '/api/open', '/api/appearance/snippets/open', '/api/files/terminal-editor', '/api/history/reveal-log', '/api/files/download', '/api/speech/models/link', '/api/speech/models/download-hf',
  // Poly's own plumbing.
  '/api/mailbox',
];
const NOT_KEPT = new Set(['/api/remote-access/session', '/api/remote-access/sign-out']);

// What an opened route's body may not ask. A field that is not of its kind is refused with what it might have meant.
const given = (value: unknown): boolean => value !== undefined && value !== null;
const isObject = (value: unknown): value is Body => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const CASES: Record<string, (body: Body) => boolean> = {
  // Saving, checking or removing Claude Code's provider; showing a file in the Finder; macOS's permission panes. A
  // server's name that could be read as more than one (`mcp_servers."a"."b"`) could reach into another's settings.
  '/api/integrations': ({ kind, action, name }) => typeof kind !== 'string' || typeof action !== 'string'
    || ['reveal', 'open-permissions'].includes(action) || (kind === 'provider' && !['list', 'read'].includes(action))
    || (kind === 'mcp' && action === 'save' && (typeof name !== 'string' || /["\\\x00-\x1f]/.test(name))),
  // Codex's configuration: opening its file, a provider's table, and a raw edit, which can name any of them. Choosing a
  // provider already set up, and the settings its page names, are a paired device's too.
  '/api/native-config': ({ operation, custom, provider, edits }) => operation !== 'write' || (custom !== undefined && custom !== false)
    || (provider !== undefined && (!isObject(provider) || provider.operation !== 'select' || edits !== undefined)),
  '/api/cua/control': ({ action }) => typeof action !== 'string' || action === 'open-permissions',
  // Where Voice sends its saved keys, and the commands it runs, which can hold one.
  '/api/speech/settings': body => [body, object(body.cleanup)].some(part => 'cloudBaseUrl' in part || 'customCommand' in part),
  // The Mac's own recording.
  '/api/speech/transcribe': ({ wavPath }) => given(wavPath),
  // A provider's address (`Settings.provider`).
  '/api/settings': ({ provider }) => given(provider),
};

/** An address as the list reads it: decoded until nothing is left to decode, in lower case, one slash between its parts and none at its end. */
function plain(pathname: string): string {
  let out = pathname;
  for (;;) {
    let next: string;
    try { next = decodeURIComponent(out); } catch { break; }
    if (next === out) break;
    out = next;
  }
  return out.toLowerCase().replace(/[/\\]+/g, '/').replace(/(.)\/$/, '$1');
}
// No client of Poly's writes an address with an empty part, a slash at its end or an encoded letter, digit, `-`, `.`, `_`
// or `~`; read again on another machine, one could become another address (`//x/api/open`, a host and `/api/open`).
const ODD = /\/\/|.\/$|%(?:2[de]|3\d|[46][1-9a-f]|[57][\da]|5f|7e)/i;

/** Why a paired device's request is refused, or null. */
export function keptOnMac(pathname: string, body?: Body): { status: number; error: string } | null {
  const where = plain(pathname);
  if (!NOT_KEPT.has(where) && ROUTES.some(route => where === route || where.startsWith(`${route}/`))) return { status: 403, error: KEPT_ON_MAC };
  if (ODD.test(pathname)) return { status: 400, error: 'Invalid address.' };
  return body && Object.hasOwn(CASES, where) && CASES[where](body) ? { status: 403, error: KEPT_ON_MAC } : null;
}

// ---- Key values, left out of the answers --------------------------------------------------------------------------------

const CUT = '…';
/** A name whose value is a key: `--api-key`, `GITHUB_TOKEN`, `exaApiKey`, `Authorization`. */
const KEY_NAME = /(?:key|token|secret|password|passwd|pwd|passphrase|credentials?|authorization|auth|bearer|cookie|pat)$/i;
/** A key by its look: a maker's own prefix, or 20 letters and digits and more with no word's shape. */
const KEY_PREFIX = /\b(?:(?:sk|pk|rk)-[\w-]{12,}|gh[opsur]_\w{16,}|github_pat_\w{16,}|glpat-[\w-]{16,}|xox[abeprs]-[\w-]{10,}|AIza[\w-]{30,}|AKIA[A-Z\d]{16}|(?:hf|gsk|npm)_\w{20,}|eyJ[\w-]{10,}\.[\w.-]+)/g;
const keyLike = (word: string): boolean => /^[\w+=~-]{20,}$/.test(word) && /[a-z]/i.test(word) && (word.match(/\d/g)?.length ?? 0) >= 3;
/** A value behind the name of a key: `token=…`, `"apiKey": "…"`, `Authorization: Bearer …`. */
const NAMED = /([\w.-]*(?:key|token|secret|password|credential|authorization|bearer)["']?\s*[=:]\s*)(?:(?:bearer|basic)\s+)?["']?[^\s"',}]+["']?/gi;
const maskPieces = (word: string): string => word.replace(KEY_PREFIX, CUT).split(/([/:@,;|"'{}()[\]<>\s])/).map(piece => (keyLike(piece) ? CUT : piece)).join('');

/** A web address with no sign-in, and with no key in its path or its query. */
function maskUrl(address: string): string {
  const [, start, query = '', hash = ''] = /^([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/s.exec(address)!;
  const origin = /^[a-z][a-z\d+.-]*:\/\/[^/]*/i.exec(start)?.[0] ?? '';
  const asked = query.split('&').map(pair => {
    const at = pair.indexOf('=');
    return at > 0 && (KEY_NAME.test(pair.slice(0, at)) || maskPieces(pair.slice(at + 1)) !== pair.slice(at + 1)) ? `${pair.slice(0, at)}=${CUT}` : pair;
  }).join('&');
  return `${withoutSignIn(origin)}${maskPieces(start.slice(origin.length))}${query ? `?${asked}` : ''}${hash ? `#${maskPieces(hash)}` : ''}`;
}
/** An address's sign-in taken out: all of a web address's, another's (`ssh://user@host`) where it holds a password. */
const withoutSignIn = (text: string): string => text.replace(/\b([a-z][a-z\d+.-]*:\/\/)([^/\s@"']+)@/gi, (all, scheme: string, who: string) => (/^https?:/i.test(scheme) || who.includes(':') ? scheme : all));

/** A command line's words, a quoted one whole, and the space between them. */
const wordsOf = (line: string): string[] => line.match(/\s+|(?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^\s"'\\])+|["'\\]/gs) ?? [];
/** One word of a command, `flag` the one before it: cut where it is a key, or stands where a key does. */
function maskWord(word: string, flag: string): string {
  const quoted = /^(["'])((?:(?!\1).)*)\1$/s.exec(word);
  if (quoted) return `${quoted[1]}${maskWord(quoted[2], flag)}${quoted[1]}`;
  // After `--api-key`, `Authorization:` or `Bearer`.
  const name = flag.replace(/^["']|:$/g, '');
  if (!word.startsWith('-') && ((/^--?[\w-]+$/.test(flag) || flag.endsWith(':')) && KEY_NAME.test(name) || /^bearer$/i.test(name))) return CUT;
  if (/^(?:-u|--user)$/.test(flag) && /^[^:]*[^\d:][^:]*:./.test(word)) return word.replace(/:.*$/s, `:${CUT}`);
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(word)) return maskUrl(word);
  // A header or a variable handed over by value: `--header "X: value"`, `-e NAME=value`; or one named for a key.
  const pair = /^((?:--?(?:headers?|env)=)?["']?[\w.-]+)(\s*[=:]\s*)(?!\/\/)(.+)$/s.exec(word);
  if (pair && (/^(?:-H|--headers?|-e|--env)$/.test(flag) || /^--?(?:headers?|env)=/.test(pair[1]) || KEY_NAME.test(pair[1]))) return `${pair[1]}${pair[2]}${CUT}`;
  if (pair?.[3].includes('://')) return `${pair[1]}${pair[2]}${maskUrl(pair[3])}`;
  const within = wordsOf(word);
  return within.length > 1 ? maskWords(within).join('') : maskPieces(word.replace(NAMED, `$1${CUT}`));
}
function maskWords(words: string[]): string[] {
  let flag = '';
  return words.map(word => {
    if (!word.trim()) return word;
    const shown = maskWord(word, flag);
    // `Authorization: Basic …`: the word between the name and the key.
    if (!(flag.endsWith(':') && /^(?:bearer|basic)$/i.test(word))) flag = word;
    return shown;
  });
}
const maskCommand = (line: string): string => maskWords(wordsOf(line)).join('');

/** What an error or a warning may quote: of a file it could not read, the lines around the fault; a command; a value by its name. */
const maskSaid = (said: string): string => withoutSignIn(said).replace(KEY_PREFIX, CUT)
  .replace(/,\s*(?:\.\.\.)?".*"(?:\.\.\.)?(?= is not valid JSON)/gs, '')
  .replace(/^\s*(?:\d+\s*[|:]|\|).*$/gm, '').replace(/\n{2,}/g, '\n').trimEnd()
  .replace(/(^|\s)(--?[\w-]*(?:key|token|secret|password|credential|auth)\s+)(?!-)(?:"[^"]*"|'[^']*'|\S+)/gi, `$1$2${CUT}`)
  .replace(NAMED, `$1${CUT}`);

// An MCP server's settings as its row and its form show them: names, never a value of its environment or headers. A
// setting not named here may be a sign-in, so it is left out and the server is edited at the Mac.
const MCP_SHOWN = new Set(['name', 'type', 'transport', 'command', 'args', 'cwd', 'url', 'serverUrl', 'httpUrl', 'enabled', 'disabled', 'required', 'environment_id', 'env_vars', 'envNames', 'headerNames',
  'enabled_tools', 'disabled_tools', 'includeTools', 'excludeTools', 'tools', 'default_tools_approval_mode', 'supports_parallel_tool_calls', 'scopes', 'oauth_resource',
  'startup_timeout_sec', 'startup_timeout_ms', 'tool_timeout_sec', 'timeout', 'description', 'trust']);
const MCP_VALUES: Record<string, string> = { env: 'envNames', environment: 'envNames', headers: 'headerNames', http_headers: 'headerNames', env_http_headers: 'headerNames' };
function mcpServer(row: Body): Body {
  const config: Body = {};
  let kept = false;
  for (const [key, value] of Object.entries(object(row.config))) {
    if (!given(value)) continue;
    const names = Object.hasOwn(MCP_VALUES, key) ? Object.keys(object(value)) : null;
    if (names) {
      if (names.length) config[MCP_VALUES[key]] = [...(config[MCP_VALUES[key]] as string[] ?? []), ...names];
    } else if (MCP_SHOWN.has(key)) {
      config[key] = key === 'command' ? maskCommand(String(value)) : key === 'args' && Array.isArray(value) ? maskWords(value.map(String))
        : /url$/i.test(key) ? maskUrl(String(value)) : value;
      if (JSON.stringify(config[key]) !== JSON.stringify(value)) kept = true;
    } else kept = true;
  }
  if ([config.envNames, config.headerNames].some(names => Array.isArray(names) && names.length)) kept = true;
  return { ...row, config, ...(kept ? { keptOnMac: true } : {}) };
}
/** Whether the MCP server `name`, in a list as the engine reads it, has anything a paired device is not sent. */
export const mcpKept = (listed: unknown, name: unknown): boolean => {
  const servers = object(listed).servers;
  const plainName = (value: unknown) => String(value).trim().toLowerCase();
  return !Array.isArray(servers) || servers.some(row => plainName(object(row).name) === plainName(name) && mcpServer(object(row)).keptOnMac === true);
};

/** An agent the person added by its command: its words with no key among them. */
function customAgent(agent: Body): Body {
  const masked = {
    ...(typeof agent.command === 'string' ? { command: maskCommand(agent.command) } : {}),
    ...(Array.isArray(agent.args) ? { args: maskWords(agent.args.map(String)) } : {}),
  };
  const kept = (Object.keys(masked) as (keyof typeof masked)[]).some(key => JSON.stringify(masked[key]) !== JSON.stringify(agent[key]));
  return kept ? { ...agent, ...masked, ...(agent.signIn ? { signIn: null } : {}), keptOnMac: true } : agent;
}

/** Every string of an answer with no sign-in in an address and no key by its look; a field named for a key, or holding values by name, goes. */
function masked(value: unknown, key = ''): unknown {
  // A skill's or a prompt's own text, which a device sends back whole.
  if (key === 'text') return value;
  if (typeof value === 'string') return key === 'error' || key === 'warnings' ? maskSaid(value) : withoutSignIn(value).replace(KEY_PREFIX, CUT);
  if (Array.isArray(value)) return value.map(item => masked(item, key));
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).flatMap(([name, item]) => {
    if (Object.hasOwn(MCP_VALUES, name) || name === 'query_params') return [];
    if (typeof item === 'string' && /(?:^|[._-])(?:api_?key|token|secret|password|authorization)$/i.test(name)) return [];
    return [[name, masked(item, name)]];
  }));
}

// Each route whose answer can hold a key value: the CLIs' and Poly's own settings. Files, terminals and chats are not
// filtered: a paired device has a shell as the user.
const ANSWERS: [RegExp, (answer: Body) => unknown][] = [
  [/^\/api\/integrations$/, answer => ({
    ...answer,
    ...(Array.isArray(answer.servers) ? { servers: answer.servers.map(row => mcpServer(object(row))) } : {}),
    ...(Array.isArray(answer.items) ? { items: answer.items.map(item => hook(object(item), 'description')) } : {}),
  })],
  // Codex's configuration as written is no page's; what a page shows of it stands beside it.
  [/^\/api\/native-config$/, answer => ({ ...answer, values: {}, layers: Array.isArray(answer.layers) ? answer.layers.map(layer => ({ ...object(layer), values: {} })) : [] })],
  [/^\/api\/chats\/[^/]+\/hooks(?:\/approve)?$/, answer => ({
    ...answer, ...(Array.isArray(answer.data) ? { data: answer.data.map(entry => ({ ...object(entry), hooks: [object(entry).hooks ?? []].flat().map(item => hook(object(item), 'command')) })) } : {}),
  })],
  [/^\/api\/(?:agents(?:\/.*)?|host-agents|agent-models(?:\/.*)?|providers\/.*|import|sitrep|chats\/[^/]+\/(?:sitrep|resume-command))$/, answer => answer],
];
// Poly's own settings, which a device sends back: what of them can hold a key, and the rest as it is.
const OWN: Record<string, (answer: Body) => Body> = {
  '/api/settings': answer => ({
    ...answer, ...(Array.isArray(answer.agents) ? { agents: answer.agents.map(agent => customAgent(object(agent))) } : {}),
    ...(isObject(answer.sitrep) ? { sitrep: masked(answer.sitrep) } : {}), ...(isObject(answer.provider) ? { provider: masked(answer.provider) } : {}),
  }),
  '/api/speech/status': answer => ({ ...answer, settings: voice(object(answer.settings)) }),
  '/api/speech/settings': answer => voice(answer),
};
const hook = (item: Body, words: string): Body => (typeof item[words] === 'string' && (item.kind === 'hook' || words === 'command') ? { ...item, [words]: maskCommand(item[words] as string) } : item);
function voice(settings: Body): Body {
  const said = (part: Body): Body => ({
    ...part, ...(typeof part.customCommand === 'string' ? { customCommand: maskCommand(part.customCommand) } : {}), ...(typeof part.cloudBaseUrl === 'string' ? { cloudBaseUrl: maskUrl(part.cloudBaseUrl) } : {}),
  });
  return { ...said(settings), ...(isObject(settings.cleanup) ? { cleanup: said(settings.cleanup) } : {}) };
}

/** Whether an answer at this address is looked at before a paired device is sent it: one of `ANSWERS`, or any refusal's words. */
export const isMasked = (pathname: string, status: number): boolean => status >= 400 || Object.hasOwn(OWN, pathname) || ANSWERS.some(([route]) => route.test(pathname));
/** An answer as a paired device is sent it. */
export function withoutKeys(pathname: string, status: number, answer: unknown): unknown {
  if (status >= 400) return isObject(answer) ? { ...answer, ...(typeof answer.error === 'string' ? { error: maskSaid(answer.error) } : {}) } : answer;
  if (Object.hasOwn(OWN, pathname)) return OWN[pathname](object(answer));
  const shape = ANSWERS.find(([route]) => route.test(pathname))?.[1];
  const shaped = Array.isArray(answer) ? answer.map(item => (object(item).custom === true ? customAgent(object(item)) : item)) : isObject(answer) && shape ? shape(answer) : answer;
  return masked(shaped);
}

/**
 * Settings as a paired device sends them back, with what it was not sent put in again: an added agent whose words held a
 * key is the one kept here, and so is SITREP's address. Null where such an agent was changed there.
 */
export function withKept(patch: Body, kept: Settings): Body | null {
  const out = { ...patch };
  if (Array.isArray(patch.agents)) {
    const agents = patch.agents.map(sent => {
      const own = kept.agents.find(agent => agent.id === object(sent).id);
      const shown = own && customAgent({ ...own });
      if (!shown?.keptOnMac) return sent;
      const same = (['command', 'args'] as const).every(key => JSON.stringify(object(sent)[key]) === JSON.stringify(shown[key]));
      return same ? { ...own, ...(typeof object(sent).name === 'string' ? { name: object(sent).name } : {}) } : undefined;
    });
    if (agents.includes(undefined)) return null;
    out.agents = agents;
  }
  const url = kept.sitrep?.url;
  if (url && isObject(patch.sitrep) && patch.sitrep.url !== url && patch.sitrep.url === masked(url)) out.sitrep = { ...patch.sitrep, url };
  return out;
}
