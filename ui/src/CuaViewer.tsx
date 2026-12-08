import { useCallback, useEffect, useRef, useState } from 'preact/hooks';

export interface CuaPermissions {
  accessibility: boolean | null;
  screenRecording: boolean | null;
}

export interface CuaStatus {
  active: boolean;
  mode: 'browser' | 'desktop' | null;
  paused: boolean;
  pauseReason: string | null;
  target: string | null;
  lastAction: string | null;
  permissions: CuaPermissions;
  startedAt?: string | null;
  updatedAt: string | null;
  available?: boolean;
  takeover?: boolean;
  takenOver?: boolean;
  killed?: boolean;
}

export interface CuaFrame {
  image: string | null;
  mime: 'image/jpeg' | 'image/png';
  width: number;
  height: number;
  target: string | null;
  action: string | null;
  at: string | null;
}

export type CuaControlAction =
  | { action: 'pause'; reason?: string }
  | { action: 'resume' }
  | { action: 'takeover'; reason?: string }
  | { action: 'kill'; reason?: string }
  | { action: 'open-permissions'; kind: 'accessibility' | 'screenRecording' };

export interface PolyUiApi {
  get: <T = unknown>(path: string) => Promise<T>;
  post: <T = unknown>(path: string, body?: unknown) => Promise<T>;
  on?: (event: string, listener: (payload: unknown) => void) => () => void;
  toast?: (message: string, options?: { error?: boolean }) => void;
}

export interface CuaViewerProps {
  api: PolyUiApi;
  host: HTMLElement;
}

const DEFAULT_STATUS: CuaStatus = {
  active: false,
  mode: null,
  paused: false,
  pauseReason: null,
  target: null,
  lastAction: null,
  permissions: { accessibility: null, screenRecording: null },
  startedAt: null,
  updatedAt: null,
};

const SENSITIVE_RE = /\b(auth|sign[\s-]?in|log[\s-]?in|mfa|2fa|otp|captcha|payment|checkout|password|kill|esc)\b/i;

function isTakeover(status: CuaStatus): boolean {
  if (status.takenOver === true || status.takeover === true) return true;
  if (!status.paused || !status.pauseReason) return false;
  return /\b(take\s*over|takeover|human|manual)\b/i.test(status.pauseReason);
}

function mergeStatus(prev: CuaStatus, next: Partial<CuaStatus>): CuaStatus {
  const nextPerms = next.permissions;
  const permissions: CuaPermissions = nextPerms
    ? {
        accessibility: typeof nextPerms.accessibility === 'boolean' ? nextPerms.accessibility : null,
        screenRecording: typeof nextPerms.screenRecording === 'boolean' ? nextPerms.screenRecording : null,
      }
    : prev.permissions;
  return {
    ...DEFAULT_STATUS,
    ...prev,
    ...next,
    permissions,
  };
}

function frameSrc(frame: CuaFrame | null): string | null {
  if (!frame?.image) return null;
  if (frame.image.startsWith('data:')) return frame.image;
  const mime = frame.mime === 'image/png' ? 'image/png' : 'image/jpeg';
  return `data:${mime};base64,${frame.image}`;
}

