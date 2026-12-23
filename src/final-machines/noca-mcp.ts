#!/usr/bin/env node
// Standalone opt-in stdio MCP server for NVIDIA NOCA's standalone HTTPS target controllers
// (Computer :8000, Browser :8001, Terminal :8002). Runs strictly as a child of the agent CLI when enabled in
// Settings › General › Computer & Browser Use — never listens on any port, never starts Docker/OpenShell/VMs,
// enforces HTTPS with TLS CA verification, and reads bearer tokens only from the user's configured token file.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import { POLY_VERSION } from '../version.ts';
import { isMainModule, serveMcpStdio, textResult } from './mcp-stdio.ts';

export const NOCA_CONTROLLER_ENV = [
  'NOCA_SERVICE_HOST',
  'NOCA_CONTROLLER_HOST',
  'NOCA_COMPUTER_URL',
  'NOCA_BROWSER_URL',
  'NOCA_TERMINAL_URL',
  'NOCA_SERVICE_TLS_CA_FILE',
  'NOCA_SERVICE_AUTH_TOKEN_FILE',
] as const;

type NocaServiceKind = 'computer' | 'browser' | 'terminal';

const DEFAULT_PORTS: Record<NocaServiceKind, number> = {
  computer: 8000,
  browser: 8001,
  terminal: 8002,
};

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

function normalizeHost(raw: string, varName: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '127.0.0.1';
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`Invalid ${varName} URL.`);
    }
    if (parsed.protocol !== 'https:') throw new Error(`${varName} must use https:// (cleartext http:// is refused).`);
    if (parsed.username || parsed.password) throw new Error(`Do not embed credentials in ${varName}; use NOCA_SERVICE_AUTH_TOKEN_FILE instead.`);
    if (parsed.port) throw new Error(`${varName} must be a hostname without a port; use NOCA_COMPUTER_URL/NOCA_BROWSER_URL/NOCA_TERMINAL_URL for custom ports.`);
    if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
      throw new Error(`${varName} must not include a path, query, or fragment; use NOCA_*_URL overrides instead.`);
    }
    return parsed.hostname;
  }
  if (/[\s/?#@\\]/.test(trimmed)) {
    throw new Error(`Invalid ${varName}: expected a hostname or IP address without path, query, or credentials.`);
  }
  // Reject host:port while allowing raw IPv6 literals (multiple colons) or bracketed IPv6 without a port.
  const bracketedIpv6 = /^\[([0-9a-fA-F:]+)\]$/.exec(trimmed);
  if (bracketedIpv6) return bracketedIpv6[1];
  const colonCount = (trimmed.match(/:/g) || []).length;
  if (colonCount === 1 || (trimmed.startsWith('[') && !bracketedIpv6)) {
    throw new Error(`${varName} must be a hostname or IP without a port; use NOCA_COMPUTER_URL/NOCA_BROWSER_URL/NOCA_TERMINAL_URL for custom ports.`);
  }
  return trimmed;
}

/** Resolves and validates the HTTPS base URL for one NOCA standalone controller service. */
function controllerBaseUrl(service: NocaServiceKind): URL {
  const { env } = process;
  const overrideKey =
    service === 'computer' ? 'NOCA_COMPUTER_URL'
      : service === 'browser' ? 'NOCA_BROWSER_URL'
      : 'NOCA_TERMINAL_URL';
  const override = env[overrideKey]?.trim();
  const hostKey = env.NOCA_SERVICE_HOST?.trim() ? 'NOCA_SERVICE_HOST' : 'NOCA_CONTROLLER_HOST';
  let parsed: URL;
  if (override) {
    try {
      parsed = new URL(override);
    } catch {
      throw new Error(`Invalid ${overrideKey} URL.`);
    }
    if (parsed.search || parsed.hash) {
      throw new Error(`${overrideKey} must not include a query string or fragment.`);
    }
  } else {
    const host = normalizeHost(env.NOCA_SERVICE_HOST || env.NOCA_CONTROLLER_HOST || '127.0.0.1', hostKey);
    const bracketed = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    try {
      parsed = new URL(`https://${bracketed}:${DEFAULT_PORTS[service]}`);
    } catch {
      throw new Error(`Invalid ${hostKey} host value.`);
    }
  }
  const sourceKey = override ? overrideKey : hostKey;
  if (parsed.protocol !== 'https:') {
    throw new Error(`Refusing non-HTTPS NOCA ${service} controller URL in ${sourceKey} (${parsed.protocol}); NOCA controllers require HTTPS.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Do not embed credentials in ${sourceKey}; use NOCA_SERVICE_AUTH_TOKEN_FILE instead.`);
  }
  return parsed;
}

