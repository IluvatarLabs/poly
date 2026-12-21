// Zero-dependency Web Push sender implementing RFC 8292 (VAPID ES256) and RFC 8291 / RFC 8188 (`aes128gcm`).
// Keeps a local ECDSA P-256 keypair in `<dataDir>/vapid.json` (mode 0600) and paired push subscriptions in
// `<dataDir>/push-subscriptions.json` (mode 0600). Sends strictly content-free payloads (<= 256 bytes JSON)
// only to allowlisted browser push services whose resolved DNS addresses are all public IPs.
import crypto from 'node:crypto';
import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { PolyError } from '../contract.ts';
import { readJson, writeJson } from '../log.ts';

export type PushKind = 'approval' | 'question' | 'limit' | 'setup' | 'done' | 'test';

export interface PushPayload {
  id?: string;
  chat: string | null;
  req?: string | null;
  kind: PushKind;
  agent?: string | null;
  project?: string | null;
}

export interface PushSubscriptionInput {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface StoredPushSubscription extends PushSubscriptionInput {
  deviceId: string | null;
  createdAt: string;
}

export interface PushSendEntry {
  deviceId: string;
  status: number;
  ok: boolean;
  error?: string;
}

export interface PushSendResult {
  sent: number;
  failed: number;
  pruned: number;
  total: number;
  results: PushSendEntry[];
}

interface StoredVapid {
  publicKey: string;
  privateKeyPem: string;
  createdAt: string;
}

const VALID_KINDS = new Set<PushKind>(['approval', 'question', 'limit', 'setup', 'done', 'test']);
const MAX_PAYLOAD_BYTES = 256;
const MAX_ENDPOINT_LENGTH = 2048;
const REQUEST_TIMEOUT_MS = 10_000;
const OVERALL_TIMEOUT_MS = 15_000;
const DEDUPE_WINDOW_MS = 5_000;
const VAPID_TTL_SECONDS = 900;
const VAPID_SUBJECT = 'https://github.com/IluvatarLabs/poly';
const RECORD_SIZE = 4096;
const MAX_SUBSCRIPTIONS_PER_DEVICE = 3;
const MAX_TOTAL_SUBSCRIPTIONS = 50;

/**
 * Optional stateless blind push bridge hostname. Kept empty (disabled) unless configured.
 */
export const POLY_PUSH_BRIDGE_HOST = '';

const POLY_PUSH_BRIDGE_PATH_RE = /^\/v1\/push\/[A-Za-z0-9_-]{1,16}\.[A-Za-z0-9_-]{40,256}$/;

/** Strict single-segment path validator for sealed Poly push bridge endpoints (`/v1/push/<kid>.<blob>`). */
export function isPolyPushBridgePath(pathname: string): boolean {
  return typeof pathname === 'string' && POLY_PUSH_BRIDGE_PATH_RE.test(pathname);
}

const EXACT_PUSH_HOSTS = new Set([
  'web.push.apple.com',
  'fcm.googleapis.com',
  'updates.push.services.mozilla.com',
]);

const SUFFIX_PUSH_HOSTS = [
  '.push.apple.com',
  '.fcm.googleapis.com',
  '.notify.windows.com',
];

function decodeBase64Url(input: string): Buffer {
  if (typeof input !== 'string' || !input.trim()) throw new PolyError('invalid', 'Invalid base64url key.');
  const normalized = input.trim().replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  if (!/^[A-Za-z0-9_-]+$/.test(normalized)) throw new PolyError('invalid', 'Invalid base64url encoding.');
  return Buffer.from(normalized, 'base64url');
}

function isValidDnsHostname(host: string): boolean {
  if (!host || host.length > 253 || host.endsWith('.')) return false;
  const labels = host.split('.');
  return labels.length >= 2 && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

/** Validates a Web Push endpoint URL against strict HTTPS + allowlisted browser push service hosts. */
export function validatePushEndpoint(urlStr: string): URL {
  if (typeof urlStr !== 'string' || !urlStr || urlStr.length > MAX_ENDPOINT_LENGTH) {
    throw new PolyError('invalid', 'Push subscription endpoint is required.');
  }
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new PolyError('invalid', 'Push subscription endpoint must be a valid HTTPS URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new PolyError('invalid', 'Push subscription endpoint must use HTTPS.');
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new PolyError('invalid', 'Push subscription endpoint must use the standard HTTPS port.');
  }
  if (parsed.username || parsed.password) {
    throw new PolyError('invalid', 'Push subscription endpoint must not include credentials.');
  }
  const host = parsed.hostname.toLowerCase();
  if (!isValidDnsHostname(host)) {
    throw new PolyError('invalid', 'Push subscription endpoint host is invalid.');
  }
  const bridgeHost = POLY_PUSH_BRIDGE_HOST.trim().toLowerCase();
  const isBridgeHost = Boolean(bridgeHost && host === bridgeHost);
  const allowed = isBridgeHost
    || EXACT_PUSH_HOSTS.has(host)
    || SUFFIX_PUSH_HOSTS.some(suffix => host.endsWith(suffix) && host.length > suffix.length);
  if (!allowed) {
    throw new PolyError('invalid', `Push endpoint host "${host}" is not an allowed browser push service.`);
  }
  if (isBridgeHost) {
    if (!isPolyPushBridgePath(parsed.pathname) || parsed.search !== '' || parsed.hash !== '') {
      throw new PolyError('invalid', 'Push bridge endpoint path is invalid.');
    }
  }
  return parsed;
}

function isPrivateIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / Tailscale)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // multicast (224.0.0.0/4) + reserved/broadcast (240.0.0.0/4)
  return false;
}

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

