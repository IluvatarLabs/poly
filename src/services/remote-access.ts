// Opt-in Mobile Remote Access service: manages settings (`remote-access.json`), paired devices
// (`remote-devices.json`, hashed tokens only), single-use QR/code pairing tickets, Tailscale Serve
// integration, authenticated HTTP+SSE server lifecycle, sleep-prevention signal, and content-free
// Web Push notifications for waiting/completed turns.
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findCommand } from '../binaries.ts';
import {
  PolyError,
  type ChatSummary,
  type Engine,
  type EngineEvent,
  type PushTestResult,
  type RemoteAccessDevice,
  type RemoteAccessPairing,
  type RemoteAccessPendingApproval,
  type RemoteAccessSession,
  type RemoteAccessSettings,
  type RemoteAccessStatus,
  type RemoteAccessTailscaleStatus,
  type RemoteAccessUrls,
} from '../contract.ts';
import { readJson, writeJson } from '../log.ts';
import type { PolyHttpServer, RemoteClaimPending, RemoteClaimPollResult } from '../../server/http-server.ts';
import type { Body } from '../../server/routes.ts';
import type { SummarySnapshot } from './unread-service.ts';
import { WebPushService, type PushKind, type PushSubscriptionInput } from './web-push.ts';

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
const PENDING_APPROVAL_TTL_MS = 90_000;
const APPROVAL_RESULT_TTL_MS = 30_000;
const PAIRING_FAILURE_THRESHOLD = 5;
const PAIRING_BACKOFF_MS = [5_000, 15_000, 60_000, 300_000];
const PAIRING_STATE_TTL_MS = 15 * 60_000;
const MAX_PAIRING_CLIENT_KEYS = 256;
const GLOBAL_CODE_FAILURE_LIMIT = 25;
const GLOBAL_CODE_FAILURE_WINDOW_MS = 60_000;
const LAST_SEEN_SAVE_INTERVAL_MS = 60_000;
const TAILSCALE_REFRESH_COOLDOWN_MS = 15_000;
const QUIT_TAILSCALE_TIMEOUT_MS = 3_000;
const TAILSCALE_SIGKILL_GRACE_MS = 250;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 unambiguous chars (power of 2 -> zero modulo bias)

interface ClientClaimState {
  failures: number;
  lockedUntil: number;
  lastAttemptAt: number;
}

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
  timer: NodeJS.Timeout;
}