/** Reads the bearer token from `NOCA_SERVICE_AUTH_TOKEN_FILE` (first non-empty line, stripping any tab-delimited scope suffix). */
function readBearerToken(): string {
  const tokenFile = process.env.NOCA_SERVICE_AUTH_TOKEN_FILE?.trim();
  if (!tokenFile) {
    throw new Error('NOCA_SERVICE_AUTH_TOKEN_FILE is not set. Point it at the private bearer-token file for your NOCA controllers.');
  }
  let raw: string;
  try {
    raw = fs.readFileSync(tokenFile, 'utf8');
  } catch (error) {
    throw new Error(`Could not read NOCA_SERVICE_AUTH_TOKEN_FILE (${tokenFile}): ${(error as Error).message}`);
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const token = trimmed.split('\t')[0]?.trim() || '';
    if (token) return token;
  }
  throw new Error(`NOCA_SERVICE_AUTH_TOKEN_FILE (${tokenFile}) contains no bearer token.`);
}

/** Loads the optional custom CA PEM bundle from `NOCA_SERVICE_TLS_CA_FILE` (system CAs used if unset). */
function readCaBundle(): Buffer | undefined {
  const caFile = process.env.NOCA_SERVICE_TLS_CA_FILE?.trim();
  if (!caFile) return undefined;
  try {
    return fs.readFileSync(caFile);
  } catch (error) {
    throw new Error(`Could not read NOCA_SERVICE_TLS_CA_FILE (${caFile}): ${(error as Error).message}`);
  }
}

interface ControllerResponse {
  status: number;
  contentType: string;
  body: Buffer;
  json: unknown;
  text: string;
}

