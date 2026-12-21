// Live CUA Viewer tab: renders live computer-use preview frames, status badge, Pause / Take Over / Resume / Stop
// controls, macOS permission cards, deny-list/kill-switch banners, and Esc kill switch with zero external dependencies.
const SVG_NS = 'http://www.w3.org/2000/svg';

const DEFAULT_STATUS = {
  active: false,
  mode: null,
  paused: false,
  pauseReason: null,
  target: null,
  lastAction: null,
  permissions: { accessibility: null, screenRecording: null },
  startedAt: null,
  updatedAt: null,
  takeover: false,
  takenOver: false,
  killed: false,
};

const SENSITIVE_RE = /\b(auth|sign[\s-]?in|log[\s-]?in|mfa|2fa|otp|captcha|payment|checkout|password|kill|esc)\b/i;
const TAKEOVER_RE = /\b(take\s*over|takeover|human|manual)\b/i;
const DANGER_RE = /\b(kill|denied|blocked|stop)\b/i;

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

function isTakeover(status) {
  if (status.takenOver === true || status.takeover === true) return true;
  if (!status.paused || !status.pauseReason) return false;
  return TAKEOVER_RE.test(status.pauseReason);
}

function mergeStatus(prev, next) {
  const nextPerms = next.permissions;
  const permissions = nextPerms
    ? {
        accessibility: typeof nextPerms.accessibility === 'boolean' ? nextPerms.accessibility : null,
        screenRecording: typeof nextPerms.screenRecording === 'boolean' ? nextPerms.screenRecording : null,
      }
    : prev.permissions;
  return {
    ...DEFAULT_STATUS,
    ...next,
    permissions,
    takenOver: next.takenOver === true,
    takeover: next.takeover === true,
    killed: next.killed === true,
    available: next.available,
  };
}

function frameSrc(frame) {
  if (!frame?.image) return null;
  if (frame.image.startsWith('data:')) return frame.image;
  const mime = frame.mime === 'image/png' ? 'image/png' : 'image/jpeg';
  return `data:${mime};base64,${frame.image}`;
}

function formatClock(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function makeEl(tag, props, ...children) {
  const node = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'className') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key === 'disabled') node.disabled = Boolean(value);
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
      else node.setAttribute(key, String(value));
    }
  }
  for (const child of children) {
    if (child !== null && child !== undefined && child !== false) {
      node.append(typeof child === 'string' ? document.createTextNode(child) : child);
    }
  }
  return node;
}

function makeIcon(pathData, size = 15) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', pathData);
  svg.append(path);
  return svg;
}

function setIconPath(svg, pathData) {
  const path = svg.firstChild;
  if (path && path.getAttribute('d') !== pathData) path.setAttribute('d', pathData);
}

/**
 * Mounts the Live CUA Viewer into a Poly tab container.
 * Returns a disposer that removes the view and releases all listeners and timers.
 */