function formatClock(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function Icon({ path, size = 15 }: { path: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d={path} />
    </svg>
  );
}

const ICONS = {
  monitor: 'M4 5h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM8 21h8M12 18v3',
  globe: 'M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17zM3.5 12h17M12 3.5c2.5 2.6 3.5 5.5 3.5 8.5s-1 5.9-3.5 8.5c-2.5-2.6-3.5-5.5-3.5-8.5s1-5.9 3.5-8.5z',
  pause: 'M8 5v14M16 5v14',
  play: 'M7 5l12 7-12 7z',
  hand: 'M18 11V6a2 2 0 0 0-4 0v4M14 10V4a2 2 0 0 0-4 0v6M10 10V5a2 2 0 0 0-4 0v9c0 4 3 7 7 7h1a6 6 0 0 0 6-6v-3a2 2 0 0 0-2-2z',
  stop: 'M7 7h10v10H7z',
  alert: 'M10.3 3.9 2 18a2 2 0 0 0 1.7 3h16.6a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01',
  shield: 'M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z',
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7',
  external: 'M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4',
};

export function CuaViewer({ api, host }: CuaViewerProps) {
  const [status, setStatus] = useState<CuaStatus>(DEFAULT_STATUS);
  const [frame, setFrame] = useState<CuaFrame | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  const mountedRef = useRef(true);
  const fetchingFrameRef = useRef(false);

  const isVisible = useCallback(() => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
    return host.isConnected && host.offsetParent !== null;
  }, [host]);

  const readStatus = useCallback(async () => {
    try {
      const next = await api.get<CuaStatus>('/api/cua/status');
      if (!mountedRef.current || !next) return null;
      setStatus(prev => mergeStatus(prev, next));
      setError(null);
      setLoaded(true);
      return next;
    } catch (err) {
      if (!mountedRef.current) return null;
      setError(err instanceof Error ? err.message : String(err));
      setLoaded(true);
      return null;
    }
  }, [api]);

  const readFrame = useCallback(async () => {
    if (fetchingFrameRef.current) return;
    fetchingFrameRef.current = true;
    try {
      const next = await api.get<CuaFrame>('/api/cua/frame');
      if (!mountedRef.current || !next) return;
      if (next.image) setFrame(next);
    } catch {
      // Frame fetches fail softly when no frame has been captured yet.
    } finally {
      fetchingFrameRef.current = false;
    }
  }, [api]);

  const sendControl = useCallback(
    async (payload: CuaControlAction) => {
      setBusy(payload.action);
      setError(null);
      try {
        const updated = await api.post<CuaStatus>('/api/cua/control', payload);
        if (!mountedRef.current) return;
        if (updated && typeof updated.active === 'boolean') {
          setStatus(prev => mergeStatus(prev, updated));
        } else {
          await readStatus();
        }
        if (payload.action === 'resume') void readFrame();
      } catch (err) {
        if (!mountedRef.current) return;
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        api.toast?.(message, { error: true });
      } finally {
        if (mountedRef.current) setBusy(null);
      }
    },
    [api, readFrame, readStatus],
  );

  // Initial load + SSE subscription + visibility wakeup
  useEffect(() => {
    mountedRef.current = true;
    void readStatus().then(next => {
      if (next?.active) void readFrame();
    });

    const offCua = api.on?.('cua', payload => {
      if (!mountedRef.current || !payload || typeof payload !== 'object') return;
      const data = payload as Partial<CuaStatus> & { status?: Partial<CuaStatus>; frame?: CuaFrame };
      const nextStatus = data.status || (typeof data.active === 'boolean' ? data : null);
      if (nextStatus) {
        setStatus(prev => mergeStatus(prev, nextStatus));
        setLoaded(true);
      }
      if (data.frame?.image) {
        setFrame(data.frame);
      } else if (nextStatus?.active && isVisible()) {
        void readFrame();
      }
    });

    const onVisibility = () => {
      if (!isVisible()) return;
      void readStatus().then(next => {
        if (next?.active) void readFrame();
      });
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onVisibility);

    return () => {
      mountedRef.current = false;
      offCua?.();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onVisibility);
    };
  }, [api, isVisible, readFrame, readStatus]);

  // Refresh status & preview frames ONLY while active and tab visible (zero background CPU when idle!)
  useEffect(() => {
    if (!status.active) return;
    const id = window.setInterval(() => {
      if (!isVisible()) return;
      void readStatus();
      if (!status.paused) void readFrame();
    }, 750);
    return () => window.clearInterval(id);
  }, [isVisible, readFrame, readStatus, status.active, status.paused]);

  // Esc kill switch while CUA session is active and viewer tab is visible
  useEffect(() => {
    if (!status.active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (!isVisible()) return;
      if (document.querySelector('dialog[open], [popover]:popover-open')) return;
      event.preventDefault();
      event.stopPropagation();
      void sendControl({ action: 'kill', reason: 'Stopped via Esc kill switch' });
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isVisible, sendControl, status.active]);

  const takeover = isTakeover(status);
  const stoppedLocked = !status.active && (status.killed === true || status.paused);
  const stateKey: 'active' | 'paused' | 'takeover' | 'stopped' | 'idle' = !status.active
    ? stoppedLocked
      ? 'stopped'
      : 'idle'
    : takeover
      ? 'takeover'
      : status.paused
        ? 'paused'
        : 'active';

  const stateLabel =
    stateKey === 'active'
      ? 'Active'
      : stateKey === 'takeover'
        ? 'Human takeover'
        : stateKey === 'paused'
          ? 'Paused'
          : stateKey === 'stopped'
            ? 'Stopped'
            : 'Idle';

  const target = status.target || frame?.target || null;
  const actionText = status.lastAction || frame?.action || null;
  const src = frameSrc(frame);
  const missingAccessibility = loaded && status.permissions.accessibility === false;
  const missingScreenRecording = loaded && status.permissions.screenRecording === false;
  const needsPermissions = missingAccessibility || missingScreenRecording;
  const hostOffline =
    loaded &&
    (status.available === false ||
      (status.permissions.accessibility === null && status.permissions.screenRecording === null));
  const showBanner = Boolean(
    status.pauseReason && (status.paused || status.killed || SENSITIVE_RE.test(status.pauseReason)),
  );
  const bannerIsDanger = Boolean(status.pauseReason && /\b(kill|denied|blocked|stop)\b/i.test(status.pauseReason));

  return (
    <section class="poly-cua" aria-label="Live CUA Viewer">
      <header class="poly-cua-header">
        <div class="poly-cua-meta">
          <span class="poly-cua-state" data-state={stateKey} role="status" aria-live="polite">
            <span class="poly-cua-dot" aria-hidden="true" />
            <span>{stateLabel}</span>
          </span>

          {target && (
            <span class="poly-cua-target" title={target}>
              <Icon path={status.mode === 'browser' ? ICONS.globe : ICONS.monitor} size={14} />
              <span class="poly-cua-target-text">{target}</span>
            </span>
          )}

          {actionText && (
            <span class="poly-cua-action-label" title={actionText}>
              {actionText}
            </span>
          )}
        </div>

        {/* Show pause/stop/resume controls only while a session is active or awaiting resume. */}
        {(status.active || stoppedLocked) && <div class="poly-cua-controls">
          {stoppedLocked ? (
            <button
              type="button"
              class="btn btn-primary"
              disabled={busy !== null}
              onClick={() => void sendControl({ action: 'resume' })}
              title="Re-enable CUA actions for the next agent step"
            >
              <Icon path={ICONS.play} size={14} />
              <span>Resume Agent</span>
            </button>
          ) : (
            <>
              {!takeover && (
                <button
                  type="button"
                  class={status.active && status.paused ? 'btn btn-primary' : 'btn'}
                  disabled={!status.active || busy !== null}
                  onClick={() => void sendControl({ action: status.paused ? 'resume' : 'pause' })}
                  title={status.paused ? 'Resume agent actions' : 'Pause agent actions'}
                >
                  <Icon path={status.paused ? ICONS.play : ICONS.pause} size={14} />
                  <span>{status.paused ? 'Resume' : 'Pause'}</span>
                </button>
              )}

              {takeover ? (
                <button
                  type="button"
                  class="btn btn-primary"
                  disabled={!status.active || busy !== null}
                  onClick={() => void sendControl({ action: 'resume' })}
                  title="Hand control back to the agent"
                >
                  <Icon path={ICONS.play} size={14} />
                  <span>Resume Agent</span>
                </button>
              ) : (
                <button
                  type="button"
                  class="btn btn-primary"
                  disabled={!status.active || busy !== null}
                  onClick={() => void sendControl({ action: 'takeover', reason: 'Human takeover active' })}
                  title="Pause agent and take manual control for login, MFA, or CAPTCHA"
                >
                  <Icon path={ICONS.hand} size={14} />
                  <span>Take Over</span>
                </button>
              )}

              <button
                type="button"
                class="btn btn-danger"
                disabled={!status.active || busy !== null}
                onClick={() => void sendControl({ action: 'kill', reason: 'Stopped by user' })}
                title="Immediately stop CUA session (Esc)"
              >
                <Icon path={ICONS.stop} size={14} />
                <span>Stop</span>
                <kbd class="poly-cua-kbd">Esc</kbd>
              </button>
            </>
          )}
        </div>}
      </header>

      {showBanner && status.pauseReason && (
        <div
          class="poly-cua-banner"
          data-tone={bannerIsDanger ? 'danger' : 'warn'}
          role="alert"
        >
          <div class="poly-cua-banner-text">
            <Icon path={ICONS.alert} size={16} />
            <span>{status.pauseReason}</span>
          </div>
        </div>
      )}

      {error && (
        <div class="poly-cua-banner" data-tone="danger" role="alert">
          <div class="poly-cua-banner-text">
            <Icon path={ICONS.alert} size={16} />
            <span>{error}</span>
          </div>
          <button
            type="button"
            class="btn"
            onClick={() => void readStatus()}
          >
            <Icon path={ICONS.refresh} size={14} />
            <span>Retry</span>
          </button>
        </div>
      )}

      <div class="poly-cua-stage">
        {src ? (
          <div class="poly-cua-frame-wrap">
            <img
              class="poly-cua-frame"
              src={src}
              alt={target ? `Live preview of ${target}` : 'Live computer use preview'}
              width={frame?.width || undefined}
              height={frame?.height || undefined}
            />
          </div>
        ) : needsPermissions ? (
          <div class="poly-cua-empty">
            <span class="poly-cua-empty-icon">
              <Icon path={ICONS.shield} size={22} />
            </span>
            <h2 class="poly-cua-empty-title">macOS permissions required</h2>
            <p class="poly-cua-empty-desc">Allow PolyCUA in Privacy &amp; Security, once.</p>
            <div class="poly-cua-perms">
              <div class="poly-cua-perm-card">
                <div class="poly-cua-perm-info">
                  <span class="poly-cua-perm-name">Accessibility</span>
                  <span
                    class="poly-cua-perm-status"
                    data-granted={String(status.permissions.accessibility)}
                  >
                    {status.permissions.accessibility ? 'Granted' : 'Permission required'}
                  </span>
                </div>
                {!status.permissions.accessibility && (
                  <button
                    type="button"
                    class="btn btn-primary"
                    disabled={busy !== null}
                    onClick={() =>
                      void sendControl({ action: 'open-permissions', kind: 'accessibility' })
                    }
                  >
                    <Icon path={ICONS.external} size={14} />
                    <span>Open Accessibility Settings</span>
                  </button>
                )}
              </div>

              <div class="poly-cua-perm-card">
                <div class="poly-cua-perm-info">
                  <span class="poly-cua-perm-name">Screen Recording</span>
                  <span
                    class="poly-cua-perm-status"
                    data-granted={String(status.permissions.screenRecording)}
                  >
                    {status.permissions.screenRecording ? 'Granted' : 'Permission required'}
                  </span>
                </div>
                {!status.permissions.screenRecording && (
                  <button
                    type="button"
                    class="btn btn-primary"
                    disabled={busy !== null}
                    onClick={() =>
                      void sendControl({ action: 'open-permissions', kind: 'screenRecording' })
                    }
                  >
                    <Icon path={ICONS.external} size={14} />
                    <span>Open Screen Recording Settings</span>
                  </button>
                )}
              </div>
            </div>
            <button
              type="button"
              class="btn"
              onClick={() => void readStatus()}
            >
              <Icon path={ICONS.refresh} size={14} />
              <span>Check permissions again</span>
            </button>
          </div>
        ) : (
          <div class="poly-cua-empty">
            <span class="poly-cua-empty-icon">
              <Icon path={status.mode === 'browser' ? ICONS.globe : ICONS.monitor} size={22} />
            </span>
            <h2 class="poly-cua-empty-title">
              {status.active ? 'Waiting for live preview…' : 'No active CUA session'}
            </h2>
            {!status.active && hostOffline && (
              <p class="poly-cua-empty-desc">Turn on computer use in Settings › General.</p>
            )}
            <button
              type="button"
              class="btn"
              onClick={() => {
                void readStatus();
                void readFrame();
              }}
            >
              <Icon path={ICONS.refresh} size={14} />
              <span>Refresh</span>
            </button>
          </div>
        )}
      </div>

      {/* What the session runs and its last frame; the state ("Idle", "Active") is said once, in the header's pill. */}
      {(status.mode || frame?.at || status.updatedAt) && (
        <footer class="poly-cua-footer">
          <span>
            {[status.mode ? `${status.mode === 'browser' ? 'Browser' : 'macOS Desktop'} CUA` : '', frame?.width && frame?.height ? `${frame.width} × ${frame.height}` : '']
              .filter(Boolean).join(' · ')}
          </span>
          <span>
            {frame?.at
              ? `Frame ${formatClock(frame.at)}`
              : status.updatedAt
                ? `Updated ${formatClock(status.updatedAt)}`
                : null}
          </span>
        </footer>
      )}
    </section>
  );
}