interface RequestOptions { query?: Record<string, string | number | undefined>; json?: unknown; timeoutMs: number }
/** Sends one authenticated HTTPS request to a NOCA controller without following redirects. */
function requestController(service: NocaServiceKind, method: 'GET' | 'POST' | 'DELETE', routePath: string, options: RequestOptions): Promise<ControllerResponse> {
  const base = controllerBaseUrl(service);
  const token = readBearerToken();
  const ca = readCaBundle();
  const target = new URL(`${base.origin}${base.pathname.replace(/\/+$/, '')}${routePath}`);
  for (const [k, v] of Object.entries(options.query ?? {})) if (v !== undefined && v !== '') target.searchParams.set(k, String(v));
  const payload = options.json !== undefined ? Buffer.from(JSON.stringify(options.json), 'utf8') : null;
  const { timeoutMs } = options;

  return new Promise<ControllerResponse>((resolve, reject) => {
    let settled = false;
    const finish = (err: Error | null, res?: ControllerResponse) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(res!);
    };
    const headers: Record<string, string | number> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json, image/png, image/jpeg, */*',
    };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = payload.byteLength;
    }
    const req = https.request(
      target,
      {
        method,
        headers,
        ca,
        rejectUnauthorized: true,
        timeout: timeoutMs,
      },
      res => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          finish(new Error(`NOCA ${service} controller returned HTTP ${status} redirect (redirects are not followed).`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > MAX_RESPONSE_BYTES) {
            req.destroy();
            finish(new Error(`NOCA ${service} controller response exceeded ${MAX_RESPONSE_BYTES} bytes.`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', err => finish(new Error(`NOCA ${service} controller stream error: ${err.message}`)));
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          const contentType = String(res.headers['content-type'] || '');
          const isBinaryImage = /^image\//i.test(contentType);
          const text = isBinaryImage ? '' : body.toString('utf8');
          let parsed: unknown = null;
          if (!isBinaryImage && text.trim()) {
            try {
              parsed = JSON.parse(text);
            } catch {
              parsed = null;
            }
          }
          finish(null, { status, contentType, body, json: parsed, text });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      finish(new Error(`NOCA ${service} controller request ${method} ${routePath} timed out after ${timeoutMs} ms.`));
    });
    req.on('error', err => finish(new Error(`NOCA ${service} controller request failed: ${err.message}`)));
    if (payload) req.write(payload);
    req.end();
  });
}

function assertSegment(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SAFE_SEGMENT.test(value)) {
    throw new Error(`Invalid ${label}: expected 1-128 safe identifier characters.`);
  }
  return value;
}

function formatHttpError(service: NocaServiceKind, res: ControllerResponse): string {
  const env = object(res.json);
  const errObj = object(env.error);
  if (typeof errObj.message === 'string' && errObj.message) {
    const code = typeof errObj.code === 'string' ? `[${errObj.code}] ` : '';
    return `NOCA ${service} HTTP ${res.status}: ${code}${errObj.message}`;
  }
  if (typeof env.detail === 'string' && env.detail) return `NOCA ${service} HTTP ${res.status}: ${env.detail}`;
  if (env.detail !== undefined) return `NOCA ${service} HTTP ${res.status}: ${JSON.stringify(env.detail)}`;
  const snippet = res.text.trim().slice(0, 500);
  return `NOCA ${service} HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`;
}

function requireJsonOk(service: NocaServiceKind, res: ControllerResponse): unknown {
  if (res.status < 200 || res.status >= 300) throw new Error(formatHttpError(service, res));
  if (res.json && typeof res.json === 'object' && !Array.isArray(res.json)) {
    const rec = res.json as Record<string, unknown>;
    if (rec.ok === false) throw new Error(formatHttpError(service, res));
  }
  return res.json ?? res.text;
}

/** Extracts an inline base64 image or downloads an artifact image from a NOCA visual screenshot state. */
async function resolveVisualImage(stateObj: Record<string, unknown>): Promise<{ data: string; mimeType: string } | null> {
  const image = object(stateObj.image);
  const disposition = image.disposition;
  if (disposition === 'inline' && typeof image.base64 === 'string' && image.base64) {
    const mimeType = typeof image.media_type === 'string' && image.media_type ? image.media_type : 'image/png';
    return { data: image.base64, mimeType };
  }
  if (disposition === 'artifact' && typeof image.artifact_id === 'string' && image.artifact_id) {
    const id = assertSegment(image.artifact_id, 'artifact_id');
    const res = await requestController('computer', 'GET', `/artifacts/${encodeURIComponent(id)}`, { timeoutMs: 20_000 });
    if (res.status < 200 || res.status >= 300) throw new Error(formatHttpError('computer', res));
    const mimeType =
      (typeof image.media_type === 'string' && image.media_type)
      || res.contentType.split(';')[0]?.trim()
      || 'image/png';
    return { data: res.body.toString('base64'), mimeType };
  }
  return null;
}

function stripBase64FromState(stateObj: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...stateObj };
  if (copy.image && typeof copy.image === 'object' && !Array.isArray(copy.image)) {
    const imgCopy = { ...(copy.image as Record<string, unknown>) };
    if (typeof imgCopy.base64 === 'string') {
      imgCopy.base64 = `<omitted ${imgCopy.base64.length} chars; returned in image block>`;
    }
    copy.image = imgCopy;
  }
  return copy;
}

/** One JSON request to a controller, its answer the tool's text. */
const ask = async (service: NocaServiceKind, method: 'GET' | 'POST' | 'DELETE', route: string, options: RequestOptions): Promise<Record<string, unknown>> =>
  textResult(JSON.stringify(requireJsonOk(service, await requestController(service, method, route, options))));

// An argument where it has the type the controller takes; one left undefined is not sent.
const words = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const filled = (value: unknown): string | undefined => words(value) || undefined;
const count = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined);
const items = (value: unknown): unknown[] | undefined => (Array.isArray(value) ? value : undefined);

// ---- Tool handlers --------------------------------------------------------------------------------------------------

