// Settings › Remote Access: Mac host controls (server toggle, Tailscale/custom tunnel, QR + code pairing,
// Web Push, paired device management) and the paired phone / remote browser view (push subscription & sign-out).
import { poly, readRemoteSession } from '../core.js';
import { button } from '../settings.js';
import { qrSvg } from './qr.js';

const { el, icon } = poly.ui;
const enc = encodeURIComponent;

function isIosBrowser() {
  const ua = navigator.userAgent || '';
  const touch = typeof navigator.maxTouchPoints === 'number' ? navigator.maxTouchPoints : 0;
  return /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && touch > 1);
}

function isStandaloneMode() {
  return Boolean(window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true);
}

function urlBase64ToUint8Array(base64String) {
  const normalized = String(base64String || '').trim();
  const padding = '='.repeat((4 - (normalized.length % 4)) % 4);
  const base64 = (normalized + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

function formatRelative(iso) {
  if (!iso) return 'Just now';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return 'Just now';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return 'Just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return poly.ui.time(iso) || `${Math.floor(hours / 24)}d ago`;
}

function formatCountdown(expiresAt) {
  const ms = Date.parse(expiresAt || '');
  if (!Number.isFinite(ms)) return '';
  const leftSec = Math.max(0, Math.ceil((ms - Date.now()) / 1000));
  if (leftSec <= 0) return 'Expired';
  const mins = Math.floor(leftSec / 60);
  const secs = leftSec % 60;
  return `Expires in ${mins}:${String(secs).padStart(2, '0')}`;
}

function hostFromUrl(raw) {
  try {
    return new URL(raw).host;
  } catch {
    return raw;
  }
}

export function createRemoteAccess({ draw, tell, rowOf, toggle, select, addDisposer, isVisible = () => false }) {
  let session = null;
  let status = null;
  let loadError = null;
  let ticket = 0;
  let selectedBaseUrl = '';
  let localSubscribed = null;
  let draftPort = null;
  let draftTunnelHost = null;
  let pendingRedraw = false;
  let savingPort = false;
  let savingTunnel = false;
  let confirmingClaimId = null;

  function hasFocusedTextInput() {
    const active = document.activeElement;
    if (!active || active.tagName !== 'INPUT') return false;
    const type = String(active.type || 'text').toLowerCase();
    if (type === 'checkbox' || type === 'radio' || type === 'button' || type === 'submit') return false;
    return Boolean(active.closest?.('.settings-group[data-page="remote-access"]'));
  }

  function redraw({ force = false } = {}) {
    if (!force && hasFocusedTextInput()) {
      pendingRedraw = true;
      return;
    }
    pendingRedraw = false;
    draw();
  }

  function flushPendingRedraw() {
    queueMicrotask(() => {
      if (pendingRedraw && !savingPort && !savingTunnel && !hasFocusedTextInput()) redraw();
    });
  }

  function onLeave(closing = false) {
    if (closing) {
      ++ticket;
      session = null;
      status = null;
      loadError = null;
      localSubscribed = null;
      confirmingClaimId = null;
    }
    draftPort = null;
    draftTunnelHost = null;
    pendingRedraw = false;
  }

  async function copy(text, confirmation) {
    try {
      await navigator.clipboard.writeText(text);
      tell(confirmation);
    } catch (error) {
      tell(error?.message || 'Could not copy to clipboard.');
    }
  }

  async function inspectLocalPush() {
    if (poly.app.ios) {
      localSubscribed = null;
      return;
    }
    if (!window.isSecureContext || !('serviceWorker' in navigator) || !('PushManager' in window)) {
      localSubscribed = false;
      return;
    }
    try {
      const reg = await navigator.serviceWorker.getRegistration('/');
      const sub = reg ? await reg.pushManager.getSubscription() : null;
      localSubscribed = Boolean(sub);
    } catch {
      localSubscribed = null;
    }
  }

  function endpointChoices(currentStatus) {
    const urls = currentStatus?.urls || {};
    const list = [];
    const seen = new Set();
    const pushChoice = (url, label) => {
      if (!url || seen.has(url)) return;
      seen.add(url);
      list.push([url, label]);
    };
    if (urls.tailscale) pushChoice(urls.tailscale, `Tailscale HTTPS (${hostFromUrl(urls.tailscale)})`);
    if (urls.tunnel) pushChoice(urls.tunnel, `Custom tunnel (${hostFromUrl(urls.tunnel)})`);
    if (!list.length && urls.recommended) pushChoice(urls.recommended, hostFromUrl(urls.recommended));
    if (!list.length && urls.loopback) pushChoice(urls.loopback, `This Mac only (${hostFromUrl(urls.loopback)})`);
    return list;
  }

  function syncSelectedBaseUrl(currentStatus) {
    const choices = endpointChoices(currentStatus);
    const activeBase = currentStatus?.activePairing?.baseUrl || '';
    if (activeBase && choices.some(([u]) => u === activeBase)) {
      selectedBaseUrl = activeBase;
      return;
    }
    if (selectedBaseUrl && choices.some(([u]) => u === selectedBaseUrl)) return;
    const recommended = currentStatus?.urls?.recommended || '';
    if (recommended && choices.some(([u]) => u === recommended)) {
      selectedBaseUrl = recommended;
      return;
    }
    selectedBaseUrl = choices[0]?.[0] || '';
  }

  async function read() {
    const current = ++ticket;
    const prevPendingId = status?.pendingApproval?.claimId || null;
    try {
      const nextSession = await readRemoteSession();
      if (current !== ticket) return;
      if (nextSession.remote) {
        await inspectLocalPush();
        if (current !== ticket) return;
        status = null;
      } else {
        const next = await poly.get('/api/remote-access');
        if (current !== ticket) return;
        if (typeof next?.settings?.enabled !== 'boolean' || typeof next.running !== 'boolean') {
          throw new Error('Remote Access status could not be read.');
        }
        status = next;
        syncSelectedBaseUrl(status);
      }
      session = nextSession;
      loadError = null;
    } catch (error) {
      if (current !== ticket) return;
      session = null;
      status = null;
      loadError = error?.message || 'Remote Access status could not be read.';
    }
    const nextPendingId = status?.pendingApproval?.claimId || null;
    redraw({ force: prevPendingId !== nextPendingId });
  }

  async function updateSettings(rowId, patch) {
    rowOf(rowId)?.showError('');
    try {
      const next = await poly.post('/api/remote-access/settings', patch);
      if (next && typeof next === 'object') {
        status = next;
        syncSelectedBaseUrl(status);
      }
      if (Object.hasOwn(patch, 'port') && draftPort === String(patch.port)) draftPort = null;
      if (Object.hasOwn(patch, 'tunnelHost') && draftTunnelHost === patch.tunnelHost) draftTunnelHost = null;
      redraw();
      return true;
    } catch (error) {
      if (Object.hasOwn(patch, 'port') && draftPort === String(patch.port)) draftPort = null;
      if (Object.hasOwn(patch, 'tunnelHost') && draftTunnelHost === patch.tunnelHost) draftTunnelHost = null;
      redraw();
      rowOf(rowId)?.showError(error?.message || String(error));
      return false;
    }
  }

  async function setTailscale(on) {
    rowOf('remote-access-tailscale')?.showError('');
    try {
      const next = await poly.post('/api/remote-access/tailscale', { on });
      if (next && typeof next === 'object') {
        status = next;
        syncSelectedBaseUrl(status);
      }
      redraw();
    } catch (error) {
      redraw();
      rowOf('remote-access-tailscale')?.showError(error?.message || String(error));
    }
  }

  async function generatePair(baseUrl) {
    rowOf('remote-access-pair')?.showError('');
    try {
      const answer = await poly.post('/api/remote-access/pair', baseUrl ? { baseUrl } : {});
      if (answer?.status && typeof answer.status === 'object') {
        status = answer.status;
      } else if (status && answer?.pairing) {
        status = { ...status, activePairing: answer.pairing };
      }
      syncSelectedBaseUrl(status);
      redraw();
    } catch (error) {
      redraw();
      rowOf('remote-access-pair')?.showError(error?.message || String(error));
    }
  }

  async function cancelPair() {
    rowOf('remote-access-pair')?.showError('');
    try {
      const next = await poly.post('/api/remote-access/pair/cancel', {});
      if (next && typeof next === 'object') status = next;
      redraw();
    } catch (error) {
      redraw();
      rowOf('remote-access-pair')?.showError(error?.message || String(error));
    }
  }

  async function approvePair(claimId) {
    if (!claimId || confirmingClaimId === claimId) return;
    rowOf('remote-access-pair')?.showError('');
    confirmingClaimId = claimId;
    redraw({ force: true });
    let err = null;
    try {
      const next = await poly.post('/api/remote-access/pair/approve', { claimId });
      if (next && typeof next === 'object') {
        status = next;
        syncSelectedBaseUrl(status);
      }
    } catch (error) {
      err = error;
    } finally {
      if (confirmingClaimId === claimId) confirmingClaimId = null;
    }
    if (err) {
      await read();
      rowOf('remote-access-pair')?.showError(err?.message || String(err));
      return;
    }
    redraw({ force: true });
    tell('Device approved and paired');
  }

  async function denyPair(claimId) {
    if (!claimId || confirmingClaimId === claimId) return;
    rowOf('remote-access-pair')?.showError('');
    confirmingClaimId = claimId;
    redraw({ force: true });
    let err = null;
    try {
      const next = await poly.post('/api/remote-access/pair/deny', { claimId });
      if (next && typeof next === 'object') {
        status = next;
        syncSelectedBaseUrl(status);
      }
    } catch (error) {
      err = error;
    } finally {
      if (confirmingClaimId === claimId) confirmingClaimId = null;
    }
    if (err) {
      await read();
      rowOf('remote-access-pair')?.showError(err?.message || String(err));
      return;
    }
    redraw({ force: true });
    tell('Pairing request denied');
  }

  async function revokeDevice(device) {
    const rowId = `remote-device:${device.id}`;
    rowOf(rowId)?.showError('');
    try {
      const next = await poly.post(`/api/remote-access/devices/${enc(device.id)}/revoke`, {});
      if (next && typeof next === 'object') status = next;
      redraw();
      tell(`Revoked ${device.name || 'device'}`);
    } catch (error) {
      redraw();
      rowOf(rowId)?.showError(error?.message || String(error));
    }
  }

  async function revokeAllDevices() {
    const count = status?.devices?.length || 0;
    const yes = await poly.ui.confirm({
      title: 'Revoke all paired devices?',
      body: `This will immediately sign out all ${count} paired devices.`,
      confirm: 'Revoke all',
      danger: true,
    });
    if (!yes) return;
    try {
      const next = await poly.post('/api/remote-access/devices/revoke-all', {});
      if (next && typeof next === 'object') status = next;
      redraw();
      tell('All paired devices revoked');
    } catch (error) {
      tell(error?.message || String(error));
    }
  }

  async function sendTestPush(btn) {
    rowOf('remote-access-push')?.showError('');
    btn.disabled = true;
    try {
      const answer = await poly.post('/api/push/test', {});
      const sent = Number(answer?.sent || 0);
      const failed = Number(answer?.failed || 0);
      if (sent > 0) {
        tell(`Sent test notification to ${sent} ${sent === 1 ? 'device' : 'devices'}${failed ? ` (${failed} failed)` : ''}.`);
      } else if (failed > 0) {
        rowOf('remote-access-push')?.showError(`Test notification failed on ${failed} ${failed === 1 ? 'device' : 'devices'}.`);
      } else {
        rowOf('remote-access-push')?.showError('No subscribed devices received the test notification.');
      }
    } catch (error) {
      rowOf('remote-access-push')?.showError(error?.message || String(error));
    } finally {
      btn.disabled = false;
    }
  }

  async function setRemotePush(checked, node) {
    const rowId = 'remote-device-push';
    rowOf(rowId)?.showError('');
    node.disabled = true;
    try {
      if (poly.app.ios && typeof window.polyIOS?.registerPush === 'function') {
        if (checked) {
          let publicKey = session?.vapidPublicKey || null;
          if (!publicKey) {
            const keyRes = await poly.get('/api/push/vapid-key');
            if (!keyRes?.enabled || !keyRes?.publicKey) throw new Error('Phone push notifications are off on your Mac.');
            publicKey = keyRes.publicKey;
          }
          const sub = await window.polyIOS.registerPush(publicKey);
          if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) {
            throw new Error('iOS returned an incomplete push subscription.');
          }
          const saved = await poly.post('/api/push/subscribe', {
            endpoint: sub.endpoint,
            keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
          });
          localSubscribed = true;
          session = { ...session, subscribed: Boolean(saved?.subscribed ?? true) };
          poly.state.remoteSession = session;
          tell('Phone notifications enabled');
        } else {
          await poly.post('/api/push/unsubscribe', {});
          if (typeof window.polyIOS?.unregisterPush === 'function') {
            await Promise.resolve(window.polyIOS.unregisterPush()).catch(() => {});
          }
          localSubscribed = false;
          session = { ...session, subscribed: false };
          poly.state.remoteSession = session;
          tell('Phone notifications disabled');
        }
        redraw();
        return;
      }
      if (checked) {
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') {
          throw new Error(permission === 'denied'
            ? 'Notifications are blocked for this site. Allow them in your browser or system settings.'
            : 'Notification permission was not granted.');
        }
        const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
        await navigator.serviceWorker.ready;
        let publicKey = session?.vapidPublicKey || null;
        if (!publicKey) {
          const keyRes = await poly.get('/api/push/vapid-key');
          if (!keyRes?.enabled || !keyRes?.publicKey) throw new Error('Phone push notifications are off on your Mac.');
          publicKey = keyRes.publicKey;
        }
        const expectedKey = urlBase64ToUint8Array(publicKey);
        let sub = await reg.pushManager.getSubscription();
        if (sub) {
          const existingRaw = sub.options?.applicationServerKey;
          const existingBytes = existingRaw instanceof ArrayBuffer
            ? new Uint8Array(existingRaw)
            : ArrayBuffer.isView(existingRaw)
              ? new Uint8Array(existingRaw.buffer, existingRaw.byteOffset, existingRaw.byteLength)
              : null;
          const keyMatches = Boolean(
            existingBytes
            && existingBytes.length === expectedKey.length
            && existingBytes.every((byte, idx) => byte === expectedKey[idx]),
          );
          if (!keyMatches) {
            await sub.unsubscribe().catch(() => {});
            sub = null;
          }
        }
        if (!sub) {
          sub = await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: expectedKey,
          });
        }
        const json = sub.toJSON();
        if (!json?.endpoint || !json?.keys?.p256dh || !json?.keys?.auth) {
          throw new Error('Browser returned an incomplete push subscription.');
        }
        const saved = await poly.post('/api/push/subscribe', {
          endpoint: json.endpoint,
          keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
        });
        localSubscribed = true;
        session = { ...session, subscribed: Boolean(saved?.subscribed ?? true) };
        poly.state.remoteSession = session;
        tell('Phone notifications enabled');
      } else {
        const reg = await navigator.serviceWorker.getRegistration('/');
        const sub = reg ? await reg.pushManager.getSubscription() : null;
        await poly.post('/api/push/unsubscribe', sub?.endpoint ? { endpoint: sub.endpoint } : {});
        if (sub) await sub.unsubscribe().catch(() => {});
        localSubscribed = false;
        session = { ...session, subscribed: false };
        poly.state.remoteSession = session;
        tell('Phone notifications disabled');
      }
      redraw();
    } catch (error) {
      redraw();
      rowOf(rowId)?.showError(error?.message || String(error));
    }
  }

  async function signOutDevice() {
    rowOf('remote-device-identity')?.showError('');
    try {
      await poly.post('/api/remote-access/sign-out', {});
      if (poly.app.ios && typeof window.polyIOS?.onSessionRevoked === 'function') {
        Promise.resolve(window.polyIOS.onSessionRevoked()).catch(() => {});
        return;
      }
      location.replace('/pair');
    } catch (error) {
      rowOf('remote-device-identity')?.showError(error?.message || String(error));
    }
  }

  function remoteDeviceSections() {
    const iosNative = poly.app.ios;
    const iosNonStandalone = !iosNative && isIosBrowser() && !isStandaloneMode();
    const pushSupported = iosNative
      ? typeof window.polyIOS?.registerPush === 'function'
      : Boolean(window.isSecureContext && 'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window);
    const permission = !iosNative && 'Notification' in window ? Notification.permission : 'granted';
    const subscribed = iosNative
      ? Boolean(session.subscribed)
      : (localSubscribed !== null ? Boolean(localSubscribed && session.subscribed) : Boolean(session.subscribed));

    let pushHint = '';
    let canTogglePush = false;
    if (!session.pushEnabled) {
      pushHint = 'Turn on Phone push notifications in Settings › Remote Access on your Mac.';
    } else if (iosNonStandalone) {
      pushHint = 'Add Poly to your Home Screen from Safari’s Share menu to enable lock-screen notifications.';
    } else if (!pushSupported) {
      pushHint = iosNative
        ? 'Push notifications are unavailable in this app build.'
        : 'Requires HTTPS and a browser that supports Web Push.';
    } else if (!iosNative && permission === 'denied') {
      pushHint = 'Notifications are blocked for this site. Allow them in your browser or system settings.';
    } else {
      pushHint = subscribed
        ? (iosNative ? 'Receiving end-to-end encrypted lock-screen alerts on this iPhone.' : 'Receiving content-free lock-screen alerts on this device.')
        : (iosNative ? 'Get end-to-end encrypted lock-screen alerts when an agent needs approval or finishes.' : 'Get content-free lock-screen alerts when an agent needs approval or finishes.');
      canTogglePush = true;
    }

    return [{
      rows: [
        {
          id: 'remote-device-identity',
          title: `Connected as ${session.deviceName || 'Paired device'}`,
          hint: iosNative ? 'Paired iOS app session' : 'Paired remote browser session',
          keywords: 'remote access device phone sign out disconnect session',
          controls: () => el('button', {
            type: 'button',
            class: 'btn btn-danger',
            onclick: () => signOutDevice(),
          }, 'Sign out this device'),
        },
        {
          id: 'remote-device-push',
          title: 'Phone notifications',
          hint: pushHint,
          keywords: 'remote access phone push notifications lock screen home screen ios alerts',
          controls: () => (canTogglePush
            ? toggle(subscribed, 'Phone notifications', (checked, node) => setRemotePush(checked, node))
            : el('span', { class: 'setting-hint' }, session.pushEnabled ? 'Unavailable' : 'Off on Mac')),
        },
      ],
    }];
  }

  function macHostSections() {
    const settings = status.settings;
    const urls = status?.urls || {};
    const ts = status?.tailscale || {};
    const devices = Array.isArray(status?.devices) ? status.devices : [];
    const rawPairing = status?.activePairing || null;
    const pairingExpiresMs = rawPairing?.expiresAt ? Date.parse(rawPairing.expiresAt) : NaN;
    const activePairing = rawPairing && Number.isFinite(pairingExpiresMs) && pairingExpiresMs > Date.now() ? rawPairing : null;
    const rawPending = status?.pendingApproval || null;
    const pendingExpiresMs = rawPending?.expiresAt ? Date.parse(rawPending.expiresAt) : NaN;
    const pendingApproval = rawPending && Number.isFinite(pendingExpiresMs) && pendingExpiresMs > Date.now() ? rawPending : null;
    const push = status?.push || { enabled: Boolean(settings.pushEnabled), publicKey: null, subscriptionCount: 0 };
    const port = Number(settings.port || status?.port || 4681);

    // ---- Section 1: Remote Access ----
    const statusState = status?.error
      ? { tone: 'bad', text: 'Error' }
      : status?.running
        ? { tone: 'ok', text: `Listening on ${status.bindHost || '127.0.0.1'}:${status.port || port}` }
        : settings.enabled
          ? { tone: 'warn', text: 'Starting…' }
          : { tone: '', text: 'Off' };

    const mainSection = {
      rows: [
        {
          id: 'remote-access-enabled',
          title: 'Enable Remote Access',
          hint: status?.error ? '' : 'Access Poly from your phone or another browser.',
          warning: status?.error || null,
          keywords: 'remote access mobile phone enable server listen port qr pair',
          controls: () => [
            el('span', { class: `settings-host-state ${statusState.tone}` }, el('i'), statusState.text),
            toggle(Boolean(settings.enabled), 'Enable Remote Access', (checked, node) => {
              node.disabled = true;
              void updateSettings('remote-access-enabled', { enabled: checked });
            }),
          ],
        },
        {
          id: 'remote-access-port',
          title: 'Port',
          hint: 'Default 4681 (1024–65535)',
          keywords: 'remote access port tcp listen 4681',
          controls: () => {
            const input = el('input', {
              type: 'number',
              class: 'input ra-port-input',
              min: '1024',
              max: '65535',
              step: '1',
              value: draftPort ?? String(port),
              'aria-label': 'Remote Access port',
            });
            input.addEventListener('input', () => {
              draftPort = input.value;
            });
            input.addEventListener('keydown', event => {
              if (event.key === 'Enter') input.blur();
            });
            input.addEventListener('change', () => {
              const parsed = Math.round(Number(input.value));
              if (!Number.isFinite(parsed) || parsed < 1024 || parsed > 65535) {
                draftPort = null;
                input.value = String(port);
                if (pendingRedraw) redraw({ force: true });
                rowOf('remote-access-port')?.showError('Port must be between 1024 and 65535.');
                return;
              }
              if (parsed === port) {
                draftPort = null;
                rowOf('remote-access-port')?.showError('');
                return;
              }
              savingPort = true;
              draftPort = String(parsed);
              void updateSettings('remote-access-port', { port: parsed }).finally(() => {
                savingPort = false;
                if (pendingRedraw) flushPendingRedraw();
              });
            });
            input.addEventListener('blur', () => {
              if (!savingPort && input.value === String(port)) draftPort = null;
              flushPendingRedraw();
            });
            return input;
          },
        },
        {
          id: 'remote-access-keep-awake',
          title: 'Keep Mac awake while Remote Access is on',
          tip: 'Prevents idle sleep while Remote Access is enabled so paired devices stay connected.',
          keywords: 'remote access keep awake sleep caffeinate mac',
          controls: () => toggle(Boolean(settings.keepAwake), 'Keep Mac awake while Remote Access is on', (checked, node) => {
            node.disabled = true;
            void updateSettings('remote-access-keep-awake', { keepAwake: checked });
          }),
        },
      ],
    };

    // ---- Section 2: Connection ----
    const tsHint = !ts.installed
      ? 'Install Tailscale for away-from-home HTTPS access.'
      : !ts.running
        ? 'Tailscale is installed, not running.'
        : ts.serving && urls.tailscale
          ? el('span', { class: 'ra-url-mono' }, urls.tailscale)
          : ts.dnsName
            ? `${ts.dnsName} ready`
            : 'Tailscale running';

    const connectionSection = {
      heading: 'Connection',
      rows: [
        {
          id: 'remote-access-tailscale',
          label: 'Tailscale',
          title: el('span', { class: 'ra-row-title' }, 'Tailscale', el('span', { class: 'badge ra-badge-rec' }, 'Recommended')),
          hint: tsHint,
          warning: ts.error || null,
          keywords: 'remote access tailscale serve https vpn magicdns ts.net',
          controls: () => {
            if (!ts.installed) return el('span', { class: 'setting-hint' }, 'Not installed');
            if (!ts.running) return el('span', { class: 'setting-hint' }, 'Not running');
            const controls = [];
            if (ts.serving && urls.tailscale) {
              controls.push(button('Copy', () => copy(urls.tailscale, 'Tailscale URL copied')));
            }
            controls.push(toggle(Boolean(ts.serving), 'Serve over Tailscale HTTPS', (checked, node) => {
              node.disabled = true;
              void setTailscale(checked);
            }));
            return controls;
          },
        },
        {
          id: 'remote-access-tunnel',
          title: 'Custom HTTPS tunnel',
          hint: `cloudflared tunnel run → http://127.0.0.1:${port} (Quick Tunnels are not supported because they break SSE & push).`,
          keywords: 'remote access custom https tunnel cloudflare cloudflared hostname domain',
          controls: () => {
            const input = el('input', {
              type: 'text',
              class: 'input settings-font',
              value: draftTunnelHost ?? (settings.tunnelHost || ''),
              placeholder: 'poly.example.com',
              autocomplete: 'off',
              'aria-label': 'Custom HTTPS tunnel hostname',
            });
            input.spellcheck = false;
            input.addEventListener('input', () => {
              draftTunnelHost = input.value;
            });
            input.addEventListener('keydown', event => {
              if (event.key === 'Enter') input.blur();
            });
            input.addEventListener('change', () => {
              const nextHost = input.value.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
              input.value = nextHost;
              if (nextHost === (settings.tunnelHost || '')) {
                draftTunnelHost = null;
                rowOf('remote-access-tunnel')?.showError('');
                return;
              }
              savingTunnel = true;
              draftTunnelHost = nextHost;
              void updateSettings('remote-access-tunnel', { tunnelHost: nextHost }).finally(() => {
                savingTunnel = false;
                if (pendingRedraw) flushPendingRedraw();
              });
            });
            input.addEventListener('blur', () => {
              if (!savingTunnel && input.value.trim() === (settings.tunnelHost || '')) draftTunnelHost = null;
              flushPendingRedraw();
            });
            return [
              input,
              urls.tunnel ? button('Copy', () => copy(urls.tunnel, 'Tunnel URL copied')) : null,
            ];
          },
        },
      ],
    };

    // ---- Section 3: Pair a device (shown when enabled & running) ----
    const sectionsOut = [mainSection, connectionSection];
    if (settings.enabled && status?.running) {
      const choices = endpointChoices(status);
      const currentBase = choices.some(([u]) => u === selectedBaseUrl) ? selectedBaseUrl : (choices[0]?.[0] || '');
      const loopbackOnly = choices.length === 1 && choices[0][0] === urls.loopback;

      sectionsOut.push({
        heading: 'Pair a device',
        rows: [{
          id: 'remote-access-pair',
          title: 'Pair a phone or browser',
          hint: pendingApproval
            ? 'Verify that the 6-digit code matches the one shown on your device before approving.'
            : loopbackOnly
              ? 'Turn on Tailscale or configure a Custom HTTPS tunnel above to connect from a phone.'
              : 'Scan the QR code with your phone camera, or enter the code on /pair.',
          keywords: 'remote access pair qr code scan phone link approve confirm verify',
          controls: () => {
            if (pendingApproval) return [];
            const controls = [];
            if (choices.length > 1) {
              controls.push(select(choices, currentBase, next => {
                selectedBaseUrl = next;
                if (activePairing) void generatePair(next);
                else redraw();
              }, 'Pairing address'));
            }
            if (activePairing) {
              controls.push(button('Regenerate', () => generatePair(currentBase)));
              controls.push(button('Cancel', () => cancelPair()));
            } else {
              controls.push(el('button', {
                type: 'button',
                class: 'btn btn-primary',
                onclick: () => generatePair(currentBase),
              }, 'Show QR code'));
            }
            return controls;
          },
          ...(pendingApproval ? {
            body: () => {
              const expiryNode = el('span', { class: 'ra-expiry' }, formatCountdown(pendingApproval.expiresAt));
              if (isVisible()) {
                let expiredRefresh = false;
                const timer = setInterval(() => {
                  if (!isVisible() || !expiryNode.isConnected) {
                    clearInterval(timer);
                    return;
                  }
                  const label = formatCountdown(pendingApproval.expiresAt);
                  expiryNode.textContent = label;
                  if (label === 'Expired' && !expiredRefresh) {
                    expiredRefresh = true;
                    clearInterval(timer);
                    void read();
                  }
                }, 1000);
                addDisposer(() => clearInterval(timer));
              }

              const busy = confirmingClaimId === pendingApproval.claimId;
              const approveBtn = el('button', { type: 'button', class: 'btn btn-primary', disabled: busy }, 'Approve');
              const denyBtn = el('button', { type: 'button', class: 'btn btn-danger', disabled: busy }, 'Deny');
              approveBtn.addEventListener('click', () => { void approvePair(pendingApproval.claimId); });
              denyBtn.addEventListener('click', () => { void denyPair(pendingApproval.claimId); });

              return el('div', { class: 'ra-confirm-box', role: 'region', 'aria-label': 'Pairing confirmation' },
                el('div', { class: 'ra-confirm-head' },
                  el('span', { class: 'ra-confirm-title' }, `${pendingApproval.deviceName || 'A device'} wants to pair`),
                  expiryNode),
                el('p', { class: 'ra-confirm-desc' }, 'Confirm this 6-digit code matches the code shown on the device.'),
                el('div', { class: 'ra-confirm-row' },
                  el('code', { class: 'ra-code ra-confirm-code' }, pendingApproval.verifyCode || ''),
                  el('div', { class: 'ra-confirm-actions' }, approveBtn, denyBtn)));
            },
          } : activePairing ? {
            body: () => {
              const qrWrap = el('div', { class: 'ra-qr-frame' });
              try {
                qrWrap.append(qrSvg(activePairing.url));
              } catch (error) {
                qrWrap.append(el('span', { class: 'setting-error' }, error?.message || 'QR code unavailable'));
              }

              const expiryNode = el('span', { class: 'ra-expiry' }, formatCountdown(activePairing.expiresAt));
              if (isVisible()) {
                let expiredRefresh = false;
                const timer = setInterval(() => {
                  if (!isVisible() || !expiryNode.isConnected) {
                    clearInterval(timer);
                    return;
                  }
                  const label = formatCountdown(activePairing.expiresAt);
                  expiryNode.textContent = label;
                  if (label === 'Expired' && !expiredRefresh) {
                    expiredRefresh = true;
                    clearInterval(timer);
                    void read();
                  }
                }, 1000);
                addDisposer(() => clearInterval(timer));
              }

              const rawBase = String(activePairing.baseUrl || String(activePairing.url || '').split('#')[0]).replace(/\/+$/, '');
              const pairDisplay = rawBase ? (/\/pair$/i.test(rawBase) ? rawBase : `${rawBase}/pair`) : '';
              return el('div', { class: 'ra-pair-box' },
                qrWrap,
                el('div', { class: 'ra-pair-info' },
                  el('span', { class: 'ra-pair-label' }, 'Fallback code'),
                  el('code', { class: 'ra-code' }, activePairing.code || ''),
                  el('div', { class: 'ra-pair-meta' },
                    expiryNode,
                    pairDisplay ? el('span', { class: 'ra-url-mono', title: pairDisplay }, pairDisplay) : null),
                  el('div', { class: 'ra-pair-actions' },
                    el('button', {
                      type: 'button',
                      class: 'btn',
                      onclick: () => copy(activePairing.url, 'Pairing link copied'),
                    }, icon('copy'), 'Copy pairing link'),
                    button('Copy code', () => copy(activePairing.code || '', 'Pairing code copied')))));
            },
          } : {}),
        }],
      });
    }

    // ---- Section 4: Phone notifications (Web Push) ----
    const hasHttps = Boolean(urls.tailscale || urls.tunnel);
    const subCount = Number(push.subscriptionCount || 0);
    const pushHint = push.enabled
      ? `Content-free lock-screen alerts via Apple/Google/Mozilla push · ${subCount} subscribed${hasHttps ? '' : ' · Requires HTTPS via Tailscale or Custom Tunnel'}`
      : 'Content-free lock-screen alerts via Apple/Google/Mozilla push · Requires HTTPS via Tailscale or Custom Tunnel';

    sectionsOut.push({
      heading: 'Phone notifications',
      rows: [{
        id: 'remote-access-push',
        title: 'Phone push notifications',
        hint: pushHint,
        keywords: 'remote access phone push notifications web push vapid ios home screen lock screen test',
        controls: () => {
          const controls = [];
          if (push.enabled && subCount > 0) {
            const testBtn = button('Send test notification', () => sendTestPush(testBtn));
            controls.push(testBtn);
          }
          controls.push(toggle(Boolean(settings.pushEnabled), 'Phone push notifications', (checked, node) => {
            node.disabled = true;
            void updateSettings('remote-access-push', { pushEnabled: checked });
          }));
          return controls;
        },
      }],
    });

    // ---- Section 5: Paired devices ----
    if (!devices.length && status.error) return sectionsOut;
    if (!devices.length) {
      sectionsOut.push({
        heading: 'Paired devices',
        rows: [],
        note: el('p', { class: 'settings-empty ra-empty' }, 'No paired devices yet'),
      });
    } else {
      const devicesBar = devices.length > 1
        ? el('div', { class: 'settings-keys-bar settings-hosts-bar ra-devices-bar' },
          el('span', { class: 'settings-count' }, `${devices.length} devices`),
          el('span', { class: 'spacer' }),
          el('button', { type: 'button', class: 'btn btn-danger', onclick: () => revokeAllDevices() }, 'Revoke all'))
        : null;

      sectionsOut.push({
        heading: 'Paired devices',
        rows: devices.map(device => ({
          id: `remote-device:${device.id}`,
          label: device.name || 'Paired device',
          title: el('span', { class: 'ra-device-name' },
            device.name || 'Paired device',
            device.pushSubscribed ? el('span', { class: 'badge' }, 'Push') : null),
          hint: `Last active ${formatRelative(device.lastSeenAt)}${device.createdAt ? ` · Paired ${poly.ui.time(device.createdAt)}` : ''}`,
          keywords: `remote access paired device revoke ${device.name || ''} ${device.pushSubscribed ? 'push' : ''}`,
          controls: () => el('button', {
            type: 'button',
            class: 'btn btn-danger',
            onclick: () => revokeDevice(device),
          }, 'Revoke'),
        })),
        note: devicesBar,
      });
    }

    return sectionsOut;
  }

  function page() {
    if (session?.remote) return remoteDeviceSections();
    if (session && status) return macHostSections();
    return [{
      rows: [{
        id: 'remote-access-loading',
        title: 'Remote Access',
        hint: loadError ? '' : 'Checking connection…',
        ...(loadError ? { warning: loadError, controls: () => button('Retry', () => read()) } : {}),
        keywords: 'remote access mobile phone notifications enable push web ios home screen port keep awake custom https tunnel tailscale pair device qr code revoke sign out',
      }],
    }];
  }

  return { page, read, onLeave };
}