function expandIpv6(ip: string): number[] | null {
  const lower = ip.toLowerCase();
  const halves = lower.split('::');
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4(token);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        out.push(parseInt(token, 16));
      }
    }
    return out;
  };

  const left = parseSide(halves[0]);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parseSide(halves[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/** Returns true when `ip` is private, loopback, link-local, reserved, multicast, or not a valid global IP. */
export function isPrivateIp(ip: string): boolean {
  if (typeof ip !== 'string' || !ip || ip.includes('%')) return true;
  const family = net.isIP(ip);
  if (family === 4) {
    const v4 = parseIpv4(ip);
    return !v4 || isPrivateIpv4Octets(v4[0], v4[1], v4[2], v4[3]);
  }
  if (family === 6) {
    const g = expandIpv6(ip);
    if (!g) return true;
    const isAllZero = g.every(n => n === 0);
    if (isAllZero) return true; // ::
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return true; // ::/96 (includes ::1 & IPv4-compat)
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      // IPv4-mapped ::ffff:a.b.c.d
      return isPrivateIpv4Octets(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff);
    }
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
      // IPv4-translated ::ffff:0:a.b.c.d
      return isPrivateIpv4Octets(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff);
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      // NAT64 64:ff9b::/96
      return isPrivateIpv4Octets(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff);
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true; // NAT64 local
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // 100::/64 discard
    if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
    if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (g[0] === 0x2001 && g[1] === 0x0000) return true; // 2001:0000::/32 Teredo
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32 documentation
    if (g[0] === 0x2002) {
      // 6to4 2002::/16
      return isPrivateIpv4Octets(g[1] >> 8, g[1] & 0xff, g[2] >> 8, g[2] & 0xff);
    }
    if ((g[0] & 0xe000) !== 0x2000) return true; // only global unicast 2000::/3 is public
    return false;
  }
  return true;
}

/** Builds an RFC 8292 VAPID Authorization header (`vapid t=<jwt>, k=<base64url-pub>`). */
export function buildVapidHeader(
  endpointOrigin: string,
  privateKey: crypto.KeyObject,
  publicKeyBase64Url: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): string {
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const claims = Buffer.from(JSON.stringify({
    aud: endpointOrigin,
    exp: nowSeconds + VAPID_TTL_SECONDS,
    sub: VAPID_SUBJECT,
  })).toString('base64url');
  const signingInput = `${header}.${claims}`;
  const signature = crypto.sign('sha256', Buffer.from(signingInput, 'ascii'), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  return `vapid t=${signingInput}.${signature.toString('base64url')}, k=${publicKeyBase64Url}`;
}

/**
 * Encrypts a push message payload per RFC 8291 + RFC 8188 (`aes128gcm` content coding).
 * Optional `ephemeral` parameters allow deterministic test-vector verification.
 */
export function encryptPushPayload(
  payload: Buffer,
  p256dhB64Url: string,
  authB64Url: string,
  ephemeral?: { salt?: Buffer; privateKey?: Buffer },
): Buffer {
  const uaPublic = decodeBase64Url(p256dhB64Url);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new PolyError('invalid', 'Push subscription p256dh key must be an uncompressed P-256 public key.');
  }
  const authSecret = decodeBase64Url(authB64Url);
  if (authSecret.length !== 16) {
    throw new PolyError('invalid', 'Push subscription auth secret must be 16 bytes.');
  }

  const ecdh = crypto.createECDH('prime256v1');
  if (ephemeral?.privateKey) ecdh.setPrivateKey(ephemeral.privateKey);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  if (asPublic.length !== 65 || asPublic[0] !== 0x04) {
    throw new Error('Unexpected ephemeral P-256 public key length.');
  }

  let sharedSecret: Buffer;
  try {
    sharedSecret = ecdh.computeSecret(uaPublic);
  } catch {
    throw new PolyError('invalid', 'Push subscription p256dh key is not a valid P-256 point.');
  }

  const salt = ephemeral?.salt ?? crypto.randomBytes(16);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'ascii'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'ascii'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'ascii'), 12));

  const plaintext = Buffer.concat([payload, Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  const header = Buffer.alloc(16 + 4 + 1 + asPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(asPublic.length, 20);
  asPublic.copy(header, 21);

  return Buffer.concat([header, ciphertext, tag]);
}

function publicLookup(
  hostname: string,
  options: dns.LookupOptions,
  callback: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void,
): void {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) { callback(err, ''); return; }
    if (!addresses || addresses.length === 0) {
      callback(Object.assign(new Error(`No DNS records found for ${hostname}.`), { code: 'ENOTFOUND' }), '');
      return;
    }
    for (const entry of addresses) {
      if (isPrivateIp(entry.address)) {
        callback(
          Object.assign(new Error(`Refused push connection to non-public address ${entry.address}.`), { code: 'EACCES' }),
          '',
        );
        return;
      }
    }
    if (options && typeof options === 'object' && options.all) {
      callback(null, addresses);
    } else {
      callback(null, addresses[0].address, addresses[0].family);
    }
  });
}