async function handleStatus(): Promise<Record<string, unknown>> {
  const checks: Array<[NocaServiceKind, string]> = [
    ['computer', '/health/ready'],
    ['browser', '/health'],
    ['terminal', '/health'],
  ];
  const entries = await Promise.all(
    checks.map(async ([service, route]) => {
      let urlText: string | null = null;
      try {
        const base = controllerBaseUrl(service);
        urlText = `${base.origin}${base.pathname.replace(/\/+$/, '')}`;
        const res = await requestController(service, 'GET', route, { timeoutMs: 3_000 });
        const ready = res.status >= 200 && res.status < 300;
        return [service, { url: urlText, reachable: true, ready, status: res.status, body: res.json ?? res.text.slice(0, 400) }];
      } catch (error) {
        return [service, { url: urlText, reachable: false, ready: false, error: (error as Error).message }];
      }
    }),
  );
  return textResult(JSON.stringify({
    configured: { caFile: Boolean(process.env.NOCA_SERVICE_TLS_CA_FILE), tokenFile: Boolean(process.env.NOCA_SERVICE_AUTH_TOKEN_FILE) }, services: Object.fromEntries(entries),
  }));
}

const handleDesktopRoots = (args: Record<string, unknown>) => ask('computer', 'GET', args.allRoots === true ? '/accessibility/roots' : '/accessibility/windows', {
  query: { app: words(args.app), pid: Number.isInteger(args.pid) ? count(args.pid) : undefined, query: words(args.query) }, timeoutMs: 15_000,
});

async function handleDesktopSnapshot(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const mode = args.mode === 'visual' || args.mode === 'both' ? args.mode : 'semantic';
  const result: Record<string, unknown> = {};

  if (mode !== 'visual') {
    const rootId = words(args.rootId)?.trim();
    if (args.scopeType === 'root' && !rootId) {
      throw new Error('rootId is required when scopeType is "root".');
    }
    const scope = args.scopeType === 'desktop' ? { type: 'desktop' } : rootId ? { type: 'root', root_id: rootId } : { type: 'active_window' };
    const json = { scope, view: filled(args.view) ?? 'actionable', retain: true, max_nodes: count(args.maxNodes), max_depth: count(args.maxDepth) };
    result.semantic = requireJsonOk('computer', await requestController('computer', 'POST', '/accessibility/snapshot', { json, timeoutMs: 25_000 }));
  }

  let visualImage: { data: string; mimeType: string } | null = null;
  if (mode !== 'semantic') {
    if (args.rootId && args.displayId) {
      throw new Error('Specify either rootId or displayId for visual capture, not both.');
    }
    const query = {
      root_id: words(args.rootId), display_id: words(args.displayId),
      media_type: args.mediaType === 'image/jpeg' ? 'image/jpeg' : undefined, model_width: count(args.modelWidth),
    };
    const parsed = object(requireJsonOk('computer', await requestController('computer', 'GET', '/screenshot/', { query, timeoutMs: 25_000 })));
    const data = object(parsed.data);
    const nested = Boolean(data.state && typeof data.state === 'object' && !Array.isArray(data.state));
    const holder = nested ? object(data.state) : data;
    visualImage = await resolveVisualImage(holder);
    const shown = stripBase64FromState(holder);
    result.visual = { ...parsed, data: nested ? { ...data, state: shown } : shown };
  }

  return { content: [{ type: 'text', text: JSON.stringify(result) }, ...(visualImage ? [{ type: 'image', ...visualImage }] : [])] };
}

async function handleDesktopQuery(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { mode } = args;
  const state_id = words(args.stateId);
  if (!state_id) throw new Error('stateId is required.');
  if (mode === 'search') {
    return ask('computer', 'POST', '/accessibility/search', {
      json: { state_id, query: words(args.query), limit: count(args.limit), cursor: words(args.cursor), roles: items(args.roles) }, timeoutMs: 15_000,
    });
  }
  if (mode !== 'expand' && mode !== 'inspect' && mode !== 'read_text') throw new Error('mode must be search, expand, inspect, or read_text.');
  const ref = words(args.ref);
  if (!ref) throw new Error(`ref is required for ${mode}.`);
  const more = mode === 'expand' ? { depth: count(args.depth), max_nodes: count(args.maxNodes), cursor: words(args.cursor) }
    : mode === 'inspect' ? { fields: items(args.fields) ?? ['name', 'role', 'actions', 'value', 'text'] }
      : { offset: count(args.offset), length: count(args.length) };
  return ask('computer', 'POST', `/accessibility/${mode.replace('_', '-')}`, { json: { state_id, ref, ...more }, timeoutMs: 15_000 });
}

