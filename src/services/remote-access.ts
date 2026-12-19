// Opt-in Mobile Remote Access service: manages settings (`remote-access.json`), paired devices
// (`remote-devices.json`, hashed tokens only), single-use QR/code pairing tickets, Tailscale Serve
// integration, authenticated HTTP+SSE server lifecycle, sleep-prevention signal, and content-free
// Web Push notifications for waiting/completed turns.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { findCommand } from '../binaries.ts';
import {
  PolyError,
  type ChatSummary,
  type Engine,
  type EngineEvent,
  type PushTestResult,
  type RemoteAccessDevice,
  type RemoteAccessPairing,
  type RemoteAccessSession,
  type RemoteAccessSettings,
  type RemoteAccessStatus,
  type RemoteAccessTailscaleStatus,
  type RemoteAccessUrls,
} from '../contract.ts';
import { readJson, writeJson } from '../log.ts';
import type { PolyHttpServer } from '../../server/http-server.ts';
import type { Body } from '../../server/routes.ts';
import type { SummarySnapshot } from './unread-service.ts';
import { WebPushService, type PushKind, type PushSubscriptionInput } from './web-push.ts';

const execFileAsync = promisify(execFile);

const DEFAULT_SETTINGS: RemoteAccessSettings = {
  enabled: false,
  port: 4681,
  lan: false,
  tailscale: false,
  tunnelHost: '',
  pushEnabled: false,
  keepAwake: true,
};

const PAIRING_TTL_MS = 10 * 60_000;
const PAIRING_MAX_FAILURES = 5;
const CLAIM_RATE_LIMIT = 10;
const CLAIM_RATE_WINDOW_MS = 60_000;
const MAX_RATE_KEYS = 500;
const LAST_SEEN_SAVE_INTERVAL_MS = 60_000;
const TAILSCALE_REFRESH_COOLDOWN_MS = 15_000;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 unambiguous chars (power of 2 -> zero modulo bias)

interface StoredRemoteAccessSettings extends RemoteAccessSettings {
  lastTailscaleDns?: string | null;
}

interface StoredRemoteDevice {
  id: string;
  name: string;
  tokenHash: string;
  createdAt: string;
  lastSeenAt: string;
  userAgent: string;
}

interface ActivePairingTicket {
  secret: string;
  code: string;
  codeNormalized: string;
  baseUrl: string;
  url: string;
  expiresAtMs: number;
  expiresAt: string;
  failedAttempts: number;
  timer: NodeJS.Timeout;
}

export interface ParsedHost {
  hostname: string;
  port: string;
}

export interface RemoteAllowedHosts {
  port: number;
  lan: boolean;
  tailscaleDns: string | null;
  tunnelHost: string | null;
}

/** Strictly parses an HTTP `Host` header value into lowercase hostname and optional numeric port. */
export function parseHostHeader(raw: string): ParsedHost | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 300 || /[\s@/\\?#\x00-\x1f\x7f]/.test(trimmed)) return null;
  let hostname = '';
  let port = '';
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']');
    if (close < 0) return null;
    hostname = trimmed.slice(1, close).toLowerCase();
    const rest = trimmed.slice(close + 1);
    if (rest) {
      if (!rest.startsWith(':')) return null;
      port = rest.slice(1);
    }
  } else {
    const firstColon = trimmed.indexOf(':');
    const lastColon = trimmed.lastIndexOf(':');
    if (firstColon !== lastColon) return null;
    if (firstColon >= 0) {
      hostname = trimmed.slice(0, firstColon).toLowerCase();
      port = trimmed.slice(firstColon + 1);
    } else {
      hostname = trimmed.toLowerCase();
    }
  }
  if (!hostname) return null;
  if (port) {
    if (!/^\d{1,5}$/.test(port)) return null;
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
  }
  return { hostname, port };
}

/** Normalizes a user-configured tunnel host (strips optional scheme, trailing slashes/dots, lowercases). */
export function normalizeTunnelHost(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.replace(/^https?:\/\//i, '').replace(/\/+$/, '').replace(/\.+$/, '').toLowerCase();
}

function isLinkLocalOrCgnatIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n))) return false;
  if (parts[0] === 169 && parts[1] === 254) return true;
  if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
  return false;
}

/** Lists non-internal local IPv4 addresses; when `includeAll` is false, filters out CGNAT/Tailscale and link-local IPs. */
export function localLanIpv4s(includeAll = false): string[] {
  const ifaces = os.networkInterfaces();
  const preferred: string[] = [];
  const other: string[] = [];
  const seen = new Set<string>();
  for (const [name, entries] of Object.entries(ifaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal || seen.has(entry.address)) continue;
      if (!includeAll && isLinkLocalOrCgnatIpv4(entry.address)) continue;
      seen.add(entry.address);
      if (/^(?:en|eth|wlan|wi-fi)/i.test(name)) preferred.push(entry.address);
      else other.push(entry.address);
    }
  }
  return [...preferred, ...other];
}

function localMdnsHostname(): string {
  const raw = os.hostname().trim().toLowerCase().replace(/\.+$/, '');
  if (!raw) return '';
  return raw.endsWith('.local') ? raw : `${raw}.local`;
}

