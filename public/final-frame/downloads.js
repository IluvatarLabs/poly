// Bottom status-bar Downloads pill and popover.
// Tracks all three Poly download sources in one place:
// 1. Native Mac `WKDownload` transfers (`mac.download` command from `WebView.swift` / `Browser.swift`)
// 2. Remote SSH file/folder downloads (`download-update` events from `core.js` `poly.app.downloadRemote`)
// 3. Local Voice/Speech model downloads (`speech` SSE `kind: 'download'` + `/api/speech/status` `activeDownloads`)
// Hidden with zero chrome when idle; appears on the left side of the status bar while downloading or holding recent
// results (successful finished items auto-clear after 60 s once the popover is closed; failed items stay until dismissed).
import { poly, shell } from '../core.js';

const { el, icon, place, bindOverlay } = poly.ui;
const MAX_ITEMS = 20;
const AUTO_CLEAR_MS = 60_000;
const SILERO_VAD_ID = 'handy-computer/silero-vad-v6.2-gguf';

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function parentFolder(filePath) {
  const clean = String(filePath || '').replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx > 0 ? clean.slice(0, idx) : '/';
}

function folderLabel(filePath) {
  const dir = parentFolder(filePath);
  const parts = dir.split('/').filter(Boolean);
  return parts[parts.length - 1] || dir;
}

function statusSummary(item) {
  if (item.state === 'verifying') return 'Verifying…';
  if (item.state === 'downloading') {
    const got = Number(item.receivedBytes) || 0;
    const total = Number(item.totalBytes) || 0;
    if (total > 0) {
      const pct = Math.min(100, Math.max(0, Math.round((got / total) * 100)));
      return `${formatBytes(got)} / ${formatBytes(total)} · ${pct}%`;
    }
    if (got > 0) return `Downloading · ${formatBytes(got)}`;
    return item.source === 'remote' ? 'Downloading from remote…' : 'Downloading…';
  }
  if (item.state === 'done') {
    if (item.path) return `Saved to ${folderLabel(item.path)}`;
    return item.source === 'speech' ? 'Installed' : 'Completed';
  }
  if (item.state === 'failed') return item.error || 'Download failed';
  return 'Cancelled';
}

const isActiveState = state => state === 'downloading' || state === 'verifying';

function percentOf(item) {
  const got = Number(item.receivedBytes) || 0;
  const total = Number(item.totalBytes) || 0;
  if (total <= 0) return null;
  return Math.min(100, Math.max(0, Math.round((got / total) * 100)));
}