async function handleDesktopAct(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const state_id = words(args.stateId);
  if (!state_id) throw new Error('stateId from a prior noca_desktop_snapshot is required.');
  const actions = items(args.actions) ?? [];
  if (actions.length < 1 || actions.length > 20) {
    throw new Error('actions must be a non-empty array of 1-20 NOCA action objects.');
  }
  const deadline_ms = Math.max(100, Math.min(120_000, Math.round(count(args.deadlineMs) ?? 30_000)));
  return ask('computer', 'POST', '/actions', {
    json: { state_id, idempotency_key: words(args.idempotencyKey)?.trim() || randomUUID(), deadline_ms, actions }, timeoutMs: deadline_ms + 10_000,
  });
}

/** The browser controller's requests that take a session and answer with JSON: each action's path, and what it sends beside the session. */
const BROWSER_ROUTES: Record<string, { path: string; body?: (args: Record<string, unknown>) => Record<string, unknown>; timeoutMs?: number }> = {
  cleanup: { path: '/session/cleanup', timeoutMs: 20_000 },
  get_content: { path: '/state/get_page_content' },
  go_to_url: { path: '/navigation/go_to_url', body: args => ({ url: String(args.url || '') }) },
  go_back: { path: '/navigation/go_back' },
  refresh: { path: '/navigation/refresh' },
  scroll_to_text: { path: '/navigation/scroll_to_text', body: args => ({ text: String(args.text || '') }) },
  new_tab: { path: '/navigation/create_new_tab', body: args => ({ url: filled(args.url) }) },
  switch_tab: { path: '/navigation/switch_tab', body: args => ({ target_id: String(args.targetId || '') }) },
  close_tab: { path: '/navigation/close_tab', body: args => ({ target_id: String(args.targetId || '') }) },
  click: { path: '/interaction/click_element', body: args => ({ index: args.index }) },
  input_text: { path: '/interaction/input_text', body: args => ({ index: args.index, text: String(args.text ?? '') }) },
  scroll: { path: '/interaction/scroll', body: args => ({ x: count(args.x), y: count(args.y) }) },
  get_dropdown_options: { path: '/interaction/get_dropdown_options', body: args => ({ index: args.index }) },
  select_dropdown_option: { path: '/interaction/select_dropdown_option', body: args => ({ index: args.index, option_index: String(args.optionIndex ?? '') }) },
  downloads: { path: '/download/get_all' },
};

async function handleBrowser(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const action = words(args.action) ?? '';
  if (action === 'initiate') return ask('browser', 'POST', '/session/initiate', { json: { browser_args: items(args.browserArgs) }, timeoutMs: 45_000 });
  if (action === 'list') return ask('browser', 'GET', '/session/list', { timeoutMs: 15_000 });
  const route = Object.hasOwn(BROWSER_ROUTES, action) ? BROWSER_ROUTES[action] : null;
  if (!route && action !== 'get_state') throw new Error(`Unknown browser action "${action}".`);
  const session_id = words(args.sessionId);
  if (!session_id) throw new Error(`sessionId is required for browser action "${action}".`);
  if (route) return ask('browser', 'POST', route.path, { json: { session_id, ...route.body?.(args) }, timeoutMs: route.timeoutMs ?? 45_000 });
  const parsed = object(requireJsonOk('browser', await requestController('browser', 'POST', '/state/get_current_state', { json: { session_id }, timeoutMs: 45_000 })));
  const screenshot = filled(parsed.screenshot);
  if (!screenshot) return textResult(JSON.stringify(parsed));
  const url = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(screenshot);
  return { content: [
    { type: 'text', text: JSON.stringify({ ...parsed, screenshot: `<omitted ${screenshot.length} chars; returned in image block>` }) },
    { type: 'image', data: screenshot.slice(url?.[0].length ?? 0), mimeType: url?.[1] ?? 'image/png' },
  ] };
}