function pad32(buf: Buffer): Buffer {
  if (buf.length === 32) return buf;
  if (buf.length > 32) throw new Error('Invalid P-256 coordinate length.');
  return Buffer.concat([Buffer.alloc(32 - buf.length), buf]);
}

function extractRawPublicKey(key: crypto.KeyObject): string {
  const jwk = key.export({ format: 'jwk' });
  if (typeof jwk.x !== 'string' || typeof jwk.y !== 'string') {
    throw new Error('Could not export P-256 VAPID public key.');
  }
  const raw = Buffer.concat([
    Buffer.from([0x04]),
    pad32(Buffer.from(jwk.x, 'base64url')),
    pad32(Buffer.from(jwk.y, 'base64url')),
  ]);
  return raw.toString('base64url');
}

function sanitizeAgentLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 24);
  return clean || undefined;
}

function sanitizeProjectBasename(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  if (!trimmed) return undefined;
  // Strictly basename only (never a full filesystem path): take the final segment if any path separator slipped in.
  const base = trimmed.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
  const clean = base.replace(/[\\/]+/g, '').trim().slice(0, 32);
  return clean || undefined;
}

function encodeContentFreePayload(payload: PushPayload): Buffer {
  if (!VALID_KINDS.has(payload.kind)) {
    throw new PolyError('invalid', 'Invalid push notification kind.');
  }
  const id = typeof payload.id === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(payload.id.trim())
    ? payload.id.trim()
    : crypto.randomUUID();
  const chat = typeof payload.chat === 'string' && payload.chat.trim() ? payload.chat.trim() : null;
  const req = typeof payload.req === 'string' && payload.req.trim() ? payload.req.trim().slice(0, 128) : undefined;
  let agent = sanitizeAgentLabel(payload.agent);
  let project = sanitizeProjectBasename(payload.project);

  const build = () => Buffer.from(JSON.stringify({
    v: 1,
    id,
    chat,
    ...(req ? { req } : {}),
    kind: payload.kind,
    ...(agent ? { agent } : {}),
    ...(project ? { project } : {}),
  }), 'utf8');

  let body = build();
  if (body.length > MAX_PAYLOAD_BYTES && project) {
    project = undefined;
    body = build();
  }
  if (body.length > MAX_PAYLOAD_BYTES && agent) {
    agent = undefined;
    body = build();
  }
  if (body.length > MAX_PAYLOAD_BYTES) {
    throw new PolyError('invalid', 'Push payload exceeds content-free size limit.');
  }
  return body;
}