export function mountDownloads(leftSlot) {
  const items = new Map(); // id -> entry
  const speechNames = new Map([[SILERO_VAD_ID, 'Silero VAD']]); // modelId -> friendly name
  let autoClearTimer = 0;
  let pop = null;
  let unbindPop = null;
  let drawnKey = '';
  const rowNodes = new Map(); // id -> { row, nameEl, subEl, barEl, fillEl, actionsEl, stateKey }

  const btn = el('button', {
    type: 'button',
    class: 'status-item status-downloads',
    hidden: true,
    'aria-haspopup': 'dialog',
    'aria-expanded': 'false',
    onclick: () => togglePopover(),
  });
  leftSlot.append(btn);

  function cancelAutoClear() {
    if (autoClearTimer) {
      clearTimeout(autoClearTimer);
      autoClearTimer = 0;
    }
  }

  function scheduleAutoClear() {
    cancelAutoClear();
    if (pop?.matches(':popover-open')) return;
    const list = [...items.values()];
    if (!list.length) return;
    const hasActive = list.some(item => isActiveState(item.state));
    const hasFailed = list.some(item => item.state === 'failed');
    if (hasActive || hasFailed) return;
    autoClearTimer = setTimeout(() => {
      autoClearTimer = 0;
      if (pop?.matches(':popover-open')) return;
      for (const [id, entry] of items) {
        if (entry.state === 'done') items.delete(id);
      }
      render();
    }, AUTO_CLEAR_MS);
  }

  function trimOverflow() {
    if (items.size <= MAX_ITEMS) return;
    const removable = [...items.values()]
      .filter(item => !isActiveState(item.state))
      .sort((a, b) => a.updatedAt - b.updatedAt);
    while (items.size > MAX_ITEMS && removable.length) {
      const oldest = removable.shift();
      items.delete(oldest.id);
    }
  }

  function upsert(patch) {
    if (!patch || !patch.id) return;
    const id = String(patch.id);
    if (patch.state === 'cancelled') {
      items.delete(id);
      render();
      return;
    }
    const prev = items.get(id);
    const now = Date.now();
    const next = {
      id,
      source: patch.source || prev?.source || 'remote',
      name: String(patch.name || prev?.name || 'Download'),
      path: patch.path !== undefined ? String(patch.path || '') : (prev?.path || ''),
      modelId: patch.modelId !== undefined ? String(patch.modelId || '') : (prev?.modelId || ''),
      state: patch.state || prev?.state || 'downloading',
      receivedBytes: patch.receivedBytes !== undefined ? Number(patch.receivedBytes) || 0 : (prev?.receivedBytes || 0),
      totalBytes: patch.totalBytes !== undefined ? Number(patch.totalBytes) || 0 : (prev?.totalBytes || 0),
      error: patch.error !== undefined ? String(patch.error || '') : (prev?.error || ''),
      canCancel: patch.canCancel !== undefined ? Boolean(patch.canCancel) : Boolean(prev?.canCancel),
      createdAt: prev?.createdAt || now,
      updatedAt: now,
    };
    items.set(id, next);
    trimOverflow();
    render();
  }

  function sortedList() {
    return [...items.values()].sort((a, b) => {
      const aActive = isActiveState(a.state) ? 0 : 1;
      const bActive = isActiveState(b.state) ? 0 : 1;
      if (aActive !== bActive) return aActive - bActive;
      return b.createdAt - a.createdAt;
    });
  }

  function cancelItem(item) {
    if (item.source === 'native') {
      window.webkit?.messageHandlers?.mac?.postMessage({ action: 'cancelDownload', id: item.id }).catch(shell.fail);
      return;
    }
    if (item.source === 'speech' && item.modelId) {
      poly.post('/api/speech/models/cancel', { modelId: item.modelId }).catch(shell.fail);
    }
  }

  function revealItem(item) {
    if (!item.path) return;
    if (item.source === 'native' && window.webkit?.messageHandlers?.mac) {
      window.webkit.messageHandlers.mac.postMessage({ action: 'revealDownload', path: item.path }).catch(shell.fail);
      return;
    }
    const dir = parentFolder(item.path);
    poly.post(`/api/open?folder=${encodeURIComponent(dir)}`, { target: 'finder', path: item.path }).catch(shell.fail);
  }

  function dismissItem(id) {
    items.delete(id);
    render();
  }

  function clearFinished() {
    for (const [id, item] of items) {
      if (!isActiveState(item.state)) items.delete(id);
    }
    render();
  }

  function closePopover() {
    unbindPop?.();
    unbindPop = null;
    if (pop?.matches(':popover-open')) {
      try { pop.hidePopover(); } catch { /* already closed */ }
    }
    btn.setAttribute('aria-expanded', 'false');
    scheduleAutoClear();
  }

  function ensurePopover() {
    if (pop) return pop;
    pop = el('div', { class: 'downloads-pop', popover: 'manual', role: 'dialog', 'aria-label': 'Downloads' });
    const head = el('div', { class: 'downloads-head' },
      el('span', { class: 'downloads-title' }, 'Downloads'),
      el('button', {
        type: 'button',
        class: 'downloads-clear',
        hidden: true,
        onclick: () => clearFinished(),
      }, 'Clear'));
    const list = el('div', { class: 'downloads-list' });
    pop.append(head, list);
    document.body.append(pop);
    return pop;
  }

  function renderRowActions(actionsEl, item) {
    const id = item.id;
    const buttons = [];
    if (isActiveState(item.state) && item.canCancel) {
      buttons.push(el('button', {
        type: 'button',
        class: 'icon-btn downloads-act',
        title: 'Cancel download',
        'aria-label': `Cancel ${item.name}`,
        onclick: () => { const cur = items.get(id); if (cur) cancelItem(cur); },
      }, icon('close')));
    } else if (!isActiveState(item.state)) {
      if (item.state === 'done' && item.path && !poly.state.remoteSession?.remote) {
        buttons.push(el('button', {
          type: 'button',
          class: 'icon-btn downloads-act',
          title: 'Show in Finder',
          'aria-label': `Show ${item.name} in Finder`,
          onclick: () => { const cur = items.get(id); if (cur) revealItem(cur); },
        }, icon('folder')));
      }
      buttons.push(el('button', {
        type: 'button',
        class: 'icon-btn downloads-act',
        title: 'Dismiss',
        'aria-label': `Dismiss ${item.name}`,
        onclick: () => dismissItem(id),
      }, icon('close')));
    }
    actionsEl.replaceChildren(...buttons);
  }

  function renderPopover() {
    if (!pop || !pop.matches(':popover-open')) return;
    if (!btn.offsetParent) {
      closePopover();
      return;
    }
    const list = sortedList();
    if (!list.length) {
      closePopover();
      return;
    }
    const clearBtn = pop.querySelector('.downloads-clear');
    const hasFinished = list.some(item => !isActiveState(item.state));
    if (clearBtn) clearBtn.hidden = !hasFinished;

    const listEl = pop.querySelector('.downloads-list');
    const keepIds = new Set(list.map(item => item.id));
    for (const [id, cached] of rowNodes) {
      if (!keepIds.has(id)) {
        cached.row.remove();
        rowNodes.delete(id);
      }
    }

    const remoteFlag = poly.state.remoteSession?.remote ? 1 : 0;
    const ordered = [];
    for (const item of list) {
      let entry = rowNodes.get(item.id);
      if (!entry) {
        const nameEl = el('div', { class: 'downloads-name' });
        const subEl = el('div', { class: 'downloads-sub' });
        const fillEl = el('div', { class: 'downloads-fill' });
        const barEl = el('div', { class: 'downloads-bar', hidden: true }, fillEl);
        const mainEl = el('div', { class: 'downloads-main' }, nameEl, subEl, barEl);
        const actionsEl = el('div', { class: 'downloads-actions' });
        const row = el('div', { class: 'downloads-row', dataset: { downloadId: item.id } }, mainEl, actionsEl);
        entry = { row, nameEl, subEl, barEl, fillEl, actionsEl, actionKey: '' };
        rowNodes.set(item.id, entry);
      }
      entry.row.dataset.state = item.state;
      if (entry.nameEl.textContent !== item.name) entry.nameEl.textContent = item.name;
      const tip = item.path || item.name;
      if (entry.nameEl.title !== tip) entry.nameEl.title = tip;
      const sub = statusSummary(item);
      if (entry.subEl.textContent !== sub) entry.subEl.textContent = sub;
      if (isActiveState(item.state)) {
        entry.barEl.hidden = false;
        const pct = item.state === 'verifying' ? null : percentOf(item);
        entry.barEl.classList.toggle('is-indeterminate', pct === null);
        entry.fillEl.style.width = pct === null ? '' : `${pct}%`;
      } else {
        entry.barEl.hidden = true;
      }
      const actionKey = `${item.state}|${item.canCancel ? 1 : 0}|${item.path}|${item.name}|${item.modelId}|${remoteFlag}`;
      if (entry.actionKey !== actionKey) {
        entry.actionKey = actionKey;
        renderRowActions(entry.actionsEl, item);
      }
      ordered.push(entry.row);
    }
    // Patch DOM order only when order actually changed so hover/focus stay steady during 120 ms progress ticks.
    const sameOrder = listEl.children.length === ordered.length
      && ordered.every((node, index) => listEl.children[index] === node);
    if (!sameOrder) listEl.replaceChildren(...ordered);
    place(pop, btn, { prefer: 'above', align: 'start', gap: 6 });
  }

  function togglePopover() {
    if (pop?.matches(':popover-open')) {
      closePopover();
      return;
    }
    if (!items.size || !btn.offsetParent) return;
    cancelAutoClear();
    const node = ensurePopover();
    node.showPopover();
    btn.setAttribute('aria-expanded', 'true');
    renderPopover();
    unbindPop?.();
    unbindPop = bindOverlay(node, btn, {
      onReposition: () => {
        if (!node.matches(':popover-open')) return;
        if (!btn.offsetParent) { closePopover(); return; }
        place(node, btn, { prefer: 'above', align: 'start', gap: 6 });
      },
      onClose: () => closePopover(),
      onEscape: () => { closePopover(); btn.focus({ preventScroll: true }); },
      closeOnOutside: true,
      closeOnScroll: false,
    });
  }

  function render() {
    const list = sortedList();
    if (!list.length) {
      if (drawnKey !== 'empty') {
        drawnKey = 'empty';
        btn.hidden = true;
      }
      cancelAutoClear();
      if (pop?.matches(':popover-open')) closePopover();
      return;
    }

    const active = list.filter(item => isActiveState(item.state));
    const failed = list.filter(item => item.state === 'failed');
    let tone = 'done';
    let longText = '';
    let shortText = '';
    let tip = '';

    if (active.length) {
      tone = 'work';
      const known = active.filter(item => item.state === 'downloading' && item.totalBytes > 0);
      let pct = null;
      if (known.length === active.length) {
        const got = known.reduce((sum, item) => sum + item.receivedBytes, 0);
        const total = known.reduce((sum, item) => sum + item.totalBytes, 0);
        if (total > 0) pct = Math.min(100, Math.max(0, Math.round((got / total) * 100)));
      }
      if (active.length === 1) {
        longText = active[0].state === 'verifying' ? 'Verifying…' : (pct !== null ? `Downloading ${pct}%` : 'Downloading…');
        shortText = active[0].state === 'verifying' ? '…' : (pct !== null ? `${pct}%` : '1');
        tip = `${active[0].name} — ${statusSummary(active[0])}`;
      } else {
        longText = pct !== null ? `${active.length} downloading · ${pct}%` : `${active.length} downloading`;
        shortText = pct !== null ? `${active.length} · ${pct}%` : String(active.length);
        tip = active.map(item => `${item.name} — ${statusSummary(item)}`).join('\n');
      }
    } else if (failed.length) {
      tone = 'error';
      longText = failed.length === 1 ? 'Download failed' : `${failed.length} downloads failed`;
      shortText = `${failed.length} failed`;
      tip = failed.map(item => `${item.name}: ${item.error || 'Download failed'}`).join('\n');
    } else {
      tone = 'done';
      longText = list.length === 1 ? '1 download' : `${list.length} downloads`;
      shortText = String(list.length);
      tip = list.map(item => `${item.name} — ${statusSummary(item)}`).join('\n');
    }

    const key = `${tone}|${longText}|${shortText}|${tip}`;
    if (drawnKey !== key) {
      drawnKey = key;
      btn.hidden = false;
      btn.dataset.tone = tone;
      btn.title = `${tip}\nClick to view downloads`;
      btn.setAttribute('aria-label', `${longText}. Click to view downloads`);
      btn.replaceChildren(
        active.length ? el('span', { class: 'spinner', 'aria-hidden': 'true' }) : icon('download'),
        el('span', { class: 'status-words status-long' }, longText),
        el('span', { class: 'status-words status-short' }, shortText),
      );
    }
    if (pop?.matches(':popover-open')) renderPopover();
    scheduleAutoClear();
  }

  function applySpeechDownload(raw) {
    if (!raw?.modelId) return;
    const modelId = String(raw.modelId);
    const id = `speech:${modelId}`;
    const name = speechNames.get(modelId) || modelId;
    if (raw.state === 'cancelled') {
      upsert({ id, state: 'cancelled' });
      return;
    }
    const state = raw.state === 'installed' ? 'done'
      : raw.state === 'error' ? 'failed'
        : raw.state === 'verifying' ? 'verifying'
          : 'downloading';
    upsert({
      id,
      source: 'speech',
      modelId,
      name,
      state,
      receivedBytes: Number(raw.downloadedBytes) || 0,
      totalBytes: Number(raw.totalBytes) || 0,
      error: raw.error ? String(raw.error) : '',
      canCancel: isActiveState(state),
    });
  }

  // Wire all three sources.
  poly.commands.register('mac.download', {
    run: raw => {
      let payload = raw;
      if (typeof raw === 'string') {
        try { payload = JSON.parse(raw); } catch { return false; }
      }
      if (!payload || !payload.id) return false;
      upsert({ ...payload, source: 'native' });
      return true;
    },
  });

  poly.on('download-update', payload => upsert(payload));

  poly.on('speech', event => {
    if (event?.kind === 'download') applySpeechDownload(event);
  });

  // Restore any in-flight voice model downloads after a page reload (local sessions only).
  shell.ready.then(() => {
    if (poly.state.remoteSession?.remote) return;
    poly.get('/api/speech/status').then(status => {
      for (const model of status?.models || []) {
        if (model?.id && model?.name) speechNames.set(String(model.id), String(model.name));
      }
      let renamed = false;
      for (const entry of items.values()) {
        if (entry.source === 'speech' && entry.modelId) {
          const friendly = speechNames.get(entry.modelId);
          if (friendly && friendly !== entry.name) {
            entry.name = friendly;
            renamed = true;
          }
        }
      }
      for (const active of status?.activeDownloads || []) {
        if (active?.state === 'downloading' || active?.state === 'verifying') applySpeechDownload(active);
      }
      if (renamed) render();
    }).catch(() => {});
  });

  return {
    draw: () => { if (pop?.matches(':popover-open')) renderPopover(); },
    close: closePopover,
  };
}