async function handleTerminal(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const action = words(args.action) ?? '';
  const path = filled(args.path);
  const encoding = words(args.encoding) ?? 'utf-8';
  if (action === 'execute' || action === 'execute_async') {
    const command = words(args.command);
    if (!command) throw new Error('command is required.');
    const timeout = Math.max(1, Math.min(300, Math.round(count(args.timeout) ?? 30)));
    return ask('terminal', 'POST', action === 'execute' ? '/command/execute' : '/command/execute-async', {
      json: { command, timeout, working_directory: filled(args.workingDirectory) }, timeoutMs: (timeout + 10) * 1_000,
    });
  }
  if (action === 'operation_status' || action === 'operation_cancel') {
    const id = assertSegment(args.operationId, 'operationId');
    return ask('terminal', action === 'operation_status' ? 'GET' : 'DELETE', `/operation/${encodeURIComponent(id)}`, { timeoutMs: 15_000 });
  }
  if (action === 'working_directory') return ask('terminal', path ? 'POST' : 'GET', '/command/working-directory', { query: { path }, timeoutMs: 15_000 });
  if (action !== 'read_file' && action !== 'write_file' && action !== 'exists') throw new Error(`Unknown terminal action "${action}".`);
  if (!path) throw new Error(`path is required for ${action}.`);
  if (action === 'read_file') return ask('terminal', 'POST', '/file/read', { json: { path, encoding }, timeoutMs: 15_000 });
  if (action === 'write_file') return ask('terminal', 'POST', '/file/write', { json: { path, content: String(args.content ?? ''), encoding }, timeoutMs: 15_000 });
  return ask('terminal', 'POST', '/file/exists', { json: { path }, timeoutMs: 15_000 });
}

// ---- MCP stdio JSON-RPC 2.0 server ----------------------------------------------------------------------------------