function postEncryptedPush(endpoint: URL, body: Buffer, authorization: string, ttlSeconds: number): Promise<number> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let activeRes: { destroy(): void } | null = null;
    let overallTimer: NodeJS.Timeout | undefined;

    const done = (status: number) => {
      if (settled) return;
      settled = true;
      if (overallTimer) clearTimeout(overallTimer);
      resolve(status);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      if (overallTimer) clearTimeout(overallTimer);
      reject(error instanceof Error ? error : new Error(String(error)));
    };

    const req = https.request(
      endpoint,
      {
        method: 'POST',
        timeout: REQUEST_TIMEOUT_MS,
        lookup: publicLookup as unknown as https.RequestOptions['lookup'],
        headers: {
          Authorization: authorization,
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(body.length),
          TTL: String(ttlSeconds),
          Urgency: 'high',
        },
      },
      res => {
        activeRes = res;
        res.resume();
        res.on('end', () => done(res.statusCode ?? 0));
        res.on('close', () => {
          if (!res.complete) fail(new Error('Push response closed before completion.'));
        });
        res.on('error', fail);
      },
    );

    overallTimer = setTimeout(() => {
      const err = new Error('Push request exceeded overall timeout.');
      req.destroy(err);
      activeRes?.destroy();
      fail(err);
    }, OVERALL_TIMEOUT_MS);
    overallTimer.unref();

    req.on('timeout', () => {
      const err = new Error('Push request timed out.');
      req.destroy(err);
      activeRes?.destroy();
      fail(err);
    });
    req.on('error', fail);
    req.end(body);
  });
}

function oldestSubscriptionIndex(
  subs: StoredPushSubscription[],
  predicate: (item: StoredPushSubscription) => boolean,
): number {
  let oldestIdx = -1;
  let oldestScore = Infinity;
  for (let i = 0; i < subs.length; i += 1) {
    if (!predicate(subs[i])) continue;
    const parsed = Date.parse(subs[i].createdAt);
    const score = Number.isFinite(parsed) ? parsed : 0;
    if (oldestIdx < 0 || score < oldestScore) {
      oldestIdx = i;
      oldestScore = score;
    }
  }
  return oldestIdx;
}

export class WebPushService {
  private readonly vapidFile: string;
  private readonly subsFile: string;
  private vapid: { publicKey: string; privateKey: crypto.KeyObject } | null = null;
  private subscriptions: StoredPushSubscription[] | null = null;
  private readonly dedupe = new Map<string, number>();