export function matchesConfiguredHost(parsed: ParsedHost, configured: string | null): boolean {
  if (!configured) return false;
  const clean = normalizeTunnelHost(configured);
  if (!clean) return false;
  const target = parseHostHeader(clean);
  if (!target) return false;
  if (parsed.hostname !== target.hostname) return false;
  const targetPort = target.port === '443' ? '' : target.port;
  const parsedPort = parsed.port === '443' ? '' : parsed.port;
  return parsedPort === targetPort;
}

/** Validates an incoming HTTP `Host` header against Remote Access's strict allowlist. */
export function isAllowedRemoteHost(
  parsed: ParsedHost,
  allowed: RemoteAllowedHosts,
  options: { isLoopback?: boolean } = {},
): boolean {
  const isLoopback = options.isLoopback !== false;
  const expectedPort = String(allowed.port);
  const portMatches = parsed.port === expectedPort || (allowed.port === 80 && parsed.port === '');
  if (isLoopback && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') && portMatches) {
    return true;
  }
  if (isLoopback && matchesConfiguredHost(parsed, allowed.tailscaleDns)) return true;
  if (isLoopback && matchesConfiguredHost(parsed, allowed.tunnelHost)) return true;
  if (allowed.lan && portMatches) {
    const mdns = localMdnsHostname();
    if (mdns && parsed.hostname === mdns) return true;
    if (localLanIpv4s(true).includes(parsed.hostname)) return true;
  }
  return false;
}