const NOCA_MCP_TOOLS = [
  {
    name: 'noca_status',
    description: 'Check readiness of the configured standalone NOCA controllers (computer :8000, browser :8001, terminal :8002) over authenticated HTTPS.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'noca_desktop_roots',
    description: 'Discover available windows or desktop/display roots and their visual/semantic capabilities from the NOCA computer controller.',
    inputSchema: {
      type: 'object',
      properties: {
        allRoots: { type: 'boolean', description: 'List all desktop/display/app/window roots (/accessibility/roots) instead of windows only (default false).' },
        app: { type: 'string', description: 'Optional application name filter.' },
        pid: { type: 'integer', description: 'Optional process ID filter.' },
        query: { type: 'string', description: 'Optional text filter.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'noca_desktop_snapshot',
    description: 'Capture a retained semantic accessibility snapshot (with state_id and element refs), a retained visual screenshot (returned as an image with state_id and capture geometry), or both.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['semantic', 'visual', 'both'], description: 'Observation mode to capture (default semantic).' },
        rootId: { type: 'string', description: 'Target root_id from noca_desktop_roots.' },
        displayId: { type: 'string', description: 'Display ID for visual capture (mutually exclusive with rootId).' },
        scopeType: { type: 'string', enum: ['active_window', 'desktop', 'root'], description: 'Semantic scope when rootId is omitted (default active_window).' },
        view: { type: 'string', description: 'Semantic view mode (default actionable).' },
        maxNodes: { type: 'integer', description: 'Max semantic nodes to collect.' },
        maxDepth: { type: 'integer', description: 'Max semantic tree depth.' },
        mediaType: { type: 'string', enum: ['image/png', 'image/jpeg'], description: 'Visual screenshot format (default image/png).' },
        modelWidth: { type: 'integer', description: 'Optional model_width metadata hint for visual capture.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'noca_desktop_query',
    description: 'Progressively search, expand, inspect, or read text from a retained NOCA semantic snapshot state_id.',
    inputSchema: {
      type: 'object',
      required: ['mode', 'stateId'],
      properties: {
        mode: { type: 'string', enum: ['search', 'expand', 'inspect', 'read_text'] },
        stateId: { type: 'string', description: 'Retained semantic state_id from noca_desktop_snapshot.' },
        query: { type: 'string', description: 'Search query (for search).' },
        roles: { type: 'array', items: { type: 'string' }, description: 'Optional role filters (for search).' },
        limit: { type: 'integer', description: 'Page size (for search, 1-200).' },
        cursor: { type: 'string', description: 'Pagination cursor from prior search/expand.' },
        ref: { type: 'string', description: 'Node ref from snapshot/search (for expand, inspect, read_text).' },
        depth: { type: 'integer', description: 'Subtree depth (for expand).' },
        maxNodes: { type: 'integer', description: 'Max nodes (for expand, 1-200).' },
        fields: { type: 'array', items: { type: 'string' }, description: 'Fields to return (for inspect).' },
        offset: { type: 'integer', description: 'Character offset (for read_text).' },
        length: { type: 'integer', description: 'Character length (for read_text, up to 65536).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'noca_desktop_act',
    description: 'Submit 1-20 state-bound visual or semantic actions to the NOCA computer controller (POST /actions). Use the state_id from the matching noca_desktop_snapshot mode and inspect execution/cleanup status on each result.',
    inputSchema: {
      type: 'object',
      required: ['stateId', 'actions'],
      properties: {
        stateId: { type: 'string', description: 'Retained state_id matching the action mode (visual or semantic).' },
        actions: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: { type: 'object' },
          description: 'Ordered NOCA v1 action objects, e.g. {"action":"click","target":{"point":{"space":"capture_px","x":120,"y":48}}} or {"action":"press","target":{"ref":"..."}}.',
        },
        idempotencyKey: { type: 'string', description: 'Optional stable idempotency key (auto-generated UUID if omitted).' },
        deadlineMs: { type: 'integer', description: 'Transaction deadline in ms (100-120000, default 30000).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'noca_browser',
    description: 'Drive the NOCA browser controller (:8001) using browser-use/CDP sessions, indexed DOM interaction, tabs, and page state/screenshots.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'initiate', 'cleanup', 'list', 'go_to_url', 'go_back', 'refresh',
            'get_state', 'get_content', 'click', 'input_text', 'scroll', 'scroll_to_text',
            'get_dropdown_options', 'select_dropdown_option', 'new_tab', 'switch_tab', 'close_tab', 'downloads',
          ],
        },
        sessionId: { type: 'string', description: 'Browser session_id from action=initiate.' },
        browserArgs: { type: 'array', items: { type: 'string' }, description: 'Optional Chromium args for initiate.' },
        url: { type: 'string', description: 'URL for go_to_url or new_tab.' },
        index: { type: 'integer', description: 'Interactive element index from get_state.' },
        text: { type: 'string', description: 'Text for input_text or scroll_to_text.' },
        optionIndex: { type: 'string', description: 'Dropdown option index string for select_dropdown_option.' },
        x: { type: 'integer', description: 'Horizontal scroll delta (for scroll).' },
        y: { type: 'integer', description: 'Vertical scroll delta (for scroll).' },
        targetId: { type: 'string', description: 'Tab target_id from get_state/new_tab (for switch_tab/close_tab).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'noca_terminal',
    description: 'Run persistent shell commands, async operations, and text file read/write on the NOCA terminal controller (:8002).',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['execute', 'execute_async', 'operation_status', 'operation_cancel', 'working_directory', 'read_file', 'write_file', 'exists'],
        },
        command: { type: 'string', description: 'Shell command for execute / execute_async.' },
        timeout: { type: 'integer', description: 'Command timeout in seconds (1-300, default 30).' },
        workingDirectory: { type: 'string', description: 'Optional working directory for execute / execute_async.' },
        operationId: { type: 'string', description: 'Async operation_id for operation_status / operation_cancel.' },
        path: { type: 'string', description: 'Path for working_directory (POST when set), read_file, write_file, or exists.' },
        content: { type: 'string', description: 'Text content for write_file.' },
        encoding: { type: 'string', description: 'Text encoding for read_file / write_file (default utf-8).' },
      },
      additionalProperties: false,
    },
  },
] as const;

const HANDLERS: Record<string, (args: Record<string, unknown>) => Promise<Record<string, unknown>>> = {
  noca_status: handleStatus, noca_desktop_roots: handleDesktopRoots, noca_desktop_snapshot: handleDesktopSnapshot, noca_desktop_query: handleDesktopQuery,
  noca_desktop_act: handleDesktopAct, noca_browser: handleBrowser, noca_terminal: handleTerminal,
};
async function callNocaTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!Object.hasOwn(HANDLERS, name)) return textResult(`Unknown tool: ${name}`, true);
  try {
    return await HANDLERS[name](args);
  } catch (error) {
    return textResult(error instanceof Error ? error.message : String(error), true);
  }
}

if (isMainModule(import.meta.url)) serveMcpStdio({ name: 'noca-controllers', version: POLY_VERSION, tools: NOCA_MCP_TOOLS, callTool: callNocaTool });