  constructor(dataDir: string) {
    this.vapidFile = path.join(dataDir, 'vapid.json');
    this.subsFile = path.join(dataDir, 'push-subscriptions.json');
  }

  private ensureVapid(): { publicKey: string; privateKey: crypto.KeyObject } {
    if (this.vapid) return this.vapid;
    const stored = readJson(this.vapidFile) as StoredVapid | null;
    if (stored !== null) {
      if (typeof stored.privateKeyPem !== 'string') throw new Error('Invalid private key in vapid.json.');
      const privateKey = crypto.createPrivateKey(stored.privateKeyPem);
      const publicKey = extractRawPublicKey(crypto.createPublicKey(privateKey));
      this.vapid = { publicKey, privateKey };
      return this.vapid;
    }

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const rawPublic = extractRawPublicKey(publicKey);
    const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    writeJson(this.vapidFile, {
      publicKey: rawPublic,
      privateKeyPem,
      createdAt: new Date().toISOString(),
    } satisfies StoredVapid);
    this.vapid = { publicKey: rawPublic, privateKey };
    return this.vapid;
  }

  private loadSubscriptions(): StoredPushSubscription[] {
    if (this.subscriptions) return this.subscriptions;
    const raw = readJson(this.subsFile) ?? [];
    if (!Array.isArray(raw)) throw new Error('Invalid push-subscriptions.json.');
    this.subscriptions = raw.map((rec: StoredPushSubscription) => {
      if (typeof rec?.endpoint !== 'string' || typeof rec.keys?.p256dh !== 'string'
        || typeof rec.keys.auth !== 'string' || typeof rec.deviceId !== 'string' || !rec.deviceId) {
        throw new Error('Invalid device subscription in push-subscriptions.json.');
      }
      return rec;
    });
    return this.subscriptions;
  }

  private saveSubscriptions(next: StoredPushSubscription[]): void {
    writeJson(this.subsFile, next);
    this.subscriptions = next;
  }

  /** Lazily generates and returns the uncompressed P-256 base64url VAPID public key. */
  getPublicKey(): string {
    return this.ensureVapid().publicKey;
  }

  count(): number {
    return this.loadSubscriptions().length;
  }

  hasSubscriptionForDevice(deviceId: string | null): boolean {
    const subs = this.loadSubscriptions();
    if (!deviceId) return subs.length > 0;
    return subs.some(item => item.deviceId === deviceId);
  }

  subscribe(input: PushSubscriptionInput, deviceId: string | null): StoredPushSubscription {
    if (!input || typeof input !== 'object' || !input.keys || typeof input.keys !== 'object') {
      throw new PolyError('invalid', 'Push subscription requires endpoint and keys.');
    }
    const parsed = validatePushEndpoint(input.endpoint);
    const p256dh = typeof input.keys.p256dh === 'string' ? input.keys.p256dh.trim() : '';
    const auth = typeof input.keys.auth === 'string' ? input.keys.auth.trim() : '';
    // Validate key lengths and P-256 curve membership immediately via a dry-run encryption check.
    encryptPushPayload(Buffer.from('{}', 'utf8'), p256dh, auth);

    const endpoint = parsed.href;
    const subs = this.loadSubscriptions().filter(item => item.endpoint !== endpoint);
    const owner = deviceId || 'local';
    const record: StoredPushSubscription = {
      endpoint,
      keys: { p256dh, auth },
      deviceId: owner,
      createdAt: new Date().toISOString(),
    };
    subs.push(record);

    while (subs.filter(item => item.deviceId === owner).length > MAX_SUBSCRIPTIONS_PER_DEVICE) {
      const idx = oldestSubscriptionIndex(subs, item => item.deviceId === owner && item.endpoint !== endpoint);
      if (idx < 0) break;
      subs.splice(idx, 1);
    }
    while (subs.length > MAX_TOTAL_SUBSCRIPTIONS) {
      const idx = oldestSubscriptionIndex(subs, item => item.endpoint !== endpoint);
      if (idx < 0) break;
      subs.splice(idx, 1);
    }

    this.saveSubscriptions(subs);
    return record;
  }