interface PendingPairingApproval {
  claimId: string;
  pollSecretHash: Buffer;
  verifyCode: string;
  deviceName: string;
  userAgent: string;
  ip: string;
  createdAt: string;
  expiresAtMs: number;
  expiresAt: string;
  state: 'pending' | 'approved' | 'denied' | 'expired';
  approvedRawToken: string | null;
  approvedDevice: { id: string; name: string } | null;
  pickupExpiresAtMs: number | null;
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

/** Validates an incoming HTTP `Host` header against Remote Access's strict loopback/HTTPS allowlist. */
export function isAllowedRemoteHost(
  parsed: ParsedHost,
  allowed: RemoteAllowedHosts,
  options: { isLoopback?: boolean } = {},
): boolean {
  const isLoopback = options.isLoopback !== false;
  if (!isLoopback) return false;
  const expectedPort = String(allowed.port);
  const portMatches = parsed.port === expectedPort || (allowed.port === 80 && parsed.port === '');
  if ((parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') && portMatches) {
    return true;
  }
  if (matchesConfiguredHost(parsed, allowed.tailscaleDns)) return true;
  if (matchesConfiguredHost(parsed, allowed.tunnelHost)) return true;
  return false;
}

export interface RemoteAccessHost {
  dataDir: string;
  engine: Engine;
  emit: (event: EngineEvent) => void;
  onAwake: () => void;
  onDisconnect: (deviceId?: string) => void;
  waitingCount?: () => number;
}

function hostDisplayName(): string {
  const clean = os.hostname().replace(/\.local$/i, '').trim();
  return clean || 'Mac';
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

function generateVerifyCode(): string {
  const digits = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  return `${digits.slice(0, 3)} ${digits.slice(3, 6)}`;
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
  private closingServer: Promise<void> | null = null;
  private running = false;
  private bindHost: string | null = null;
  private runningPort: number | null = null;
  private lastError: string | null = null;
  private unsavedDisable: string | null = null;
  private lastTailscaleDns: string | null = null;
  private persistedTailscaleDns: string | null = null;
  private lastTailscaleError: string | null = null;
  private lastTailscaleStatus: RemoteAccessTailscaleStatus | null = null;
  private tailscaleRefreshAt = 0;
  private tailscaleRefreshInFlight = false;
  private managedTailscalePort: number | null = null;
  private tailscalePendingPort: number | null = null;
  private pendingTeardownPort: number | null = null;
  private readonly ownedTailscalePorts = new Set<number>();
  private readonly tailscaleProcs = new Set<ChildProcess>();
  private activeTicket: ActivePairingTicket | null = null;
  private pendingApproval: PendingPairingApproval | null = null;
  private readonly claimClients = new Map<string, ClientClaimState>();
  private readonly pollClients = new Map<string, ClientClaimState>();
  private globalCodeFailures: number[] = [];
  private readonly lastSeenSavedAt = new Map<string, number>();
  private opQueue: Promise<void> = Promise.resolve();
  private tailscaleQueue: Promise<void> = Promise.resolve();
  private lifecycleGen = 0;
  private tailscaleGen = 0;
  private desiredEnabled = false;
  private desiredTailscale = false;
  private closed = false;

  constructor(host: RemoteAccessHost) {
    this.host = host;
    this.settingsFile = path.join(host.dataDir, 'remote-access.json');
    this.devicesFile = path.join(host.dataDir, 'remote-devices.json');
    this.stagedDir = path.join(host.dataDir, 'staged-remote');
    this.webPush = new WebPushService(host.dataDir);
    const loaded = this.loadSettings();
    this.settings = loaded.settings;
    this.desiredEnabled = loaded.settings.enabled;
    this.desiredTailscale = loaded.settings.enabled && loaded.settings.tailscale;
    if (this.desiredTailscale) this.ownedTailscalePorts.add(loaded.settings.port);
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
          lan: false,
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
    const normalized: RemoteAccessSettings = { ...next, lan: false };
    const lastTailscaleDns = normalized.tailscale ? dnsName : null;
    writeJson(this.settingsFile, { ...normalized, lastTailscaleDns } satisfies StoredRemoteAccessSettings);
    this.settings = normalized;
    this.persistedTailscaleDns = lastTailscaleDns;
    if (!normalized.tailscale) this.lastTailscaleDns = null;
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

  private enqueueTailscale<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tailscaleQueue.then(work, work);
    this.tailscaleQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private allowedHosts(): RemoteAllowedHosts {
    return {
      port: this.runningPort ?? this.settings.port,
      lan: false,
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
    const expectedTsGen = this.tailscaleGen;
    void this.enqueueTailscale(() => this.refreshTailscaleDns(expectedTsGen))
      .then(() => {
        if (!this.closed && this.tailscaleGen === expectedTsGen && this.lastTailscaleDns) {
          this.host.emit({ type: 'remote-access' });
        }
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

  private async startServer(expectedGen: number): Promise<void> {
    if (this.closed || this.lifecycleGen !== expectedGen) return;
    if (this.closingServer) await this.closingServer;
    if (this.closed || this.lifecycleGen !== expectedGen) return;
    await this.stopServer();
    if (this.closed || this.lifecycleGen !== expectedGen) return;

    const { createPolyHttpServer } = await import('../../server/http-server.ts');
    if (this.closed || this.lifecycleGen !== expectedGen) return;
    const host = '127.0.0.1';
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
        pollPairing: (body, meta) => this.pollPairing(body, meta),
        signOutDevice: deviceId => this.signOutDevice(deviceId),
      },
    });

    try {
      await server.listen(port, host);
    } catch (error) {
      await server.close();
      if (this.closed || this.lifecycleGen !== expectedGen) return;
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

    if (this.closed || this.lifecycleGen !== expectedGen) {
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
    if (this.closingServer) {
      await this.closingServer;
    }
    const current = this.server;
    this.server = null;
    this.running = false;
    this.bindHost = null;
    this.runningPort = null;
    if (current) {
      this.host.onDisconnect();
      const closing = current.close().finally(() => {
        if (this.closingServer === closing) this.closingServer = null;
      });
      this.closingServer = closing;
      await closing;
    }
    this.host.onAwake();
  }

  private clearPairing(): void {
    if (!this.activeTicket) return;
    clearTimeout(this.activeTicket.timer);
    this.activeTicket = null;
  }

  private clearPendingApproval(): void {
    if (!this.pendingApproval) return;
    clearTimeout(this.pendingApproval.timer);
    this.pendingApproval.approvedRawToken = null;
    this.pendingApproval.approvedDevice = null;
    this.pendingApproval = null;
  }

  private expirePendingApproval(pending: PendingPairingApproval): void {
    if (this.pendingApproval !== pending) return;
    clearTimeout(pending.timer);
    pending.state = 'expired';
    pending.approvedRawToken = null;
    pending.approvedDevice = null;
    pending.pickupExpiresAtMs = Date.now() + APPROVAL_RESULT_TTL_MS;
    pending.timer = setTimeout(() => {
      if (this.pendingApproval === pending) this.clearPendingApproval();
    }, APPROVAL_RESULT_TTL_MS);
    pending.timer.unref();
  }

  private currentPendingApproval(): RemoteAccessPendingApproval | null {
    const pending = this.pendingApproval;
    if (!pending || pending.state !== 'pending') return null;
    if (Date.now() >= pending.expiresAtMs) {
      this.expirePendingApproval(pending);
      return null;
    }
    return {
      claimId: pending.claimId,
      verifyCode: pending.verifyCode,
      deviceName: pending.deviceName,
      createdAt: pending.createdAt,
      expiresAt: pending.expiresAt,
    };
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

  private runTailscale(
    bin: string,
    args: string[],
    timeoutMs: number,
  ): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      this.tailscaleProcs.add(child);

      let settled = false;
      let stdout = '';
      let stderr = '';
      const maxBytes = 1024 * 1024;
      let killTimer: NodeJS.Timeout | null = null;

      const clearTimers = () => {
        clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
      };

      const terminateChild = () => {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill('SIGKILL'); } catch { /* ignore */ }
          }
        }, TAILSCALE_SIGKILL_GRACE_MS);
        killTimer.unref();
      };

      const finishResolve = () => {
        if (settled) return;
        settled = true;
        clearTimers();
        this.tailscaleProcs.delete(child);
        resolve({ stdout, stderr });
      };

      const finishReject = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        this.tailscaleProcs.delete(child);
        reject(error);
      };

      const timeoutTimer = setTimeout(() => {
        terminateChild();
        finishReject(new Error(`Tailscale command timed out after ${timeoutMs}ms.`));
      }, Math.max(1, timeoutMs));
      timeoutTimer.unref();

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        if (stdout.length < maxBytes) stdout += chunk.slice(0, maxBytes - stdout.length);
      });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        if (stderr.length < maxBytes) stderr += chunk.slice(0, maxBytes - stderr.length);
      });
      child.once('error', error => {
        clearTimers();
        finishReject(error);
      });
      child.once('close', (code, signal) => {
        clearTimers();
        this.tailscaleProcs.delete(child);
        if (code === 0) finishResolve();
        else {
          finishReject(Object.assign(
            new Error(stderr.trim() || stdout.trim() || `Tailscale exited with ${signal ?? code}.`),
            { stdout, stderr, code, signal },
          ));
        }
      });
    });
  }

  private terminateTailscaleProcs(): void {
    for (const child of [...this.tailscaleProcs]) {
      this.tailscaleProcs.delete(child);
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }, TAILSCALE_SIGKILL_GRACE_MS);
      timer.unref();
    }
  }

  private collectOwnedTailscalePorts(): Set<number> {
    const ports = new Set<number>(this.ownedTailscalePorts);
    if (this.managedTailscalePort !== null) ports.add(this.managedTailscalePort);
    if (this.pendingTeardownPort !== null) ports.add(this.pendingTeardownPort);
    if (this.tailscalePendingPort !== null) ports.add(this.tailscalePendingPort);
    if (this.settings.tailscale) ports.add(this.settings.port);
    return ports;
  }

  // Read only. A status refresh may race a settings change and must never change the allowed hosts.
  private async detectTailscale(
    managedPorts: number | Set<number> = this.settings.port,
    bin = findTailscaleBin(),
    timeoutMs = 3_000,
  ): Promise<RemoteAccessTailscaleStatus> {
    const result: RemoteAccessTailscaleStatus = {
      installed: Boolean(bin), running: false, dnsName: null, serving: false, serveTarget: null, error: null,
    };
    if (!bin) {
      this.lastTailscaleStatus = result;
      return result;
    }
    const targetPorts = managedPorts instanceof Set ? managedPorts : new Set([managedPorts]);
    const deadline = Date.now() + Math.max(1, timeoutMs);
    const remaining = () => Math.max(0, deadline - Date.now());
    try {
      const statusBudget = remaining();
      if (statusBudget <= 0) return result;
      const status = await this.runTailscale(bin, ['status', '--json'], statusBudget);
      const rawStatus = status.stdout.trim();
      const parsed = (rawStatus ? JSON.parse(rawStatus) : null) as { BackendState?: unknown; Self?: { DNSName?: unknown } } | null;
      result.running = parsed?.BackendState === 'Running';
      result.dnsName = normalizeTailscaleDns(parsed?.Self?.DNSName);
      if (!result.running || !result.dnsName) {
        this.lastTailscaleStatus = result;
        return result;
      }

      const serveBudget = remaining();
      if (serveBudget <= 0) return result;
      const serve = await this.runTailscale(bin, ['serve', 'status', '--json'], serveBudget);
      const rawServe = serve.stdout.trim();
      const config = (rawServe ? JSON.parse(rawServe) : null) as {
        TCP?: Record<string, { HTTPS?: boolean }>;
        Web?: Record<string, { Handlers?: Record<string, { Proxy?: unknown }> }>;
        AllowFunnel?: Record<string, boolean>;
        Foreground?: Record<string, { TCP?: Record<string, unknown> } | null>;
      } | null;
      // Tailscale may return null for an empty configuration. Never take over another app's root,
      // share its origin or change a public Funnel. Match Poly's own saved target(s) before changing it.
      const key = `${result.dnsName}:443`;
      const handlers = config?.Web?.[key]?.Handlers;
      const proxy = handlers?.['/']?.Proxy;
      const target = typeof proxy === 'string' ? normalizeProxyTarget(proxy) : null;
      const ours = target !== null && [...targetPorts].some(port => target === `http://127.0.0.1:${port}`);
      const web443 = Object.keys(config?.Web ?? {}).filter(host => host.endsWith(':443'));
      const tcp = config?.TCP?.['443'];
      const other = Object.values(config?.Foreground ?? {}).some(entry => Boolean(entry?.TCP?.['443']))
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
    this.lastTailscaleStatus = result;
    return result;
  }

  private async refreshTailscaleDns(expectedTsGen = this.tailscaleGen): Promise<void> {
    const status = await this.detectTailscale();
    if (this.closed || this.tailscaleGen !== expectedTsGen || !this.settings.tailscale || this.unsavedDisable) return;
    const dnsName = status.serving ? status.dnsName : null;
    if (status.serving) {
      this.managedTailscalePort = this.settings.port;
      this.ownedTailscalePorts.add(this.settings.port);
    }
    if (status.running && this.persistedTailscaleDns !== dnsName) this.saveSettings(this.settings, dnsName);
    this.lastTailscaleDns = dnsName;
  }

  /**
   * Removes ONLY the exact `tailscale serve` route Poly created for any port in `ports`.
   * Never runs `tailscale serve reset` and never modifies routes owned by another service.
   */
  private async removeOwnTailscaleRoute(
    ports: Set<number>,
    timeoutMs = 10_000,
    guardTsGen?: number,
  ): Promise<void> {
    if (ports.size === 0) return;
    if (guardTsGen !== undefined && this.tailscaleGen !== guardTsGen) return;
    const clearPorts = () => {
      for (const port of ports) {
        this.ownedTailscalePorts.delete(port);
        if (this.pendingTeardownPort === port) this.pendingTeardownPort = null;
        if (this.managedTailscalePort === port) this.managedTailscalePort = null;
      }
    };
    const bin = findTailscaleBin();
    if (!bin) {
      clearPorts();
      return;
    }
    const deadline = Date.now() + Math.max(1, timeoutMs);
    const detectBudget = Math.min(3_000, Math.max(1, deadline - Date.now()));
    const current = await this.detectTailscale(ports, bin, detectBudget);
    if (guardTsGen !== undefined && this.tailscaleGen !== guardTsGen) return;
    if (current.error || !current.running || !current.serving) {
      if (!current.error) clearPorts();
      return;
    }
    const offBudget = deadline - Date.now();
    if (offBudget <= 0) return;
    // Without --set-path, Tailscale removes every handler on the port.
    await this.runTailscale(bin, ['serve', '--https=443', '--set-path=/', 'off'], offBudget);
    clearPorts();
    if (this.lastTailscaleStatus && (guardTsGen === undefined || this.tailscaleGen === guardTsGen)) {
      this.lastTailscaleStatus = { ...this.lastTailscaleStatus, serving: false, serveTarget: null, error: null };
    }
  }

  private scheduleTailscaleTeardown(ports: Set<number>, expectedTsGen: number): void {
    if (ports.size === 0) return;
    for (const port of ports) {
      this.ownedTailscalePorts.add(port);
      this.pendingTeardownPort = port;
    }
    void this.enqueueTailscale(async () => {
      if (this.closed || this.tailscaleGen !== expectedTsGen) return;
      try {
        await this.removeOwnTailscaleRoute(ports, 10_000, expectedTsGen);
      } catch (error) {
        if (!this.closed && this.tailscaleGen === expectedTsGen) {
          this.lastTailscaleError = extractCommandError(error);
          this.host.emit({ type: 'remote-access' });
        }
      }
    });
  }

  private async configureTailscale(
    prevPort: number,
    wasTailscale: boolean,
    targetPort: number,
    on: boolean,
    expectedTsGen: number,
  ): Promise<string | null> {
    const owned = this.collectOwnedTailscalePorts();
    if (wasTailscale) owned.add(prevPort);
    if (!on && owned.size === 0) return null;
    return this.enqueueTailscale(async () => {
      if (this.closed || this.tailscaleGen !== expectedTsGen) return null;
      const bin = findTailscaleBin();
      if (!bin) throw new Error('Tailscale CLI was not found. Install Tailscale first.');
      // An earlier --bg route can survive a failed "off". An explicit enable can adopt any
      // Poly-owned loopback target again, never another app's port, mount, or public Funnel.
      const checkPorts = new Set<number>(owned);
      checkPorts.add(targetPort);
      const current = await this.detectTailscale(checkPorts, bin);
      if (this.closed || this.tailscaleGen !== expectedTsGen) return null;
      if (current.error) throw new Error(current.error);
      if (!current.running || !current.dnsName) throw new Error('Start Tailscale and check its DNS name.');
      if (on) {
        const expectedTarget = `http://127.0.0.1:${targetPort}`;
        if (!current.serving || current.serveTarget !== expectedTarget) {
          this.tailscalePendingPort = targetPort;
          this.ownedTailscalePorts.add(targetPort);
          try {
            await this.runTailscale(bin, ['serve', '--bg', '--https=443', expectedTarget], 10_000);
          } finally {
            if (this.tailscalePendingPort === targetPort) this.tailscalePendingPort = null;
          }
          if (this.closed || this.tailscaleGen !== expectedTsGen) {
            this.managedTailscalePort = targetPort;
            this.ownedTailscalePorts.add(targetPort);
            return null;
          }
        }
        this.managedTailscalePort = targetPort;
        this.ownedTailscalePorts.clear();
        this.ownedTailscalePorts.add(targetPort);
        this.pendingTeardownPort = null;
        this.lastTailscaleStatus = {
          ...current,
          serving: true,
          serveTarget: expectedTarget,
          error: null,
        };
        return current.dnsName;
      } else if (current.serving) {
        // Without --set-path, Tailscale removes every handler on the port.
        await this.runTailscale(bin, ['serve', '--https=443', '--set-path=/', 'off'], 10_000);
        this.managedTailscalePort = null;
        this.pendingTeardownPort = null;
        this.ownedTailscalePorts.clear();
        this.lastTailscaleStatus = { ...current, serving: false, serveTarget: null, error: null };
      } else {
        this.managedTailscalePort = null;
        this.pendingTeardownPort = null;
        this.ownedTailscalePorts.clear();
      }
      return null;
    });
  }

  private computeUrls(tailscale: RemoteAccessTailscaleStatus): RemoteAccessUrls {
    const port = this.runningPort ?? this.settings.port;
    const loopback = this.running ? `http://127.0.0.1:${port}` : null;
    const tailscaleUrl = this.running && this.settings.tailscale && tailscale.running && tailscale.serving && tailscale.dnsName
      ? `https://${tailscale.dnsName}`
      : null;
    const tunnel = this.running && this.settings.tunnelHost
      ? `https://${this.settings.tunnelHost}`
      : null;
    const recommended = tailscaleUrl ?? tunnel ?? loopback;
    return { loopback, lan: [], tailscale: tailscaleUrl, tunnel, recommended };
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
      pendingApproval: this.currentPendingApproval(),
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
    const startGen = this.lifecycleGen;
    const startTsGen = this.tailscaleGen;
    void this.enqueue(async () => {
      if (!this.settings.enabled || this.closed || this.unsavedDisable || this.lifecycleGen !== startGen) return;
      this.prepareAccess(this.settings.pushEnabled);
      await this.startServer(startGen);
      if (!this.settings.enabled || !this.running || this.closed || this.lifecycleGen !== startGen) return;
      this.host.emit({ type: 'remote-access' });
      if (this.settings.tailscale && this.tailscaleGen === startTsGen) {
        try {
          const dnsName = await this.configureTailscale(this.settings.port, true, this.settings.port, true, startTsGen);
          if (!this.closed && this.lifecycleGen === startGen && this.tailscaleGen === startTsGen && dnsName) {
            this.lastTailscaleDns = dnsName;
            if (this.persistedTailscaleDns !== dnsName) this.saveSettings(this.settings, dnsName);
            this.lastTailscaleError = null;
          }
        } catch (error) {
          if (!this.closed && this.lifecycleGen === startGen && this.tailscaleGen === startTsGen) {
            this.lastTailscaleError = extractCommandError(error);
          }
        }
        if (!this.closed && this.lifecycleGen === startGen) {
          this.host.emit({ type: 'remote-access' });
        }
      }
    }).catch(error => {
      if (!this.closed && this.lifecycleGen === startGen) {
        this.lastError = extractCommandError(error);
        console.error('Poly could not start Remote Access:', this.lastError);
        this.host.emit({ type: 'remote-access' });
      }
    });
  }

  wantsAwake(): boolean {
    return Boolean(!this.closed && this.settings.enabled && this.settings.keepAwake && this.running);
  }

  sessionInfo(deviceId?: string | null): RemoteAccessSession {
    const pushEnabled = this.pushActive;
    const vapidPublicKey = pushEnabled ? this.webPush.getPublicKey() : null;
    const hostName = hostDisplayName();
    const waitingCount = this.host.waitingCount ? this.host.waitingCount() : 0;
    if (!deviceId) {
      return {
        remote: false,
        deviceId: null,
        deviceName: null,
        hostName,
        waitingCount,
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
      hostName,
      waitingCount,
      pushEnabled,
      vapidPublicKey,
      subscribed: this.webPush.hasSubscriptionForDevice(deviceId),
    };
  }

  async status(): Promise<RemoteAccessStatus> {
    const tailscale = await this.detectTailscale();
    return this.buildStatus(tailscale);
  }

  private cachedOfflineTailscaleStatus(): RemoteAccessTailscaleStatus {
    return {
      installed: this.lastTailscaleStatus?.installed ?? Boolean(findTailscaleBin()),
      running: this.lastTailscaleStatus?.running ?? false,
      dnsName: this.lastTailscaleStatus?.dnsName ?? null,
      serving: false,
      serveTarget: null,
      error: null,
    };
  }

  /**
   * Turns Remote Access off immediately without waiting behind any queued Tailscale commands.
   * Closes the HTTP listener, destroys all active remote connections/SSE streams, clears pairing state,
   * persists `enabled: false`, and removes Poly's own Tailscale Serve route asynchronously.
   */
  private async turnOffNow(validated: Partial<RemoteAccessSettings>): Promise<RemoteAccessStatus> {
    if (this.closed) throw new PolyError('unavailable', 'Poly is shutting down.');
    const cleanupPorts = this.collectOwnedTailscalePorts();
    const hadTailscale = this.desiredTailscale || this.settings.tailscale || cleanupPorts.size > 0;
    const wasActive = this.desiredEnabled || this.settings.enabled || this.running || hadTailscale;
    this.desiredEnabled = false;
    this.desiredTailscale = false;
    const offGen = wasActive ? ++this.lifecycleGen : this.lifecycleGen;
    const offTsGen = hadTailscale ? ++this.tailscaleGen : this.tailscaleGen;
    this.managedTailscalePort = null;
    this.tailscalePendingPort = null;
    this.clearPairing();
    this.clearPendingApproval();
    this.claimClients.clear();
    this.pollClients.clear();
    this.globalCodeFailures = [];

    if (cleanupPorts.size > 0) {
      this.scheduleTailscaleTeardown(cleanupPorts, offTsGen);
    }

    await this.stopServer();
    if (this.closed) throw new PolyError('unavailable', 'Poly is shutting down.');
    // If a newer On superseded this Off while the previous listener was closing, do not overwrite
    // the new On state or emit a stale Off transition.
    if (this.lifecycleGen !== offGen) {
      return this.buildStatus(this.cachedOfflineTailscaleStatus());
    }

    const prevEnabled = this.settings.enabled;
    const next: RemoteAccessSettings = {
      ...this.settings,
      ...validated,
      enabled: false,
      lan: false,
      tailscale: false,
    };
    try {
      this.saveSettings(next, null);
    } catch (error) {
      if (!prevEnabled) throw error;
      this.unsavedDisable = `Remote Access stopped, but turning it off was not saved. It can restart with Poly. Retry turning it off before quitting. ${extractCommandError(error)}`;
      this.host.emit({ type: 'remote-access' });
      throw new PolyError('unavailable', this.unsavedDisable);
    }
    this.unsavedDisable = null;
    this.lastError = null;
    this.lastTailscaleError = null;
    this.lastTailscaleDns = null;
    this.host.onAwake();
    this.host.emit({ type: 'remote-access' });
    return this.buildStatus(this.cachedOfflineTailscaleStatus());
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
    // LAN mode is disabled; always force loopback-only binding even if an API caller passes `lan: true`.
    if (patch.lan !== undefined) {
      if (typeof patch.lan !== 'boolean') throw new PolyError('invalid', 'LAN mode must be a boolean.');
      validated.lan = false;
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

    const effectiveEnabled = validated.enabled !== undefined
      ? validated.enabled
      : (this.unsavedDisable ? false : this.desiredEnabled);
    if (!effectiveEnabled) {
      return this.turnOffNow(validated);
    }

    const effectiveTailscale = validated.tailscale !== undefined ? validated.tailscale : this.desiredTailscale;
    const turningOn = !this.desiredEnabled || !this.settings.enabled || !this.running || validated.tailscale === true;
    const changingTailscale = effectiveTailscale !== this.desiredTailscale
      || validated.tailscale === true
      || (effectiveTailscale && validated.port !== undefined && validated.port !== this.settings.port);
    this.desiredEnabled = true;
    this.desiredTailscale = effectiveTailscale;
    const opGen = turningOn ? ++this.lifecycleGen : this.lifecycleGen;
    // Only bump `tailscaleGen` when Tailscale itself is being enabled/disabled/reconfigured, so
    // Off -> immediate On (with tailscale: false) never cancels an in-flight Tailscale teardown.
    const tsGen = changingTailscale ? ++this.tailscaleGen : this.tailscaleGen;

    return this.enqueue(async () => {
      if (this.closed) throw new PolyError('unavailable', 'Poly is shutting down.');
      if (this.lifecycleGen !== opGen) return this.buildStatus(this.cachedOfflineTailscaleStatus());

      const prev = { ...this.settings };
      const next: RemoteAccessSettings = { ...this.settings, ...validated, lan: false };
      if (this.unsavedDisable && validated.enabled !== true) return this.turnOffNow(validated);
      this.prepareAccess(next.pushEnabled);

      // Enabling must commit before binding. Trust no Tailscale host while changing a Serve target.
      const changeServe = prev.tailscale !== next.tailscale
        || (next.tailscale && (prev.port !== next.port || validated.tailscale === true));
      this.saveSettings(changeServe ? { ...next, tailscale: false } : next, this.persistedTailscaleDns);
      this.unsavedDisable = null;
      if (prev.port !== next.port || prev.tunnelHost !== next.tunnelHost || prev.tailscale !== next.tailscale) {
        this.clearPairing();
        this.clearPendingApproval();
      }

      if (!this.running || prev.port !== next.port) await this.startServer(opGen);
      if (this.closed) throw new PolyError('unavailable', 'Poly is shutting down.');
      if (this.lifecycleGen !== opGen) return this.buildStatus(this.cachedOfflineTailscaleStatus());

      if (changeServe) {
        this.lastTailscaleError = null;
        let dnsName: string | null = null;
        try {
          dnsName = await this.configureTailscale(prev.port, prev.tailscale, next.port, next.tailscale && this.running, tsGen);
        } catch (error) {
          if (this.lifecycleGen === opGen && this.tailscaleGen === tsGen) {
            this.lastTailscaleError = extractCommandError(error);
          }
        }
        if (this.closed) throw new PolyError('unavailable', 'Poly is shutting down.');
        if (this.lifecycleGen !== opGen || this.tailscaleGen !== tsGen) {
          return this.buildStatus(this.cachedOfflineTailscaleStatus());
        }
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
      this.clearPendingApproval();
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
      if (this.activeTicket || this.pendingApproval) {
        this.clearPairing();
        this.clearPendingApproval();
        this.host.emit({ type: 'remote-access' });
      }
      return this.status();
    });
  }

  async approvePairing(claimId: string): Promise<RemoteAccessStatus> {
    if (typeof claimId !== 'string' || !claimId.trim()) {
      throw new PolyError('invalid', 'Missing pairing request ID.');
    }
    const id = claimId.trim();
    return this.enqueue(async () => {
      if (this.closed) throw new PolyError('unavailable', 'Poly is shutting down.');
      if (!this.settings.enabled || !this.running) {
        throw new PolyError('unavailable', 'Turn on Remote Access before approving a device.');
      }
      const pending = this.pendingApproval;
      if (!pending || !constantTimeStringEqual(id, pending.claimId)) {
        throw new PolyError('not-found', 'No matching pending pairing request.');
      }
      const now = Date.now();
      if (pending.state !== 'pending' || now >= pending.expiresAtMs) {
        if (pending.state === 'pending') {
          this.expirePendingApproval(pending);
          this.host.emit({ type: 'remote-access' });
        }
        throw new PolyError('unavailable', 'This pairing request has expired.');
      }

      const rawToken = crypto.randomBytes(32).toString('base64url');
      const tokenHash = sha256Hex(rawToken);
      const nowIso = new Date().toISOString();
      const record: StoredRemoteDevice = {
        id: crypto.randomUUID(),
        name: pending.deviceName,
        tokenHash,
        createdAt: nowIso,
        lastSeenAt: nowIso,
        userAgent: pending.userAgent,
      };
      // Persist device hash synchronously BEFORE transitioning to approved or returning success.
      this.saveDevices([...this.devices, record]);

      clearTimeout(pending.timer);
      pending.state = 'approved';
      pending.approvedRawToken = rawToken;
      pending.approvedDevice = { id: record.id, name: record.name };
      pending.pickupExpiresAtMs = Date.now() + APPROVAL_RESULT_TTL_MS;
      pending.timer = setTimeout(() => {
        if (this.pendingApproval === pending) this.clearPendingApproval();
      }, APPROVAL_RESULT_TTL_MS);
      pending.timer.unref();
      this.host.emit({ type: 'remote-access' });
      return this.status();
    });
  }

  async denyPairing(claimId: string): Promise<RemoteAccessStatus> {
    if (typeof claimId !== 'string' || !claimId.trim()) {
      throw new PolyError('invalid', 'Missing pairing request ID.');
    }
    const id = claimId.trim();
    return this.enqueue(async () => {
      if (this.closed) throw new PolyError('unavailable', 'Poly is shutting down.');
      const pending = this.pendingApproval;
      if (!pending || !constantTimeStringEqual(id, pending.claimId)) {
        throw new PolyError('not-found', 'No matching pending pairing request.');
      }
      const now = Date.now();
      if (pending.state !== 'pending' || now >= pending.expiresAtMs) {
        if (pending.state === 'pending') {
          this.expirePendingApproval(pending);
          this.host.emit({ type: 'remote-access' });
        }
        throw new PolyError('unavailable', 'This pairing request has expired.');
      }

      clearTimeout(pending.timer);
      pending.state = 'denied';
      pending.approvedRawToken = null;
      pending.approvedDevice = null;
      pending.pickupExpiresAtMs = Date.now() + APPROVAL_RESULT_TTL_MS;
      pending.timer = setTimeout(() => {
        if (this.pendingApproval === pending) this.clearPendingApproval();
      }, APPROVAL_RESULT_TTL_MS);
      pending.timer.unref();
      this.host.emit({ type: 'remote-access' });
      return this.status();
    });
  }

  private pruneClients(clients: Map<string, ClientClaimState>, now: number): void {
    for (const [entryKey, state] of clients) {
      if (now >= state.lockedUntil && now - state.lastAttemptAt > PAIRING_STATE_TTL_MS) {
        clients.delete(entryKey);
      }
    }
  }

  private pruneGlobalCodeFailures(now: number): void {
    if (!this.globalCodeFailures.length) return;
    const cutoff = now - GLOBAL_CODE_FAILURE_WINDOW_MS;
    if (this.globalCodeFailures[0] > cutoff) return;
    this.globalCodeFailures = this.globalCodeFailures.filter(ts => ts > cutoff);
  }

  private globalCodeRetryAfter(now: number): number | null {
    this.pruneGlobalCodeFailures(now);
    if (this.globalCodeFailures.length < GLOBAL_CODE_FAILURE_LIMIT) return null;
    const oldest = this.globalCodeFailures[0];
    return Math.max(1, Math.ceil((oldest + GLOBAL_CODE_FAILURE_WINDOW_MS - now) / 1000));
  }

  private recordGlobalCodeFailure(now: number): number | null {
    this.pruneGlobalCodeFailures(now);
    this.globalCodeFailures.push(now);
    if (this.globalCodeFailures.length > GLOBAL_CODE_FAILURE_LIMIT) {
      this.globalCodeFailures = this.globalCodeFailures.slice(-GLOBAL_CODE_FAILURE_LIMIT);
    }
    if (this.globalCodeFailures.length >= GLOBAL_CODE_FAILURE_LIMIT) {
      const oldest = this.globalCodeFailures[0];
      return Math.max(1, Math.ceil((oldest + GLOBAL_CODE_FAILURE_WINDOW_MS - now) / 1000));
    }
    return null;
  }

  private assertClientNotLocked(clients: Map<string, ClientClaimState>, key: string, now: number): void {
    this.pruneClients(clients, now);
    const state = clients.get(key);
    if (!state || now >= state.lockedUntil) return;
    // Touch LRU order.
    clients.delete(key);
    clients.set(key, state);
    const retryAfter = Math.max(1, Math.ceil((state.lockedUntil - now) / 1000));
    throw Object.assign(new Error(`Too many invalid pairing attempts. Try again in ${retryAfter}s.`), {
      status: 429,
      retryAfter,
    });
  }

  private recordClientFailure(clients: Map<string, ClientClaimState>, key: string, now: number): number | null {
    this.pruneClients(clients, now);
    let state = clients.get(key);
    if (state) {
      clients.delete(key);
    } else {
      if (clients.size >= MAX_PAIRING_CLIENT_KEYS) {
        // Evict only unlocked entries so rotating client keys can never flush active lockouts.
        let evictedKey: string | undefined;
        for (const [entryKey, entry] of clients) {
          if (now >= entry.lockedUntil) {
            evictedKey = entryKey;
            break;
          }
        }
        if (evictedKey !== undefined) {
          clients.delete(evictedKey);
        } else {
          // All slots hold actively locked clients: rate-limit without evicting any active lockout.
          return Math.ceil(PAIRING_BACKOFF_MS[0] / 1000);
        }
      }
      state = { failures: 0, lockedUntil: 0, lastAttemptAt: now };
    }
    state.failures += 1;
    state.lastAttemptAt = now;
    let retryAfter: number | null = null;
    if (state.failures >= PAIRING_FAILURE_THRESHOLD) {
      const step = Math.min(state.failures - PAIRING_FAILURE_THRESHOLD, PAIRING_BACKOFF_MS.length - 1);
      const backoffMs = PAIRING_BACKOFF_MS[step];
      state.lockedUntil = now + backoffMs;
      retryAfter = Math.ceil(backoffMs / 1000);
    }
    clients.set(key, state);
    return retryAfter;
  }

  claimPairing(input: Body, meta: { ip: string; userAgent: string }): RemoteClaimPending {
    const now = Date.now();
    const clientKey = (meta.ip || 'unknown').slice(0, 128);
    this.assertClientNotLocked(this.claimClients, clientKey, now);

    const rawSecret = typeof input.secret === 'string' ? input.secret.trim() : '';
    const rawCode = typeof input.code === 'string' ? input.code.trim() : '';
    // Validate input shape before inspecting activeTicket so empty probes never reveal ticket state.
    if (!rawSecret && !rawCode) {
      throw new PolyError('invalid', 'Enter the pairing code or scan the QR code.');
    }
    const isManualAttempt = !rawSecret;

    // Global cap protects short manual codes against distributed brute force while never blocking
    // a valid 256-bit QR #secret claim and never cancelling the active pairing ticket.
    if (isManualAttempt) {
      const globalRetry = this.globalCodeRetryAfter(now);
      if (globalRetry !== null) {
        throw Object.assign(new Error(`Too many invalid pairing attempts. Try again in ${globalRetry}s.`), {
          status: 429,
          retryAfter: globalRetry,
        });
      }
    }

    const ticket = this.activeTicket;
    if (!ticket || now >= ticket.expiresAtMs) {
      if (ticket) {
        this.clearPairing();
        this.host.emit({ type: 'remote-access' });
      }
      const clientRetry = this.recordClientFailure(this.claimClients, clientKey, now);
      const globalRetry = this.recordGlobalCodeFailure(now);
      const retryAfter = Math.max(clientRetry ?? 0, globalRetry ?? 0);
      if (retryAfter > 0) {
        throw Object.assign(new Error(`Too many invalid pairing attempts. Try again in ${retryAfter}s.`), {
          status: 429,
          retryAfter,
        });
      }
      throw Object.assign(new Error('No active pairing code. Generate a new one in Poly on your Mac.'), { status: 401 });
    }

    let matched = false;
    if (rawSecret) {
      matched = constantTimeStringEqual(rawSecret, ticket.secret);
    } else {
      const normalized = rawCode.replace(/[\s-]+/g, '').toUpperCase();
      matched = constantTimeStringEqual(normalized, ticket.codeNormalized);
    }

    if (!matched) {
      // Never globally cancel the active pairing code on failed guesses; apply per-client backoff
      // plus the global invalid-attempt cap instead.
      const clientRetry = this.recordClientFailure(this.claimClients, clientKey, now);
      const globalRetry = this.recordGlobalCodeFailure(now);
      const retryAfter = Math.max(clientRetry ?? 0, globalRetry ?? 0);
      if (retryAfter > 0) {
        throw Object.assign(new Error(`Too many invalid pairing attempts. Try again in ${retryAfter}s.`), {
          status: 429,
          retryAfter,
        });
      }
      throw Object.assign(new Error('Pairing code is invalid or expired.'), { status: 401 });
    }

    const customName = typeof input.name === 'string' ? input.name.trim().replace(/[\r\n\t]+/g, ' ').slice(0, 80) : '';
    const userAgent = String(meta.userAgent || '').slice(0, 300);
    const name = customName || inferDeviceName(userAgent);
    const claimId = crypto.randomUUID();
    const pollSecret = crypto.randomBytes(32).toString('base64url');
    const pollSecretHash = sha256Buf(pollSecret);
    const verifyCode = generateVerifyCode();
    const createdAt = new Date(now).toISOString();
    const expiresAtMs = now + PENDING_APPROVAL_TTL_MS;
    const expiresAt = new Date(expiresAtMs).toISOString();

    // Atomically consume the active ticket so no second device can race a photographed QR,
    // and wait for explicit 6-digit confirmation on the Mac before minting a device token.
    this.clearPairing();
    this.clearPendingApproval();
    const pending: PendingPairingApproval = {
      claimId,
      pollSecretHash,
      verifyCode,
      deviceName: name,
      userAgent,
      ip: clientKey,
      createdAt,
      expiresAtMs,
      expiresAt,
      state: 'pending',
      approvedRawToken: null,
      approvedDevice: null,
      pickupExpiresAtMs: null,
      timer: setTimeout(() => {
        if (this.pendingApproval === pending && pending.state === 'pending') {
          this.expirePendingApproval(pending);
          this.host.emit({ type: 'remote-access' });
        }
      }, PENDING_APPROVAL_TTL_MS),
    };
    pending.timer.unref();
    this.pendingApproval = pending;
    this.claimClients.delete(clientKey);
    this.host.emit({ type: 'remote-access' });

    return { claimId, pollSecret, verifyCode, deviceName: name, hostName: hostDisplayName(), expiresAt };
  }

  pollPairing(input: Body, meta: { ip: string }): RemoteClaimPollResult {
    const now = Date.now();
    const clientKey = (meta.ip || 'unknown').slice(0, 128);
    const rawClaimId = typeof input.claimId === 'string' ? input.claimId.trim() : '';
    const rawPollSecret = typeof input.pollSecret === 'string' ? input.pollSecret.trim() : '';
    const pending = this.pendingApproval;

    // Verify constant-time `(claimId, pollSecret)` BEFORE IP lockout checks so a legitimate
    // holder of the 256-bit `pollSecret` cannot be DoS'd by noise from the same IP.
    const canVerify = Boolean(rawClaimId && rawPollSecret && rawClaimId.length <= 128 && rawPollSecret.length <= 256 && pending);
    let matched = false;
    if (canVerify && pending) {
      const idMatched = constantTimeStringEqual(rawClaimId, pending.claimId);
      const secretMatched = crypto.timingSafeEqual(sha256Buf(rawPollSecret), pending.pollSecretHash);
      matched = idMatched && secretMatched;
    }

    if (!matched || !pending) {
      this.assertClientNotLocked(this.pollClients, clientKey, now);
      const retryAfter = this.recordClientFailure(this.pollClients, clientKey, now);
      if (retryAfter !== null) {
        throw Object.assign(new Error(`Too many invalid pairing attempts. Try again in ${retryAfter}s.`), {
          status: 429,
          retryAfter,
        });
      }
      // Identical message whether no approval exists or credentials mismatch (zero active-approval oracle).
      throw Object.assign(new Error('Invalid or expired pairing confirmation.'), { status: 401 });
    }

    if (pending.state === 'pending') {
      if (now >= pending.expiresAtMs) {
        this.clearPendingApproval();
        this.host.emit({ type: 'remote-access' });
        return { status: 'expired' };
      }
      return { status: 'pending', expiresAt: pending.expiresAt };
    }

    if (pending.state === 'expired') {
      this.clearPendingApproval();
      return { status: 'expired' };
    }

    if (pending.state === 'denied') {
      this.clearPendingApproval();
      return { status: 'denied' };
    }

    if (!pending.approvedRawToken || !pending.approvedDevice
      || (pending.pickupExpiresAtMs !== null && now >= pending.pickupExpiresAtMs)) {
      this.clearPendingApproval();
      return { status: 'expired' };
    }

    const rawToken = pending.approvedRawToken;
    const device = pending.approvedDevice;
    // Atomically wipe the approved token and clear pendingApproval: strictly single pickup.
    this.clearPendingApproval();
    this.claimClients.delete(clientKey);
    this.pollClients.delete(clientKey);
    return { status: 'approved', rawToken, device };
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
    // Wipe any in-memory approved pickup token immediately before disk writes so even a write
    // failure can never leave a revoked device's token redeemable.
    if (this.pendingApproval?.approvedDevice?.id === id) this.clearPendingApproval();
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
    this.clearPendingApproval();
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
    viewingDevices: (chatId: string) => { local: boolean; devices: Set<string> },
  ): void {
    if (!this.pushActive) return;
    const send = (kind: PushKind, excludeDeviceIds?: ReadonlySet<string>) => {
      const payload = {
        chat: next.id,
        kind,
        ...(kind !== 'done' && next.waitingRequestId ? { req: next.waitingRequestId } : {}),
        ...(next.agent ? { agent: next.agent } : {}),
        ...(next.projectName ? { project: next.projectName } : {}),
      };
      void this.webPush.sendNotification(payload, excludeDeviceIds?.size ? { excludeDeviceIds } : undefined).then(
        res => {
          if (!this.closed && res.pruned > 0) this.host.emit({ type: 'remote-access' });
        },
        error => {
          console.error('Poly push notification failed:', error instanceof Error ? error.message : String(error));
        },
      );
    };
    const waitingChanged = Boolean(
      next.waitingFor && (
        next.waitingFor !== (prev?.waitingFor ?? null)
        || (next.waitingRequestId && next.waitingRequestId !== (prev?.waitingRequestId ?? null))
      ),
    );
    if (waitingChanged && next.waitingFor) {
      const viewers = viewingDevices(next.id);
      if (viewers.local) return;
      send(next.waitingFor, viewers.devices);
      return;
    }
    if (prev?.status === 'running' && next.status !== 'running' && !next.waitingFor && !next.archived) {
      const viewers = viewingDevices(next.id);
      if (!viewers.local && viewers.devices.size === 0) send('done');
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.desiredEnabled = false;
    this.desiredTailscale = false;
    this.lifecycleGen += 1;
    this.tailscaleGen += 1;
    const cleanupPorts = this.collectOwnedTailscalePorts();
    this.managedTailscalePort = null;
    this.pendingTeardownPort = null;
    this.tailscalePendingPort = null;
    this.clearPairing();
    this.clearPendingApproval();
    this.claimClients.clear();
    this.pollClients.clear();
    this.globalCodeFailures = [];
    // Terminate any in-flight tailscale child process (e.g. a slow `serve --bg`) before teardown
    // so it cannot recreate a route after Quit finishes.
    this.terminateTailscaleProcs();
    await this.stopServer();
    if (cleanupPorts.size > 0) {
      await this.removeOwnTailscaleRoute(cleanupPorts, QUIT_TAILSCALE_TIMEOUT_MS).catch(error => {
        console.error('Poly could not remove Tailscale Serve route on quit:', extractCommandError(error));
      });
    }
  }
}
