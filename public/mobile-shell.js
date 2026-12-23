// Phone-first mobile UI shell for paired remote phones (`max-width: 768px`) and the native iOS shell (`poly.app.ios`).
// Strictly inert on desktop Mac `Poly.app` and desktop browsers. Uses `poly.get`/`poly.post` only (never raw `fetch`).
import { poly, shell } from './core.js';
import { age, agentMark, agentName } from './projects.js';

const { el, icon, menu, toast } = poly.ui;
const enc = encodeURIComponent;

// Capture cold-start `?chat=` before `core.js:firstRoute()` strips query parameters.
const INITIAL_HAS_CHAT_PARAM = Boolean(new URLSearchParams(location.search).get('chat'));

const WAITING_META = {
  approval: { label: 'Approval', sub: 'Needs approval', glyph: 'shield' },
  question: { label: 'Question', sub: 'Question waiting', glyph: 'question' },
  limit: { label: 'Limit', sub: 'Usage limit', glyph: 'warning' },
  setup: { label: 'Setup', sub: 'Setup waiting', glyph: 'warning' },
};

const TOUCH_KEYS = [
  { label: 'Esc', seq: '\x1b', aria: 'Escape' },
  { label: 'Tab', seq: '\t', aria: 'Tab' },
  { label: 'Ctrl+C', seq: '\x03', aria: 'Control C' },
  { label: '↑', seq: '\x1b[A', aria: 'Up arrow' },
  { label: '↓', seq: '\x1b[B', aria: 'Down arrow' },
];

function isTailscaleHost() {
  return /\.ts\.net$/i.test(location.hostname || '');
}

function waitingMetaFor(chat) {
  if (chat?.waitingFor && WAITING_META[chat.waitingFor]) return WAITING_META[chat.waitingFor];
  if (chat?.terminalWaiting) return { label: 'Terminal', sub: 'Terminal waiting', glyph: 'terminal' };
  return null;
}

function isNeedsYou(chat) {
  return Boolean(chat?.waitingFor || chat?.terminalWaiting);
}

function isRunningChat(chat) {
  return chat?.status === 'running' || (chat?.subagents || 0) > 0;
}

function formatSyncAge(ms) {
  if (!ms) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 5) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  return `${Math.floor(mins / 60)}h ago`;
}