  unsubscribe(endpoint: string | null | undefined, deviceId: string): boolean {
    const clean = typeof endpoint === 'string' ? endpoint.trim() : '';
    const subs = this.loadSubscriptions();
    const next = subs.filter(item => item.deviceId !== deviceId || (clean && item.endpoint !== clean));
    if (next.length === subs.length) return false;
    this.saveSubscriptions(next);
    return true;
  }

  clearAll(): void {
    if (this.loadSubscriptions().length) this.saveSubscriptions([]);
  }

  async sendNotification(
    payload: PushPayload,
    options?: { excludeDeviceIds?: ReadonlySet<string> },
  ): Promise<PushSendResult> {
    const encoded = encodeContentFreePayload(payload);
    const exclude = options?.excludeDeviceIds;
    const subs = this.loadSubscriptions().filter(sub => !exclude?.has(sub.deviceId ?? 'local'));
    if (subs.length === 0) return { sent: 0, failed: 0, pruned: 0, total: 0, results: [] };

    let dueSubs = subs;
    if (payload.kind !== 'test') {
      const now = Date.now();
      const reqKey = typeof payload.req === 'string' && payload.req.trim() ? payload.req.trim() : '';
      for (const [k, ts] of this.dedupe) {
        if (now - ts >= DEDUPE_WINDOW_MS) this.dedupe.delete(k);
      }
      dueSubs = subs.filter(sub => {
        const key = `${sub.deviceId ?? 'local'}:${payload.chat ?? ''}:${payload.kind}:${reqKey}`;
        const last = this.dedupe.get(key);
        return last === undefined || now - last >= DEDUPE_WINDOW_MS;
      });
      if (dueSubs.length === 0) {
        return { sent: 0, failed: 0, pruned: 0, total: subs.length, results: [] };
      }
      const marked = new Set<string>();
      for (const sub of dueSubs) {
        const owner = sub.deviceId ?? 'local';
        if (marked.has(owner)) continue;
        marked.add(owner);
        this.dedupe.set(`${owner}:${payload.chat ?? ''}:${payload.kind}:${reqKey}`, now);
      }
    }

    const { publicKey, privateKey } = this.ensureVapid();
    const ttlSeconds = payload.kind === 'test' ? 60 : 3600;
    const stale = new Set<StoredPushSubscription>();
    let sent = 0;
    let failed = 0;

    const results = await Promise.all(dueSubs.map(async (sub): Promise<PushSendEntry> => {
      const deviceId = sub.deviceId ?? 'local';
      try {
        const parsed = validatePushEndpoint(sub.endpoint);
        const encrypted = encryptPushPayload(encoded, sub.keys.p256dh, sub.keys.auth);
        const authorization = buildVapidHeader(parsed.origin, privateKey, publicKey);
        const status = await postEncryptedPush(parsed, encrypted, authorization, ttlSeconds);
        if (status >= 200 && status < 300) {
          sent += 1;
          return { deviceId, status, ok: true };
        }
        if (status === 404 || status === 410) {
          stale.add(sub);
        }
        failed += 1;
        return { deviceId, status, ok: false, error: `Push service answered HTTP ${status}.` };
      } catch (error) {
        failed += 1;
        return { deviceId, status: 0, ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }));

    let pruned = 0;
    if (stale.size > 0) {
      // Don't prune a subscription replaced while the push was in flight.
      const current = this.loadSubscriptions();
      const next = current.filter(item => !stale.has(item));
      pruned = current.length - next.length;
      if (pruned) this.saveSubscriptions(next);
    }

    return { sent, failed, pruned, total: dueSubs.length, results };
  }
}
