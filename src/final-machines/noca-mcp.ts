#!/usr/bin/env node
// Standalone opt-in stdio MCP server + CLI bridge for NVIDIA NOCA's standalone HTTPS target controllers
// (Computer :8000, Browser :8001, Terminal :8002). Runs strictly as a child of the agent CLI when enabled in
// Settings › General › Computer & Browser Use — never listens on any port, never starts Docker/OpenShell/VMs,
// enforces HTTPS with TLS CA verification, and reads bearer tokens only from the user's configured token file.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { POLY_VERSION } from '../version.ts';

export const NOCA_CONTROLLER_ENV = [
  'NOCA_SERVICE_HOST',
  'NOCA_CONTROLLER_HOST',
  'NOCA_COMPUTER_URL',
  'NOCA_BROWSER_URL',
  'NOCA_TERMINAL_URL',
  'NOCA_SERVICE_TLS_CA_FILE',
  'NOCA_SERVICE_AUTH_TOKEN_FILE',
] as const;

export type NocaServiceKind = 'computer' | 'browser' | 'terminal';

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
export function controllerBaseUrl(service: NocaServiceKind, env: NodeJS.ProcessEnv = process.env): URL {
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
export function readBearerToken(env: NodeJS.ProcessEnv = process.env): string {
  const tokenFile = env.NOCA_SERVICE_AUTH_TOKEN_FILE?.trim();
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
export function readCaBundle(env: NodeJS.ProcessEnv = process.env): Buffer | undefined {
  const caFile = env.NOCA_SERVICE_TLS_CA_FILE?.trim();
  if (!caFile) return undefined;
  try {
    return fs.readFileSync(caFile);
  } catch (error) {
    throw new Error(`Could not read NOCA_SERVICE_TLS_CA_FILE (${caFile}): ${(error as Error).message}`);
  }
}

export interface ControllerResponse {
  status: number;
  contentType: string;
  body: Buffer;
  json: unknown;
  text: string;
}

/** Sends one authenticated HTTPS request to a NOCA controller without following redirects. */
export function requestController(
  service: NocaServiceKind,
  method: 'GET' | 'POST' | 'DELETE',
  routePath: string,
  options: {
    query?: Record<string, string | number | boolean | undefined>;
    json?: unknown;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<ControllerResponse> {
  const env = options.env ?? process.env;
  const base = controllerBaseUrl(service, env);
  const token = readBearerToken(env);
  const ca = readCaBundle(env);
  const basePath = base.pathname.replace(/\/+$/, '');
  const normalizedRoute = routePath.startsWith('/') ? routePath : `/${routePath}`;
  const target = new URL(`${base.origin}${basePath}${normalizedRoute}`);
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') target.searchParams.set(k, String(v));
    }
  }
  const payload = options.json !== undefined ? Buffer.from(JSON.stringify(options.json), 'utf8') : null;
  const timeoutMs = Math.max(1_000, Math.min(310_000, Math.round(options.timeoutMs ?? 30_000)));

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
async function resolveVisualImage(
  stateObj: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Promise<{ data: string; mimeType: string } | null> {
  const image = object(stateObj.image);
  const disposition = image.disposition;
  if (disposition === 'inline' && typeof image.base64 === 'string' && image.base64) {
    const mimeType = typeof image.media_type === 'string' && image.media_type ? image.media_type : 'image/png';
    return { data: image.base64, mimeType };
  }
  if (disposition === 'artifact' && typeof image.artifact_id === 'string' && image.artifact_id) {
    const id = assertSegment(image.artifact_id, 'artifact_id');
    const res = await requestController('computer', 'GET', `/artifacts/${encodeURIComponent(id)}`, { timeoutMs: 20_000, env });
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

// ---- Tool handlers --------------------------------------------------------------------------------------------------

async function handleStatus(env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  const checks: Array<[NocaServiceKind, string]> = [
    ['computer', '/health/ready'],
    ['browser', '/health'],
    ['terminal', '/health'],
  ];
  const entries = await Promise.all(
    checks.map(async ([service, route]) => {
      let urlText: string | null = null;
      try {
        const base = controllerBaseUrl(service, env);
        urlText = `${base.origin}${base.pathname.replace(/\/+$/, '')}`;
        const res = await requestController(service, 'GET', route, { timeoutMs: 3_000, env });
        const ready = res.status >= 200 && res.status < 300;
        return [service, { url: urlText, reachable: true, ready, status: res.status, body: res.json ?? res.text.slice(0, 400) }];
      } catch (error) {
        return [service, { url: urlText, reachable: false, ready: false, error: (error as Error).message }];
      }
    }),
  );
  return {
    content: [{ type: 'text', text: JSON.stringify({ configured: { caFile: Boolean(env.NOCA_SERVICE_TLS_CA_FILE), tokenFile: Boolean(env.NOCA_SERVICE_AUTH_TOKEN_FILE) }, services: Object.fromEntries(entries) }) }],
  };
}

async function handleDesktopRoots(args: Record<string, unknown>, env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  const route = args.allRoots === true ? '/accessibility/roots' : '/accessibility/windows';
  const query: Record<string, string | number | boolean | undefined> = {
    app: typeof args.app === 'string' ? args.app : undefined,
    pid: typeof args.pid === 'number' && Number.isInteger(args.pid) ? args.pid : undefined,
    query: typeof args.query === 'string' ? args.query : undefined,
  };
  const res = await requestController('computer', 'GET', route, { query, timeoutMs: 15_000, env });
  const payload = requireJsonOk('computer', res);
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

async function handleDesktopSnapshot(args: Record<string, unknown>, env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  const mode = args.mode === 'visual' || args.mode === 'both' ? args.mode : 'semantic';
  const result: Record<string, unknown> = {};
  const content: Record<string, unknown>[] = [];

  if (mode === 'semantic' || mode === 'both') {
    const hasRootId = typeof args.rootId === 'string' && args.rootId.trim().length > 0;
    if (args.scopeType === 'root' && !hasRootId) {
      throw new Error('rootId is required when scopeType is "root".');
    }
    const scopeType = args.scopeType === 'desktop' ? 'desktop'
      : hasRootId ? 'root'
      : 'active_window';
    const scope = scopeType === 'root' ? { type: 'root', root_id: String(args.rootId).trim() } : { type: scopeType };
    const body: Record<string, unknown> = {
      scope,
      view: typeof args.view === 'string' && args.view ? args.view : 'actionable',
      retain: true,
      ...(typeof args.maxNodes === 'number' ? { max_nodes: args.maxNodes } : {}),
      ...(typeof args.maxDepth === 'number' ? { max_depth: args.maxDepth } : {}),
    };
    const res = await requestController('computer', 'POST', '/accessibility/snapshot', { json: body, timeoutMs: 25_000, env });
    result.semantic = requireJsonOk('computer', res);
  }

  let visualImage: { data: string; mimeType: string } | null = null;
  if (mode === 'visual' || mode === 'both') {
    if (args.rootId && args.displayId) {
      throw new Error('Specify either rootId or displayId for visual capture, not both.');
    }
    const query: Record<string, string | number | boolean | undefined> = {
      root_id: typeof args.rootId === 'string' ? args.rootId : undefined,
      display_id: typeof args.displayId === 'string' ? args.displayId : undefined,
      media_type: args.mediaType === 'image/jpeg' ? 'image/jpeg' : undefined,
      model_width: typeof args.modelWidth === 'number' ? args.modelWidth : undefined,
    };
    const res = await requestController('computer', 'GET', '/screenshot/', { query, timeoutMs: 25_000, env });
    const parsed = object(requireJsonOk('computer', res));
    const data = object(parsed.data);
    const hasNestedState = Boolean(data.state && typeof data.state === 'object' && !Array.isArray(data.state));
    const imageHolder = hasNestedState ? object(data.state) : data;
    visualImage = await resolveVisualImage(imageHolder, env);
    result.visual = hasNestedState
      ? { ...parsed, data: { ...data, state: stripBase64FromState(object(data.state)) } }
      : { ...parsed, data: stripBase64FromState(data) };
  }

  content.push({ type: 'text', text: JSON.stringify(result) });
  if (visualImage) {
    content.push({ type: 'image', data: visualImage.data, mimeType: visualImage.mimeType });
  }
  return { content };
}

async function handleDesktopQuery(args: Record<string, unknown>, env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  const mode = typeof args.mode === 'string' ? args.mode : '';
  const stateId = typeof args.stateId === 'string' ? args.stateId : '';
  if (!stateId) throw new Error('stateId is required.');

  if (mode === 'search') {
    const body: Record<string, unknown> = {
      state_id: stateId,
      ...(typeof args.query === 'string' ? { query: args.query } : {}),
      ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      ...(typeof args.cursor === 'string' ? { cursor: args.cursor } : {}),
      ...(Array.isArray(args.roles) ? { roles: args.roles } : {}),
    };
    const res = await requestController('computer', 'POST', '/accessibility/search', { json: body, timeoutMs: 15_000, env });
    return { content: [{ type: 'text', text: JSON.stringify(requireJsonOk('computer', res)) }] };
  }
  if (mode === 'expand') {
    const ref = typeof args.ref === 'string' ? args.ref : '';
    if (!ref) throw new Error('ref is required for expand.');
    const body: Record<string, unknown> = {
      state_id: stateId,
      ref,
      ...(typeof args.depth === 'number' ? { depth: args.depth } : {}),
      ...(typeof args.maxNodes === 'number' ? { max_nodes: args.maxNodes } : {}),
      ...(typeof args.cursor === 'string' ? { cursor: args.cursor } : {}),
    };
    const res = await requestController('computer', 'POST', '/accessibility/expand', { json: body, timeoutMs: 15_000, env });
    return { content: [{ type: 'text', text: JSON.stringify(requireJsonOk('computer', res)) }] };
  }
  if (mode === 'inspect') {
    const ref = typeof args.ref === 'string' ? args.ref : '';
    if (!ref) throw new Error('ref is required for inspect.');
    const body: Record<string, unknown> = {
      state_id: stateId,
      ref,
      ...(Array.isArray(args.fields) ? { fields: args.fields } : { fields: ['name', 'role', 'actions', 'value', 'text'] }),
    };
    const res = await requestController('computer', 'POST', '/accessibility/inspect', { json: body, timeoutMs: 15_000, env });
    return { content: [{ type: 'text', text: JSON.stringify(requireJsonOk('computer', res)) }] };
  }
  if (mode === 'read_text') {
    const ref = typeof args.ref === 'string' ? args.ref : '';
    if (!ref) throw new Error('ref is required for read_text.');
    const body: Record<string, unknown> = {
      state_id: stateId,
      ref,
      ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
      ...(typeof args.length === 'number' ? { length: args.length } : {}),
    };
    const res = await requestController('computer', 'POST', '/accessibility/read-text', { json: body, timeoutMs: 15_000, env });
    return { content: [{ type: 'text', text: JSON.stringify(requireJsonOk('computer', res)) }] };
  }
  throw new Error('mode must be search, expand, inspect, or read_text.');
}

async function handleDesktopAct(args: Record<string, unknown>, env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  const stateId = typeof args.stateId === 'string' ? args.stateId : '';
  if (!stateId) throw new Error('stateId from a prior noca_desktop_snapshot is required.');
  const actions = Array.isArray(args.actions) ? args.actions : [];
  if (actions.length < 1 || actions.length > 20) {
    throw new Error('actions must be a non-empty array of 1-20 NOCA action objects.');
  }
  const deadlineMs = typeof args.deadlineMs === 'number'
    ? Math.max(100, Math.min(120_000, Math.round(args.deadlineMs)))
    : 30_000;
  const idempotencyKey =
    typeof args.idempotencyKey === 'string' && args.idempotencyKey.trim()
      ? args.idempotencyKey.trim()
      : randomUUID();
  const body = {
    state_id: stateId,
    idempotency_key: idempotencyKey,
    deadline_ms: deadlineMs,
    actions,
  };
  const res = await requestController('computer', 'POST', '/actions', {
    json: body,
    timeoutMs: Math.min(310_000, deadlineMs + 10_000),
    env,
  });
  const payload = requireJsonOk('computer', res);
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

async function handleBrowser(args: Record<string, unknown>, env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  const action = typeof args.action === 'string' ? args.action : '';
  const sessionId = typeof args.sessionId === 'string' ? args.sessionId : '';
  const needSession = () => {
    if (!sessionId) throw new Error(`sessionId is required for browser action "${action}".`);
    return sessionId;
  };

  if (action === 'initiate') {
    const body = Array.isArray(args.browserArgs) ? { browser_args: args.browserArgs } : {};
    const res = await requestController('browser', 'POST', '/session/initiate', { json: body, timeoutMs: 45_000, env });
    return { content: [{ type: 'text', text: JSON.stringify(requireJsonOk('browser', res)) }] };
  }
  if (action === 'list') {
    const res = await requestController('browser', 'GET', '/session/list', { timeoutMs: 15_000, env });
    return { content: [{ type: 'text', text: JSON.stringify(requireJsonOk('browser', res)) }] };
  }
  if (action === 'cleanup') {
    const res = await requestController('browser', 'POST', '/session/cleanup', { json: { session_id: needSession() }, timeoutMs: 20_000, env });
    return { content: [{ type: 'text', text: JSON.stringify(requireJsonOk('browser', res)) }] };
  }
  if (action === 'get_state') {
    const res = await requestController('browser', 'POST', '/state/get_current_state', { json: { session_id: needSession() }, timeoutMs: 45_000, env });
    const parsed = object(requireJsonOk('browser', res));
    const screenshot = typeof parsed.screenshot === 'string' && parsed.screenshot ? parsed.screenshot : null;
    const summary = { ...parsed };
    if (screenshot) summary.screenshot = `<omitted ${screenshot.length} chars; returned in image block>`;
    const content: Record<string, unknown>[] = [{ type: 'text', text: JSON.stringify(summary) }];
    if (screenshot) {
      const stripped = screenshot.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
      const mimeMatch = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(screenshot);
      content.push({ type: 'image', data: stripped, mimeType: mimeMatch?.[1] || 'image/png' });
    }
    return { content };
  }
  if (action === 'get_content') {
    const res = await requestController('browser', 'POST', '/state/get_page_content', { json: { session_id: needSession() }, timeoutMs: 45_000, env });
    return { content: [{ type: 'text', text: JSON.stringify(requireJsonOk('browser', res)) }] };
  }
  const ROUTES: Record<string, { path: string; build: () => Record<string, unknown> }> = {
    go_to_url: { path: '/navigation/go_to_url', build: () => ({ session_id: needSession(), url: String(args.url || '') }) },
    go_back: { path: '/navigation/go_back', build: () => ({ session_id: needSession() }) },
    refresh: { path: '/navigation/refresh', build: () => ({ session_id: needSession() }) },
    scroll_to_text: { path: '/navigation/scroll_to_text', build: () => ({ session_id: needSession(), text: String(args.text || '') }) },
    new_tab: { path: '/navigation/create_new_tab', build: () => ({ session_id: needSession(), ...(typeof args.url === 'string' && args.url ? { url: args.url } : {}) }) },
    switch_tab: { path: '/navigation/switch_tab', build: () => ({ session_id: needSession(), target_id: String(args.targetId || '') }) },
    close_tab: { path: '/navigation/close_tab', build: () => ({ session_id: needSession(), target_id: String(args.targetId || '') }) },
    click: { path: '/interaction/click_element', build: () => ({ session_id: needSession(), index: args.index }) },
    input_text: { path: '/interaction/input_text', build: () => ({ session_id: needSession(), index: args.index, text: String(args.text ?? '') }) },
    scroll: {
      path: '/interaction/scroll',
      build: () => ({
        session_id: needSession(),
        ...(typeof args.x === 'number' ? { x: args.x } : {}),
        ...(typeof args.y === 'number' ? { y: args.y } : {}),
      }),
    },
    get_dropdown_options: { path: '/interaction/get_dropdown_options', build: () => ({ session_id: needSession(), index: args.index }) },
    select_dropdown_option: {
      path: '/interaction/select_dropdown_option',
      build: () => ({ session_id: needSession(), index: args.index, option_index: String(args.optionIndex ?? '') }),
    },
    downloads: { path: '/download/get_all', build: () => ({ session_id: needSession() }) },
  };
  const spec = ROUTES[action];
  if (!spec) {
    throw new Error(`Unknown browser action "${action}".`);
  }
  const res = await requestController('browser', 'POST', spec.path, { json: spec.build(), timeoutMs: 45_000, env });
  return { content: [{ type: 'text', text: JSON.stringify(requireJsonOk('browser', res)) }] };
}

async function handleTerminal(args: Record<string, unknown>, env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  const action = typeof args.action === 'string' ? args.action : '';
  if (action === 'execute' || action === 'execute_async') {
    const command = typeof args.command === 'string' ? args.command : '';
    if (!command) throw new Error('command is required.');
    const timeout = typeof args.timeout === 'number' ? Math.max(1, Math.min(300, Math.round(args.timeout))) : 30;
    const body: Record<string, unknown> = {
      command,
      timeout,
      ...(typeof args.workingDirectory === 'string' && args.workingDirectory ? { working_directory: args.workingDirectory } : {}),
    };
    const route = action === 'execute' ? '/command/execute' : '/command/execute-async';
    const res = await requestController('terminal', 'POST', route, { json: body, timeoutMs: Math.min(310_000, (timeout + 10) * 1_000), env });
    return { content: [{ type: 'text', text: JSON.stringify(requireJsonOk('terminal', res)) }] };
  }
  if (action === 'operation_status') {
    const id = assertSegment(args.operationId, 'operationId');
    const res = await requestController('terminal', 'GET', `/operation/${encodeURIComponent(id)}`, { timeoutMs: 15_000, env });
    return { content: [{ type: 'text', text: JSON.stringify(requireJsonOk('terminal', res)) }] };
  }
  if (action === 'operation_cancel') {
    const id = assertSegment(args.operationId, 'operationId');
    const res = await requestController('terminal', 'DELETE', `/operation/${encodeURIComponent(id)}`, { timeoutMs: 15_000, env });
    return { content: [{ type: 'text', text: JSON.stringify(requireJsonOk('terminal', res)) }] };
  }
  if (action === 'working_directory') {
    if (typeof args.path === 'string' && args.path) {
      const res = await requestController('terminal', 'POST', '/command/working-directory', { query: { path: args.path }, timeoutMs: 15_000, env });
      return { content: [{ type: 'text', text: JSON.stringify(requireJsonOk('terminal', res)) }] };
    }
    const res = await requestController('terminal', 'GET', '/command/working-directory', { timeoutMs: 15_000, env });
    return { content: [{ type: 'text', text: JSON.stringify(requireJsonOk('terminal', res)) }] };
  }
  if (action === 'read_file') {
    const filePath = typeof args.path === 'string' ? args.path : '';
    if (!filePath) throw new Error('path is required for read_file.');
    const res = await requestController('terminal', 'POST', '/file/read', {
      json: { path: filePath, encoding: typeof args.encoding === 'string' ? args.encoding : 'utf-8' },
      timeoutMs: 15_000,
      env,
    });
    return { content: [{ type: 'text', text: JSON.stringify(requireJsonOk('terminal', res)) }] };
  }
  if (action === 'write_file') {
    const filePath = typeof args.path === 'string' ? args.path : '';
    if (!filePath) throw new Error('path is required for write_file.');
    const res = await requestController('terminal', 'POST', '/file/write', {
      json: { path: filePath, content: String(args.content ?? ''), encoding: typeof args.encoding === 'string' ? args.encoding : 'utf-8' },
      timeoutMs: 15_000,
      env,
    });
    return { content: [{ type: 'text', text: JSON.stringify(requireJsonOk('terminal', res)) }] };
  }
  if (action === 'exists') {
    const filePath = typeof args.path === 'string' ? args.path : '';
    if (!filePath) throw new Error('path is required for exists.');
    const res = await requestController('terminal', 'POST', '/file/exists', { json: { path: filePath }, timeoutMs: 15_000, env });
    return { content: [{ type: 'text', text: JSON.stringify(requireJsonOk('terminal', res)) }] };
  }
  throw new Error(`Unknown terminal action "${action}".`);
}

// ---- MCP stdio JSON-RPC 2.0 server ----------------------------------------------------------------------------------

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export const NOCA_MCP_TOOLS = [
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

export async function callNocaTool(
  name: string,
  args: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, unknown>> {
  try {
    if (name === 'noca_status') return await handleStatus(env);
    if (name === 'noca_desktop_roots') return await handleDesktopRoots(args, env);
    if (name === 'noca_desktop_snapshot') return await handleDesktopSnapshot(args, env);
    if (name === 'noca_desktop_query') return await handleDesktopQuery(args, env);
    if (name === 'noca_desktop_act') return await handleDesktopAct(args, env);
    if (name === 'noca_browser') return await handleBrowser(args, env);
    if (name === 'noca_terminal') return await handleTerminal(args, env);
    return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
  } catch (error) {
    return {
      isError: true,
      content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
    };
  }
}

function writeJsonRpc(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
}

async function handleMcpRequest(msg: JsonRpcRequest): Promise<void> {
  const id = msg.id;
  const method = msg.method;
  if (!method || id === undefined) return;

  if (method === 'initialize') {
    const requestedVersion =
      typeof msg.params?.protocolVersion === 'string' && msg.params.protocolVersion
        ? msg.params.protocolVersion
        : '2024-11-05';
    writeJsonRpc({
      id,
      result: {
        protocolVersion: requestedVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'noca-controllers', version: POLY_VERSION },
      },
    });
    return;
  }
  if (method === 'ping') {
    writeJsonRpc({ id, result: {} });
    return;
  }
  if (method === 'tools/list') {
    writeJsonRpc({ id, result: { tools: NOCA_MCP_TOOLS } });
    return;
  }
  if (method === 'tools/call') {
    const name = typeof msg.params?.name === 'string' ? msg.params.name : '';
    const args = object(msg.params?.arguments);
    const result = await callNocaTool(name, args);
    writeJsonRpc({ id, result });
    return;
  }
  writeJsonRpc({ id, error: { code: -32601, message: `Method not found: ${method}` } });
}

function runMcpServer(): void {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeJsonRpc({ id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      writeJsonRpc({ id: null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }
    const req = parsed as JsonRpcRequest;
    void handleMcpRequest(req).catch(err => {
      if (req.id !== undefined) {
        writeJsonRpc({
          id: req.id,
          error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
        });
      }
    });
  });
}

async function runCli(args: string[]): Promise<void> {
  const tool = args[0];
  if (!tool || tool === '-h' || tool === '--help') {
    process.stdout.write(
      'Usage: node src/final-machines/noca-mcp.ts --cli <tool> [jsonArgs]\n' +
        `Tools: ${NOCA_MCP_TOOLS.map(item => item.name).join(', ')}\n`,
    );
    process.exit(tool ? 0 : 1);
  }
  let parsedArgs: Record<string, unknown> = {};
  if (args[1]) {
    try {
      const parsed = JSON.parse(args[1]) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Args must be a JSON object.');
      parsedArgs = parsed as Record<string, unknown>;
    } catch (error) {
      process.stderr.write(`Invalid JSON args: ${(error as Error).message}\n`);
      process.exit(1);
    }
  }
  const result = await callNocaTool(tool, parsedArgs);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.isError) process.exit(1);
}

const isMain = Boolean(process.argv[1]) && (() => {
  try { return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();
if (isMain) {
  const cliIdx = process.argv.indexOf('--cli');
  if (cliIdx >= 0) {
    void runCli(process.argv.slice(cliIdx + 1));
  } else {
    runMcpServer();
  }
}