export function mount() {
  const frame = document.getElementById('shell');
  const center = frame?.querySelector('.center');
  const rightPanel = document.getElementById('panel-right');
  if (!frame || !center) return;

  const phoneMedia = window.matchMedia('(max-width: 768px)');
  let active = false;
  let view = INITIAL_HAS_CHAT_PARAM ? 'chat' : 'inbox'; // 'inbox' | 'chat' | 'revoked'
  let revoked = Boolean(poly.state.remoteRevoked);
  let filter = 'all'; // 'all' | 'needs' | 'running'
  let searchOpen = false;
  let searchQuery = '';
  let projectsLoaded = false;
  let selectedNewProjectId = '';
  let creatingChat = false;
  let lastSyncedAt = Date.now();
  let diffsCount = '';
  let iosMultiMac = true;
  let lastFrontNonChatId = null;
  const unreadIds = new Set(poly.store.get('unread', []) || []);

  // Query iOS paired Macs count so `Switch Mac` hides cleanly when only 1 Mac is paired.
  async function refreshIosHosts() {
    if (!poly.app.ios || typeof window.polyIOS?.hosts !== 'function') return;
    try {
      const list = await window.polyIOS.hosts();
      if (Array.isArray(list)) {
        iosMultiMac = list.length > 1;
        if (revoked) renderInbox();
      }
    } catch { /* keep default */ }
  }

  function shouldEnablePhoneUi() {
    if (poly.app.native) return false;
    if (poly.app.ios) return true;
    return poly.state.remoteSession?.remote === true && phoneMedia.matches;
  }

  function hostDisplayName() {
    return poly.state.remoteSession?.hostName || location.hostname || 'Mac';
  }

  function closeMobileOverlays() {
    if (shell.panelParts.right?.api.isOpen()) shell.panelParts.right.api.toggle();
  }

  // ---- Inbox Home DOM (`#mobile-inbox`) -------------------------------------------------------------------------------
  const inbox = el('section', { id: 'mobile-inbox', class: 'mobile-inbox', 'aria-label': 'Chats' });
  const inboxHeader = el('header', { class: 'mi-header' });
  const inboxBanner = el('div', { class: 'mi-reconnect', role: 'status', hidden: true });
  const inboxSearchBar = el('div', { class: 'mi-search-bar', hidden: true });
  const searchInput = el('input', {
    type: 'search',
    class: 'input mi-search-input',
    placeholder: 'Search chats, projects, branches…',
    autocomplete: 'off',
    'aria-label': 'Search chats',
  });
  const searchClear = el('button', {
    type: 'button',
    class: 'icon-btn mi-search-clear',
    'aria-label': 'Clear search',
    hidden: true,
    onclick: () => {
      searchQuery = '';
      searchInput.value = '';
      searchClear.hidden = true;
      renderInboxBody();
      searchInput.focus();
    },
  }, icon('close'));
  searchInput.addEventListener('input', () => {
    searchQuery = searchInput.value.trim();
    searchClear.hidden = !searchQuery;
    renderInboxBody();
  });
  inboxSearchBar.append(icon('search'), searchInput, searchClear);

  const inboxFilters = el('div', { class: 'mi-filters', role: 'tablist', 'aria-label': 'Filter chats' });
  const inboxBody = el('div', { class: 'mi-body' });
  const inboxFooter = el('footer', { class: 'mi-footer' });
  inbox.append(inboxHeader, inboxBanner, inboxSearchBar, inboxFilters, inboxBody, inboxFooter);
  frame.append(inbox);

  // ---- Mobile Chat Header (`.mc-header`) ------------------------------------------------------------------------------
  const chatHeader = el('header', { class: 'mc-header', 'aria-label': 'Conversation header' });
  const backBtn = el('button', {
    type: 'button',
    class: 'icon-btn mc-back-btn',
    'aria-label': 'Back to inbox',
    onclick: () => goToInbox(),
  }, icon('arrow-left'));
  const chatMarkHost = el('span', { class: 'mc-agent-host' });
  const chatTitleNode = el('span', { class: 'mc-title' }, 'Chat');
  const chatSubNode = el('span', { class: 'mc-sub' });
  const chatTitleWrap = el('div', { class: 'mc-title-wrap' }, chatTitleNode, chatSubNode);

  const diffsBadge = el('span', { class: 'mc-tool-badge', hidden: true });
  const diffsBtn = el('button', {
    type: 'button',
    class: 'mc-tool-btn',
    'aria-label': 'Changes',
    onclick: () => openRightSheet('changes'),
  }, icon('review'), el('span', { class: 'mc-tool-row' }, el('span', { class: 'mc-tool-label' }, 'Diffs'), diffsBadge));

  const filesBtn = el('button', {
    type: 'button',
    class: 'mc-tool-btn',
    'aria-label': 'Files',
    onclick: () => openRightSheet('files'),
  }, icon('folder'), el('span', { class: 'mc-tool-label' }, 'Files'));

  const termBtn = el('button', {
    type: 'button',
    class: 'mc-tool-btn',
    'aria-label': 'Terminal',
    onclick: () => openTerminalSheet(),
  }, icon('terminal'), el('span', { class: 'mc-tool-label' }, 'Term'));

  const moreBtn = el('button', {
    type: 'button',
    class: 'icon-btn mc-more-btn',
    'aria-label': 'More options',
    'aria-haspopup': 'menu',
    onclick: () => openMoreMenu(moreBtn),
  }, icon('more'));

  chatHeader.append(backBtn, chatMarkHost, chatTitleWrap, diffsBtn, filesBtn, termBtn, moreBtn);
  center.prepend(chatHeader);

  // ---- Non-Chat Sheet Bar (shown when a Terminal, Diff, or File tab is in front inside `#panes`) ----------------------
  const sheetBar = el('div', { class: 'mc-sheet-bar', hidden: true });
  const sheetTitle = el('span', { class: 'mc-sheet-title' });
  const sheetNewTerm = el('button', {
    type: 'button',
    class: 'icon-btn mc-sheet-action',
    'aria-label': 'New terminal',
    hidden: true,
    onclick: () => { void poly.commands.run('terminal.new'); },
  }, icon('plus'));
  const sheetClose = el('button', {
    type: 'button',
    class: 'icon-btn mc-sheet-close',
    'aria-label': 'Back to chat',
    onclick: () => returnToChatTab(),
  }, icon('close'));
  sheetBar.append(sheetTitle, el('span', { class: 'spacer' }), sheetNewTerm, sheetClose);
  chatHeader.after(sheetBar);

  // ---- Non-Resizing Terminal Status Strip + Touch Key Bar (Fig 5c) ----------------------------------------------------
  const termStatusStrip = el('div', { class: 'mc-term-status', hidden: true });
  const termStatusPill = el('span', { class: 'mc-term-pill' }, 'Mac size kept · Scroll to pan');
  const termSizeBadge = el('span', { class: 'mc-term-size-badge' }, '');
  termStatusStrip.append(termStatusPill, termSizeBadge);
  sheetBar.after(termStatusStrip);

  const termKeysBar = el('div', { class: 'mc-term-keys', role: 'toolbar', 'aria-label': 'Terminal keys', hidden: true });
  for (const item of TOUCH_KEYS) {
    termKeysBar.append(el('button', {
      type: 'button',
      class: 'btn mc-term-key',
      'aria-label': item.aria,
      onclick: () => sendTouchKey(item.seq),
    }, item.label));
  }
  center.append(termKeysBar);

  // ---- Sticky "Approval waiting · Jump ↓" Pill (Fig 4b) ---------------------------------------------------------------
  const jumpPill = el('button', {
    type: 'button',
    class: 'mc-jump-pill',
    hidden: true,
    onclick: () => jumpToWaitingCard(),
  });
  center.append(jumpPill);

  // ---- Right-Panel Sheet Close Button (Fig 5a & 5b) -------------------------------------------------------------------
  let rightCloseBtn = null;
  function ensureRightSheetClose() {
    if (!rightPanel) return;
    const head = rightPanel.querySelector(':scope > .panel-head');
    if (!head || rightCloseBtn?.parentElement === head) return;
    rightCloseBtn = el('button', {
      type: 'button',
      class: 'icon-btn mc-panel-close',
      'aria-label': 'Close sheet',
      onclick: () => {
        if (shell.panelParts.right?.api.isOpen()) shell.panelParts.right.api.toggle();
      },
    }, icon('close'));
    head.append(rightCloseBtn);
  }

  // ---- Actions & Navigation -------------------------------------------------------------------------------------------
  function setView(nextView) {
    const resolved = revoked ? 'revoked' : nextView;
    if (view === resolved && frame.classList.contains(`mobile-view-${resolved}`)) return;
    view = resolved;
    syncViewClasses();
    if (view === 'inbox' || view === 'revoked') {
      closeMobileOverlays();
      renderInbox();
    } else {
      renderChatHeader();
      syncActiveTabChrome();
      updateJumpPill();
    }
    shell.emit('layout');
  }

  function syncViewClasses() {
    frame.classList.toggle('phone-ui', active);
    document.body.classList.toggle('phone-ui-active', active);
    const effective = revoked ? 'revoked' : view;
    frame.classList.toggle('mobile-view-inbox', active && effective === 'inbox');
    frame.classList.toggle('mobile-view-chat', active && effective === 'chat');
    frame.classList.toggle('mobile-view-revoked', active && effective === 'revoked');
  }

  function syncMode() {
    const next = shouldEnablePhoneUi();
    if (next === active) {
      if (active) {
        renderInbox();
        renderChatHeader();
        syncActiveTabChrome();
      }
      return;
    }
    active = next;
    ensureRightSheetClose();
    syncViewClasses();
    if (active) {
      void refreshIosHosts();
      renderInbox();
      renderChatHeader();
      syncActiveTabChrome();
      updateJumpPill();
    } else {
      jumpPill.hidden = true;
      sheetBar.hidden = true;
      termStatusStrip.hidden = true;
      termKeysBar.hidden = true;
    }
    shell.emit('layout');
  }

  function goToInbox() {
    closeMobileOverlays();
    returnToChatTab();
    setView('inbox');
  }

  function openRightSheet(tabId) {
    if (!poly.state.project) {
      toast('Open a chat in a project first.');
      return;
    }
    // Exit full-pane sheet mode first so `.workspace-full` never hides `#panel-right`.
    if (shell.tabs.view() === 'full') returnToChatTab();
    ensureRightSheetClose();
    const api = shell.panelParts.right?.api;
    if (!api) return;
    if (api.isOpen() && api.active() === tabId) {
      api.toggle();
    } else {
      api.open(tabId);
    }
    syncSheetButtons();
  }

  function activeFrontTab() {
    const list = poly.tabs.list();
    const focusedId = poly.tabs.active();
    if (focusedId) {
      const focused = list.find(tab => tab.id === focusedId && tab.shown && tab.kind !== 'chat');
      if (focused) return focused;
    }
    return list.find(tab => tab.shown && tab.kind !== 'chat') || null;
  }

  function openTerminalSheet() {
    if (!poly.state.project) {
      toast('Open a chat in a project first.');
      return;
    }
    closeMobileOverlays();
    if (poly.tabs.kindInView('terminal')) {
      returnToChatTab();
      return;
    }
    void Promise.resolve(poly.commands.run('terminal.toggle', { focus: false })).then(() => {
      const termId = poly.tabs.active('terminal') || poly.tabs.list().find(tab => tab.kind === 'terminal')?.id || null;
      if (termId) {
        poly.tabs.front(termId);
        if (shell.tabs.view() !== 'full') shell.tabs.setView('full');
        poly.tabs.front(termId);
      }
      syncActiveTabChrome();
    }, shell.fail);
  }

  function returnToChatTab() {
    if (poly.tabs.kindInView('terminal')) {
      poly.tabs.hideKind('terminal');
    }
    shell.tabs.setView('chat');
    const chatTab = poly.tabs.list().find(tab => tab.kind === 'chat');
    if (chatTab) poly.tabs.front(chatTab.id);
    syncActiveTabChrome();
  }

  function visibleTerminalPane() {
    const panes = [...document.querySelectorAll('.wb-term-pane[data-terminal-id]')];
    return panes.find(pane => pane.offsetParent !== null && pane.getClientRects().length > 0) || null;
  }

  async function sendTouchKey(seq) {
    const pane = visibleTerminalPane();
    const termId = pane?.dataset.terminalId || '';
    if (!termId) return;
    try {
      await poly.post(`/api/terminals/${enc(termId)}/write`, { data: seq });
    } catch (error) {
      toast(error?.message || 'Could not send key to terminal.', { error: true });
    }
  }

  async function signOut() {
    try {
      await poly.post('/api/remote-access/sign-out', {});
      if (poly.app.ios && typeof window.polyIOS?.onSessionRevoked === 'function') {
        revoked = true;
        setView('revoked');
        await Promise.resolve(window.polyIOS.onSessionRevoked()).catch(() => {});
        return;
      }
      location.replace('/pair');
    } catch (error) {
      toast(error?.message || 'Could not sign out.', { error: true });
    }
  }

  function openMoreMenu(anchor) {
    const items = [
      { label: 'Settings', run: () => poly.settings.open('remote-access') },
      { label: 'Appearance', run: () => poly.settings.open('appearance') },
    ];
    if (poly.app.ios && typeof window.polyIOS?.backToMacs === 'function') {
      items.push('-', { label: 'Switch Mac', run: () => { void Promise.resolve(window.polyIOS.backToMacs()).catch(shell.fail); } });
    }
    items.push('-', { label: 'Sign out', danger: true, run: () => { void signOut(); } });
    menu(anchor, items);
  }

  // ---- Creating a New Chat --------------------------------------------------------------------------------------------
  function realProjects() {
    return (poly.state.projects || []).filter(p => p && !p.standalone && p.available !== false);
  }

  async function createChatIn(projectId) {
    if (creatingChat) return;
    creatingChat = true;
    try {
      const created = projectId
        ? await poly.post(`/api/projects/${enc(projectId)}/chats`, {})
        : await poly.post('/api/standalone-chat', {});
      if (created?.id) {
        shell.applySummary(created);
        if (!shell.chatSummary(created.id) || !shell.projectById(created.project)) {
          await shell.readProjects();
        }
        await poly.openChat(created.id, { reveal: true, focus: true });
        returnToChatTab();
        setView('chat');
      }
    } catch (error) {
      toast(error?.message || 'Could not create chat.', { error: true });
    } finally {
      creatingChat = false;
    }
  }

  function handleNewChat(anchor, explicitProjectId = null) {
    if (explicitProjectId !== null) {
      void createChatIn(explicitProjectId || null);
      return;
    }
    const projects = realProjects();
    if (projects.length === 0) {
      void createChatIn(null);
      return;
    }
    if (projects.length === 1) {
      void createChatIn(projects[0].id);
      return;
    }
    const items = [
      { heading: 'New chat in project' },
      ...projects.map(project => ({
        label: project.name || 'Project',
        run: () => { void createChatIn(project.id); },
      })),
      '-',
      { label: 'General chat (no project)', run: () => { void createChatIn(null); } },
    ];
    menu(anchor, items);
  }

  // ---- Inbox Data & Rendering (Fig 1 & Fig 2a–c) ----------------------------------------------------------------------
  function collectChats() {
    const rows = [];
    for (const project of poly.state.projects || []) {
      const projName = !project.standalone ? (project.name || '') : '';
      for (const chat of project.chats || []) {
        if (!chat || chat.archived) continue;
        if (chat.empty && !chat.worktree && chat.id !== poly.state.chatId) continue;
        rows.push({
          chat,
          project,
          projectName: chat.projectName || projName,
          branch: chat.checkout?.branch || chat.checkout?.commit || '',
          needsYou: isNeedsYou(chat),
          running: isRunningChat(chat),
          unread: unreadIds.has(chat.id),
        });
      }
    }
    return rows;
  }

  function matchesSearch(item, q) {
    if (!q) return true;
    const hay = [
      item.chat.title,
      item.projectName,
      item.branch,
      agentName(item.chat.agent),
      waitingMetaFor(item.chat)?.label,
    ].filter(Boolean).join(' ').toLowerCase();
    return q.toLowerCase().split(/\s+/).every(word => hay.includes(word));
  }

  function sortByTimeDesc(a, b) {
    const ta = Date.parse(a.chat.updatedAt || a.chat.createdAt || '') || 0;
    const tb = Date.parse(b.chat.updatedAt || b.chat.createdAt || '') || 0;
    return tb - ta;
  }

  function sortByWaitingAsc(a, b) {
    const ta = Date.parse(a.chat.waitingSince || a.chat.updatedAt || '') || 0;
    const tb = Date.parse(b.chat.waitingSince || b.chat.updatedAt || '') || 0;
    return ta - tb;
  }

  async function openInboxChat(chatId) {
    if (unreadIds.has(chatId)) {
      unreadIds.delete(chatId);
      poly.post('/api/unread/read', { chatId }).catch(() => {});
    }
    try {
      await poly.openChat(chatId, { reveal: true, focus: false });
      returnToChatTab();
      setView('chat');
    } catch (error) {
      shell.fail(error);
    }
  }

  function renderWaitingCard(item) {
    const { chat, projectName, branch, unread } = item;
    const meta = waitingMetaFor(chat) || WAITING_META.approval;
    const waitAge = age(chat.waitingSince || chat.updatedAt);

    const card = el('button', {
      type: 'button',
      class: 'mi-card mi-card-waiting',
      dataset: { chat: chat.id },
      onclick: () => openInboxChat(chat.id),
    },
      el('div', { class: 'mi-card-top' },
        agentMark(chat.agent),
        el('span', { class: 'mi-card-title' }, chat.title || 'Untitled chat'),
        unread ? el('span', { class: 'mi-unread-dot', 'aria-label': 'Unread' }) : null,
        icon('chevron-right')),
      el('div', { class: 'mi-card-meta' },
        el('span', { class: 'mi-wait-status' },
          icon(meta.glyph),
          el('span', null, waitAge ? `${meta.label} · ${waitAge}` : meta.label)),
        projectName ? el('span', { class: 'mi-proj-badge' }, projectName) : null,
        branch ? el('span', { class: 'mi-branch' }, icon('branch'), el('span', { class: 'mi-branch-name' }, branch)) : null));
    return card;
  }

  function renderRecentRow(item) {
    const { chat, projectName, branch, running, unread } = item;
    const rowAge = age(chat.updatedAt || chat.createdAt);

    const trail = el('span', { class: 'mi-row-trail' },
      running ? el('span', { class: 'spinner mi-row-spinner', 'aria-hidden': 'true' }) : null,
      !running && unread ? el('span', { class: 'mi-unread-dot', 'aria-label': 'Unread' }) : null,
      rowAge ? el('span', { class: 'mi-row-age' }, rowAge) : null);

    return el('button', {
      type: 'button',
      class: `mi-row${unread ? ' is-unread' : ''}`,
      dataset: { chat: chat.id },
      onclick: () => openInboxChat(chat.id),
    },
      el('span', { class: 'mi-row-mark' }, agentMark(chat.agent)),
      el('div', { class: 'mi-row-main' },
        el('div', { class: 'mi-row-top' },
          el('span', { class: 'mi-row-title' }, chat.title || 'Untitled chat'),
          trail),
        (projectName || branch || running)
          ? el('div', { class: 'mi-row-sub' },
            projectName ? el('span', { class: 'mi-proj-badge' }, projectName) : null,
            branch ? el('span', { class: 'mi-branch' }, icon('branch'), el('span', { class: 'mi-branch-name' }, branch)) : null,
            running ? el('span', { class: 'mi-running-text' }, 'Running') : null)
          : null));
  }

  function renderInboxHeader() {
    const dotTone = revoked ? 'bad' : poly.state.connected ? 'ok' : 'warn';
    const leftNodes = [];
    if (poly.app.ios && typeof window.polyIOS?.backToMacs === 'function') {
      leftNodes.push(el('button', {
        type: 'button',
        class: 'mi-macs-btn',
        onclick: () => { void Promise.resolve(window.polyIOS.backToMacs()).catch(shell.fail); },
      }, icon('chevron-left'), el('span', null, 'Macs')));
    }
    leftNodes.push(
      el('span', { class: `mi-dot mi-dot-${dotTone}`, 'aria-hidden': 'true' }),
      el('span', { class: 'mi-host' }, hostDisplayName()),
    );

    const rightNodes = [];
    if (!revoked) {
      rightNodes.push(
        el('button', {
          type: 'button',
          class: 'icon-btn mi-search-btn',
          'aria-label': 'Search chats',
          'aria-pressed': String(searchOpen),
          onclick: () => {
            searchOpen = !searchOpen;
            inboxSearchBar.hidden = !searchOpen;
            if (searchOpen) searchInput.focus();
            else if (searchQuery) {
              searchQuery = '';
              searchInput.value = '';
              searchClear.hidden = true;
              renderInboxBody();
            }
            renderInboxHeader();
          },
        }, icon('search')),
        el('button', {
          type: 'button',
          class: 'btn btn-primary mi-new-btn',
          onclick: event => handleNewChat(event.currentTarget),
        }, icon('plus'), 'New'),
      );
    }

    inboxHeader.replaceChildren(
      el('div', { class: 'mi-header-left' }, ...leftNodes),
      el('div', { class: 'mi-header-right' }, ...rightNodes),
    );
  }

  function renderInboxBanner() {
    const showReconnect = !revoked && !poly.state.connected;
    inboxBanner.hidden = !showReconnect;
    if (!showReconnect) {
      inboxBanner.replaceChildren();
      return;
    }
    inboxBanner.replaceChildren(
      el('span', { class: 'mi-reconnect-left' },
        el('span', { class: 'spinner', 'aria-hidden': 'true' }),
        el('span', null, 'Reconnecting to Mac…')),
      el('button', {
        type: 'button',
        class: 'btn mi-retry-btn',
        onclick: () => { shell.reconnect?.(); },
      }, 'Retry'),
    );
  }

  function renderInboxFooter() {
    const dotTone = revoked ? 'bad' : poly.state.connected ? 'ok' : 'warn';
    const statusText = revoked
      ? 'Session expired'
      : poly.state.connected
        ? (isTailscaleHost() ? 'Connected · Tailscale' : 'Connected')
        : 'Reconnecting…';
    const syncText = !revoked && !poly.state.connected && lastSyncedAt
      ? `Synced ${formatSyncAge(lastSyncedAt)}`
      : '';

    const left = el('div', { class: 'mi-footer-status' },
      el('span', { class: `mi-dot mi-dot-${dotTone}`, 'aria-hidden': 'true' }),
      el('span', { class: 'mi-footer-label' }, statusText),
      syncText ? el('span', { class: 'mi-footer-time' }, syncText) : null);

    // Fig 2(c): Omit footer Settings button on session-revoked screen because Settings calls would fail 401.
    const right = revoked
      ? null
      : el('button', {
        type: 'button',
        class: 'mi-settings-btn',
        onclick: () => poly.settings.open('remote-access'),
      }, icon('settings'), el('span', null, 'Settings'));

    inboxFooter.replaceChildren(left, right);
  }

  function renderRevokedState() {
    inboxFilters.hidden = true;
    inboxSearchBar.hidden = true;
    const actions = [
      el('button', {
        type: 'button',
        class: 'btn btn-primary mi-cta-btn',
        onclick: () => {
          if (poly.app.ios && typeof window.polyIOS?.pairAgain === 'function') {
            void Promise.resolve(window.polyIOS.pairAgain()).catch(shell.fail);
          } else {
            location.replace('/pair');
          }
        },
      }, icon('refresh'), 'Pair again'),
    ];
    if (poly.app.ios && iosMultiMac && typeof window.polyIOS?.backToMacs === 'function') {
      actions.push(el('button', {
        type: 'button',
        class: 'btn mi-cta-btn',
        onclick: () => { void Promise.resolve(window.polyIOS.backToMacs()).catch(shell.fail); },
      }, icon('monitor'), 'Switch Mac'));
    }
    inboxBody.replaceChildren(
      el('div', { class: 'mi-state-screen' },
        el('div', { class: 'mi-state-icon mi-state-icon-danger' }, icon('alert')),
        el('h2', { class: 'mi-state-title' }, 'Disconnected from Mac'),
        el('p', { class: 'mi-state-desc' }, 'This device’s session was revoked or expired in Settings › Remote Access on your Mac.'),
        el('div', { class: 'mi-state-actions' }, ...actions)),
    );
  }

  function renderEmptyState() {
    inboxFilters.hidden = true;
    const projects = realProjects();
    if (!selectedNewProjectId || !projects.some(p => p.id === selectedNewProjectId)) {
      selectedNewProjectId = projects[0]?.id || '';
    }
    const chosen = projects.find(p => p.id === selectedNewProjectId) || null;
    const projectBtn = projects.length > 0
      ? el('button', {
        type: 'button',
        class: 'mi-project-pill',
        'aria-haspopup': 'menu',
        onclick: event => {
          menu(event.currentTarget, [
            ...projects.map(p => ({
              label: p.name || 'Project',
              checked: p.id === selectedNewProjectId,
              run: () => { selectedNewProjectId = p.id; renderInboxBody(); },
            })),
            '-',
            {
              label: 'General chat (no project)',
              checked: selectedNewProjectId === '',
              run: () => { selectedNewProjectId = ''; renderInboxBody(); },
            },
          ]);
        },
      }, icon('folder'), el('span', null, `Project: ${chosen ? chosen.name : 'General'}`), icon('chevron-down'))
      : null;

    inboxBody.replaceChildren(
      el('div', { class: 'mi-state-screen' },
        el('div', { class: 'mi-state-icon' }, icon('chat')),
        el('h2', { class: 'mi-state-title' }, 'No chats yet'),
        el('p', { class: 'mi-state-desc' }, 'Start a conversation with Claude Code, Codex, Antigravity, or any installed CLI on your Mac.'),
        el('div', { class: 'mi-state-actions' },
          el('button', {
            type: 'button',
            class: 'btn btn-primary mi-cta-btn',
            onclick: event => handleNewChat(event.currentTarget, selectedNewProjectId),
          }, icon('plus'), 'New chat'),
          projectBtn)),
    );
  }

  function renderInboxBody() {
    if (revoked) {
      renderRevokedState();
      return;
    }
    const all = collectChats();
    if (projectsLoaded && all.length === 0) {
      renderEmptyState();
      return;
    }

    const totalNeeds = all.filter(item => item.needsYou).length;
    const totalRunning = all.filter(item => item.running).length;

    inboxFilters.hidden = false;
    const filterChip = (id, label, count = null, tone = '') => el('button', {
      type: 'button',
      role: 'tab',
      class: `mi-filter-pill${filter === id ? ' is-active' : ''}`,
      'aria-selected': String(filter === id),
      onclick: () => { filter = id; renderInboxBody(); },
    },
      el('span', null, label),
      count !== null && count > 0 ? el('span', { class: `mi-filter-count${tone ? ` is-${tone}` : ''}` }, String(count)) : null);

    inboxFilters.replaceChildren(
      filterChip('all', 'All'),
      filterChip('needs', 'Needs you', totalNeeds, 'warn'),
      filterChip('running', 'Running', totalRunning, 'accent'),
    );

    const searched = searchQuery ? all.filter(item => matchesSearch(item, searchQuery)) : all;
    const waitingItems = searched.filter(item => item.needsYou).sort(sortByWaitingAsc);
    const recentItems = (filter === 'running'
      ? searched.filter(item => item.running)
      : searched.filter(item => !item.needsYou)).sort(sortByTimeDesc);

    const sections = [];
    if ((filter === 'all' || filter === 'needs') && waitingItems.length > 0) {
      sections.push(
        el('section', { class: 'mi-section' },
          el('div', { class: 'mi-section-head mi-section-head-warn' },
            el('span', { class: 'mi-section-title' }, icon('warning'), el('span', null, 'Needs you')),
            el('span', { class: 'mi-section-count' }, `${waitingItems.length} waiting`)),
          el('div', { class: 'mi-cards' }, ...waitingItems.map(renderWaitingCard))),
      );
    }

    if ((filter === 'all' || filter === 'running') && recentItems.length > 0) {
      sections.push(
        el('section', { class: 'mi-section' },
          el('div', { class: 'mi-section-head' },
            el('span', { class: 'mi-section-title' }, filter === 'running' ? 'Running' : 'Active & Recent'),
            el('span', { class: 'mi-section-count' }, `${recentItems.length} ${recentItems.length === 1 ? 'chat' : 'chats'}`)),
          el('div', { class: 'mi-group' }, ...recentItems.map(renderRecentRow))),
      );
    }

    if (sections.length === 0) {
      const msg = !projectsLoaded
        ? 'Loading chats…'
        : searchQuery
          ? 'No matching chats'
          : filter === 'needs'
            ? 'No chats need you right now'
            : filter === 'running'
              ? 'No chats are running right now'
              : 'No chats yet';
      sections.push(el('p', { class: 'mi-empty-filter' }, msg));
    }

    inboxBody.replaceChildren(...sections);
  }

  function renderInbox() {
    if (!active) return;
    renderInboxHeader();
    renderInboxBanner();
    renderInboxBody();
    renderInboxFooter();
  }

  // ---- Mobile Chat Header & Sheet Chrome Rendering --------------------------------------------------------------------
  function readDiffsBadgeText() {
    const elBadge = rightPanel?.querySelector('.panel-tab[data-id="changes"] .panel-tab-badge');
    if (elBadge && !elBadge.hidden && elBadge.textContent) return elBadge.textContent.trim();
    return diffsCount;
  }

  function syncSheetButtons() {
    const api = shell.panelParts.right?.api;
    const panelOpen = Boolean(api?.isOpen());
    const panelActive = panelOpen ? api.active() : '';
    diffsBtn.setAttribute('aria-pressed', String(panelActive === 'changes'));
    filesBtn.setAttribute('aria-pressed', String(panelActive === 'files'));
    termBtn.setAttribute('aria-pressed', String(poly.tabs.kindInView('terminal')));
  }

  function renderChatHeader() {
    if (!active) return;
    const chatId = poly.state.chatId;
    const summary = chatId ? shell.chatSummary(chatId) : null;
    const live = poly.state.chat && poly.state.chat.id === chatId ? poly.state.chat : null;
    const agent = live?.turn?.agent || summary?.agent || live?.selection?.agent || null;
    const title = live?.title || summary?.title || 'New chat';

    chatMarkHost.replaceChildren(agent ? agentMark(agent) : icon('chat'));
    chatTitleNode.textContent = title;

    const waitMeta = waitingMetaFor(summary);
    const running = Boolean(live?.status === 'running' || summary?.status === 'running');
    const projName = summary?.projectName || (poly.state.project && !poly.state.project.standalone ? poly.state.project.name : '');

    chatSubNode.dataset.tone = '';
    if (waitMeta) {
      const waitAge = age(summary?.waitingSince || summary?.updatedAt);
      chatSubNode.dataset.tone = 'warn';
      chatSubNode.replaceChildren(waitAge ? `${waitMeta.sub} · ${waitAge}` : waitMeta.sub);
    } else if (running) {
      const runAge = age(summary?.since || summary?.updatedAt);
      chatSubNode.dataset.tone = 'work';
      chatSubNode.replaceChildren(
        el('span', { class: 'spinner mc-sub-spinner', 'aria-hidden': 'true' }),
        el('span', null, runAge && runAge !== 'now' ? `Working · ${runAge}` : 'Working'),
      );
    } else {
      chatSubNode.replaceChildren(projName ? `Ready · ${projName}` : 'Ready');
    }

    const countText = readDiffsBadgeText();
    diffsBadge.textContent = countText;
    diffsBadge.hidden = !countText;
    syncSheetButtons();
  }

  function syncActiveTabChrome() {
    if (!active || view !== 'chat') {
      lastFrontNonChatId = null;
      sheetBar.hidden = true;
      termStatusStrip.hidden = true;
      termKeysBar.hidden = true;
      frame.classList.remove('mobile-term-open');
      return;
    }
    const front = activeFrontTab();
    if (!front) {
      lastFrontNonChatId = null;
      sheetBar.hidden = true;
      termStatusStrip.hidden = true;
      termKeysBar.hidden = true;
      frame.classList.remove('mobile-term-open');
      syncSheetButtons();
      return;
    }
    // Opening a diff, file, or terminal tab from the right-panel sheet dismisses the sheet and expands it full-screen
    // so it fills the mobile viewport cleanly without stacking Chat.
    if (front.id !== lastFrontNonChatId) {
      lastFrontNonChatId = front.id;
      closeMobileOverlays();
      if (shell.tabs.view() !== 'full') shell.tabs.setView('full');
      poly.tabs.front(front.id);
    }
    const isTerm = front.kind === 'terminal';
    sheetBar.hidden = false;
    sheetTitle.textContent = front.title || (isTerm ? 'Terminal' : 'Sheet');
    sheetNewTerm.hidden = !isTerm;
    termStatusStrip.hidden = !isTerm;
    termKeysBar.hidden = !isTerm;
    frame.classList.toggle('mobile-term-open', isTerm);
    if (isTerm) {
      const pane = visibleTerminalPane();
      const cols = pane?.dataset.cols || '';
      const rows = pane?.dataset.rows || '';
      termSizeBadge.textContent = cols && rows ? `${cols}×${rows}` : '';
    }
    syncSheetButtons();
  }

  // ---- Sticky "Approval waiting · Jump ↓" Pill Tracking (Fig 4b) ------------------------------------------------------
  let observedScroller = null;
  let pendingCardEl = null;

  function findFirstPendingCard() {
    const conv = document.getElementById('conversation');
    if (!conv) return null;
    return conv.querySelector('.cards [data-request-id]') || conv.querySelector('[data-request-id]') || null;
  }

  function updateJumpPill() {
    if (!active || view !== 'chat' || !sheetBar.hidden) {
      jumpPill.hidden = true;
      return;
    }
    pendingCardEl = findFirstPendingCard();
    if (!pendingCardEl || !pendingCardEl.isConnected) {
      jumpPill.hidden = true;
      return;
    }
    const scroller = pendingCardEl.closest('.chat-scroll') || document.querySelector('#conversation .chat-scroll');
    if (scroller && scroller !== observedScroller) {
      observedScroller = scroller;
      scroller.addEventListener('scroll', updateJumpPill, { passive: true });
    }
    if (!scroller) {
      jumpPill.hidden = true;
      return;
    }
    const sRect = scroller.getBoundingClientRect();
    const cRect = pendingCardEl.getBoundingClientRect();
    const inView = cRect.height > 0 && cRect.top < sRect.bottom - 36 && cRect.bottom > sRect.top + 24;
    if (inView) {
      jumpPill.hidden = true;
      return;
    }
    const isQuestion = pendingCardEl.classList.contains('question-card');
    const glyph = isQuestion ? 'question' : 'shield';
    const label = isQuestion ? 'Question waiting · Jump' : 'Approval waiting · Jump';
    jumpPill.replaceChildren(icon(glyph), el('span', null, label), icon('arrow-down'));
    jumpPill.hidden = false;
  }

  function jumpToWaitingCard() {
    const target = findFirstPendingCard();
    if (!target) {
      jumpPill.hidden = true;
      return;
    }
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (typeof target.focus === 'function') target.focus({ preventScroll: true });
    setTimeout(updateJumpPill, 350);
  }

  // Watch `#conversation` for pending cards arriving/leaving.
  const convNode = document.getElementById('conversation');
  if (convNode) {
    new MutationObserver(() => {
      if (active && view === 'chat') updateJumpPill();
    }).observe(convNode, { childList: true, subtree: true });
  }

  // ---- Event Subscriptions --------------------------------------------------------------------------------------------
  shell.isMobileInboxOpen = () => active && view !== 'chat';

  phoneMedia.addEventListener('change', syncMode);
  poly.on('remote-session', () => {
    lastSyncedAt = Date.now();
    syncMode();
  });
  poly.on('remote-revoked', () => {
    revoked = true;
    if (!active) syncMode();
    setView('revoked');
  });
  poly.on('deep-link', () => {
    if (!revoked) setView('chat');
  });
  poly.on('index', () => {
    projectsLoaded = true;
    lastSyncedAt = Date.now();
    if (active) {
      renderInbox();
      renderChatHeader();
    }
  });
  poly.on('summary', summary => {
    lastSyncedAt = Date.now();
    if (!active) return;
    if (view !== 'chat') renderInboxBody();
    if (summary?.id === poly.state.chatId) renderChatHeader();
  });
  poly.on('unread', data => {
    if (Array.isArray(data?.ids)) {
      unreadIds.clear();
      for (const id of data.ids) unreadIds.add(id);
      if (active && view !== 'chat') renderInboxBody();
    }
  });
  poly.on('chat', () => {
    if (poly.state.connected) lastSyncedAt = Date.now();
    if (!active) return;
    if (view !== 'chat') {
      renderInboxHeader();
      renderInboxBanner();
      renderInboxFooter();
    } else {
      renderChatHeader();
      updateJumpPill();
    }
  });
  poly.on('route', () => {
    diffsCount = '';
    if (!active) return;
    renderChatHeader();
    syncActiveTabChrome();
    updateJumpPill();
  });
  poly.on('tabs', () => {
    if (!active) return;
    syncActiveTabChrome();
    updateJumpPill();
  });
  poly.on('layout', () => {
    if (!active) return;
    ensureRightSheetClose();
    syncSheetButtons();
    syncActiveTabChrome();
    updateJumpPill();
  });
  poly.on('panel-badge', data => {
    if (data?.id === 'changes') {
      diffsCount = data.text || '';
      if (active) renderChatHeader();
    }
  });
  poly.on('terminal-size', () => {
    if (active) syncActiveTabChrome();
  });

  // Periodic refresh of relative ages (`1m`, `4m`, `Synced 45s ago`) while Inbox or Chat header is visible.
  setInterval(() => {
    if (!active || document.hidden) return;
    if (view !== 'chat') renderInbox();
    else renderChatHeader();
  }, 30_000);

  syncMode();
}
