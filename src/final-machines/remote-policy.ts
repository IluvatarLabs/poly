// Pure request timeout, poll-coalescing, and SSH helper policy for remote connections (`src/remote.ts`).

export interface RemoteRequestPolicy {
  timeoutMs: number;
  coalesceKey: string | null;
}

const FAST_POLL_TIMEOUT_MS = 15_000;
const DEFAULT_GET_TIMEOUT_MS = 30_000;
const SLOW_READ_TIMEOUT_MS = 60_000;
/** Over the 120 s the engine there gives Claude's plugin commands (`plugins.ts`). */
const INTEGRATIONS_TIMEOUT_MS = 130_000;

const STREAMING_PATHS = new Set(['/api/files/media', '/api/files/raw', '/api/files/asset', '/api/git/pdf']);
const STREAMING_CHAT_MEDIA = /^\/api\/chats\/[^/]+\/(?:images|audio)\/.+$/;
const FAST_POLL_PATHS = new Set(['/api/running']);
const COALESCED_POLL_PATHS = new Set(['/api/git', '/api/project-ports', '/api/projects', '/api/agents', '/api/running']);
const PROVIDER_USAGE_PATH = /^\/api\/providers\/[^/]+\/usage$/;

function isSlowReadPath(pathname: string): boolean {
  return pathname === '/api/git' || pathname.startsWith('/api/git/')
    || pathname === '/api/project-ports'
    || pathname === '/api/search'
    || pathname.startsWith('/api/history/')
    || pathname === '/api/files/search' || pathname === '/api/files/find'
    || pathname.startsWith('/api/providers/')
    || pathname === '/api/host-agents'
    || pathname === '/api/frame/storage'
    || pathname === '/api/checks' || pathname.startsWith('/api/checks/');
}

function isCoalescedPollPath(pathname: string): boolean {
  return COALESCED_POLL_PATHS.has(pathname) || PROVIDER_USAGE_PATH.test(pathname);
}

/**
 * Classifies an outbound remote HTTP relay request into how long it may go with no progress and an optional in-flight
 * coalescing key.
 * All POSTs, Range requests, and binary/media streams are unbounded (`timeoutMs: 0`) and never coalesced; JSON poll
 * GETs coalesce strictly within the same `remoteClient` scope so single-consumer `PassThrough` streams are never shared.
 */
export function classifyRemoteRequest(request: {
  method: 'GET' | 'POST';
  path: string;
  range?: string;
  remoteClient?: boolean;
}): RemoteRequestPolicy {
  if (request.method !== 'GET' || request.range !== undefined) {
    return { timeoutMs: 0, coalesceKey: null };
  }
  const pathname = request.path.split('?')[0];
  if (STREAMING_PATHS.has(pathname) || STREAMING_CHAT_MEDIA.test(pathname)) {
    return { timeoutMs: 0, coalesceKey: null };
  }
  const timeoutMs = pathname === '/api/integrations' || pathname.startsWith('/api/integrations/') ? INTEGRATIONS_TIMEOUT_MS
    : FAST_POLL_PATHS.has(pathname) ? FAST_POLL_TIMEOUT_MS
    : isSlowReadPath(pathname) ? SLOW_READ_TIMEOUT_MS
    : DEFAULT_GET_TIMEOUT_MS;
  const coalesceKey = isCoalescedPollPath(pathname)
    ? `${request.remoteClient ? '1' : '0'}\0${request.path}`
    : null;
  return { timeoutMs, coalesceKey };
}

/** The build for what `uname -sm` printed, read as Orca reads it (`ssh-remote-platform.ts:9-38`); null if none. */
export function nodeBuild(uname: string | null): string | null {
  const [system = '', processor = ''] = (uname ?? '').toLowerCase().split(/\s+/);
  const os = system === 'linux' || system === 'darwin' ? system : null;
  const arch = ['x86_64', 'amd64', 'x64'].includes(processor) ? 'x64' : ['aarch64', 'arm64'].includes(processor) ? 'arm64' : null;
  return os && arch ? `${os}-${arch}` : null;
}

/** The words of a connection that `ssh` would ask a password, a passphrase, a code or a new host key of. */
export function needsSignIn(words: string): boolean {
  const text = words.toLowerCase();
  if (text.includes('remote host identification has changed')) return false;
  return text.includes('host key verification failed')
    || (text.includes('permission denied') && ['(publickey', '(keyboard-interactive', '(password'].some(method => text.includes(method)))
    || (text.includes('signing failed') && (text.includes('sign_and_send_pubkey') || text.includes('agent')));
}

/**
 * Where `scp` puts a file of the other machine: `host:path`, `path` from its home; or, for a host typed as an `ssh://`
 * address, `scp`'s own `scp://` form with the absolute path, percent-encoded as Herdr encodes it (`attach.rs:1343-1359`).
 */
export function scpTarget(host: string, home: string, relative: string): string {
  if (host.startsWith('ssh://')) {
    const authority = host.slice('ssh://'.length).replace(/\/.*$/, '');
    const encoded = (home ? `${home}/${relative}` : relative).replace(/[^A-Za-z0-9\-_.~/:]/g, character =>
      [...Buffer.from(character)].map(byte => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`).join(''));
    return `scp://${authority}/${encoded}`;
  }
  const at = host.lastIndexOf('@');
  const name = host.slice(at + 1);
  return `${host.slice(0, at + 1)}${name.includes(':') && !name.startsWith('[') ? `[${name}]` : name}:${relative}`;
}