export function mountCuaViewer(container, api) {
  let status = { ...DEFAULT_STATUS, permissions: { ...DEFAULT_STATUS.permissions } };
  let frame = null;
  let busy = null;
  let error = null;
  let loaded = false;
  let mounted = true;
  let fetchingFrame = false;
  let pollId = null;
  let escAttached = false;

  const isVisible = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
    return container.isConnected && container.offsetParent !== null;
  };

  // ---- Persistent DOM scaffold (updated in place to keep focus, live-region calm, and smooth frame swaps) ----
  const root = makeEl('section', { className: 'poly-cua', 'aria-label': 'Live CUA Viewer' });
  const header = makeEl('header', { className: 'poly-cua-header' });
  const meta = makeEl('div', { className: 'poly-cua-meta' });

  const stateDot = makeEl('span', { className: 'poly-cua-dot', 'aria-hidden': 'true' });
  const stateText = makeEl('span');
  const stateBadge = makeEl('span', {
    className: 'poly-cua-state',
    'data-state': 'idle',
    role: 'status',
    'aria-live': 'polite',
  }, stateDot, stateText);
  meta.append(stateBadge);

  const targetIcon = makeIcon(ICONS.monitor, 14);
  const targetText = makeEl('span', { className: 'poly-cua-target-text' });
  const targetEl = makeEl('span', { className: 'poly-cua-target' }, targetIcon, targetText);
  const actionEl = makeEl('span', { className: 'poly-cua-action-label' });

  const controlsEl = makeEl('div', { className: 'poly-cua-controls' });
  let controlsLayout = 'none';

  // Control buttons kept stable within their layout mode so polling never drops focus
  const stoppedResumeBtn = makeEl('button', {
    type: 'button',
    className: 'btn btn-primary',
    title: 'Re-enable CUA actions for the next agent step',
    onClick: () => void sendControl({ action: 'resume' }),
  }, makeIcon(ICONS.play, 14), makeEl('span', { text: 'Resume Agent' }));

  const pauseIcon = makeIcon(ICONS.pause, 14);
  const pauseLabel = makeEl('span', { text: 'Pause' });
  const pauseBtn = makeEl('button', {
    type: 'button',
    className: 'btn',
    onClick: () => void sendControl({ action: status.paused ? 'resume' : 'pause' }),
  }, pauseIcon, pauseLabel);

  const takeoverResumeBtn = makeEl('button', {
    type: 'button',
    className: 'btn btn-primary',
    title: 'Hand control back to the agent',
    onClick: () => void sendControl({ action: 'resume' }),
  }, makeIcon(ICONS.play, 14), makeEl('span', { text: 'Resume Agent' }));

  const takeoverBtn = makeEl('button', {
    type: 'button',
    className: 'btn btn-primary',
    title: 'Pause agent and take manual control for login, MFA, or CAPTCHA',
    onClick: () => void sendControl({ action: 'takeover', reason: 'Human takeover active' }),
  }, makeIcon(ICONS.hand, 14), makeEl('span', { text: 'Take Over' }));

  const stopBtn = makeEl('button', {
    type: 'button',
    className: 'btn btn-danger',
    title: 'Immediately stop CUA session (Esc)',
    onClick: () => void sendControl({ action: 'kill', reason: 'Stopped by user' }),
  }, makeIcon(ICONS.stop, 14), makeEl('span', { text: 'Stop' }), makeEl('kbd', { className: 'poly-cua-kbd', text: 'Esc' }));

  header.append(meta);

  const pauseBannerText = makeEl('span');
  const pauseBanner = makeEl('div', { className: 'poly-cua-banner', role: 'alert' },
    makeEl('div', { className: 'poly-cua-banner-text' }, makeIcon(ICONS.alert, 16), pauseBannerText));

  const errorBannerText = makeEl('span');
  const errorBanner = makeEl('div', { className: 'poly-cua-banner', 'data-tone': 'danger', role: 'alert' },
    makeEl('div', { className: 'poly-cua-banner-text' }, makeIcon(ICONS.alert, 16), errorBannerText),
    makeEl('button', {
      type: 'button',
      className: 'btn',
      onClick: () => void readStatus(),
    }, makeIcon(ICONS.refresh, 14), makeEl('span', { text: 'Retry' })));

  const stage = makeEl('div', { className: 'poly-cua-stage' });
  let stageMode = null;

  const frameImg = makeEl('img', { className: 'poly-cua-frame' });
  const frameWrap = makeEl('div', { className: 'poly-cua-frame-wrap' }, frameImg);

  const permsList = makeEl('div', { className: 'poly-cua-perms' });
  const permsView = makeEl('div', { className: 'poly-cua-empty' },
    makeEl('span', { className: 'poly-cua-empty-icon' }, makeIcon(ICONS.shield, 22)),
    makeEl('h2', { className: 'poly-cua-empty-title', text: 'macOS permissions required' }),
    permsList,
    makeEl('button', {
      type: 'button',
      className: 'btn',
      onClick: () => void readStatus(),
    }, makeIcon(ICONS.refresh, 14), makeEl('span', { text: 'Check permissions again' })));
  let permsSignature = '';

  const emptyIcon = makeIcon(ICONS.monitor, 22);
  const emptyTitle = makeEl('h2', { className: 'poly-cua-empty-title' });
  const emptyDesc = makeEl('p', { className: 'poly-cua-empty-desc' });
  const emptyRefreshBtn = makeEl('button', {
    type: 'button',
    className: 'btn',
    onClick: () => {
      void readStatus();
      void readFrame();
    },
  }, makeIcon(ICONS.refresh, 14), makeEl('span', { text: 'Refresh' }));
  const emptyView = makeEl('div', { className: 'poly-cua-empty' },
    makeEl('span', { className: 'poly-cua-empty-icon' }, emptyIcon),
    emptyTitle,
    emptyRefreshBtn);

  const footerLeft = makeEl('span');
  const footerRight = makeEl('span');
  const footer = makeEl('footer', { className: 'poly-cua-footer' }, footerLeft, footerRight);

  root.append(header, stage);
  container.replaceChildren(root);

  // ---- Esc kill switch & active-only polling -----------------------------------------------------------------
  const onKeyDown = event => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (!isVisible()) return;
    if (document.querySelector('dialog[open], [popover]:popover-open:not(#toasts)')) return;
    event.preventDefault();
    event.stopPropagation();
    void sendControl({ action: 'kill', reason: 'Stopped via Esc kill switch' });
  };

  function syncEffects() {
    if (status.active && pollId === null) {
      pollId = window.setInterval(() => {
        if (!isVisible()) return;
        void readStatus();
        if (!status.paused) void readFrame();
      }, 750);
    } else if (!status.active && pollId !== null) {
      window.clearInterval(pollId);
      pollId = null;
    }

    if (status.active && !escAttached) {
      window.addEventListener('keydown', onKeyDown, true);
      escAttached = true;
    } else if (!status.active && escAttached) {
      window.removeEventListener('keydown', onKeyDown, true);
      escAttached = false;
    }
  }

  function permCard(kind, label, listed) {
    const granted = status.permissions[kind];
    if (typeof granted !== 'boolean') return null;
    const card = makeEl('div', { className: 'poly-cua-perm-card' },
      makeEl('div', { className: 'poly-cua-perm-info' },
        makeEl('span', { className: 'poly-cua-perm-name', text: label }),
        makeEl('span', {
          className: 'poly-cua-perm-status',
          'data-granted': String(granted),
          text: granted ? 'Granted' : `Turn on ${listed}`,
        })));
    if (!granted) {
      card.append(makeEl('button', {
        type: 'button',
        className: 'btn btn-primary',
        disabled: busy !== null,
        onClick: () => void sendControl({ action: 'open-permissions', kind }),
      }, makeIcon(ICONS.external, 14), makeEl('span', { text: `Open ${label} Settings` })));
    }
    return card;
  }

  function render() {
    if (!mounted) return;
    syncEffects();

    const takeover = isTakeover(status);
    const stoppedLocked = status.available !== false && !status.active && (status.killed === true || status.paused);
    const stateKey = !status.active
      ? (stoppedLocked ? 'stopped' : 'idle')
      : takeover
        ? 'takeover'
        : status.paused
          ? 'paused'
          : 'active';
    const stateLabel = stateKey === 'active'
      ? 'Active'
      : stateKey === 'takeover'
        ? 'Human takeover'
        : stateKey === 'paused'
          ? 'Paused'
          : stateKey === 'stopped'
            ? 'Stopped'
            : 'Idle';

    if (stateBadge.getAttribute('data-state') !== stateKey) stateBadge.setAttribute('data-state', stateKey);
    if (stateText.textContent !== stateLabel) stateText.textContent = stateLabel;

    const target = status.target || frame?.target || null;
    if (target) {
      setIconPath(targetIcon, status.mode === 'browser' ? ICONS.globe : ICONS.monitor);
      if (targetEl.getAttribute('title') !== target) targetEl.setAttribute('title', target);
      if (targetText.textContent !== target) targetText.textContent = target;
      if (targetEl.parentNode !== meta) meta.insertBefore(targetEl, actionEl.parentNode === meta ? actionEl : null);
    } else if (targetEl.parentNode === meta) {
      targetEl.remove();
    }

    const actionText = status.lastAction || frame?.action || null;
    if (actionText) {
      if (actionEl.getAttribute('title') !== actionText) actionEl.setAttribute('title', actionText);
      if (actionEl.textContent !== actionText) actionEl.textContent = actionText;
      if (actionEl.parentNode !== meta) meta.append(actionEl);
    } else if (actionEl.parentNode === meta) {
      actionEl.remove();
    }

    // Header controls (only while active or awaiting resume)
    const nextLayout = !(status.active || stoppedLocked)
      ? 'none'
      : stoppedLocked
        ? 'stopped'
        : takeover
          ? 'takeover'
          : 'active';
    if (nextLayout !== controlsLayout) {
      controlsLayout = nextLayout;
      if (nextLayout === 'none') {
        controlsEl.remove();
        controlsEl.replaceChildren();
      } else {
        if (nextLayout === 'stopped') controlsEl.replaceChildren(stoppedResumeBtn);
        else if (nextLayout === 'takeover') controlsEl.replaceChildren(takeoverResumeBtn, stopBtn);
        else controlsEl.replaceChildren(pauseBtn, takeoverBtn, stopBtn);
        if (controlsEl.parentNode !== header) header.append(controlsEl);
      }
    }
    const isBusy = busy !== null;
    if (controlsLayout === 'stopped') {
      stoppedResumeBtn.disabled = isBusy;
    } else if (controlsLayout === 'takeover') {
      takeoverResumeBtn.disabled = !status.active || isBusy;
      stopBtn.disabled = !status.active || isBusy;
    } else if (controlsLayout === 'active') {
      pauseBtn.className = status.active && status.paused ? 'btn btn-primary' : 'btn';
      pauseBtn.disabled = !status.active || isBusy;
      pauseBtn.setAttribute('title', status.paused ? 'Resume agent actions' : 'Pause agent actions');
      setIconPath(pauseIcon, status.paused ? ICONS.play : ICONS.pause);
      pauseLabel.textContent = status.paused ? 'Resume' : 'Pause';
      takeoverBtn.disabled = !status.active || isBusy;
      stopBtn.disabled = !status.active || isBusy;
    }

    // Pause / deny-list / kill-switch banner
    const showBanner = Boolean(status.pauseReason && (status.paused || status.killed || SENSITIVE_RE.test(status.pauseReason)));
    if (showBanner && status.pauseReason) {
      const tone = DANGER_RE.test(status.pauseReason) ? 'danger' : 'warn';
      if (pauseBanner.getAttribute('data-tone') !== tone) pauseBanner.setAttribute('data-tone', tone);
      if (pauseBannerText.textContent !== status.pauseReason) pauseBannerText.textContent = status.pauseReason;
      if (pauseBanner.parentNode !== root) root.insertBefore(pauseBanner, errorBanner.parentNode === root ? errorBanner : stage);
    } else if (pauseBanner.parentNode === root) {
      pauseBanner.remove();
    }

    // Error banner
    if (error) {
      if (errorBannerText.textContent !== error) errorBannerText.textContent = error;
      if (errorBanner.parentNode !== root) root.insertBefore(errorBanner, stage);
    } else if (errorBanner.parentNode === root) {
      errorBanner.remove();
    }

    // Stage: live frame, macOS permissions checklist, or empty state
    const src = frameSrc(frame);
    const missingAccessibility = loaded && status.permissions.accessibility === false;
    const missingScreenRecording = loaded && status.permissions.screenRecording === false;
    const needsPermissions = missingAccessibility || missingScreenRecording;
    const hostOffline = loaded
      && (status.available === false
        || (status.permissions.accessibility === null && status.permissions.screenRecording === null));

    if (src) {
      if (stageMode !== 'frame') {
        stageMode = 'frame';
        stage.replaceChildren(frameWrap);
      }
      if (frameImg.getAttribute('src') !== src) frameImg.setAttribute('src', src);
      const alt = target ? `Live preview of ${target}` : 'Live computer use preview';
      if (frameImg.getAttribute('alt') !== alt) frameImg.setAttribute('alt', alt);
      if (frame?.width) frameImg.setAttribute('width', String(frame.width));
      else frameImg.removeAttribute('width');
      if (frame?.height) frameImg.setAttribute('height', String(frame.height));
      else frameImg.removeAttribute('height');
    } else if (needsPermissions) {
      if (stageMode !== 'perms') {
        stageMode = 'perms';
        stage.replaceChildren(permsView);
        permsSignature = '';
      }
      const nextSig = `${status.permissions.accessibility}|${status.permissions.screenRecording}|${isBusy}`;
      if (nextSig !== permsSignature) {
        permsSignature = nextSig;
        // A card only for what the helper read, never one while unknown. `listed` is the entry macOS lists in that pane:
        // PolyCUA's own for Accessibility; for Screen Recording, Poly's, as macOS gives a helper's screen capture to its app.
        const cards = [
          permCard('accessibility', 'Accessibility', 'PolyCUA'),
          permCard('screenRecording', 'Screen Recording', 'Poly'),
        ].filter(Boolean);
        permsList.replaceChildren(...cards);
      }
    } else {
      if (stageMode !== 'empty') {
        stageMode = 'empty';
        stage.replaceChildren(emptyView);
      }
      setIconPath(emptyIcon, status.mode === 'browser' ? ICONS.globe : ICONS.monitor);
      const title = !hostOffline && stoppedLocked
        ? (!status.killed && status.paused ? 'Computer use paused' : 'Computer use stopped')
        : status.active
          ? 'Waiting for live preview…'
          : 'No active CUA session';
      if (emptyTitle.textContent !== title) emptyTitle.textContent = title;
      const desc = !hostOffline && stoppedLocked
        ? 'Click Resume Agent to allow actions again.'
        : (!status.active && hostOffline ? 'Turn on computer use in Settings › General.' : null);
      if (desc) {
        if (emptyDesc.textContent !== desc) emptyDesc.textContent = desc;
        if (emptyDesc.parentNode !== emptyView) emptyView.insertBefore(emptyDesc, emptyRefreshBtn);
      } else if (emptyDesc.parentNode === emptyView) {
        emptyDesc.remove();
      }
    }

    // Footer: what the session runs and its last frame; the state ("Idle", "Active") is said once, in the header's pill.
    if (status.mode || frame?.at || status.updatedAt) {
      const left = [
        status.mode ? `${status.mode === 'browser' ? 'Browser' : 'macOS Desktop'} CUA` : '',
        frame?.width && frame?.height ? `${frame.width} × ${frame.height}` : '',
      ].filter(Boolean).join(' · ');
      const right = frame?.at
        ? `Frame ${formatClock(frame.at)}`
        : status.updatedAt
          ? `Updated ${formatClock(status.updatedAt)}`
          : '';
      if (footerLeft.textContent !== left) footerLeft.textContent = left;
      if (footerRight.textContent !== right) footerRight.textContent = right;
      if (footer.parentNode !== root) root.append(footer);
    } else if (footer.parentNode === root) {
      footer.remove();
    }
  }

  // ---- Engine API calls --------------------------------------------------------------------------------------
  async function readStatus() {
    try {
      const next = await api.get('/api/cua/status');
      if (!mounted || !next) return null;
      status = mergeStatus(status, next);
      error = null;
      loaded = true;
      render();
      return next;
    } catch (err) {
      if (!mounted) return null;
      error = err instanceof Error ? err.message : String(err);
      loaded = true;
      render();
      return null;
    }
  }

  async function readFrame() {
    if (fetchingFrame) return;
    fetchingFrame = true;
    try {
      const next = await api.get('/api/cua/frame');
      if (!mounted || !next) return;
      if (next.image) {
        frame = next;
        render();
      }
    } catch {
      // Frame fetches fail softly when no frame has been captured yet.
    } finally {
      fetchingFrame = false;
    }
  }

  async function sendControl(payload) {
    busy = payload.action;
    error = null;
    render();
    try {
      const updated = await api.post('/api/cua/control', payload);
      if (!mounted) return;
      if (updated && typeof updated.active === 'boolean') {
        status = mergeStatus(status, updated);
        render();
      } else {
        await readStatus();
      }
      if (payload.action === 'resume') void readFrame();
    } catch (err) {
      if (!mounted) return;
      const message = err instanceof Error ? err.message : String(err);
      error = message;
      render();
      api.toast?.(message, { error: true });
    } finally {
      if (mounted) {
        busy = null;
        render();
      }
    }
  }

  // Initial render + load + SSE subscription + visibility wakeup
  render();
  void readStatus().then(next => {
    if (next?.active) void readFrame();
  });

  const offCua = api.on?.('cua', payload => {
    if (!mounted || !payload || typeof payload !== 'object') return;
    const nextStatus = payload.status || (typeof payload.active === 'boolean' ? payload : null);
    let dirty = false;
    if (nextStatus) {
      status = mergeStatus(status, nextStatus);
      loaded = true;
      dirty = true;
    }
    if (payload.frame?.image) {
      frame = payload.frame;
      dirty = true;
    } else if (nextStatus?.active && isVisible()) {
      void readFrame();
    }
    if (dirty) render();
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
    mounted = false;
    if (pollId !== null) {
      window.clearInterval(pollId);
      pollId = null;
    }
    if (escAttached) {
      window.removeEventListener('keydown', onKeyDown, true);
      escAttached = false;
    }
    offCua?.();
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('focus', onVisibility);
    container.replaceChildren();
  };
}