export interface RemoteAccessHost {
  dataDir: string;
  engine: Engine;
  emit: (event: EngineEvent) => void;
  onAwake: () => void;
  onDisconnect: (deviceId?: string) => void;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function sha256Buf(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

function constantTimeStringEqual(a: string, b: string): boolean {
  return crypto.timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

function generatePairingCode(): { formatted: string; normalized: string } {
  const bytes = crypto.randomBytes(8);
  let raw = '';
  for (let i = 0; i < 8; i += 1) {
    raw += CODE_ALPHABET[bytes[i] & 31];
  }
  return {
    formatted: `${raw.slice(0, 4)}-${raw.slice(4, 8)}`,
    normalized: raw,
  };
}

function normalizeTailscaleDns(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().replace(/\.+$/, '').toLowerCase();
  if (!clean || clean.length > 253) return null;
  const parsed = parseHostHeader(clean);
  if (!parsed || parsed.port) return null;
  const labels = parsed.hostname.split('.');
  const valid = labels.length >= 2
    && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  return valid ? parsed.hostname : null;
}

function validateTunnelHost(raw: unknown): string {
  if (typeof raw !== 'string') throw new PolyError('invalid', 'Tunnel host must be a string.');
  const normalized = normalizeTunnelHost(raw);
  if (!normalized) return '';
  if (normalized.length > 253) throw new PolyError('invalid', 'Tunnel host is too long.');
  const parsed = parseHostHeader(normalized);
  if (!parsed) throw new PolyError('invalid', 'Tunnel host must be a valid hostname (for example, poly.example.com).');
  const labels = parsed.hostname.split('.');
  const validHost = labels.length >= 2
    && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  if (!validHost) {
    throw new PolyError('invalid', 'Tunnel host must be a valid domain name (for example, poly.example.com).');
  }
  const port = parsed.port === '443' ? '' : parsed.port;
  return port ? `${parsed.hostname}:${port}` : parsed.hostname;
}

function inferDeviceName(userAgent: string): string {
  const ua = userAgent || '';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) return /Mobile/i.test(ua) ? 'Android phone' : 'Android tablet';
  const browser = /Edg\//i.test(ua) ? 'Edge'
    : /Firefox\//i.test(ua) ? 'Firefox'
    : /Chrome\//i.test(ua) ? 'Chrome'
    : /Safari\//i.test(ua) ? 'Safari'
    : null;
  if (/Macintosh|Mac OS X/i.test(ua)) return browser ? `${browser} on Mac` : 'Mac browser';
  if (/Windows/i.test(ua)) return browser ? `${browser} on Windows` : 'Windows browser';
  if (/Linux/i.test(ua)) return browser ? `${browser} on Linux` : 'Linux browser';
  return browser ? `${browser} device` : 'Remote device';
}

function isExecutableFile(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findTailscaleBin(): string | null {
  const candidates = [
    findCommand('tailscale'),
    '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    '/opt/homebrew/bin/tailscale',
    '/usr/local/bin/tailscale',
  ];
  for (const candidate of candidates) {
    if (candidate && isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function extractCommandError(error: unknown): string {
  if (!error || typeof error !== 'object') return String(error);
  const err = error as { stderr?: unknown; stdout?: unknown; message?: unknown };
  const stderr = typeof err.stderr === 'string' ? err.stderr.trim() : '';
  if (stderr) return stderr.split('\n').map(l => l.trim()).filter(Boolean).slice(0, 3).join(' ');
  const stdout = typeof err.stdout === 'string' ? err.stdout.trim() : '';
  if (stdout) return stdout.split('\n').map(l => l.trim()).filter(Boolean).slice(0, 3).join(' ');
  return typeof err.message === 'string' ? err.message : String(error);
}

function normalizeProxyTarget(target: string): string {
  return target.trim().replace(/\/+$/, '').toLowerCase();
}

export class RemoteAccessService {
  private readonly host: RemoteAccessHost;
  private readonly settingsFile: string;
  private readonly devicesFile: string;
  private readonly stagedDir: string;
  readonly webPush: WebPushService;

  private settings: RemoteAccessSettings;
  private storedDevices: StoredRemoteDevice[] | null = null;
  private server: PolyHttpServer | null = null;
  private running = false;
  private bindHost: string | null = null;
  private runningPort: number | null = null;
  private lastError: string | null = null;
  private unsavedDisable: string | null = null;
  private lastTailscaleDns: string | null = null;
  private persistedTailscaleDns: string | null = null;
  private lastTailscaleError: string | null = null;
  private tailscaleRefreshAt = 0;
  private tailscaleRefreshInFlight = false;
  private activeTicket: ActivePairingTicket | null = null;
  private readonly claimAttempts = new Map<string, number[]>();
  private readonly lastSeenSavedAt = new Map<string, number>();
  private opQueue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(host: RemoteAccessHost) {
    this.host = host;
    this.settingsFile = path.join(host.dataDir, 'remote-access.json');
    this.devicesFile = path.join(host.dataDir, 'remote-devices.json');
    this.stagedDir = path.join(host.dataDir, 'staged-remote');
    this.webPush = new WebPushService(host.dataDir);
    const loaded = this.loadSettings();
    this.settings = loaded.settings;
    this.persistedTailscaleDns = loaded.lastTailscaleDns;
    // Staged paths are part of active prompts and drafts and must survive listener restarts.
    try { fs.rmSync(this.stagedDir, { recursive: true, force: true }); }
    catch (error) { console.error('Poly could not clear staged remote files:', error); }
  }

  private loadSettings(): { settings: RemoteAccessSettings; lastTailscaleDns: string | null } {
    try {
      const raw = readJson(this.settingsFile);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { settings: { ...DEFAULT_SETTINGS }, lastTailscaleDns: null };
      }
      const rec = raw as Partial<StoredRemoteAccessSettings>;
      const port = typeof rec.port === 'number' && Number.isInteger(rec.port) && rec.port >= 1 && rec.port <= 65535
        ? rec.port
        : DEFAULT_SETTINGS.port;
      let tunnelHost = '';
      if (typeof rec.tunnelHost === 'string' && rec.tunnelHost.trim()) {
        try { tunnelHost = validateTunnelHost(rec.tunnelHost); } catch { tunnelHost = ''; }
      }
      const tailscale = rec.tailscale === true;
      const lastTailscaleDns = tailscale ? normalizeTailscaleDns(rec.lastTailscaleDns) : null;
      return {
        settings: {
          enabled: rec.enabled === true,
          port,
          lan: rec.lan === true,
          tailscale,
          tunnelHost,
          pushEnabled: rec.pushEnabled === true,
          keepAwake: rec.keepAwake !== false,
        },
        lastTailscaleDns,
      };
    } catch (error) {
      this.lastError = extractCommandError(error);
      console.error('Poly could not read Remote Access settings:', this.lastError);
      return { settings: { ...DEFAULT_SETTINGS }, lastTailscaleDns: null };
    }
  }

  private saveSettings(next: RemoteAccessSettings, dnsName: string | null): void {
    const lastTailscaleDns = next.tailscale ? dnsName : null;
    writeJson(this.settingsFile, { ...next, lastTailscaleDns } satisfies StoredRemoteAccessSettings);
    this.settings = next;
    this.persistedTailscaleDns = lastTailscaleDns;
    if (!next.tailscale) this.lastTailscaleDns = null;
  }

  private get devices(): StoredRemoteDevice[] {
    if (this.storedDevices) return this.storedDevices;
    const raw = readJson(this.devicesFile) ?? [];
    if (!Array.isArray(raw)) throw new Error('Invalid remote-devices.json.');
    this.storedDevices = raw.map((rec: StoredRemoteDevice) => {
      if (typeof rec?.id !== 'string' || !rec.id || typeof rec.tokenHash !== 'string'
        || !/^[a-f0-9]{64}$/i.test(rec.tokenHash) || typeof rec.name !== 'string') {
        throw new Error('Invalid paired device in remote-devices.json.');
      }
      return rec;
    });
    return this.storedDevices;
  }

  private saveDevices(next: StoredRemoteDevice[]): void {
    writeJson(this.devicesFile, next);
    this.storedDevices = next;
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.opQueue.then(work, work);
    this.opQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private allowedHosts(): RemoteAllowedHosts {
    return {
      port: this.runningPort ?? this.settings.port,
      lan: this.settings.lan,
      tailscaleDns: this.settings.tailscale ? (this.lastTailscaleDns || this.persistedTailscaleDns || null) : null,
      tunnelHost: this.settings.tunnelHost || null,
    };
  }

  private maybeRefreshTailscale(): void {
    if (this.closed || !this.settings.tailscale || this.lastTailscaleDns || this.tailscaleRefreshInFlight) return;
    const now = Date.now();
    if (now - this.tailscaleRefreshAt < TAILSCALE_REFRESH_COOLDOWN_MS) return;
    this.tailscaleRefreshAt = now;
    this.tailscaleRefreshInFlight = true;
    void this.enqueue(() => this.refreshTailscaleDns())
      .then(() => {
        if (!this.closed && this.lastTailscaleDns) this.host.emit({ type: 'remote-access' });
      })
      .catch(error => console.error('Poly could not refresh Tailscale DNS:', extractCommandError(error)))
      .finally(() => {
        this.tailscaleRefreshInFlight = false;
      });
  }

  // The listener and its required stores form one unit. Resolve them before persisting any
  // activation or changing an existing listener. Each successful read is cached for this engine.
  private prepareAccess(pushEnabled: boolean): void {
    void this.devices;
    this.webPush.count();
    if (pushEnabled) this.webPush.getPublicKey();
  }

  private get pushActive(): boolean {
    return !this.closed && this.running && this.settings.pushEnabled;
  }

  private async startServer(): Promise<void> {
    if (this.closed) return;
    await this.stopServer();

    const { createPolyHttpServer } = await import('../../server/http-server.ts');
    if (this.closed) return;
    const host = this.settings.lan ? '0.0.0.0' : '127.0.0.1';
    const port = this.settings.port;
    const server = createPolyHttpServer({
      mode: 'remote',
      port,
      stagedDir: this.stagedDir,
      engine: this.host.engine,
      remoteAuth: {
        allowedHosts: () => this.allowedHosts(),
        maybeRefreshTailscale: () => this.maybeRefreshTailscale(),
        authenticateCookie: rawToken => this.authenticateCookie(rawToken),
        claimPairing: (body, meta) => this.claimPairing(body, meta),
        signOutDevice: deviceId => this.signOutDevice(deviceId),
      },
    });

    try {
      await server.listen(port, host);
    } catch (error) {
      await server.close();
      this.server = null;
      this.running = false;
      this.bindHost = null;
      this.runningPort = null;
      const err = error as NodeJS.ErrnoException;
      this.lastError = err.code === 'EADDRINUSE'
        ? `Port ${port} is already in use. Choose another port in Settings › Remote Access.`
        : (err.message || 'Could not start the Remote Access listener.');
      this.host.onAwake();
      return;
    }

    if (this.closed) {
      await server.close();
      return;
    }

    this.server = server;
    this.running = true;
    this.bindHost = host;
    this.runningPort = port;
    this.lastError = null;
    this.host.onAwake();
  }

  private async stopServer(): Promise<void> {
    const current = this.server;
    this.server = null;
    this.running = false;
    this.bindHost = null;
    this.runningPort = null;
    if (current) {
      this.host.onDisconnect();
      await current.close();
    }
    this.host.onAwake();
  }

  private clearPairing(): void {
    if (!this.activeTicket) return;
    clearTimeout(this.activeTicket.timer);
    this.activeTicket = null;
  }

  private currentPairing(): RemoteAccessPairing | null {
    if (!this.activeTicket) return null;
    if (Date.now() >= this.activeTicket.expiresAtMs) {
      this.clearPairing();
      return null;
    }
    return {
      url: this.activeTicket.url,
      code: this.activeTicket.code,
      expiresAt: this.activeTicket.expiresAt,
      baseUrl: this.activeTicket.baseUrl,
    };
  }

  // Read only. A status refresh may race a settings change and must never change the allowed hosts.
  private async detectTailscale(
    managedPort: number = this.settings.port,
    bin = findTailscaleBin(),
  ): Promise<RemoteAccessTailscaleStatus> {
    const result: RemoteAccessTailscaleStatus = {
      installed: Boolean(bin), running: false, dnsName: null, serving: false, serveTarget: null, error: null,
    };
    if (!bin) return result;
    try {
      const status = await execFileAsync(bin, ['status', '--json'], { timeout: 3000 });
      const parsed = JSON.parse(status.stdout) as { BackendState?: unknown; Self?: { DNSName?: unknown } };
      result.running = parsed?.BackendState === 'Running';
      result.dnsName = normalizeTailscaleDns(parsed?.Self?.DNSName);
      if (!result.running || !result.dnsName) return result;

      const serve = await execFileAsync(bin, ['serve', 'status', '--json'], { timeout: 3000 });
      const config = JSON.parse(serve.stdout) as {
        TCP?: Record<string, { HTTPS?: boolean }>;
        Web?: Record<string, { Handlers?: Record<string, { Proxy?: unknown }> }>;
        AllowFunnel?: Record<string, boolean>;
        Foreground?: Record<string, { TCP?: Record<string, unknown> }>;
      } | null;
      // Tailscale may return null for an empty configuration. Never take over another app's root,
      // share its origin or change a public Funnel. Match Poly's own saved target before changing it.
      const key = `${result.dnsName}:443`;
      const handlers = config?.Web?.[key]?.Handlers;
      const proxy = handlers?.['/']?.Proxy;
      const target = typeof proxy === 'string' ? normalizeProxyTarget(proxy) : null;
      const ours = target === `http://127.0.0.1:${managedPort}`;
      const web443 = Object.keys(config?.Web ?? {}).filter(host => host.endsWith(':443'));
      const tcp = config?.TCP?.['443'];
      const other = Object.values(config?.Foreground ?? {}).some(entry => entry.TCP?.['443'])
        || Object.entries(config?.AllowFunnel ?? {}).some(([host, on]) => on && host.endsWith(':443'))
        || web443.some(host => host !== key)
        || (tcp && !tcp.HTTPS)
        || (config?.Web?.[key] && (!ours || Object.keys(handlers ?? {}).length !== 1));
      result.serveTarget = target;
      result.serving = ours && !other;
      if (other) result.error = 'Tailscale port 443 is in use by another service. Poly left it unchanged.';
    } catch (error) {
      result.error = extractCommandError(error);
    }
    return result;
  }

  private async refreshTailscaleDns(): Promise<void> {
    const status = await this.detectTailscale();
    if (this.closed || !this.settings.tailscale || this.unsavedDisable) return;
    const dnsName = status.serving ? status.dnsName : null;
    if (status.running && this.persistedTailscaleDns !== dnsName) this.saveSettings(this.settings, dnsName);
    this.lastTailscaleDns = dnsName;
  }

  private async configureTailscale(prev: RemoteAccessSettings, on: boolean): Promise<string | null> {
    if (!on && !prev.tailscale) return null;
    const bin = findTailscaleBin();
    if (!bin) throw new Error('Tailscale CLI was not found. Install Tailscale first.');
    // An earlier --bg route can survive a failed "off". An explicit enable can adopt the
    // exact loopback target again, never another port, mount, or public Funnel.
    const port = prev.tailscale ? prev.port : this.settings.port;
    const current = await this.detectTailscale(port, bin);
    if (this.closed) return null;
    if (current.error) throw new Error(current.error);
    if (!current.running || !current.dnsName) throw new Error('Start Tailscale and check its DNS name.');
    if (on) {
      if (!current.serving || port !== this.settings.port) {
        await execFileAsync(bin, ['serve', '--bg', '--https=443', `http://127.0.0.1:${this.settings.port}`], { timeout: 10_000 });
      }
      return current.dnsName;
    } else if (current.serving) {
      // Without --set-path, Tailscale removes every handler on the port.
      await execFileAsync(bin, ['serve', '--https=443', '--set-path=/', 'off'], { timeout: 10_000 });
    }
    return null;
  }

  private computeUrls(tailscale: RemoteAccessTailscaleStatus): RemoteAccessUrls {
    const port = this.runningPort ?? this.settings.port;
    const loopback = this.running ? `http://127.0.0.1:${port}` : null;
    const lan = this.running && this.settings.lan
      ? localLanIpv4s(false).map(ip => `http://${ip}:${port}`)
      : [];
    const tailscaleUrl = this.running && this.settings.tailscale && tailscale.running && tailscale.serving && tailscale.dnsName
      ? `https://${tailscale.dnsName}`
      : null;
    const tunnel = this.running && this.settings.tunnelHost
      ? `https://${this.settings.tunnelHost}`
      : null;
    const recommended = tailscaleUrl ?? tunnel ?? lan[0] ?? loopback;
    return { loopback, lan, tailscale: tailscaleUrl, tunnel, recommended };
  }

  private buildStatus(tailscale: RemoteAccessTailscaleStatus): RemoteAccessStatus {
    // Always report the live listener and expose its off switch, even when a store is unreadable.
    let devices: RemoteAccessDevice[] = [];
    let subscriptionCount = 0;
    let storeError: string | null = null;
    try {
      devices = this.devices.map(({ id, name, createdAt, lastSeenAt, userAgent }) => ({
        id, name, createdAt, lastSeenAt, userAgent, pushSubscribed: false,
      }));
      subscriptionCount = this.webPush.count();
      for (const device of devices) device.pushSubscribed = this.webPush.hasSubscriptionForDevice(device.id);
    } catch (error) {
      storeError = extractCommandError(error);
    }
    return {
      settings: { ...this.settings },
      running: this.running,
      bindHost: this.bindHost,
      port: this.runningPort,
      error: this.unsavedDisable ?? this.lastError ?? storeError,
      urls: this.computeUrls(tailscale),
      tailscale: {
        ...tailscale,
        serving: tailscale.serving && this.settings.tailscale,
        error: tailscale.error ?? this.lastTailscaleError ?? (tailscale.serving && !this.settings.tailscale
          ? 'Tailscale still points to this port. Turn on Tailscale in Poly to manage it again.' : null),
      },
      devices,
      activePairing: this.currentPairing(),
      push: {
        enabled: this.pushActive,
        publicKey: this.pushActive ? this.webPush.getPublicKey() : null,
        subscriptionCount,
      },
    };
  }

  /** Starts the listener at engine boot only when previously enabled (default is false -> zero open ports). */
  startIfEnabled(): void {
    if (!this.settings.enabled || this.closed) return;
    void this.enqueue(async () => {
      if (!this.settings.enabled || this.closed || this.unsavedDisable) return;
      this.prepareAccess(this.settings.pushEnabled);
      if (this.settings.tailscale) {
        await this.refreshTailscaleDns();
      }
      if (!this.settings.enabled || this.closed) return;
      await this.startServer();
      this.host.emit({ type: 'remote-access' });
    }).catch(error => {
      this.lastError = extractCommandError(error);
      console.error('Poly could not start Remote Access:', this.lastError);
      this.host.emit({ type: 'remote-access' });
    });
  }

  wantsAwake(): boolean {
    return Boolean(!this.closed && this.settings.enabled && this.settings.keepAwake && this.running);
  }

  sessionInfo(deviceId?: string | null): RemoteAccessSession {
    const pushEnabled = this.pushActive;
    const vapidPublicKey = pushEnabled ? this.webPush.getPublicKey() : null;
    if (!deviceId) {
      return {
        remote: false,
        deviceId: null,
        deviceName: null,
        pushEnabled,
        vapidPublicKey,
        subscribed: pushEnabled && this.webPush.hasSubscriptionForDevice('local'),
      };
    }
    const found = this.devices.find(item => item.id === deviceId) ?? null;
    return {
      remote: true,
      deviceId,
      deviceName: found?.name ?? null,
      pushEnabled,
      vapidPublicKey,
      subscribed: this.webPush.hasSubscriptionForDevice(deviceId),
    };
  }

  async status(): Promise<RemoteAccessStatus> {
    const tailscale = await this.detectTailscale();
    return this.buildStatus(tailscale);
  }

  async updateSettings(patch: Partial<RemoteAccessSettings>): Promise<RemoteAccessStatus> {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new PolyError('invalid', 'Send an object of Remote Access settings.');
    }
    const validated: Partial<RemoteAccessSettings> = {};
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== 'boolean') throw new PolyError('invalid', 'Remote Access enabled must be a boolean.');
      validated.enabled = patch.enabled;
    }
    if (patch.port !== undefined) {
      if (typeof patch.port !== 'number' || !Number.isInteger(patch.port) || patch.port < 1 || patch.port > 65535) {
        throw new PolyError('invalid', 'Port must be a whole number between 1 and 65535.');
      }
      validated.port = patch.port;
    }
    if (patch.lan !== undefined) {
      if (typeof patch.lan !== 'boolean') throw new PolyError('invalid', 'LAN mode must be a boolean.');
      validated.lan = patch.lan;
    }
    if (patch.tailscale !== undefined) {
      if (typeof patch.tailscale !== 'boolean') throw new PolyError('invalid', 'Tailscale setting must be a boolean.');
      validated.tailscale = patch.tailscale;
    }
    if (patch.tunnelHost !== undefined) {
      validated.tunnelHost = validateTunnelHost(patch.tunnelHost);
    }
    if (patch.pushEnabled !== undefined) {
      if (typeof patch.pushEnabled !== 'boolean') throw new PolyError('invalid', 'Phone Push setting must be a boolean.');
      validated.pushEnabled = patch.pushEnabled;
    }
    if (patch.keepAwake !== undefined) {
      if (typeof patch.keepAwake !== 'boolean') throw new PolyError('invalid', 'Keep awake setting must be a boolean.');
      validated.keepAwake = patch.keepAwake;
    }

    return this.enqueue(async () => {
      if (this.closed) throw new PolyError('unavailable', 'Poly is shutting down.');
      const prev = { ...this.settings };
      const next: RemoteAccessSettings = { ...this.settings, ...validated };
      // A failed off write leaves the last saved toggle on for retry. A later unrelated
      // settings edit must never silently reactivate the stopped listener.
      if (this.unsavedDisable && validated.enabled !== true) next.enabled = false;
      if (next.enabled) {
        this.prepareAccess(next.pushEnabled);
      } else {
        next.tailscale = false;
        this.clearPairing();
        await this.stopServer();
      }

      // Enabling must commit before binding. Disabling always stops first, even on a full disk.
      // Trust no Tailscale host while changing a Serve target.
      const changeServe = prev.tailscale !== next.tailscale
        || (next.tailscale && (prev.port !== next.port || validated.tailscale === true));
      try {
        this.saveSettings(changeServe ? { ...next, tailscale: false } : next, this.persistedTailscaleDns);
      } catch (error) {
        if (next.enabled || !prev.enabled) throw error;
        this.unsavedDisable = `Remote Access stopped, but turning it off was not saved. It can restart with Poly. Retry turning it off before quitting. ${extractCommandError(error)}`;
        this.host.emit({ type: 'remote-access' });
        throw new PolyError('unavailable', this.unsavedDisable);
      }
      this.unsavedDisable = null;
      if (prev.port !== next.port || prev.lan !== next.lan || prev.tunnelHost !== next.tunnelHost
        || prev.tailscale !== next.tailscale) this.clearPairing();

      if (!next.enabled) this.lastError = null;
      else if (!this.running || prev.port !== next.port || prev.lan !== next.lan) await this.startServer();
      if (this.closed) throw new PolyError('unavailable', 'Poly is shutting down.');

      if (changeServe) {
        this.lastTailscaleError = null;
        let dnsName: string | null = null;
        try {
          dnsName = await this.configureTailscale(prev, next.tailscale && this.running);
        } catch (error) {
          this.lastTailscaleError = extractCommandError(error);
        }
        if (this.closed) throw new PolyError('unavailable', 'Poly is shutting down.');
        if (dnsName) {
          this.saveSettings(next, dnsName);
          this.lastTailscaleDns = dnsName;
        }
      }
      this.host.onAwake();
      this.host.emit({ type: 'remote-access' });
      return this.status();
    });
  }

  async setTailscale(on: boolean): Promise<RemoteAccessStatus> {
    if (typeof on !== 'boolean') throw new PolyError('invalid', 'Send on: true or on: false.');
    return this.updateSettings(on ? { enabled: true, tailscale: true } : { tailscale: false });
  }

  async createPairing(baseUrl?: string): Promise<{ pairing: RemoteAccessPairing; status: RemoteAccessStatus }> {
    if (baseUrl !== undefined && baseUrl !== null && baseUrl !== '' && typeof baseUrl !== 'string') {
      throw new PolyError('invalid', 'Base URL must be a string.');
    }
    return this.enqueue(async () => {
      if (this.closed) throw new PolyError('unavailable', 'Poly is shutting down.');
      if (!this.settings.enabled || !this.running) {
        throw new PolyError('unavailable', 'Turn on Remote Access before pairing a device.');
      }
      const tailscale = await this.detectTailscale();
      if (this.closed || !this.settings.enabled || !this.running) {
        throw new PolyError('unavailable', this.closed ? 'Poly is shutting down.' : 'Turn on Remote Access before pairing a device.');
      }
      const urls = this.computeUrls(tailscale);

      let chosenBase: string;
      if (baseUrl !== undefined && baseUrl !== null && baseUrl !== '') {
        let parsed: URL;
        try {
          parsed = new URL(baseUrl.trim());
        } catch {
          throw new PolyError('invalid', 'Base URL must be a valid http or https address.');
        }
        if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password
          || (parsed.pathname !== '/' && parsed.pathname !== '') || parsed.search || parsed.hash) {
          throw new PolyError('invalid', 'Base URL must be an origin without a path or query.');
        }
        const parsedHost = parseHostHeader(parsed.host);
        if (!parsedHost || !isAllowedRemoteHost(parsedHost, this.allowedHosts())) {
          throw new PolyError('invalid', 'Base URL host is not an active Remote Access address.');
        }
        chosenBase = parsed.origin;
      } else {
        chosenBase = urls.recommended ?? `http://127.0.0.1:${this.runningPort ?? this.settings.port}`;
      }

      this.clearPairing();
      const secret = crypto.randomBytes(32).toString('base64url');
      const { formatted: code, normalized: codeNormalized } = generatePairingCode();
      const expiresAtMs = Date.now() + PAIRING_TTL_MS;
      const expiresAt = new Date(expiresAtMs).toISOString();
      // Secret travels strictly in the URL #fragment so proxies and server logs never see it.
      const url = `${chosenBase}/pair#${secret}`;

      const timer = setTimeout(() => {
        if (this.activeTicket?.secret === secret) {
          this.activeTicket = null;
          this.host.emit({ type: 'remote-access' });
        }
      }, PAIRING_TTL_MS);
      timer.unref();

      this.activeTicket = {
        secret,
        code,
        codeNormalized,
        baseUrl: chosenBase,
        url,
        expiresAtMs,
        expiresAt,
        failedAttempts: 0,
        timer,
      };
      this.host.emit({ type: 'remote-access' });

      const pairing: RemoteAccessPairing = { url, code, expiresAt, baseUrl: chosenBase };
      return { pairing, status: this.buildStatus(tailscale) };
    });
  }

  async cancelPairing(): Promise<RemoteAccessStatus> {
    return this.enqueue(async () => {
      if (this.closed) throw new PolyError('unavailable', 'Poly is shutting down.');
      if (this.activeTicket) {
        this.clearPairing();
        this.host.emit({ type: 'remote-access' });
      }
      return this.status();
    });
  }

  private checkClaimRateLimit(ip: string): void {
    const now = Date.now();
    const key = ip || 'unknown';
    for (const [entryKey, times] of this.claimAttempts) {
      const fresh = times.filter(ts => now - ts < CLAIM_RATE_WINDOW_MS);
      if (fresh.length === 0) this.claimAttempts.delete(entryKey);
      else this.claimAttempts.set(entryKey, fresh);
    }
    const recent = this.claimAttempts.get(key) ?? [];
    if (recent.length >= CLAIM_RATE_LIMIT) {
      throw Object.assign(new Error('Too many pairing attempts. Wait a minute and try again.'), { status: 429 });
    }
    if (!this.claimAttempts.has(key) && this.claimAttempts.size >= MAX_RATE_KEYS) {
      const firstKey = this.claimAttempts.keys().next().value;
      if (firstKey !== undefined) this.claimAttempts.delete(firstKey);
    }
    recent.push(now);
    this.claimAttempts.set(key, recent);
  }

  claimPairing(input: Body, meta: { ip: string; userAgent: string }): { rawToken: string; device: { id: string; name: string } } {
    this.checkClaimRateLimit(meta.ip);

    const ticket = this.activeTicket;
    if (!ticket || Date.now() >= ticket.expiresAtMs) {
      if (ticket) {
        this.clearPairing();
        this.host.emit({ type: 'remote-access' });
      }
      throw Object.assign(new Error('No active pairing code. Generate a new one in Poly on your Mac.'), { status: 401 });
    }

    const rawSecret = typeof input.secret === 'string' ? input.secret.trim() : '';
    const rawCode = typeof input.code === 'string' ? input.code.trim() : '';
    if (!rawSecret && !rawCode) {
      throw new PolyError('invalid', 'Enter the pairing code or scan the QR code.');
    }

    let matched = false;
    if (rawSecret) {
      matched = constantTimeStringEqual(rawSecret, ticket.secret);
    } else {
      const normalized = rawCode.replace(/[\s-]+/g, '').toUpperCase();
      matched = constantTimeStringEqual(normalized, ticket.codeNormalized);
    }

    if (!matched) {
      ticket.failedAttempts += 1;
      if (ticket.failedAttempts >= PAIRING_MAX_FAILURES) {
        this.clearPairing();
        this.host.emit({ type: 'remote-access' });
        throw Object.assign(new Error('Too many invalid pairing attempts. Generate a new pairing code on your Mac.'), { status: 401 });
      }
      throw Object.assign(new Error('Pairing code is invalid or expired.'), { status: 401 });
    }

    const customName = typeof input.name === 'string' ? input.name.trim().replace(/[\r\n\t]+/g, ' ').slice(0, 80) : '';
    const userAgent = String(meta.userAgent || '').slice(0, 300);
    const name = customName || inferDeviceName(userAgent);
    const rawToken = crypto.randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(rawToken);
    const nowIso = new Date().toISOString();

    const record: StoredRemoteDevice = {
      id: crypto.randomUUID(),
      name,
      tokenHash,
      createdAt: nowIso,
      lastSeenAt: nowIso,
      userAgent,
    };
    // Both steps are synchronous. A failed save leaves the ticket available for retry.
    this.saveDevices([...this.devices, record]);
    this.clearPairing();
    this.host.emit({ type: 'remote-access' });

    return { rawToken, device: { id: record.id, name: record.name } };
  }

  authenticateCookie(rawToken: string): { id: string; name: string } | null {
    if (typeof rawToken !== 'string' || rawToken.length < 16 || rawToken.length > 256) return null;
    const candidate = sha256Buf(rawToken);
    let matched: StoredRemoteDevice | null = null;
    for (const device of this.devices) {
      const stored = Buffer.from(device.tokenHash, 'hex');
      if (stored.length === candidate.length && crypto.timingSafeEqual(stored, candidate)) {
        matched = device;
      }
    }
    if (!matched) return null;
    const now = Date.now();
    matched.lastSeenAt = new Date(now).toISOString();
    const lastSaved = this.lastSeenSavedAt.get(matched.id) ?? 0;
    if (now - lastSaved >= LAST_SEEN_SAVE_INTERVAL_MS) {
      this.lastSeenSavedAt.set(matched.id, now);
      try { this.saveDevices(this.devices); }
      catch (error) { console.error('Poly could not save the device activity time:', error); }
    }
    return { id: matched.id, name: matched.name };
  }

  signOutDevice(id: string): void {
    const next = this.devices.filter(item => item.id !== id);
    // Persist subscription removal first so a revoked device can never retain a push destination.
    // If the second save fails the device remains visible and revocation can be retried.
    this.webPush.unsubscribe(null, id);
    if (next.length !== this.devices.length) this.saveDevices(next);
    this.lastSeenSavedAt.delete(id);
    this.server?.disconnectDevice(id);
    this.host.onDisconnect(id);
    this.host.emit({ type: 'remote-access' });
  }

  async revokeDevice(id: string): Promise<RemoteAccessStatus> {
    if (typeof id !== 'string' || !id.trim()) throw new PolyError('invalid', 'Name the device to revoke.');
    this.signOutDevice(id.trim());
    return this.status();
  }

  async revokeAllDevices(): Promise<RemoteAccessStatus> {
    this.webPush.clearAll();
    if (this.devices.length) this.saveDevices([]);
    this.lastSeenSavedAt.clear();
    this.clearPairing();
    this.server?.disconnectAll();
    this.host.onDisconnect();
    this.host.emit({ type: 'remote-access' });
    return this.status();
  }

  pushVapidKey(): { enabled: boolean; publicKey: string | null } {
    if (!this.pushActive) return { enabled: false, publicKey: null };
    return { enabled: true, publicKey: this.webPush.getPublicKey() };
  }

  pushSubscribe(input: PushSubscriptionInput, deviceId: string | null): { ok: true; subscribed: boolean } {
    if (!this.pushActive) {
      throw new PolyError('unavailable', 'Enable Remote Access and Phone Push on your Mac first.');
    }
    const owner = deviceId || 'local';
    this.webPush.subscribe(input, owner);
    this.host.emit({ type: 'remote-access' });
    return { ok: true, subscribed: this.webPush.hasSubscriptionForDevice(owner) };
  }

  pushUnsubscribe(endpoint?: string | null, deviceId?: string | null): { ok: true; subscribed: boolean } {
    const owner = deviceId || 'local';
    const removed = this.webPush.unsubscribe(endpoint, owner);
    if (removed) this.host.emit({ type: 'remote-access' });
    return { ok: true, subscribed: this.webPush.hasSubscriptionForDevice(owner) };
  }

  async pushTest(): Promise<PushTestResult> {
    if (!this.pushActive) {
      throw new PolyError('unavailable', 'Enable Remote Access and Phone Push on your Mac first.');
    }
    const res = await this.webPush.sendNotification({ chat: null, kind: 'test' });
    if (res.pruned > 0) this.host.emit({ type: 'remote-access' });
    return { sent: res.sent, failed: res.failed, results: res.results };
  }

  notifySummary(
    prev: SummarySnapshot | undefined,
    next: ChatSummary,
    isChatLookedAt: (chatId: string) => boolean,
  ): void {
    if (!this.pushActive) return;
    const send = (kind: PushKind) => {
      void this.webPush.sendNotification({ chat: next.id, kind }).then(
        res => {
          if (!this.closed && res.pruned > 0) this.host.emit({ type: 'remote-access' });
        },
        error => {
          console.error('Poly push notification failed:', error instanceof Error ? error.message : String(error));
        },
      );
    };
    if (next.waitingFor && next.waitingFor !== (prev?.waitingFor ?? null)) {
      send(next.waitingFor);
      return;
    }
    if (prev?.status === 'running' && next.status !== 'running' && !next.waitingFor && !next.archived && !isChatLookedAt(next.id)) {
      send('done');
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.clearPairing();
    await this.stopServer();
    await this.opQueue;
  }
}
