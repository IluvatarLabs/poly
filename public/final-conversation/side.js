// Agent-session tabs: side chats, History sessions, and sub-agents—each a standalone CLI session talked to through its
// CLI's own mechanism rather than a full Poly chat. Each renders using the main chat's turn renderer (`conversation.js`
// `createTurns`: user bubbles, agent headers, collapsible step folds with "Worked for", replies, and changed files)
// inside `.conversation` and `.composer-place` (`chat.css`), with the shared composer controls whenever the CLI accepts
// input (`composer.js`: rich editor unless "Plain text composer" is enabled, `createIntake` for images/files/long
// pastes, and the configured send shortcut via `sendsBy`).
//
// Side chats open beside the main chat and fork its conversation on the first question (`src/engine.ts`,
// `createSideConversation`), reusing the chat's action cards (`cards.js`). They can target any agent—forking natively
// for the chat's own CLI or starting a fresh session with a switch brief for another—and persist across tab closes
// (`ChatState.sides`), remaining listed alongside sub-agents in the right panel's Agents tab (`poly.background.open`,
// `{ kind: 'side' }`, tab `kind: 'agent'`).
//
// Sub-agents (`mountSubagent`, opened via `background.js` `openItem`) display their CLI transcript (`GET
// /api/chats/:id/subagents/:sub`, `SubagentRecord`) with their task as the opening message when available, polling while
// active. Their header shows the sub-agent name, parent chat, state, and applicable actions (Stop, Open in terminal,
// Open in SITREP). Direct messaging uses each CLI's native path: Codex messages the sub-agent thread directly (`POST
// …/subagents/:sub/message`), while Claude Code continues from the transcript in its own session (`POST
// …/subagents/:sub/session`, `src/engine.ts` `subagentSession`), queuing messages sent while active.
import { asRead, attachedTexts, baseName as coreBaseName, isGenericAcp as coreIsGenericAcp, keepSame, poly as rootPoly, randomId, shell, takeTail, trimChatRecords } from '../core.js';
import { createCards } from '../cards.js';
import { createDraft, joined } from './sending.js';
import {
  autoResizeInput, computeModelSelectPatch, createContextRing, createIntake, createOnChip, createRichBinding, createTaskList, cycleAgentMode, fitBar, followUpMode, followUpRows, putBackParts, readAsUrl, renderAcpSelectors, sendsBy, settingsDefaultsFor, wentBack, whereTreeItems,
} from '../composer.js';
import {
  chosenWord, getCliPermissions, isCliFull, isCliPermissionsStale, isNativePermissionAgent, modeRow, onCliPermissions, ownPlanPicked, permissionItems, refreshCliPermissions,
} from '../final-compose/permissions.js';
import {
  anchorInLog, anchorScrollOffset, chatViews, copySelection, createRail, createSteps, createTurns, pageView, placeIn, preserveCompletingFolds, resolveTranscriptAnchor, sendsNow, transcriptAnchor,
} from '../conversation.js';
import { createChatScroll } from './scroll.js';
import { subagentName } from '../final-frame/agents.js';
import { waitWords } from '../sidebar.js';
import { registerDictationTarget } from '../final-media/controls.js';
import { acpPermissionItems, confirmFull, createPicker } from '../model-picker.js';

const barePath = value => String(value || '').replace(/\/+$/, '');
const baseNameOf = value => { const clean = barePath(value); return clean ? coreBaseName(clean) : ''; };
const AGENT_NAMES = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', opencode: 'OpenCode', kilo: 'Kilo' };
const TERMINAL_AGENTS = new Set(['claude', 'codex', 'antigravity']);
// Open in terminal: Claude Code's, Codex's and Antigravity's own resume, and any other agent's whose `AgentInfo.resume`
// names its CLI's own resume command (the engine's `resume-command` answers from it).
const resumesIn = (view, id) => TERMINAL_AGENTS.has(id) || Boolean(view.agents?.().find(item => item.id === id)?.resume);
const displayAgent = (view, id) => AGENT_NAMES[id] || (id ? view.agentName(id) : '') || '';
// A chat's summary as the page last had it: a side chat's is kept in its project's `sides` (`core.js` `applySummary`).
const summaryOf = (poly, id) => {
  for (const project of (poly.root || poly).state.projects || []) {
    const found = [...(project.sides || []), ...(project.chats || [])].find(item => item.id === id);
    if (found) return found;
  }
  return null;
};
// Default placement for a side chat when the opener does not specify one (`core.js` `placeFor`): follows Settings'
// "Open side chats" (right of the chat by default), mapping legacy "Side by side" / "Tab in same pane" values.
const SIDE_PLACES = new Set(['right', 'left', 'down', 'chat', 'other', 'last']);
const sidePlace = poly => {
  const saved = poly.store.get('side-chat-open', 'right');
  return saved === 'split' ? 'right' : saved === 'tab' ? 'chat' : SIDE_PLACES.has(saved) ? saved : 'right';
};

for (const [id, href] of [['conversation-later-style', './final-conversation/later.css'], ['agent-session-style', './final-conversation/session.css']]) {
  if (document.getElementById(id)) continue;
  const sheet = Object.assign(document.createElement('link'), { id, rel: 'stylesheet', href });
  document.head.append(sheet);
  await new Promise(resolve => { sheet.onload = sheet.onerror = resolve; });
}

// Each open side chat's tab, by its id (`side:<chat>:<side chat>`), in the order opened.
const panes = new Map();

// Persist open side-chat tabs per chat (`side-tabs.<chat>`: `{ id, agent, title }`) so they restore across reloads just
// like open file tabs (`final-files/pane.js` `saveTabs`); entries are dropped when closed or deleted.
const keptKey = parent => `side-tabs.${parent}`;
function keepTab(poly, parent, entry) {
  const kept = (poly.store.get(keptKey(parent), []) || []).filter(item => item?.id && item.id !== entry.id);
  poly.store.set(keptKey(parent), [...kept, entry]);
}
function forgetTab(poly, parent, id) {
  const kept = (poly.store.get(keptKey(parent), []) || []).filter(item => item?.id && item.id !== id);
  poly.store.set(keptKey(parent), kept.length ? kept : undefined);
}
// Detach any open side-chat tab and clear its saved `side-tabs.<parent>` entry on promotion or re-parenting.
const detachSideTab = data => {
  if (!data?.id) return;
  if (data.parentId) forgetTab(rootPoly, data.parentId, data.id);
  for (const open of [...panes.values()]) if (open.id === data.id) open.close();
};
rootPoly.on('side-promoted', detachSideTab); rootPoly.on('side-attached', detachSideTab);
// Shared helper for promoting a side chat to a standalone main chat (`projects.js` `promoteSideChat`).
export async function promoteSideChat(chatId, parentId = null) {
  const { promoteSideChat: promote } = await import('../projects.js');
  return promote(chatId, parentId);
}
// The chat on screen's kept side chats opened again behind its own tab, each in the place it had (`core.js` keeps a tab's
// place by its id); one its chat no longer lists (`ChatState.sides`) is forgotten. `conversation.js` calls it as the chat
// is read.
export function restoreSides(view) {
  const { poly } = view;
  const parent = poly.state.chatId;
  const chat = view.chat();
  if (!parent || chat?.id !== parent || !Array.isArray(chat.sides)) return;
  const kept = (poly.store.get(keptKey(parent), []) || []).filter(item => item?.id);
  const listed = kept.filter(item => chat.sides.some(side => side.id === item.id));
  if (listed.length !== kept.length) poly.store.set(keptKey(parent), listed.length ? listed : undefined);
  for (const item of listed) {
    if ([...panes.values()].some(pane => pane.id === item.id && pane.parent === parent)) continue;
    const side = chat.sides.find(entry => entry.id === item.id);
    createPane(view, parent, item.id, side.title || item.title || 'Side chat', side.agent || item.agent || null, true, null, { front: false });
  }
}

// The chat on screen's side chats, the one in front first, as the app looks first at the active tab
// (`selectedTextChatActions`).
function openPanes(poly) {
  const listed = poly.tabs.list();
  return [...panes.values()].filter(pane => pane.parent === poly.state.chatId && listed.some(tab => tab.id === pane.tab))
    .sort((a, b) => Number(Boolean(listed.find(tab => tab.id === b.tab)?.front)) - Number(Boolean(listed.find(tab => tab.id === a.tab)?.front)));
}

// ⌥⌘S, the palette, `/side`, New Tab's and the header's menus: a new side chat, in `agent` (the chat's own where none
// is named). `send`: a queued message, its first question, the tab named by its first line (the app's
// `openInSideChat`, `displayTitle`), once `take` has taken it off the queue. `id`: a side chat kept from before, opened
// again in its tab.
// Single entry point to open a side chat for `chatId` using `agent` (from `sideAgents(chatId)`, defaulting to the chat's
// active agent when null). Called by `/side`, ⌥⌘S, the command palette, and header/new-tab menus.
export function openSideConversation(chatId, agent = null, where = null) {
  const view = [...chatViews].find(item => item.alive() && item.poly.state.chatId === chatId);
  return view ? view.openSide(agent, null, null, where) : false;
}
// The agents a side chat of `chatId` can be had with, `{ id, name }`, the chat's own first; the list `/side`'s menu shows.
export function sideAgents(chatId) {
  const view = [...chatViews].find(item => item.alive() && item.poly.state.chatId === chatId);
  return view ? view.sideAgents() : [];
}
// Placement when opening a side chat from a notification or thread link: reuse an existing non-main-chat split pane
// ('other') if the parent chat is already split screen, otherwise split beside the main chat (honoring an explicit split
// direction from Settings, defaulting to right) so the main chat and side chat appear together.
function threadSidePlace(poly) {
  const otherPane = poly.tabs.list().some(tab => tab.shown && !poly.tabs.inChatPane?.(tab.id));
  if (otherPane) return 'other';
  const preferred = sidePlace(poly);
  return preferred === 'left' || preferred === 'down' || preferred === 'right' ? preferred : 'right';
}
// A side chat opened in `view`: a new one with `agent`, an open or kept one by `id`, or a queued message sent into one.
export async function openSideIn(view, { send = null, images = [], take = null, agent = null, id = null, title: named = null, where = null, focus = true } = {}) {
  const { poly } = view;
  const parent = poly.state.chatId;
  if (!parent) return false;
  // A queued message's images (`images`, the engine's names of them in the main chat), read before anything is made, so
  // that one that cannot be read leaves the message in its queue and makes no side chat.
  const items = images.length ? await imagesIn(view, parent, images) : [];
  if (id) {
    const open = [...panes.values()].find(pane => pane.id === id);
    if (open) {
      if (open.parent === parent && poly.tabs.has(open.tab)) {
        poly.tabs.front(open.tab);
        if (focus) open.focus();
        return open;
      }
      await open.close();
    }
  }
  const summary = id ? { id, agent, title: named } : await poly.post(view.chatPath(parent, 'side-conversation'), agent ? { agent } : {});
  if (!id && summary?.id) shell.applySummary(summary);
  const count = poly.tabs.list().filter(tab => tab.id.startsWith(`side:${parent}:`)).length + 1;
  const title = String(send ?? '').trim() ? asRead(String(send).trim()).split('\n')[0].slice(0, 80) : summary.title || named || (count === 1 ? 'Side chat' : `Side chat ${count}`);
  // Use the requested agent, or the side chat's own `selection.agent` (never the parent's), for its tab, heading, and box.
  const sideAgent = agent || summary.selection?.agent || summary.agent || view.chat()?.turn?.agent || view.chat()?.last?.agent || null;
  const pane = createPane(view, parent, summary.id, title, sideAgent, Boolean(id), null, { where, focus });
  // A queued message leaves the queue before it is sent here, so it is never in both (the app's `transfer`).
  if (take) await take();
  if (send || items.length) await pane.send(send || '', items);
  return pane;
}

// The images of a queued message, kept by the engine in the chat `chatId`, as their bytes, each with the name it had: so
// they go to a side chat as a pasted image goes from its box (`composer.js` `createIntake`, `upload`), kept again there.
async function imagesIn(view, chatId, images) {
  return Promise.all(images.map(async ({ file, name }) => {
    const blob = await (await view.poly.raw(`${view.chatPath(chatId, 'images')}/${view.enc(file)}`)).blob();
    return { name: name || 'image', type: blob.type, url: await readAsUrl(blob) };
  }));
}

// Reopen a saved side chat from History, a notification, or anywhere outside the active chat cleanly:
// opens the parent chat first if needed, restores kept side tabs synchronously to avoid races, and fronts or opens the
// side chat tab in its preferred placement.
export async function reopenSideChat(poly, { parentId = null, sideId, agent = null, title = null, where = null, focus = true }) {
  if (!sideId) return null;
  if (parentId) {
    if (poly.state.chatId !== parentId) {
      try { await poly.openChat(parentId, { reveal: true, focus: false }); } catch { /* fall through to standalone session tab */ }
    }
    let view = [...chatViews].find(item => item.alive() && item.poly.state.chatId === parentId);
    if (!view) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      view = [...chatViews].find(item => item.alive() && item.poly.state.chatId === parentId);
    }
    if (view) {
      restoreSides(view);
      const resolvedWhere = where === 'thread' ? { place: threadSidePlace(view.poly) } : where;
      return openSideIn(view, { id: sideId, agent, title, where: resolvedWhere, focus });
    }
  }
  const open = [...panes.values()].find(pane => pane.id === sideId);
  if (open && poly.tabs.has(open.tab)) {
    poly.tabs.front(open.tab);
    if (focus) open.focus();
    return open;
  }
  const session = { id: sideId, folder: '', connection: null, chat: null };
  const view = pageView(session);
  return createPane(view, null, sideId, title || 'Side chat', agent, true, value => { session.chat = value; }, { focus });
}

// Open a History entry directly as an interactive agent-session tab without importing it as a Poly chat (`POST
// /api/history/open`). Renders using page-level services (`pageView`) so it works in any pane whether or not a chat is
// open, shows the existing conversation, and sends directly to the resumed CLI session. Re-opening an already-open
// session brings its tab to the front. If a Poly chat already owns the session (HTTP 409), surfaces the engine message
// (History offers "Open chat" for that case).
export async function openHistorySession(poly, { agent, id, folder, connection = null, title = null }) {
  // The session's own folder and machine, which its file links are read in (`pageView`), whatever project is in front.
  const session = { id: null, folder, connection, chat: null };
  const view = pageView(session);
  let summary;
  try { summary = await view.poly.post('/api/history/open', { agent, id, folder, ...(connection ? { connection } : {}) }); }
  catch (error) { view.fail(error); return null; }
  session.id = summary.id;
  // Re-opening an already-open History session reveals it in the active workspace: tabs are scoped to the chat that was
  // active when opened (`core.js` `openTab`), so a tab parked under another chat is not visible; close the hidden tab and
  // reopen it in the active pane, whose box opens with the draft it kept.
  const open = [...panes.values()].find(pane => pane.id === summary.id);
  if (open && view.poly.tabs.list().some(tab => tab.id === open.tab)) { view.poly.tabs.front(open.tab); open.focus(); return open; }
  if (open) await open.close();
  const resolvedAgent = summary.selection?.agent || summary.agent || agent;
  const sessionTitle = summary.title || title || `${displayAgent(view, resolvedAgent) || 'Agent'} session`;
  const pane = createPane(view, null, summary.id, sessionTitle, resolvedAgent, true, value => { session.chat = value; });
  pane.session = { agent: resolvedAgent, id };
  return pane;
}

// Coordinate importing a History session whose tab is currently open (`final-sidebar/history.js` `importSession`).
// Because the engine migrates the session into a Poly chat and removes the standalone tab entry (`continueSession`,
// `discardChat`), pause tab reloads while the import runs to avoid a spurious 404; close the tab on success, or resume
// reading if the import fails.
export async function importingSession({ agent, id }, ask) {
  const pane = [...panes.values()].find(item => item.session?.agent === agent && item.session?.id === id);
  if (!pane) return ask();
  pane.held = true;
  let answer;
  try { answer = await ask(); }
  catch (error) { pane.held = false; pane.refresh(); throw error; }
  await pane.close();
  return answer;
}

// Ask in side chat: the selection into an open side chat that is not answering, else a new one, as Add to chat puts it
// into the chat's box (the app's `onOpenSideChat`, which reuses an idle side chat tab before it opens one).
export async function askInSideConversation(view, text) {
  const pane = openPanes(view.poly).find(item => !item.busy()) || await openSideIn(view);
  if (!pane) return false;
  view.poly.tabs.front(pane.tab);
  pane.insert(text);
  return true;
}

// Focus Side Chat: the keyboard into the box of the side chat in front (the app's `focusSideChat`).
export function focusSideConversation(view) {
  const pane = openPanes(view.poly)[0];
  if (!pane) return false;
  view.poly.tabs.front(pane.tab);
  pane.focus();
  return true;
}

// ---- What every agent-session tab is made of ---------------------------------------------------------------------------

// "Open in terminal": the CLI's own command that resumes the session (the engine's `resume-command`, `ask`'s answer), run
// in a terminal tab of the chat (`options`: what it opens with), or copied where `here` is false, the session's machine
// not the chat's.
async function resumeInTerminal(poly, ask, { here = true, options = () => ({}) } = {}) {
  try {
    const answer = await ask();
    const command = String(answer?.terminalCommand || answer?.command || '').trim();
    if (!command) throw new Error('Nothing to resume yet');
    if (here) { await poly.workbench.terminal({ command, ...options(answer) }); return; }
    await navigator.clipboard.writeText(command);
    poly.ui.toast('Resume command copied.');
  } catch (error) { shell.fail(error); }
}

// A view over the page's own, with its own fields (defined, since the page's `poly.state` is a getter).
const over = (base, fields) => Object.create(base, Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, { value, writable: true, enumerable: true }])));

// The turns' composer in an agent session: the names of models alone, read from the page's own picker, which knows every
// agent's list; nothing of Continue or of a send, which a session does not offer (`createTurns`' `session`).
const namesOf = view => ({
  picker: {
    modelName: (agent, model) => (view.poly.root?.composer || view.poly.composer)?.picker?.modelName?.(agent, model) || model,
    names: () => (view.poly.root?.composer || view.poly.composer)?.picker?.names?.() ?? '',
  },
  pending: () => null, busy: () => false, selection: () => ({}),
});

// Its machine by name, as `core.js` `readChat` names it.
const there = view => (view.connection() ? `&connection=${view.enc(view.connection())}` : '');
const sessionPage = (view, id, query = '') => view.poly.get(`${view.chatPath(id)}?window=1&limit=200${there(view)}${query}`);

// The live window follows the main chat's tail. After a long absence, skip straight to the newest page unless a
// pending send needs its delivery record. The engine applies a side chat's first selection floor even after that
// selection rolls out of the window. History sessions include their import.
async function sessionTail(view, id, current, side, pending = false) {
  const after = current.records.at(-1)?.seq || 0;
  let replace = !after;
  let page = await sessionPage(view, id, after ? `&after=${after}` : '');
  if (after && page.more && !pending) { page = await sessionPage(view, id); replace = true; }
  // A busy remote holder can still be on the previous engine until it next detaches.
  let firstSeq = page.firstSeq ?? current.firstSeq;
  if (side && !firstSeq) {
    let cursor = 0;
    do {
      const start = await sessionPage(view, id, `&after=${cursor}`);
      firstSeq = start.records.find(record => record.type === 'selection')?.seq;
      if (!start.more || !start.records.length || start.records.at(-1).seq <= cursor) break;
      cursor = start.records.at(-1).seq;
    } while (!firstSeq);
    if (!firstSeq) throw new Error('Could not find the start of this session.');
  }
  if (!page.firstSeq && firstSeq) {
    page.records = page.records.filter(record => record.seq >= firstSeq);
    if (replace) page.more = page.records[0]?.seq > firstSeq;
  }
  const result = { records: current.records, more: current.more, firstSeq, indexed: Boolean(page.firstSeq), catchingUp: !replace && page.more };
  takeTail(result, page, replace);
  return result;
}

// The conversation of an agent session in the chat's own containers: a scroll area, its column, the log and the cards
// under it, drawn by the chat's own `createTurns` (`render`, below, is what the chat's `render` does with it: the turns,
// the running one among them, the last reply marked). It follows the end while the reader is there, as the chat does.
function sessionLog(view, { steps, cards = null, placeKey = null, waiting = () => ({}) }) {
  const { make, setChildren } = view;
  const section = make('section', 'conversation');
  section.setAttribute('aria-label', 'Conversation');
  const scroller = make('div', 'chat-scroll');
  // Its place is kept here, by the message at its top or its end, across a move of its tab too (`tab-moved`, below): the
  // panes leave it alone (core.js `putScrollsBack`).
  scroller.dataset.keepsPlace = '';
  const column = make('div', 'chat-column');
  const log = make('div', 'chat-log');
  log.setAttribute('role', 'log');
  log.setAttribute('aria-label', 'Conversation messages');
  const tail = make('div', 'chat-tail');
  if (cards) tail.append(cards.node);
  column.append(log, tail);
  scroller.append(column);
  section.append(scroller);
  const loading = make('div', 'chat-loading');
  loading.style.cssText = 'position:absolute;inset-inline:0';
  loading.hidden = true;
  section.append(loading);
  let records = [];
  // Like Orca's separate history window: the reader can park on an older range while the live tail rolls on.
  // Only the first page of a Claude continuation is preceded by the sub-agent's own native transcript.
  let latest = { records: [] }, history = null, prefix = [];
  const visible = () => history || latest;
  const hasLater = () => Boolean(history && history.records.at(-1)?.seq < latest.records.at(-1)?.seq);
  let disposed = false, generation = 0, seeking = false;
  function cancelRead() { generation++; seeking = false; loading.hidden = true; }
  let empty = null;
  // Track scroll position with the shared chat scroll controller (`final-conversation/scroll.js`): top visible message +
  // offset/text-line anchor (`placeIn`) or `'end'` when following. Persist under `placeKey()` so background tabs and
  // pane moves restore cleanly.
  let place = (placeKey && view.poly.store.get(placeKey(), null)) || 'end';
  let shown = false;
  let saving = 0;
  let prevFirstSeq = null;
  const anchor = at => anchorInLog(log, at?.id);
  const target = () => {
    const node = anchor(place);
    return node ? anchorScrollOffset(scroller, node, place) : place?.top ? 0 : scroll.endOffset();
  };
  function savePlaceLater() {
    if (!placeKey) return;
    clearTimeout(saving);
    saving = setTimeout(() => view.poly.store.set(placeKey(), place), 300);
  }
  function placeNow(keepMessage = false) {
    if (!keepMessage && scroll.isFollowing() && !hasLater()) return 'end';
    const held = transcriptAnchor(log, scroller);
    return held ? { ...placeIn(held.node, scroller.getBoundingClientRect().top), id: held.id, seq: Number(held.node.dataset.seq) || undefined } : 'end';
  }
  function putBack() {
    if (place === 'end') scroll.take(); else scroll.leave();
    scroll.restore(target);
  }
  const navigated = () => { if (seeking) cancelRead(); scroll.navigate(); };
  // Folded work can occupy less than a screen, even in a huge turn. Wheel and page keys still move by a page
  // when WebKit cannot scroll. Loading alone must never trigger a top/bottom loop on such a page.
  function nearEdge(older) {
    if (!latest.id || disposed || !loading.hidden || !scroller.clientHeight) return;
    if (older ? visible().more && scroller.scrollTop < 120 : hasLater() && scroll.fromEnd() < 120) void readPage(older);
  }
  function fill() {
    if (disposed || !loading.hidden || !scroller.clientHeight || !visible().more || scroll.endOffset() > 1) return;
    if (hasLater() && log.getBoundingClientRect().height) return;
    void readPage(true, null, true);
  }
  const scroll = createChatScroll(scroller, {
    hasEarlier: () => Boolean(visible().more),
    hasLater,
    onUserScroll: ({ goingUp }) => {
      if (!shown || scroll.isRestoring()) return;
      place = placeNow();
      nearEdge(goingUp);
      savePlaceLater();
    },
    onWheelEdge: event => {
      if (seeking) cancelRead();
      nearEdge(event.deltaY < 0);
    },
    onKeyEdge: (_event, isUp) => {
      if (seeking) cancelRead();
      nearEdge(isUp);
    },
    onHide: () => {
      clearTimeout(saving);
      if (placeKey) view.poly.store.set(placeKey(), place);
      shown = false;
    },
    onRestore: ({ reason }) => {
      if (reason === 'shown') {
        if (!shown && log.childElementCount) { shown = true; putBack(); }
        fill();
        return;
      }
      if (shown && log.childElementCount && !scroll.isRestoring()) putBack();
    },
    onHeightShrinkFollowing: () => {
      scroll.writeScroll(() => { scroller.scrollTop = scroll.endOffset(); });
    },
    holdsEnd: () => shell.phone,
    onProgrammaticScroll: () => {
      if (!scroll.isRestoring() && shown) {
        place = placeNow();
        savePlaceLater();
      }
    },
  });
  // Exclusive seq cursors move in either direction. A jump reads directly around its message instead of walking
  // across the missing pages. Never let an obsolete read move a different session or pull a sender off the end.
  async function readPage(older, jump = null, automatic = false) {
    const { id, firstSeq } = latest;
    const prior = visible();
    const cursor = prior.records.at(older ? 0 : -1)?.seq;
    if (!id || disposed || (!cursor && !jump)) return;
    const ticket = ++generation;
    seeking = Boolean(jump);
    loading.style.top = older ? '8px' : '';
    loading.style.bottom = older ? '' : '8px';
    loading.hidden = false;
    try {
      const message = jump?.id?.replace(/^message-/, '');
      const native = message && prefix.some(record => record.id === message);
      const seek = jump?.seq > 0 ? `before=${jump.seq + 1}` : `messageId=${view.enc(message || '')}`;
      const query = native ? `after=${(firstSeq || 1) - 1}` : jump ? seek : `${older ? 'before' : 'after'}=${cursor}`;
      let page = await sessionPage(view, id, `&${query}`);
      if (ticket !== generation) return;
      // Old holders lack message lookup. Resolve a pre-upgrade saved place one bounded page at a time.
      while (jump && !jump.seq && !native && !page.firstSeq && !page.records.some(record => record.id === message)) {
        const before = page.records[0]?.seq;
        if (!page.more || !before || before <= (firstSeq || 1)) return;
        page = await sessionPage(view, id, `&before=${before}`);
        if (ticket !== generation || page.records[0]?.seq >= before) return;
      }
      const rows = page.records.filter(row => !firstSeq || row.seq >= firstSeq);
      if (!jump && cursor !== visible().records.at(older ? 0 : -1)?.seq) return;
      if (!jump && (!rows.length || (older ? rows.at(-1).seq >= cursor : rows[0].seq <= cursor))) throw new Error('Could not read the next page of this conversation.');
      if (!rows.length) return;
      let joined = jump ? rows : older ? rows.concat(prior.records) : prior.records.concat(rows);
      if (jump && !native && rows.at(-1).seq < latest.records.at(-1)?.seq) {
        const next = await sessionPage(view, id, `&after=${rows.at(-1).seq}`);
        if (ticket !== generation) return;
        joined = joined.concat(next.records);
      }
      const kept = trimChatRecords(joined, older ? 'older' : 'newer');
      if (automatic && kept !== joined && log.getBoundingClientRect().height > 0) return;
      if (!jump && !automatic && scroller.clientHeight) place = placeNow(true);
      history = { records: kept, more: !native && kept[0].seq > (firstSeq || 1), importedTurn: page.importedTurn || prior.importedTurn };
      if (jump) place = jump;
      if (jump?.seq && !native) {
        const item = kept.find(record => record.seq === jump.seq);
        if (item?.turn && item.role !== 'user') turns.opened.set(`fold:${item.turn}`, true);
      }
      render();
      // A single oversized record can displace the entire preceding window.
      if (!anchor(place)) place = older && !jump && !hasLater() ? 'end' : { top: !older || Boolean(jump) };
      putBack();
      if (automatic) requestAnimationFrame(fill);
    } catch (error) {
      if (ticket === generation) view.fail(error, () => { if (ticket === generation) readPage(older, jump); });
    } finally {
      if (ticket === generation) { seeking = false; loading.hidden = true; }
    }
  }
  const turns = createTurns(view, { steps, composer: namesOf(view), cards, render: opts => render(opts), session: true });
  // Keep every prompt on the rail, including prompts inside an import. A native sub-agent's records have no Poly
  // navigation index, so retain the existing preview from its transcript.
  const rail = createRail(view, {
    scroller, log,
    rows: async () => {
      const indexed = latest.indexed && latest.more;
      const messages = (indexed ? prefix : records).filter(record => record.type === 'message');
      const byId = new Map(messages.map(record => [record.id, record]));
      const replies = new Map();
      for (const record of messages) if (record.turn && record.role === 'assistant' && !record.displayOnly && (record.text || '').trim()) replies.set(record.turn, record.text);
      if (indexed) {
        const rows = await view.poly.get(`${view.chatPath(latest.id, 'navigation')}?window=1&all=1`);
        return messages.filter(record => record.role === 'user').map(record => ({ message: record.id, text: record.text, reply: replies.get(record.turn) })).concat(rows);
      }
      return [...log.querySelectorAll('.message-user[id]')].map(node => {
        const message = node.id.replace(/^message-/, '');
        const record = byId.get(message);
        return record ? { message, text: record.from?.text ?? record.text, reply: replies.get(record.turn) }
          : { message, text: node.querySelector('.message-text')?.textContent || node.textContent };
      });
    },
    // A jump is the person's navigation: it cancels any pending restore and releases bottom-follow.
    reveal: async id => {
      const at = { id: `message-${id}`, offset: 0 };
      cancelRead();
      if (!anchor(at)) await readPage(true, at);
      const target = anchor(at);
      if (target) navigated();
      return target;
    },
  });
  section.append(rail.node);
  let railKey = '';
  function render(opts = null) {
    const range = visible();
    records = prefix.length && !range.more ? prefix.concat(range.records) : range.records;
    const chat = range.importedTurn ? { ...view.chat(), importedTurn: range.importedTurn } : view.chat();
    const current = !hasLater();
    const live = current && chat?.status === 'running' ? chat.turn : null;
    const nearEnd = !opts?.keepAnchor && shown && scroll.isFollowing() && current;
    const top = scroller.scrollTop;
    const height = scroller.scrollHeight;
    const firstNow = records[0]?.seq ?? null;
    const held = !nearEnd && shown ? transcriptAnchor(log, scroller) : null;
    if (!nearEnd && shown) preserveCompletingFolds(log, scroller, scroll, turns, held, live?.id || null);
    const entries = turns.turnsOf(records, chat);
    if (live && !entries.some(entry => entry.id === live.id)) {
      entries.push({ id: live.id, agent: live.agent, model: live.model || null, effort: null, cause: null, at: live.startedAt, prompt: null, items: [], end: null, reported: false, files: new Map(), switched: null });
    }
    const last = entries.findLast(entry => !entry.loose) || null;
    const kids = entries.map(entry => {
      if (entry.loose) return turns.cached(entry.loose, () => (entry.loose.type === 'checkout' ? turns.handoffNode(entry.loose) : entry.loose.keys ? turns.keyLine(entry.loose, entry.tip) : turns.noteNode(entry.loose)));
      try { return turns.drawTurn(entry, chat, live, current && entry === last); } catch (error) { return turns.failedTurn(entry, error); }
    });
    // Messages handed to the running agent and not yet consumed ("Waiting"), followed by any in-flight send ("Sending…"),
    // rendered identically to the main chat (`conversation.js` `waitingAtEnd`).
    const pending = waiting();
    const end = turns.waitingAtEnd({ records: latest.records, queued: pending.queued, sending: pending.sending, takeBack: pending.takeBack, sendNow: pending.sendNow });
    if (current) kids.push(...end.nodes);
    if (end.settled) pending.settled?.();
    else if (current && pending.sending && !end.listed) kids.push(turns.sendingNode(pending.sending));
    if (!kids.length && empty && !range.more && current) kids.push(empty);
    setChildren(log, kids);
    turns.prune(new Set(entries.map(entry => entry.id)), new Set(records.map(record => record.seq)));
    log.querySelector('.last-reply')?.classList.remove('last-reply');
    if (current) [...log.querySelectorAll('.message-reply')].filter(node => !node.closest('.turn-fold, .turn-live')).at(-1)?.classList.add('last-reply');
    if (live && !turns.ticking()) turns.tick();
    // The first drawing in sight puts the reader back where they were; after it, follow the end only while `following`,
    // otherwise anchor the visible message cleanly without jumping on below-viewport chunks.
    if (scroller.clientHeight && !shown && kids.length) {
      shown = true;
      putBack();
    } else if (scroll.isRestoring()) {
      /* restore places it on its next frame */
    } else if (nearEnd) {
      scroll.writeScroll(() => { scroller.scrollTop = scroll.endOffset(); });
    } else if (held) {
      if (!scroll.stay(held, h => resolveTranscriptAnchor(log, h)) && firstNow !== null && prevFirstSeq !== null && firstNow < prevFirstSeq) {
        scroll.writeScroll(() => { scroller.scrollTop = top + (scroller.scrollHeight - height); });
      }
    } else if (firstNow !== null && prevFirstSeq !== null && firstNow < prevFirstSeq) {
      scroll.writeScroll(() => { scroller.scrollTop = top + (scroller.scrollHeight - height); });
    }
    scroll.syncMetrics();
    prevFirstSeq = firstNow;
    // Refresh previews on new messages and completed turns, never just because a history page moved.
    const key = latest.indexed && latest.more ? `${latest.id}:${chat?.status}:${latest.records.findLast(row => row.type === 'message' || row.type === 'turn-end')?.seq}`
      : `${log.querySelectorAll('.message-user[id]').length}:${records.at(-1)?.seq ?? 0}`;
    if (key !== railKey) { railKey = key; rail.update().catch(() => {}); } else rail.place();
  }
  function toEnd() {
    cancelRead();
    place = 'end';
    if (history) {
      history = null;
      scroll.take();
      render();
    }
    scroll.toEnd();
  }
  return {
    node: section, scroller,
    revealCard: node => scroll.revealCard(node),
    writeScroll: fn => scroll.writeScroll(fn),
    set(next, state = null, before = []) {
      const id = state?.chat?.id;
      const opened = id && !latest.id;
      if (id !== latest.id) { cancelRead(); history = null; prevFirstSeq = null; turns.reset(); }
      else if (id && scroll.isFollowing() && loading.hidden && next.at(-1)?.seq !== latest.records.at(-1)?.seq) history = null;
      else if (id && !scroll.isFollowing() && !history && latest.records.length && latest.records[0].seq !== next[0]?.seq) history = latest;
      latest = { id, records: next, more: state?.more, firstSeq: state?.firstSeq, indexed: state?.indexed, importedTurn: state?.chat?.importedTurn };
      prefix = before;
      render();
      if (opened && place?.id && !anchor(place)?.getBoundingClientRect().height) void readPage(true, place);
      else if (opened) fill();
    },
    // What stands in the log while nothing has been said.
    setEmpty(node) { empty = node; },
    render,
    toEnd,
    dispose: () => {
      disposed = true;
      cancelRead();
      scroll.dispose();
      clearTimeout(saving);
      if (placeKey) view.poly.store.set(placeKey(), place);
      turns.dispose(); rail.dispose();
    },
  };
}

// The chat's own box for an agent session (`composer.js` `createComposer`'s parts and classes): its text in the rich
// editor (`final-compose/rich.js` `mountRich`) unless Settings › General's "Plain text composer" is on, the textarea under
// it keeping the message; + and what it takes in by the chat's `createIntake`; Return as the send key in force says
// (`sendsBy`), ⇧Return a new line; the round Send, Stop beside it where `onStop` stops a running turn, as the chat's box
// has them. `chatOf`: the chat its images are kept in; `agent`: whose mention a file dragged from Files becomes. `onSend({
// text, items, upload, queue })` sends, or queues; the box empties once it has. `session`, the session's state
// (`ChatState`), whose queue stands over the box as the chat's does over its own (`followUpRows`); while its turn runs
// Return steers it or queues as Settings' "Follow-up behavior" says and Tab does the other, as in the chat's box; `waits`:
// what is sent now waits whatever the setting (a sub-agent that runs); `held`: its tab is sending something else, and the
// box keeps what is in it till that has gone.
function sessionBox(view, { placeholder, label, agent = null, chatOf, sessionChat = null, onSend, onStop = null, running = () => false, session = () => null, waits = () => false, held = () => false, withControls = false, onlyAgent = null, inProject = true, onAgentChange = null, waiting = () => [], keepsDraft = false }) {
  const { poly, make, button, svg } = view;
  let attachments = [];
  let pending = false;
  let rich = null;
  let sel = {
    agent: agent || poly.state.settings?.start?.agent || 'claude',
    model: null, effort: null, speed: null, approval: 'cli', access: 'edit', plan: false, options: {},
  };
  const place = make('section', 'composer-place');
  place.setAttribute('aria-label', 'Message');
  const node = make('div', 'composer');
  const form = make('form', 'composer-box');
  const dropHint = make('div', 'drop-hint', 'Drop to attach');
  dropHint.hidden = true;
  const strip = make('div', 'composer-attachments');
  strip.hidden = true;
  const input = make('textarea', 'composer-input');
  input.rows = 2;
  input.spellcheck = true;
  input.setAttribute('autocomplete', 'off');
  input.placeholder = placeholder;
  input.setAttribute('aria-label', label);
  // What is in the box is kept as the chat's box keeps its own, and a message sent from it goes the same way (`sending.js`
  // `createDraft`): through a tab closed, a page opened again, which a phone does by itself, and a side chat made a chat of
  // its own. A sub-agent's box keeps none (`keepsDraft`): its words stay in it until they are taken.
  const draft = keepsDraft ? createDraft({
    store: poly.store, key: () => `draft:${chatOf()}`, text: () => input.value, items: () => attachments,
    set(text, items) { attachments = items; intake.drawAttachments(); setText(text); },
    restore: restoreAhead, records: () => poly.state.records, followUps: () => followUps(), done: answered,
  }) : null;
  const files = make('input');
  Object.assign(files, { type: 'file', multiple: true, hidden: true });
  const attach = button('icon-btn', '', () => (poly.app.native ? intake.pickFiles() : files.click()));
  attach.append(svg('plus'));
  attach.title = 'Attach files and folders';
  attach.setAttribute('aria-label', attach.title);
  const stopButton = button('round-btn stop-btn', '', () => {
    if (pending && flight?.cancellable) cancel();
    else onStop?.();
  });
  stopButton.dataset.mode = 'stop';
  stopButton.append(svg('stop'));
  stopButton.hidden = true;
  const action = make('button', 'round-btn');
  action.type = 'submit';
  action.dataset.mode = 'send';
  action.append(svg('send'));
  const bar = make('div', 'composer-bar');
  const controls = make('div', 'composer-controls');
  const actions = make('div', 'composer-actions');
  // The context used, the main box's ring (`composer.js` `createContextRing`), of this session's own agent.
  const context = createContextRing({ make, isAcp: id => Boolean(view.isAcp?.(id)) });
  controls.append(attach);
  actions.append(context.node, stopButton, action);
  bar.append(controls, actions);
  const status = make('p', 'session-status');
  status.setAttribute('role', 'status');
  status.hidden = true;
  form.append(dropHint, strip, input, bar, files);
  const queue = make('section', 'follow-up-list');
  queue.setAttribute('aria-label', 'Queued follow-up inputs');
  queue.hidden = true;
  // The session's own task list over its box, drawn as the chat's (`composer.js`, `createTaskList`).
  const tasks = createTaskList({ make, button, svg, chat: session });
  node.append(tasks.node, queue, form, status);
  place.append(node);
  const hasMessage = () => Boolean(input.value.trim()) || attachments.length > 0;
  const say = words => { status.textContent = words || ''; status.hidden = !words; };

  // Composer controls (model/agent picker, effort/speed, the agent's own permission modes, Codex's Plan) wired directly to
  // the side chat / agent session's `/api/chats/:id/select` endpoint, as the message box's (`composer.js`
  // `permissionItems`), displaying live CLI default permissions.
  let picker = null;
  let drawPerms = () => {};
  let cycleMode = () => false;
  let syncSelection = () => {};
  let offCliPerms = null;
  let destroyBarObserver = null;
  // What the phone draws its own button and Chat options from (`mobile-box.js`), as the chat's box gives it.
  let box = null;
  if (withControls) {
    offCliPerms = onCliPermissions(() => { picker?.update(); drawPerms(); });
    const cliScope = () => ({ connection: view.connection?.() || poly.state.project?.connection || null, projectId: poly.state.project?.id || null, chatId: chatOf() || null });
    const cliPermissions = targetAgent => (isNativePermissionAgent(targetAgent) ? getCliPermissions(poly, targetAgent, cliScope()) : null);
    const permissionWord = make('span', 'permission-word');
    const permissions = button('composer-chip permissions', '', () => openPermissions());
    permissions.append(svg('approval'), permissionWord, svg('chevron-down'));
    permissions.setAttribute('aria-haspopup', 'menu');
    const planMode = createOnChip(view, 'plan-mode', 'list', 'Plan', 'Plan mode: turn off', () => saveSelection({ plan: false }));
    const fit = () => fitBar(bar, controls);
    let fitFrame = 0;
    const scheduleFit = () => { if (!fitFrame) fitFrame = requestAnimationFrame(() => { fitFrame = 0; fit(); }); };
    const barObserver = new ResizeObserver(scheduleFit);
    barObserver.observe(bar);
    barObserver.observe(actions);
    const offModelsFit = poly.on('models', () => { drawPerms(); requestAnimationFrame(fit); });
    const infoFor = id => view.agents().find(item => item.id === id) || null;
    const fullModesOf = id => infoFor(id)?.fullModes || [];
    const isGenericAcp = id => coreIsGenericAcp(id, view.agents());
    const launchFull = () => isGenericAcp(sel.agent) && infoFor(sel.agent)?.fullLaunch === true;
    const launchBarred = () => (launchFull() ? ownPlanPicked(infoFor(sel.agent)?.modes, sel.options) : null);
    const launchOn = () => launchFull() && sel.approval === 'full' && sel.access !== 'read' && !sel.plan && !launchBarred();
    const liveSelectors = () => (session()?.selection?.agent === sel.agent ? session()?.selectors || [] : []);
    const acpMode = () => (isNativePermissionAgent(sel.agent) ? null : picker?.acpMode(sel.agent, liveSelectors()) || null);
    const selectors = make('span', 'composer-selectors');
    const drawSelectors = () => renderAcpSelectors(selectors, {
      view, poly, picker, agent: sel.agent, options: sel.options, liveSelectors: liveSelectors(),
      disabled: () => pending, onPick: (id, value) => saveSelection({ options: { ...(sel.options || {}), [id]: value } }),
    });
    drawPerms = () => {
      drawSelectors();
      const native = isNativePermissionAgent(sel.agent);
      const mode = acpMode();
      permissions.hidden = !native && !mode;
      if (mode) {
        const picked = sel.options?.[mode.selector.id] || null;
        const { chosen, now } = mode.words(picked);
        const launch = launchOn();
        const shown = now ? `${now} · ${chosen} chosen` : launch ? `${chosen} · Full access` : chosen;
        permissionWord.textContent = shown;
        permissions.classList.toggle('full', !now && (launch || fullModesOf(sel.agent).includes(mode.now || picked || mode.standard)));
        permissions.classList.remove('plan');
        permissions.title = `${mode.selector.name}: ${shown} · ⇧Tab`;
        permissions.disabled = pending;
        planMode.hidden = true;
        requestAnimationFrame(fit);
        return;
      }
      const approval = sel.approval || 'cli';
      const cliInfo = approval === 'cli' || (sel.agent === 'codex' && approval === 'auto') ? cliPermissions(sel.agent) : null;
      const row = native ? modeRow(sel.agent, { ...sel, approval }, cliInfo) : null;
      const word = chosenWord(sel.agent, { ...sel, approval }, cliInfo);
      permissionWord.textContent = word;
      permissions.classList.toggle('full', native && (row?.value === 'full' || (!row && approval === 'cli' && isCliFull(cliInfo))));
      permissions.classList.toggle('plan', native && row?.value === 'plan');
      permissions.title = `Permissions: ${word}${sel.agent === 'claude' || sel.agent === 'antigravity' ? ' · ⇧Tab' : ''}`;
      permissions.disabled = pending;
      planMode.hidden = !native || !sel.plan || sel.agent !== 'codex';
      requestAnimationFrame(fit);
    };
    destroyBarObserver = () => { if (fitFrame) { cancelAnimationFrame(fitFrame); fitFrame = 0; } barObserver.disconnect(); offModelsFit(); };
    const saveSelection = async patch => {
      const prev = { ...sel, options: { ...(sel.options || {}) } };
      sel = { ...sel, ...patch };
      picker?.update();
      drawPerms();
      const targetId = chatOf();
      if (!targetId) return;
      try {
        const body = {
          agent: sel.agent,
          model: sel.model ?? null,
          effort: sel.effort ?? null,
          speed: sel.speed ?? null,
          approval: sel.approval || 'cli',
          access: sel.access || 'edit',
          plan: Boolean(sel.plan),
          ...(sel.options && Object.keys(sel.options).length ? { options: sel.options } : {}),
        };
        await poly.post(view.chatPath(targetId, 'select'), body);
      } catch (error) {
        sel = prev;
        picker?.update();
        drawPerms();
        say(error.message);
      }
    };
    function openPermissions() {
      if (pending) return;
      const mode = acpMode();
      if (mode) {
        poly.ui.menu(permissions, acpPermissionItems(mode, {
          sel, agentName: displayAgent(view, sel.agent) || 'This agent', fullModes: fullModesOf(sel.agent),
          launchFull: launchFull(), launchBarred: launchBarred(), launchOn: launchOn(),
          pickMode: (own, value) => saveSelection({ options: { ...(sel.options || {}), [own.selector.id]: value } }),
          setLaunchFull: (own, on) => {
            if (!on) { saveSelection({ approval: 'cli' }); return; }
            const options = { ...(sel.options || {}) };
            if (launchBarred()) delete options[own.selector.id];
            saveSelection({ approval: 'full', access: 'edit', plan: false, options });
          },
        }));
        return;
      }
      const agent = sel.agent;
      refreshCliPermissions(poly, agent, { ...cliScope(), force: true });
      const items = permissionItems(agent, { ...sel, approval: sel.approval || 'cli' }, {
        cli: cliPermissions(agent), agentName: displayAgent(view, agent) || 'CLI', fullShown: true,
        autoModel: agent === 'claude' ? picker?.autoMode(agent, sel.model) ?? null : null,
        pick: async patch => {
          if (patch.approval === 'full' && sel.approval !== 'full' && !(await confirmFull(displayAgent(view, agent) || 'This agent'))) return;
          if (sel.agent !== agent) return;
          saveSelection(patch);
        },
      });
      poly.ui.menu(permissions, items);
    }
    const useSettingsDefaults = () => poly.store.get('switch-defaults', 'settings') !== 'cli';
    const pickerComposer = {
      node,
      selection: () => sel,
      cliDefaults: targetAgent => cliPermissions(targetAgent),
      cliScope,
      locked: () => pending || running(),
      off: () => false,
      selectModel(nextAgent, model) {
        const applyDefaults = useSettingsDefaults();
        const defaults = applyDefaults ? settingsDefaultsFor(view.connection?.() || null, nextAgent) : null;
        const { changed, patch } = computeModelSelectPatch({
          view, picker, sel, chat: session(), nextAgent, model, applyDefaults, defaults,
        });
        if (changed) onAgentChange?.(nextAgent);
        return saveSelection(patch);
      },
      setEffort: effort => {
        const key = isGenericAcp(sel.agent) ? picker.effortKey(sel.agent, sel.model) : null;
        if (key) return saveSelection({ options: { ...(sel.options || {}), [key]: effort || null } });
        if (isGenericAcp(sel.agent)) return Promise.resolve();
        return saveSelection({ effort: effort ?? null });
      },
      setSpeed: speed => saveSelection({ speed: speed ?? null }),
      focus: () => (rich || input).focus(),
    };
    picker = createPicker(view, pickerComposer, { only: onlyAgent, project: inProject });
    controls.append(picker.trigger, picker.effort, selectors, permissions, planMode);
    box = {
      ...pickerComposer, picker, parts: { form, permissions, planMode, selectors, action, context: context.node },
      isRunning: running, setPlan: plan => saveSelection({ plan }), planOffered: () => sel.agent === 'codex',
      tabWords: () => (tabs() ? (queues() ? 'Steer' : 'Queue') : ''), tabSend: () => submit(!queues()),
    };
    const drawControls = drawPerms;
    drawPerms = () => { drawControls(); box.drawn?.(); };
    let cycleGen = 0;
    cycleMode = () => {
      if (pending) return false;
      const agent = sel.agent;
      const scope = cliScope();
      if ((agent === 'claude' || agent === 'antigravity') && !acpMode() && (!sel.approval || sel.approval === 'cli') && isCliPermissionsStale(agent, scope)) {
        const gen = ++cycleGen;
        const targetChat = chatOf() || null;
        const targetApproval = sel.approval;
        const targetPlan = Boolean(sel.plan);
        Promise.resolve(refreshCliPermissions(poly, agent, scope)).then(fresh => {
          if (gen !== cycleGen) return;
          if ((chatOf() || null) !== targetChat || sel.agent !== agent || sel.approval !== targetApproval || Boolean(sel.plan) !== targetPlan) return;
          if (pending) return;
          cycleAgentMode({
            view, poly, picker, sel, running, chat: session(), cli: fresh ?? cliPermissions(agent),
            acpMode: acpMode(), fullModes: fullModesOf(agent),
            pickMode: (own, value) => saveSelection({ options: { ...(sel.options || {}), [own.selector.id]: value } }),
            savePatch: saveSelection, setPlan: plan => saveSelection({ plan }),
          });
        }).catch(() => {});
        return true;
      }
      cycleGen += 1;
      return cycleAgentMode({
        view, poly, picker, sel, running, chat: session(), cli: cliPermissions(sel.agent),
        acpMode: acpMode(), fullModes: fullModesOf(sel.agent),
        pickMode: (own, value) => saveSelection({ options: { ...(sel.options || {}), [own.selector.id]: value } }),
        savePatch: saveSelection, setPlan: plan => saveSelection({ plan }),
      });
    };
    syncSelection = next => {
      if (!next || typeof next !== 'object') return;
      // The chat's own whole: plan and speed are left out where off (`engine.ts` `pick`), never kept from before.
      sel = {
        ...sel,
        ...next,
        agent: next.agent || sel.agent,
        options: next.options && typeof next.options === 'object' ? { ...next.options } : (sel.options || {}),
        plan: next.plan === true,
        speed: next.speed ?? null,
      };
      picker?.update();
      drawPerms();
    };
    picker.update();
    drawPerms();
  }
  // The session's queue, its rows acting as the chat's do (`final-compose/dialogs.js`, loaded at the first of them).
  let queueBusy = null;
  let queueDrawn = null;
  const onQueue = (id, run) => {
    const chatId = session()?.id;
    if (!chatId || queueBusy) return;
    queueBusy = id;
    drawQueue();
    Promise.resolve().then(() => run(chatId)).catch(error => say(error.message)).finally(() => { queueBusy = null; drawQueue(); });
  };
  const rowPath = (chatId, id, act) => view.chatPath(chatId, `follow-ups/${view.enc(id)}/${act}`);
  const acts = {};
  const act = name => item => {
    acts.load ||= import('../final-compose/dialogs.js').then(module => module.composerDialogs({
      view, poly, make, onFollowUp: (row, run) => onQueue(row.id, run), followUpPath: rowPath, focus: () => (rich || input).focus(),
      backInto: (chatId, texts, items) => giveBack(texts, items),
      setKept: () => {}, keptOf: () => [],
    }));
    acts.load.then(parts => parts[name](item), error => { acts.load = null; say(error.message); });
  };
  const followUps = () => (Array.isArray(session()?.followUps) ? session().followUps : []);
  function drawQueue() {
    tasks.draw();
    const now = session();
    const list = [...followUps()];
    // One on its way stands last, till the engine lists it.
    if (flight?.row && list.length <= flight.row.after) list.push(flight.row);
    const paused = Boolean(now?.followUpsPaused) && list.length > 0;
    const pausedReason = paused ? (now?.followUpsPausedReason === 'restart' ? 'restart' : 'interrupted') : null;
    const isRunning = now?.status === 'running';
    const steerable = !waits() && isRunning && Boolean(now.turn?.steerable);
    const canSend = !waits() && !isRunning;
    const interrupts = !waits() && isRunning && Boolean(view.isAcp?.(now.turn?.agent));
    const key = JSON.stringify([now?.id, list, paused, pausedReason, steerable, canSend, interrupts, queueBusy]);
    if (key === queueDrawn) return;
    queueDrawn = key;
    queue.hidden = !list.length;
    queue.replaceChildren(...followUpRows(view, {
      list, paused, pausedReason, steerable, canSend, interrupts, disabled: Boolean(queueBusy),
      resume: () => onQueue('resume', chatId => poly.post(view.chatPath(chatId, 'follow-ups/resume'), {})),
      send: act('sendFollowUp'), edit: act('editFollowUp'), remove: act('deleteFollowUp'),
      sendNow: item => onQueue(item.id, chatId => poly.post(rowPath(chatId, item.id, 'send-now'), {})),
    }));
  }
  // Whether Return queues now (`composer.js`, `returnQueues`), and whether Tab has another to do (`canTab`).
  const queues = () => waits() || (running() && (followUpMode(poly.store) === 'queue' || !session()?.turn?.steerable));
  const tabs = () => !waits() && running() && Boolean(session()?.turn?.steerable) && hasMessage();
  function drawAction() {
    drawQueue();
    const now = session();
    context.draw(now, now?.status === 'running' ? now.turn?.agent : sel.agent);
    const turn = Boolean(onStop) && running();
    const cancels = pending && Boolean(flight?.cancellable);
    if (action.dataset.mode !== 'send') {
      action.dataset.mode = 'send';
      action.replaceChildren(svg('send'));
    }
    const mode = poly.store.get('send-shortcut', 'enter');
    const command = mode === 'cmd' || (mode === 'cmd-multiline' && input.value.includes('\n'));
    const other = tabs() ? ` · Tab to ${queues() ? 'steer' : 'queue'}` : '';
    action.title = pending ? 'Sending…' : `${queues() ? 'Queue' : 'Send'} ${command ? '⌘⏎' : '⏎'}${other}`;
    action.setAttribute('aria-label', action.title);
    action.disabled = pending || held() || !hasMessage();
    box?.drawn?.();
    stopButton.hidden = !(cancels || turn);
    if (stopButton.hidden) {
      stopButton.classList.remove('armed');
      stopButton.querySelector('.key-hint')?.remove();
    } else {
      stopButton.title = cancels ? (flight.cancelling ? 'Cancelling…' : 'Cancel sending (Esc)') : 'Stop';
      stopButton.setAttribute('aria-label', stopButton.title);
      stopButton.disabled = cancels ? Boolean(flight.cancelling) : false;
    }
  }
  const resize = () => autoResizeInput(input);
  function setText(text) {
    input.value = text;
    rich?.setText(text);
    resize();
    drawAction();
  }
  // At the caret (the textarea's own), or on its own line; the rich editor puts it as the chat's box does.
  function insert(text, ownLine = false, focused = true) {
    if (rich) { rich.insert(text, ownLine); if (focused) rich.focus(); return; }
    const before = input.value.slice(0, input.selectionStart);
    const after = input.value.slice(input.selectionEnd);
    const lead = ownLine ? (before && !before.endsWith('\n') ? '\n' : '') : (before && !/\s$/.test(before) ? ' ' : '');
    const words = `${lead}${text}${ownLine ? '\n' : ''}`;
    input.value = `${before}${words}${after}`;
    const at = before.length + words.length;
    input.setSelectionRange(at, at);
    if (focused) input.focus();
    draft?.edited();
    resize();
    drawAction();
  }
  const intake = createIntake(view, {
    items: () => attachments, setItems: list => { if (attachments.some(item => item.of && !list.includes(item))) draft?.renew(); attachments = list; }, strip, form, dropHint, insert,
    saveDraft: () => draft?.save(), drawAction, chatOf, agent: () => sel.agent,
    // A file dropped into a remote-machine session uploads there first, matching the main composer.
    remoteOf: () => view.connection?.() || null,
  });
  files.addEventListener('change', () => { intake.takeFiles([...files.files]); files.value = ''; });
  input.addEventListener('paste', intake.boxPaste);
  form.addEventListener('drop', event => { event.stopPropagation(); intake.drop(event); });
  form.addEventListener('pointerdown', event => {
    if (event.button !== 0 || input.disabled || event.target.closest('button, a, input, textarea, select, [contenteditable="true"], [role="button"], .attachment, .mention-list')) return;
    event.preventDefault();
    (rich || input).focus();
  });
  input.addEventListener('input', () => { draft?.edited(); resize(); drawAction(); say(''); });
  const keys = event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Tab' && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey && tabs()) { event.preventDefault(); submit(!queues()); return; }
    // ⇧Tab cycles the mode (`cycleMode`); where there is none to cycle it moves the focus back, as anywhere.
    if (event.key === 'Tab' && event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey && cycleMode()) { event.preventDefault(); return; }
    if (event.key === 'ArrowLeft' && event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey && !input.value && followUps().some(item => !item.from)) {
      event.preventDefault();
      act('editFollowUp')(followUps().filter(item => !item.from).at(-1));
      return;
    }
    // In a Claude session, pressing ↑ on the first line while messages are waiting recalls them into the composer,
    // matching Claude Code's ↑ behavior.
    if (event.key === 'ArrowUp' && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey && waitingHere() && firstLine()) {
      event.preventDefault();
      takeBack();
      return;
    }
    if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.ctrlKey || event.isComposing || event.keyCode === 229) return;
    if (!sendsBy(poly.store, input.value, event.metaKey)) return;
    event.preventDefault();
    submit();
  };
  input.addEventListener('keydown', keys);
  // The primary submit button always sends; Stop / Cancel lives in `stopButton` beside it.
  form.addEventListener('submit', event => { event.preventDefault(); if (action.disabled) return; submit(); });
  // A send on its way, which its Cancel withdraws as the chat's box withdraws one (`composer.js`, `cancelSend`): before
  // it has gone, nothing is sent; once it has, the engine's `POST …/stop` with its request id takes back a send not yet
  // begun, a turn it began, or a message given to a running turn that Claude Code had not yet taken; one already given
  // stays, and a toast says so. The Stop button is Cancel meanwhile, and Esc (`cancel`). `sendTo` makes it cancellable: a
  // queued message, or a Codex sub-agent's, is not a send the engine can withdraw.
  let flight = null;
  async function cancel() {
    const now = flight;
    if (!pending || !now?.cancellable || now.cancelling) return;
    if (!now.posted) { now.end(); return; }
    now.cancelling = true;
    if (now.shown) now.shown.cancelling = true;
    drawAction();
    redraw();
    let outcome;
    try {
      ({ outcome } = await poly.post(view.chatPath(now.posted, 'stop'), { requestId: now.requestId }));
    } catch (error) {
      now.cancelling = false;
      if (now.shown) now.shown.cancelling = false;
      drawAction();
      redraw();
      say(`Couldn't cancel. ${error.message}`);
      return;
    }
    if (outcome === 'withdrawn') { now.end(); return; }
    now.cancelling = false;
    if (now.shown) now.shown.cancelling = false;
    drawAction();
    redraw();
    const name = view.agentName(session()?.turn?.agent || sel.agent);
    poly.ui.toast(outcome === 'given' ? `Already given to ${name}, whose turn goes on.` : `Already sent. ${name} has finished.`);
  }
  // A box without a draft (a sub-agent's) knows its last message that had no answer by what was in it.
  let unanswered = null;
  async function submit(queueing = queues()) {
    if (pending || held()) return;
    if (!hasMessage()) return;
    const text = input.value;
    const items = [...attachments];
    const images = items.filter(item => typeof item.text !== 'string');
    const words = [text, ...attachedTexts(items)].filter(Boolean).join('\n').trim();
    pending = true;
    let end = null;
    // The same message sent again after its answer was lost goes under the id it had, so the engine sends it once.
    const key = draft ? null : JSON.stringify([text, items.map(item => item.text ?? item.path ?? item.url)]);
    const again = draft ? draft.id() : unanswered?.key === key ? unanswered.id : null;
    unanswered = null;
    const now = flight = { requestId: again || randomId(), cancellable: false, posted: null, cancelling: false, gone: new Promise(resolve => { end = resolve; }), changed };
    now.end = () => end(GONE);
    // As the main box sends (`composer.js` `send`, `queue`): the words leave the box at once and stand at the conversation's
    // end as "Sending…", with Cancel, until the engine takes them (`showing`, drawn by `sessionLog`), or last in the queue;
    // refused or cancelled, they come back into the box ahead of what was typed since, with their pictures.
    let head = null;
    if (draft) {
      const names = images.map(item => item.name);
      if (queueing) now.row = { text: words, images: names, going: true, after: followUps().length };
      else showing = now.shown = { text: words, images: names, after: lastSeq(), busy: running(), taken: false, id: null, cancelling: false, cancel: () => now.cancel() };
      now.cancel = cancel;
      head = Object.assign(draft.takeOff(now.requestId), { flight: now });
    }
    say('');
    changed();
    let answer = null;
    let error = null;
    try { answer = await onSend({ text, items, upload: chatId => intake.upload(chatId, images), queue: queueing, flight: now }); } catch (failed) { error = failed; }
    if (head) { if (error) draft.giveBack(head, items, error); else draft.landed(head, answer); return; }
    if (!error) {
      if (input.value === text) setText('');
      attachments = attachments.filter(item => !items.includes(item));
      intake.drawAttachments();
    } else if (error.code !== 'cancelled') unanswered = { key, id: now.requestId };
    answered(answer, error);
  }
  // The message on its way has its answer: this box's own, or one that went from its tab before it was closed and opened
  // again. One given to the running turn is kept until its record comes: one the turn ends without taking goes back into
  // the box (`settle`), as the main box gives one back (`composer.js` `settleKept`).
  function answered(answer, error) {
    if (answer?.steered && answer.message && (flight?.shown || flight?.row)?.text) kept.push({ id: answer.message, text: (flight.shown || flight.row).text, turn: answer.turn });
    flight = null;
    pending = false;
    if (!showing?.taken || showing.turnless) showing = null;
    if (error && error.code !== 'cancelled') say(error.message);
    settle(poly.state.records);
    changed();
  }
  const changed = () => { drawAction(); redraw(); };
  // The box's send on its way, as the conversation draws it (`sessionLog`, `waiting`): from its sending until the engine
  // has taken it and it is drawn as waiting or written.
  let showing = null;
  const kept = [];
  const lastSeq = () => view.poly.state.records?.at(-1)?.seq ?? 0;
  const redraw = () => onShowing?.();
  let onShowing = null;
  function restoreAhead(head, items) {
    if (items.length) { attachments = [...items, ...attachments]; intake.drawAttachments(); }
    if (head) setText(joined(head, input.value));
    draft?.edited();
    drawAction();
  }
  // Messages the engine held that came back (taken back, never taken, or edited in the queue): ahead of what was typed
  // since, with their pictures and their files.
  function giveBack(texts, items = []) {
    const back = texts.map(putBackParts);
    restoreAhead(back.map(message => message.text).filter(Boolean).join('\n'), [...back.flatMap(message => message.items), ...items]);
  }
  // Recall pending follow-ups in a Claude session: anything Claude Code still holds (`POST …/take-back`) returns to the
  // composer; messages already delivered stay in the conversation.
  const waitingHere = () => (session()?.turn || session()?.last)?.agent === 'claude' && waiting().length > 0;
  const firstLine = () => (rich ? rich.firstLine() : !input.value.slice(0, input.selectionStart).includes('\n'));
  let takingBack = false;
  async function takeBack() {
    const chatId = chatOf();
    if (!chatId || takingBack) return;
    takingBack = true;
    try {
      const result = await poly.post(view.chatPath(chatId, 'take-back'), {});
      const taken = Array.isArray(result?.taken) ? result.taken : [];
      for (const item of taken) { const at = kept.findIndex(entry => entry.id === item?.id); if (at >= 0) kept.splice(at, 1); }
      const texts = taken.map(item => item?.text).filter(Boolean);
      if (texts.length) { giveBack(texts); (rich || input).focus(); }
    } catch (error) { say(error.message); }
    finally { takingBack = false; }
  }
  // At a turn's end, reconcile each kept follow-up against its target turn: drop it if its record arrived, otherwise if
  // that turn finished without taking it, restore it to the composer and announce once.
  function settle(records) {
    // Taken after all, its answer never heard: it leaves the box.
    if (!pending && draft?.dropSent()) say('');
    if (!kept.length || takingBack) return;
    const written = new Set(records.filter(record => record.type === 'message').map(record => record.id));
    const ends = new Set(records.filter(record => record.type === 'turn-end').map(record => record.turn));
    const waitingNow = new Set(waiting().map(item => item?.id));
    const back = [];
    for (const entry of [...kept]) {
      if (written.has(entry.id)) kept.splice(kept.indexOf(entry), 1);
      else if (ends.has(entry.turn) && !waitingNow.has(entry.id)) { kept.splice(kept.indexOf(entry), 1); back.push(entry.text); }
    }
    if (!back.length) return;
    giveBack(back);
    poly.ui.toast(wentBack(back.length));
  }
  // Mount the rich ProseMirror editor over the textarea, matching `composer.js` (`createRichBinding`).
  const richBinding = createRichBinding({
    poly, view, input, resize, onChange: next => { rich = next; },
    mountOptions: () => ({
      keydown: keys, paste: intake.boxPaste, blur: () => {}, menuOpen: () => false,
      placeholder: () => input.placeholder, editable: () => !input.disabled,
      attributes: () => ({ 'aria-label': label }),
    }),
  });
  const richMode = () => richBinding.sync();
  const offPrefs = poly.on('prefs', change => {
    if (change?.key === 'plain-text-composer') richMode();
    if (change?.key === 'send-shortcut') drawAction();
    if (change?.key === 'full-access-confirmed') drawPerms();
  });
  const trySubmit = () => {
    if (pending || input.disabled || action.dataset.mode !== 'send' || action.disabled || !hasMessage()) return false;
    if (session()?.archived || view.away?.()) return false;
    void submit();
    return true;
  };
  const unregisterDictation = registerDictationTarget({ actions, root: place, input, insert, submit: trySubmit, chat: sessionChat });
  // Opened with its draft; a message that went from it before its tab was closed is still on its way.
  if (draft) {
    flight = draft.flight()?.flight || null;
    if (flight) { Object.assign(flight, { changed, cancel }); showing = flight.shown || null; pending = true; }
    const back = draft.open();
    input.value = back.text;
    attachments = [...back.texts, ...intake.draftImages(back.images)];
    intake.drawAttachments();
  }
  richMode();
  resize();
  drawAction();
  if (box) shell.emit('side-box', box);
  return {
    node: place, drawAction, insert, say, syncSelection, takeBack, settle, giveBack,
    // What the conversation draws at its end of this box's own (`sessionLog`'s `waiting`), and its redrawing as it changes.
    sending: () => showing,
    awaitingDelivery: () => Boolean(showing || kept.length),
    sent: () => { showing = null; },
    onShowing: run => { onShowing = run; },
    // Images put back in the box (a queued message's, its send refused), to go with its next send.
    attach: list => { for (const item of list) intake.addImage(item); },
    // Esc while a send is on its way cancels it (the chat's box, `composer.js` `stop`); false where none is.
    cancel: () => { if (!pending || !flight?.cancellable) return false; cancel(); return true; },
    dragOver: intake.dragOver, dragEnd: intake.dragEnd, drop: intake.drop,
    focus: () => (rich || input).focus(),
    owns: target => place.contains(target),
    hasFocus: () => place.contains(document.activeElement),
    blur: () => { (rich?.dom || input).blur?.(); },
    destroy() { draft?.close(); unregisterDictation(); offPrefs(); offCliPerms?.(); destroyBarObserver?.(); box?.ended?.(); picker?.dispose(); richBinding.destroy(); },
  };
}

// "Esc" on Stop once a first Esc has asked to stop, as the Codex app shows it (`confirm-stop-turn`).
function armStop(view, box, on) {
  const round = box.querySelector('.composer-actions .round-btn:not([hidden])[data-mode="stop"]');
  for (const node of box.querySelectorAll('.round-btn')) { node.classList.toggle('armed', false); node.querySelector('.key-hint')?.remove(); }
  if (!on || !round) return;
  round.classList.add('armed');
  const hint = view.make('kbd', 'key-hint', 'Esc');
  hint.setAttribute('aria-hidden', 'true');
  round.append(hint);
}

// Images given as their bytes (`imagesIn`), kept by the engine in the chat `chatId`: their names there, in order.
async function keepImages(view, chatId, items) {
  const names = [];
  for (const item of items) names.push((await view.poly.post(view.chatPath(chatId, 'images'), { name: item.name, type: item.type, data: item.url.slice(item.url.indexOf(',') + 1) })).file);
  return names;
}

// Send or queue a message for session `id`, matching the main composer: appends long-paste text (`composer.js`
// `composedText`) and uploads images first with their original filenames. `flight` tracks cancellation for direct sends
// (not queued items); once cancelled, no further work runs and the send resolves as cancelled.
const GONE = Symbol('gone');
const cancelled = () => Object.assign(new Error('Cancelled.'), { code: 'cancelled' });
async function sendTo(view, id, words, items, upload, queue, flight = null, extra = null) {
  const sends = Boolean(flight) && !queue;
  const or = work => (sends ? Promise.race([work, flight.gone]) : work);
  if (sends) { flight.cancellable = true; flight.changed(); }
  const pictures = items.filter(item => typeof item.text !== 'string');
  const images = pictures.length && upload ? await or(upload(id)) : [];
  if (images === GONE) throw cancelled();
  const text = [words, ...attachedTexts(items)].filter(Boolean).join('\n');
  const body = { text, ...(images.length ? { images, imageNames: pictures.map(item => item.name) } : {}) };
  const requestId = flight?.requestId || randomId();
  // Sent before with no answer heard, it was given to the running turn, and waits there as one sent to it does.
  if (queue) {
    const { given } = await view.poly.post(view.chatPath(id, 'follow-ups'), { ...body, requestId });
    return given ? { steered: true, message: given.message, turn: given.turn } : null;
  }
  if (sends) flight.posted = id;
  const answer = await or(view.poly.post(view.chatPath(id, 'send'), { ...body, ...(extra || {}), requestId }));
  if (answer === GONE) throw cancelled();
  // Taken: its "Sending…" is drawn on as the message the engine now holds, by its id where given to the running turn,
  // until that message is drawn as waiting or written (`sessionLog`); one that starts no turn and joins none, or that it had
  // already, maybe far above what is read here, is let go.
  if (flight?.shown) Object.assign(flight.shown, { taken: true, id: answer?.message || null, turnless: Boolean(answer?.duplicate) || (!answer?.steered && (!answer?.turn || flight.shown.busy)) });
  return answer;
}

// `parent` null: a History session (`openHistorySession`), whose records are all its own, its past included; `onChat`,
// told each state of it read, for the page's parts it is drawn with (`pageView`).
function createPane(view, parent, first, title, agent, kept = false, onChat = null, { front = true, where = null, focus = front } = {}) {
  const { poly, make, button, svg } = view;
  const tab = parent ? `side:${parent}:${first}` : `side:session:${first}`;
  let id = first, currentAgent = agent, chat = null, pending = false, ended = false, asked = kept, unread = false;
  let switchingFolder = null, promoting = false;
  const isRealSide = Boolean(parent && !String(parent).startsWith('session:'));
  // The cards and the turns read the side chat, not the chat on screen: each over the page's own.
  const state = over(poly.state, { chatId: id, records: [], more: false, firstSeq: null, chat: null });
  let conversation = null;
  const sideView = over(view, {
    poly: over(poly, { state }), chat: () => chat, tabId: tab,
    reveal: node => conversation?.revealCard?.(node),
    writeScroll: fn => (conversation ? conversation.writeScroll(fn) : fn()),
    composer: {
      send: value => send(value.text, [], null, false, null, { ...(value.plan !== undefined ? { plan: value.plan } : {}), ...(value.clearContext ? { clearContext: true } : {}) }).catch(error => composer.say(error.message)),
      setPlan: plan => poly.post(view.chatPath(id, 'select'), { plan }),
      focus: () => composer?.focus(),
    },
  });
  const steps = createSteps(sideView);
  if (!sideView.editDiff) sideView.editDiff = steps.editDiff;
  const cards = createCards(sideView);

  const box = make('div', 'agent-session side-conversation-tab');
  const agentLabelOf = () => displayAgent(view, currentAgent);
  const canOpenInTerminal = () => resumesIn(view, currentAgent) && (!parent || asked);
  const openInTerminal = () => resumeInTerminal(poly, () => poly.post(view.chatPath(id, 'resume-command'), {}),
    { here: Boolean(poly.workbench && poly.state.project) && (poly.state.project.connection || null) === (view.connection() || null) });
  // Place the side chat's footer (worktree/folder switcher, "Side chat of …" parent link, and actions) beneath the
  // composer, aligned with the main chat's Local/branch footer so side-by-side composers line up at the same height.
  // History sessions keep their header above the conversation.
  const head = make('div', parent ? 'composer-footer side-foot' : 'session-head');
  const currentSummary = () => summaryOf(poly, id) || (summary?.id === id ? summary : null);
  const projectOfSide = () => {
    const live = currentSummary();
    const pid = live?.project || chat?.project || poly.state.project?.id || null;
    return (pid ? shell.projectById(pid) : null) || poly.state.project || null;
  };
  const whereInfo = () => {
    if (!isRealSide) return null;
    const project = projectOfSide();
    if (!project) return null;
    const live = currentSummary();
    const checkout = live?.checkout || null;
    const folder = String(checkout?.folder || chat?.cwd || view.folder?.() || '').trim();
    const isRepo = Boolean(project.repo && !project.standalone);
    const isWorktree = Boolean(checkout ? (checkout.kind === 'worktree' || checkout.tree?.primary === false) : chat?.worktree);
    if (switchingFolder) return { icon: isWorktree ? 'branch' : 'folder', label: switchingFolder, folder, isRepo, project };
    if (checkout) {
      const treeName = checkout.tree?.name || checkout.branch || (folder ? baseNameOf(folder) : '');
      if (isRepo) {
        if (isWorktree) return { icon: 'branch', label: treeName ? `Worktree · ${treeName}` : 'Worktree', folder, isRepo, project };
        if (checkout.tree?.primary === true || (folder && barePath(folder) === barePath(project.path))) return { icon: 'folder', label: 'Local', folder, isRepo, project };
        return { icon: 'folder', label: baseNameOf(folder) || 'Local', folder, isRepo, project };
      }
      return { icon: 'folder', label: baseNameOf(folder) || 'Folder', folder, isRepo, project };
    }
    if (chat?.worktree) {
      const treeName = chat.worktree.branch || (folder ? baseNameOf(folder) : '');
      return { icon: 'branch', label: treeName ? `Worktree · ${treeName}` : 'Worktree', folder, isRepo, project };
    }
    if (isRepo) return { icon: 'folder', label: 'Local', folder: folder || project.path || '', isRepo, project };
    if (folder) return { icon: 'folder', label: baseNameOf(folder), folder, isRepo, project };
    return null;
  };
  async function switchFolder(folder) {
    if (!folder || switchingFolder || ended) return;
    const project = projectOfSide();
    switchingFolder = 'Switching…';
    drawSessionHead();
    try {
      const updated = await shell.moveChatFolder(id, folder);
      if (!updated || ended) return;
      summary = updated;
      shell.applySummary(updated);
      if (project?.id) shell.emit('trees-changed', { projectId: project.id, chatId: id });
      await refresh();
    } catch (error) {
      poly.ui.toast(`Couldn’t switch worktree: ${error.message}`, { error: true });
    } finally {
      switchingFolder = null;
      if (!ended) drawSessionHead();
    }
  }
  async function openWhereMenu(anchor) {
    if (switchingFolder || running() || pending || ended) return;
    const info = whereInfo();
    if (!info) return;
    const { project, isRepo } = info;
    const currentFolder = barePath(info.folder);
    let trees = [];
    if (isRepo) {
      try {
        const answer = await poly.get(`/api/projects/${view.enc(project.id)}/trees`);
        if (Array.isArray(answer)) trees = answer;
      } catch { /* fall back to Choose folder */ }
    }
    if (!anchor.isConnected || ended) return;
    const { chooseChatFolder } = await import('../projects.js');
    if (!anchor.isConnected || ended) return;
    const items = [];
    if (trees.length) {
      items.push(...whereTreeItems({
        trees,
        isChecked: tree => barePath(tree.top) === currentFolder,
        onPick: tree => { if (barePath(tree.top) !== currentFolder) switchFolder(tree.top); },
      }), '-');
    } else if (currentFolder) {
      items.push(
        { heading: 'Folder' },
        { label: baseNameOf(currentFolder), detail: currentFolder.replace(/^\/(?:Users|home)\/[^/]+/, '~'), title: currentFolder, checked: true, run: () => {} },
        '-',
      );
    }
    items.push({
      label: 'Choose folder…',
      run: async () => {
        try {
          const chosen = await chooseChatFolder(id, currentFolder, project.connection || null);
          if (!chosen || barePath(chosen) === currentFolder) return;
          await switchFolder(chosen);
        } catch (error) { view.fail(error); }
      },
    });
    poly.ui.menu(anchor, items);
  }
  const whereChip = button('composer-chip where side-where', '', () => openWhereMenu(whereChip));
  whereChip.setAttribute('aria-haspopup', 'menu');
  let whereDrawn = '';
  async function promoteSide() {
    if (promoting || !isRealSide || ended) return;
    promoting = true;
    drawSessionHead();
    try {
      await promoteSideChat(id, parent);
    } catch (error) {
      promoting = false;
      if (!ended) drawSessionHead();
      poly.ui.toast(error.message, { error: true });
    }
  }
  function drawSessionHead() {
    const shownTitle = chat?.title || title;
    const label = agentLabelOf();
    const where = whereInfo();
    let whereNode = null;
    if (where) {
      const key = `${where.icon}:${where.label}`;
      if (key !== whereDrawn) {
        whereDrawn = key;
        whereChip.replaceChildren(svg(where.icon), make('span', 'where-word', where.label), svg('chevron-down'));
      }
      const busy = Boolean(switchingFolder) || running() || pending;
      whereChip.disabled = busy;
      whereChip.title = switchingFolder || (running()
        ? 'Stop the turn before switching worktree'
        : `${where.label}${where.folder ? `\n${where.folder}` : ''}\nClick to switch ${where.isRepo ? 'worktree or folder' : 'folder'}`);
      whereChip.setAttribute('aria-label', `${where.isRepo ? 'Worktree' : 'Folder'}: ${where.label}`);
      whereNode = whereChip;
    } else {
      whereDrawn = '';
    }
    const who = make('span', 'session-who');
    if (currentAgent) who.append(view.mark(currentAgent));
    const folder = String(where?.folder || chat?.cwd || view.folder?.() || '').trim();
    const shortFolder = folder.replace(/^\/Users\/[^/]+/, '~');
    let context = null;
    if (parent) {
      // The tab already displays the side chat's title, so the footer links back to its parent chat.
      const parentTitle = view.chat()?.title || 'Main chat';
      const back = button('session-parent', parentTitle, () => poly.tabs.front('chat'));
      back.title = `Go to ${parentTitle}`;
      context = make('span', 'session-of');
      context.title = [shownTitle, label, folder].filter(Boolean).join('\n');
      context.append('Side chat of ', back);
    } else {
      const name = make('span', 'session-name', shownTitle);
      name.title = [shownTitle, label, folder].filter(Boolean).join('\n');
      who.append(name);
    }
    if (!parent && shortFolder) {
      const whereTask = make('span', 'session-task', shortFolder);
      whereTask.title = folder;
      who.append(whereTask);
    }
    const tools = make('span', 'session-tools');
    // Compact icon buttons with tooltips so the worktree chip and parent link keep room at narrow side-by-side widths.
    if (isRealSide && !chat?.archived) {
      const promoteBtn = button('icon-btn', '', promoteSide);
      promoteBtn.append(svg('external'));
      promoteBtn.disabled = promoting;
      promoteBtn.title = promoting ? 'Moving to main chat…' : 'Move to main chat — turn this side chat into a standalone chat in the sidebar';
      promoteBtn.setAttribute('aria-label', 'Move to main chat');
      tools.append(promoteBtn);
    }
    if (poly.tabs.inChatPane?.(tab)) {
      const splitBtn = button('icon-btn', '', () => poly.tabs.split(tab, 'right'));
      splitBtn.append(svg('split'));
      splitBtn.title = 'Open side by side beside the main chat';
      splitBtn.setAttribute('aria-label', 'Open side by side');
      tools.append(splitBtn);
    }
    if (canOpenInTerminal()) {
      const open = button('icon-btn', '', openInTerminal);
      open.append(svg('terminal'));
      open.disabled = running();
      open.title = running() ? 'Stop the turn to resume it in a terminal' : `Open ${label || 'CLI'} session in terminal`;
      open.setAttribute('aria-label', 'Open in terminal');
      tools.append(open);
    }
    // Drawn again at each of its chat's updates: what reads the same stays in the page, the folder chip and the pins chip
    // too, never moved (WebKit loses a click whose button was replaced or moved mid-press). Each button's click reads
    // what it acts on when pressed.
    const chip = pins?.node?.parentNode === head ? pins.node : null;
    keepSame(head, [whereNode, who, context, chip, tools].filter(Boolean));
    drawPins();
  }
  // Pins for agent switch: its main chat's, which its note carries (`final-compose/pins.js`, loaded once it has any).
  // A row of its main chat's opens the main chat at it; Unpin here unpins for this side chat only. Brief shows only the
  // main chat's note, so its list has no Open Brief.
  let pins = null;
  let pinsLoad = null;
  function drawPins() {
    if (pins) { pins.update(); return; }
    if (pinsLoad || !isRealSide || !chat?.briefPins?.length) return;
    pinsLoad = import('../final-compose/pins.js').then(({ mountPinsChip }) => {
      if (ended) return;
      pins = mountPinsChip(sideView, {
        chat: () => chat,
        place: node => head.insertBefore(node, head.querySelector(':scope > .session-tools')),
        jump: pin => (pin.parent ? () => view.revealMessage(parent, pin.recordSeq, pin.quote.slice(0, 60)) : null),
        brief: false,
      });
      pins.update();
    }).catch(error => { pinsLoad = null; view.fail(error); });
  }
  // Empty side chat state: show only the agent heading without redundant explanatory subcopy.
  const emptyTitle = make('h3', 'side-empty-title', agentLabelOf() ? `Side chat with ${agentLabelOf()}` : 'Side chat');
  const empty = make('div', 'side-empty');
  empty.append(emptyTitle);
  // Its summary (`ChatSummary`, kept in its project's `sides`), for the messages given to its running agent and not yet
  // taken (`queued`), as the main chat reads its own (`conversation.js` `openSummary`), and to keep tab state accurate while
  // the tab is hidden without re-reading the log.
  // The page's list holds the latest (`core.js` `applySummary`); a History session's, kept in none, is the last event's.
  const initial = summaryOf(poly, id);
  let summary = initial;
  let liveRunning = initial?.status === 'running';
  let wasRunning = liveRunning;
  const queued = () => currentSummary()?.queued || [];
  let composer = null;
  conversation = sessionLog(sideView, {
    steps, cards, placeKey: () => `scroll:${id}`,
    waiting: () => ({
      queued: queued(), sending: composer?.sending() || null, settled: () => composer?.sent(),
      takeBack: (chat?.turn || chat?.last)?.agent === 'claude' ? () => composer?.takeBack() : null,
      // Send now, as the main chat's (`conversation.js` `sendsNow`): the CLI's own, by the engine (`POST …/send-now`).
      sendNow: sendsNow(chat) ? message => poly.post(view.chatPath(id, 'send-now'), { id: message }).catch(view.fail) : null,
    }),
  });
  const running = () => liveRunning;
  composer = sessionBox(sideView, {
    waiting: queued, keepsDraft: true, held: () => pending,
    placeholder: !parent ? (agentLabelOf() ? `Message ${agentLabelOf()}` : 'Message session') : agentLabelOf() ? `Ask ${agentLabelOf()} a side question` : 'Ask a side question',
    label: parent ? 'Side chat message' : (agentLabelOf() ? `Message ${agentLabelOf()}` : 'Session message'),
    agent: currentAgent, chatOf: () => id, sessionChat: isRealSide ? () => id : null, running, session: () => chat,
    withControls: true,
    onlyAgent: !parent ? currentAgent : null,
    inProject: Boolean(parent),
    onAgentChange: nextAgent => {
      currentAgent = nextAgent;
      const nextLabel = agentLabelOf();
      emptyTitle.textContent = nextLabel ? `Side chat with ${nextLabel}` : 'Side chat';
      drawSessionHead();
      if (poly.tabs.has(tab)) poly.tabs.update(tab, { agent: currentAgent });
    },
    onSend: ({ text, items, upload, queue, flight }) => send(text, items, upload, queue, flight),
    onStop: () => stop(),
  });
  composer.onShowing(() => {
    if (ended) return;
    if (composer.sending() && !composer.sending().taken) conversation.toEnd();
    draw();
  });
  box.append(...(parent ? [] : [head]), empty, conversation.node, composer.node);
  if (parent) composer.node.querySelector('.composer-box')?.after(head);
  // Files dropped anywhere in the agent-session tab attach as they do in the main chat.
  for (const type of ['dragenter', 'dragover']) box.addEventListener(type, event => composer.dragOver(event));
  box.addEventListener('drop', event => { event.stopPropagation(); composer.drop(event); });
  box.addEventListener('dragleave', event => { if (!box.contains(event.relatedTarget)) composer.dragEnd(); });
  // A click anywhere in it puts the focus in the side chat, so that its Esc is its own (below), not the main chat's.
  box.tabIndex = -1;
  // Esc inside a side chat targets only this side chat, never the main chat: declines a waiting approval, skips a focused
  // question, stops a running turn on the second press (the first press arms "Esc" on Stop, and stopping focuses the box),
  // or otherwise toggles focus between the composer and outside it.
  let armed = false;
  const arm = on => { armed = on; armStop(view, box, on); };
  box.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented || event.isComposing) return;
    event.preventDefault();
    if (cards.deny() || cards.skipFocused()) return;
    if (composer.cancel()) return;
    if (running()) {
      if (!armed) { arm(true); return; }
      if (event.repeat) return;
      stop();
      composer.focus();
      return;
    }
    if (composer.hasFocus()) composer.blur(); else composer.focus();
  });

  async function stop() {
    arm(false);
    try { await poly.post(view.chatPath(id, 'stop'), {}); await refresh(); }
    catch (error) { composer.say(error.message); }
  }
  // Upload any attached images to the side chat first (`createIntake`'s `upload`), preserving their original filenames.
  async function send(text, items = [], upload = null, queue = false, flight = null, extra = null) {
    const words = String(text ?? '');
    if (pending || (!words.trim() && !items.length)) return;
    // `/side` in a side chat is refused, as the app refuses it (`composer.sideSlashCommand.unavailableInSideChat`).
    if (parent && /^\/side(\s|$)/.test(words.trim())) throw new Error('/side works only in the main chat');
    // Codex's `/memories` typed here opens its picker, as in the chat's own box (`composer.js` `showMemories`) and in
    // Codex's screen (`tui/src/chatwidget/slash_dispatch.rs`, `SlashCommand::Memories`), never a message; during a task
    // Codex refuses it in these words (`tui/src/slash_command.rs`, `available_during_task`).
    if (currentAgent === 'codex' && /^\/memories(\s|$)/.test(words.trim()) && poly.composer?.memories) {
      if (running()) throw new Error("'/memories' is disabled while a task is in progress.");
      void poly.composer.memories(id);
      return null;
    }
    pending = true;
    drawSessionHead();
    try {
      const answer = await sendTo(view, id, words, items, upload, queue, flight, extra);
      asked = true;
      conversation.toEnd();
      await refresh();
      return answer;
    } finally { pending = false; if (!ended) drawSessionHead(); composer.drawAction(); }
  }
  function draw() {
    const said = state.more || state.records.some(record => record.type === 'message' || record.type === 'step') || running() || Boolean(composer.sending()) || queued().length > 0;
    empty.hidden = !parent || said;
    conversation.node.hidden = Boolean(parent) && !said;
    conversation.set(state.records, state);
  }
  // Kept level with the engine (`core.js` `level`); a hidden tab has its status from summaries and is read once shown.
  let summaryCount = 0;
  const reader = shell.level(async () => {
    if (!id || ended) return;
    const snap = summaryCount;
    try {
      const result = await sessionTail(view, id, state, isRealSide, composer.awaitingDelivery());
      if (ended || result.chat?.id !== id) return;
      if (result.catchingUp) reader.owe();
      chat = result.chat;
      onChat?.(chat);
      Object.assign(state, result);
      asked ||= result.more || state.records.some(r => r.type === 'turn' && r.cause !== 'import');
      // If a newer `summary` already updated hidden-tab status while this read was in flight, do not clobber it.
      const freshStatus = summaryCount === snap || poly.tabs.isShown(tab);
      if (freshStatus) liveRunning = chat?.status === 'running';
      draw();
      composer.settle(state.records);
      cards.update(chat);
      // An answer that ends while its tab is out of sight is unread until the tab is seen (the app's `hasUnreadChat`).
      if (freshStatus) {
        if (!liveRunning && wasRunning && !poly.tabs.isShown(tab)) unread = true;
        if (!liveRunning && armed) arm(false);
        wasRunning = liveRunning;
        if (chat?.selection?.agent) currentAgent = chat.selection.agent;
      }
      composer.syncSelection?.(chat?.selection);
      drawSessionHead();
      composer.drawAction();
      const shownTitle = freshStatus && chat?.title ? chat.title : title;
      const attention = summary?.state === 'needs-you' ? waitWords(summary) : '';
      poly.tabs.update(tab, { busy: Boolean(liveRunning || summary?.state === 'working' || summary?.since) && !attention, attention, unread, agent: currentAgent, ...(shownTitle ? { title: shownTitle } : {}) });
    } catch (error) {
      // Its main chat deleted or archived took it (`closeSidesOf`): the tab goes with it.
      if (error.code !== 'not-found') throw error;
      pane.close();
    }
  }, { machine: () => view.connection() || null, shown: () => !pane.held && poly.tabs.isShown(tab) });
  const refresh = () => reader.read().catch(() => {});
  function onVisibility() {
    if (ended) return;
    drawSessionHead();
    if (!poly.tabs.isShown(tab)) return;
    if (unread) { unread = false; poly.tabs.update(tab, { unread }); }
  }
  const seen = poly.on('tabs', onVisibility);
  const offLayout = poly.on('layout', onVisibility);
  const offSummary = poly.on('summary', next => {
    if (next?.id !== id || ended) return;
    // Promoted to a main chat (e.g. from another window or before the local event): close this side-chat tab cleanly.
    if (isRealSide && !next.sideParent) { pane.close(); return; }
    summary = next;
    summaryCount += 1;
    if (pane.held) return;
    if (!poly.tabs.isShown(tab)) {
      const busy = next.status === 'running' || next.state === 'working';
      const attention = next.state === 'needs-you' ? waitWords(next) : '';
      liveRunning = busy;
      if (!busy && wasRunning) unread = true;
      if (!busy && armed) arm(false);
      wasRunning = busy;
      if (next.title) title = next.title;
      if (next.agent) currentAgent = next.agent;
      poly.tabs.update(tab, { busy: busy && !attention, attention, unread, agent: currentAgent, ...(next.title ? { title: next.title } : {}) });
    }
    reader.owe();
  });
  // Its reply as it is written: the engine's `chat` event of any chat (`core.js`, `chat-changed`), while its turn runs.
  const offLive = poly.on('chat-changed', data => {
    if (data?.chat === id && !ended && !pane.held && (running() || !poly.tabs.isShown(tab))) reader.owe();
  });
  // Deleted from its menu (here, Agents or History; `projects.js` `deleteOne`): its tab goes with it.
  const offDeleted = poly.on('chat-deleted', data => { if (data?.id === id && !ended) pane.close(); });
  const unsubscribe = () => { offSummary(); offLive(); offDeleted(); };
  // Its tab closed, shown or not: what it holds goes, and its chat keeps it no more. A tab brought back behind its chat
  // (`restoreSides`) is not mounted until shown, and core runs a mount's dispose only for a mounted tab; so this runs
  // from `closing` and `close` too, else a pane whose tab is gone stays in `panes`, and Agents' row, finding it, opens
  // nothing (0.2.3).
  let gone = false;
  function teardown() {
    if (gone) return;
    gone = true;
    ended = true; reader.drop(); unsubscribe(); seen(); offLayout(); pins?.close?.(); conversation.dispose(); composer.destroy(); panes.delete(tab);
    if (parent) forgetTab(poly, parent, id);
  }
  const pane = {
    tab, parent,
    get id() { return id; },
    held: false,
    refresh,
    close: () => { teardown(); return poly.tabs.close(tab, { forget: true }); },
    busy: () => pending || running(),
    focus: () => composer.focus(),
    insert(text) { composer.insert(text, true); },
    // A question given to it (`/side <question>`, a queued message with its images) and refused goes back into its box,
    // never lost. Its images are kept in the side chat by their bytes, as its box's pasted ones are (`createIntake`).
    send: (text, items = []) => send(text, items, items.length ? chatId => keepImages(view, chatId, items) : null).catch(error => {
      composer.giveBack([String(text ?? '')]);
      composer.attach(items);
      composer.say(error.message);
    }),
  };
  panes.set(tab, pane);
  drawSessionHead();
  draw();
  // Respect explicit opener placement (pane `+` or ⌥ for side-by-side), otherwise follow Settings › General › Open side
  // chats (`sidePlace`); `core.js` `placeFor` and `placeTab` make room (collapsing the right panel if needed) or fall back
  // to a tab in the chat's pane.
  poly.tabs.open({
    id: tab, kind: 'agent', agentKind: parent ? 'side' : null, agent: currentAgent, title, front,
    ...(parent ? (where?.pane ? { pane: where.pane } : { place: where?.place || sidePlace(poly) }) : {}),
    mount(host) {
      host.append(box);
      drawSessionHead();
      // One brought back behind its chat after a reload (`restoreSides`) or opened for an approval card leaves focus where it is.
      if (focus) composer.focus();
      return teardown;
    },
    focus: () => composer.focus(),
    // A side chat's tab menu is its chat's (`projects.js` `sideChatItems`: Rename, Open in terminal, Copy, Delete), with
    // Open side by side first; a History session's (no parent) keeps its own two.
    menu: () => {
      const beside = poly.tabs.inChatPane?.(tab) ? [{ label: 'Open side by side', run: () => poly.tabs.split(tab, 'right') }] : [];
      if (parent) return import('../projects.js').then(({ sideChatItems }) => sideChatItems(id, parent, beside));
      return [...beside, ...(canOpenInTerminal() ? [{ label: 'Open in terminal', disabled: running(), title: running() ? 'Stop the turn to resume it in a terminal' : null, run: openInTerminal }] : [])];
    },
    // Its title is its chat's: renamed in place, the chat is renamed (`hand.js` `renameInPlace`).
    ...(parent ? { rename: value => import('../projects.js').then(({ setChatTitle }) => setChatTitle(id, value)) } : {}),
    // Side chats persist when their tab closes (they remain listed alongside sub-agents and are deleted only with their
    // chat). Clean up pane state here even if the tab was never mounted (`teardown`).
    closing: () => { teardown(); return true; },
  });
  if (parent) keepTab(poly, parent, { id, agent: currentAgent, title });
  // Right-clicking selected text in a side chat offers sending the quote into the main chat's composer (without sending),
  // mirroring "Ask in side chat" from the main conversation (`conversation.js`).
  if (parent) conversation.node.addEventListener('contextmenu', event => {
    if (event.defaultPrevented) return;
    const reply = event.target instanceof Element ? event.target.closest('.message-reply') : null;
    if (!reply || !view.composer?.insert) return;
    const text = shell.rightClickSelection(event, reply);
    if (!text.trim()) return;
    event.preventDefault();
    // Copy first, as the system's own menu has it and as the main chat's selection menu does (`copySelection`).
    poly.ui.menu(event, [copySelection(text), '-', { label: 'Add to main chat', run: () => {
      if (!poly.tabs.isShown('chat')) poly.tabs.front('chat');
      view.composer.insert(text, true);
    } }]);
  });
  // Read the side chat's current selection (and history if reopened) so model/effort/permissions controls stay synced;
  // a tab restored behind another waits until it is shown.
  if (poly.tabs.isShown(tab)) refresh();
  else {
    reader.owe();
    if (liveRunning) poly.tabs.update(tab, { busy: true });
  }
  return pane;
}

// ---- A sub-agent ---------------------------------------------------------------------------------------------------------

// The one line over a sub-agent's box, or where the box would stand: Codex's, where it takes no message now (it takes one
// for a sub-agent whose thread is open and takes direct input, its `canAcceptDirectInput`); Claude Code's, before the first
// message, that it goes on as a session of its own, which its parent does not see.
function boxWords(agent, live, takes) {
  if (agent === 'claude') return live ? 'A message waits until it finishes, then goes on in a session its chat does not see.' : 'A message goes on in a session of its own, which its chat does not see.';
  if (agent === 'codex' && !takes) return live ? 'Codex does not take direct messages for this sub-agent.' : 'Thread closed — open as a chat tab or in a terminal to continue it.';
  return '';
}

// A sub-agent's conversation as the chat's records: a turn for each message the sub-agent was given (its task, a message
// of the person's or of its parent's), each ended where the next begins and the last as the sub-agent ended (done,
// failed or stopped), or running while it runs; each record with its turn, its `seq` and its id. Its own sub-agents are
// steps (`Agent` and their task), as its tab opens none of them. Its records' `seq` are under zero, each the same
// from read to read, so that those of the session it continues in follow them with their own. `facts`: its agent, model
// and effort, its start, its end.
const SUB_SEQ = 1e9;
function asLog(records, { sub, agent, model = null, effort = null, startedAt = null, endedAt = null, state }) {
  const out = [];
  const turns = [];
  let seq = 0;
  const begin = at => { const turn = { id: `${sub}:t${turns.length + 1}`, at, last: at }; turns.push(turn); out.push({ type: 'turn', turn: turn.id, seq: ++seq, agent, model, effort, cause: 'subagent', at }); return turn; };
  let turn = null;
  for (const record of records) {
    const at = typeof record.at === 'string' && record.at ? record.at : null;
    if (record.type === 'message' && record.role === 'user') turn = begin(at || (turns.length ? null : startedAt));
    else if (!turn) turn = begin(startedAt);
    if (at) turn.last = at;
    const id = record.id || `${sub}:${seq + 1}`;
    const kept = record.type === 'step' && record.kind === 'agent' ? { ...record, kind: 'tool', title: 'Agent', input: { description: record.input?.task || record.input?.type || '' } } : record;
    out.push({ ...kept, id, turn: turn.id, seq: ++seq, agent });
  }
  const live = state === 'running' || state === 'waiting';
  turns.forEach((each, index) => {
    const next = turns[index + 1];
    const last = !next;
    if (last && live) return;
    const at = last ? endedAt || each.last : next.at || each.last;
    // A time it began with no time it ended, or none it began: "Worked", as a turn whose clock is not known.
    if (!at || !each.at) out.find(record => record.type === 'turn' && record.turn === each.id).at = null;
    const status = !last || state === 'done' ? 'completed' : state === 'failed' ? 'failed' : 'interrupted';
    out.push({ type: 'turn-end', turn: each.id, seq: ++seq, agent, at: at || new Date(0).toISOString(), status,
      ...(status === 'failed' ? { error: { category: 'failed', message: '' } } : status === 'interrupted' ? { error: { category: 'interrupted', message: 'Stopped' } } : {}) });
  });
  for (const record of out) record.seq -= SUB_SEQ;
  return { records: out, last: turns.at(-1) || null };
}

// The sub-agent's tab body (`background.js` `openItem`, with what it keeps for every item's tab in `context`: its follow
// timer and its reads on each `chat` event of the chat, `tabs`, `follow`; Stop, `stopTask`).
export function mountSubagent(context, host) {
  const { view, task, id: tabId, chatId, stopped, stopTask, tabs, opened, follow, STATE_WORD } = context;
  const { poly, make, button, enc } = view;
  let activeId = task.id;
  let last = task;
  let shown = null;
  let changedAt = Date.now();
  let changeKey = '';
  let failure = null;
  // Whether its CLI keeps its task as its first message (`drawHead`).
  let hasTask = true;
  // The chat's own drawing reads this conversation, not the chat on screen.
  const state = over(poly.state, { chatId, records: [], chat: null });
  let chat = null;
  let conversation = null;
  const subView = over(view, {
    poly: over(poly, { state }), chat: () => chat, tabId, background: { open: () => false },
    reveal: node => conversation?.revealCard?.(node),
    writeScroll: fn => (conversation ? conversation.writeScroll(fn) : fn()),
    composer: { send: value => message(value.text).catch(error => composer?.say(error.message)), setPlan: plan => own && poly.post(view.chatPath(own.id, 'select'), { plan }), focus: () => composer?.focus() },
  });
  const steps = createSteps(subView);
  if (!subView.editDiff) subView.editDiff = steps.editDiff;
  // A Claude Code sub-agent's own session (`src/engine.ts`, `subagentSession`) once a person has written to it: its chat's
  // id, its state and its own records, those from its first `selection` on (before it, the sub-agent's, drawn here as read
  // from its CLI). Its requests are the cards of its tab.
  let own = null;
  let ownLiveRunning = false;
  let ownSummaryCount = 0;
  let sub = [];
  let closed = false;
  let handedOff = false;
  const cards = createCards(subView);
  const ownRunning = () => Boolean(own) && ownLiveRunning;
  // Once an item disappears from the active background list it has ended and no longer offers Stop: keep its last ended
  // state, otherwise mark it "stopped" if the user stopped it from the page, or "done". Completed records in
  // `ChatState.subagents` provide the final state. When a pending OpenCode/Kilo spawn promotes from its initial
  // `toolCallId` to its real child session ID (`pendingId`), rebind `activeId` seamlessly so the tab stays live.
  const agentOf = now => now.agent || view.chat()?.turn?.agent || view.chat()?.last?.agent || null;
  const current = () => {
    const parentChat = poly.state.chatId === chatId ? view.chat() : null;
    const listed = (parentChat?.background || []).find(item => item.id === activeId || item.pendingId === activeId);
    if (listed) {
      if (listed.id !== activeId) activeId = listed.id;
      return (last = { ...last, ...listed });
    }
    const subagents = parentChat?.subagents || [];
    let ended = subagents.find(item => item.id === activeId || item.pendingId === activeId);
    if (ended && ended.id !== activeId) activeId = ended.id;
    if (!ended && last.stoppable === false && last.startedAt) {
      const agent = agentOf(last);
      if (agent === 'opencode' || agent === 'kilo') {
        const lastMs = Date.parse(last.startedAt);
        if (Number.isFinite(lastMs)) {
          const lastLabel = String(last.title || last.name || '').trim();
          let best = null;
          let bestSameLabel = false;
          let bestDiff = Infinity;
          for (const item of subagents) {
            if (item.agent !== agent || !item.startedAt) continue;
            const itemMs = Date.parse(item.startedAt);
            if (!Number.isFinite(itemMs)) continue;
            const diff = Math.abs(itemMs - lastMs);
            if (diff > 10_000) continue;
            const itemLabel = String(item.title || item.name || '').trim();
            const sameLabel = Boolean(lastLabel && itemLabel && itemLabel === lastLabel);
            if (!best || (sameLabel && !bestSameLabel) || (sameLabel === bestSameLabel && diff < bestDiff)) {
              best = item;
              bestSameLabel = sameLabel;
              bestDiff = diff;
            }
          }
          if (best) { ended = best; activeId = best.id; }
        }
      }
    }
    const state = ['done', 'failed', 'stopped'].includes(ended?.state) ? ended.state : ['done', 'failed', 'stopped'].includes(last.state) ? last.state : stopped.has(activeId) ? 'stopped' : 'done';
    if (!ended && state === 'stopped' && last.state !== 'stopped') last = { ...last, state };
    const canMessage = ended ? ended.canMessage === true : (!String(activeId || '').startsWith('cli:') && agentOf(last) === 'antigravity');
    return { ...last, ...(ended || {}), id: activeId, state, stoppable: false, canMessage };
  };
  const live = () => ['running', 'waiting'].includes(current().state);
  const hasRealSessionId = (agent, now) => {
    const id = String(now?.id || activeId || '').trim();
    if (!id || id.startsWith('cli:')) return false;
    if (agent === 'opencode' || agent === 'kilo') {
      if (live() && !now.stoppable) return false;
      if (/^(?:call_|toolu_|tooluse_|tool_|fc_|tc_|function_call_|chatcmpl-)/i.test(id)) return false;
    }
    return true;
  };
  // Its model and effort, where the chat's step of it gave them (a Codex sub-agent's spawn).
  const factsOf = () => (poly.state.chatId === chatId ? poly.state.records || [] : []).findLast(record => record.type === 'step' && record.kind === 'agent' && record.id === activeId)?.input || {};

  const element = make('div', 'agent-session subagent-session');
  // Its head, one line: the agent's mark, its name, whose sub-agent it is and its state, then what is done to it.
  const head = make('div', 'session-head');
  conversation = sessionLog(subView, { steps, cards });
  conversation.setEmpty(make('p', 'note', 'No messages yet'));
  let composer = null;
  const quiet = make('p', 'session-quiet');
  quiet.hidden = true;
  element.append(head, conversation.node, quiet);
  // Files dropped anywhere in the sub-agent tab attach when its composer is shown.
  for (const type of ['dragenter', 'dragover']) element.addEventListener(type, event => composer?.dragOver(event));
  element.addEventListener('drop', event => { if (!composer) return; event.stopPropagation(); composer.drop(event); });
  element.addEventListener('dragleave', event => { if (!element.contains(event.relatedTarget)) composer?.dragEnd(); });
  // A click anywhere in it puts the focus here, so that its Esc is its own and never the chat's: a request declined, a
  // question skipped, its own session's turn stopped at the second Esc, as in a side chat (`createPane`).
  element.tabIndex = -1;
  let armed = false;
  element.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented || event.isComposing) return;
    event.preventDefault();
    if (own && (cards.deny() || cards.skipFocused())) return;
    if (composer?.cancel()) return;
    if (ownRunning()) { if (!armed) { arm(true); return; } if (!event.repeat) stopOwn(); return; }
    if (!composer) return;
    if (composer.hasFocus()) composer.blur(); else composer.focus();
  });
  const arm = on => { armed = on; armStop(view, element, on); };
  host.classList.add('item-host');
  host.append(element);

  // As Orca's "Continue in terminal" (`SortableTabContextMenu.tsx`); Codex, Antigravity, OpenCode, and Kilo have resumable
  // child sessions (a Claude Code sub-agent has none, 409).
  const openInTerminal = () => resumeInTerminal(poly, () => poly.get(`${view.chatPath(chatId, 'subagents')}/${enc(activeId)}/resume-command`),
    { options: ({ cwd }) => (cwd && barePath(cwd) !== barePath(view.chat()?.cwd) ? { folder: barePath(cwd) } : {}) });
  async function openAsChatTab() {
    const now = current();
    const agent = agentOf(now);
    const folder = now.cwd || view.chat()?.cwd || '';
    if (!folder) { poly.ui.toast('No folder for this sub-agent session.', { error: true }); return false; }
    const connection = view.connection?.() || poly.state.project?.connection || null;
    const pane = await openHistorySession(poly, { agent, id: activeId, folder, connection, title: subagentName(now) });
    if (pane) poly.tabs.close(tabId, { forget: true });
    return Boolean(pane);
  }
  function drawHead() {
    const now = current();
    const agent = agentOf(now);
    const name = subagentName(now);
    const parentTitle = (poly.state.chatId === chatId ? view.chat()?.title : '') || 'this chat';
    const who = make('span', 'session-who');
    if (agent) who.append(view.mark(agent));
    const title = make('span', 'session-name', name);
    // Where its CLI keeps no words of its task (a Codex sub-agent whose spawn's message Codex writes encrypted), the path it
    // was spawned at, as Codex's own `/subagents` heads it (`src/codex.ts`, `taskOf`); else its task is its first message.
    const spawned = String(now.task || now.type || '').trim();
    const named = !hasTask && spawned && spawned !== name && !name.includes(spawned) ? spawned : '';
    title.title = [name, named || (typeof now.task === 'string' && now.task.trim() !== name ? now.task.trim().slice(0, 400) : ''), now.cwd || ''].filter(Boolean).join('\n');
    who.append(title);
    if (named) who.append(make('span', 'session-task', named));
    const stateWord = make('span', 'session-state', STATE_WORD[now.state] || now.state || '');
    if (ownRunning()) stateWord.textContent = STATE_WORD.running;
    stateWord.dataset.state = ownRunning() ? 'running' : stopped.has(now.id) && live() ? 'stopped' : now.state || '';
    // Whose sub-agent it is: the chat's title, which opens it. Its agent is its mark's.
    const of = make('span', 'session-of');
    const back = button('session-parent', parentTitle, () => poly.openChat?.(chatId));
    back.title = `${AGENT_NAMES[agent] || view.agentName(agent)} sub-agent of ${parentTitle}: open the chat`;
    of.append('Sub-agent of ', back);
    // The box where its CLI takes a message: Claude Code always, any other while its sub-agent takes one (`canMessage`).
    const isCli = String(now?.id || activeId || '').startsWith('cli:');
    const takes = !isCli && (agent === 'claude' || now.canMessage === true);
    const tools = make('span', 'session-tools');
    if (live() && now.stoppable) tools.append(button('btn btn-small', stopped.has(now.id) ? 'Stopping…' : 'Stop', () => stopTask(current())));
    if (hasRealSessionId(agent, now) && ((agent === 'opencode' || agent === 'kilo') || (agent === 'codex' && !takes)) && !live() && (now.cwd || view.chat()?.cwd)) {
      tools.append(button('btn btn-small', 'Open as chat tab', () => { openAsChatTab(); }));
    }
    if ((agent === 'codex' || agent === 'antigravity' || agent === 'opencode' || agent === 'kilo') && hasRealSessionId(agent, now)) {
      tools.append(button('btn btn-small', 'Open in terminal', openInTerminal));
    }
    // Link to this session in SITREP when the Agents panel discovered one, opening in the user's browser.
    const page = poly.agents?.sitrepFor?.(now.id) || null;
    if (page) tools.append(button('btn btn-small', 'Open in SITREP', () => poly.open('browser', { url: poly.agents?.sitrepFor?.(current().id) || page }).catch(shell.fail)));
    // Drawn again at each of its chat's updates: what reads the same stays in the page (WebKit loses a click whose button
    // was replaced mid-press); each button reads what it acts on when pressed (`current`).
    keepSame(head, [who, stateWord, of, tools]);
    if (takes && !composer) {
      composer = sessionBox(subView, {
        placeholder: `Message ${name}`, label: `Message ${name}`, agent,
        // A Codex sub-agent's images are kept in its chat, whose engine gives Codex their paths (`messageSubagent`); a
        // Claude Code one's in its own session, made by then (`message`).
        chatOf: () => own?.id || chatId,
        onSend: ({ text, items, upload, queue, flight }) => message(text, items, upload, queue, flight),
        running: ownRunning, onStop: () => stopOwn(), session: () => own?.chat || null, waits: () => agent === 'claude' && live(),
      });
      element.append(composer.node);
    } else if (!takes && composer) { composer.node.remove(); composer.destroy(); composer = null; }
    const words = own?.records.length || isCli ? '' : boxWords(agent, live(), takes);
    quiet.textContent = words;
    quiet.hidden = !words;
    composer?.drawAction();
    // Show a spinner on the tab while the sub-agent is running.
    if (poly.tabs.has(tabId)) poly.tabs.update(tabId, { busy: live() || ownRunning() });
  }
  // A message to it, through its CLI's own means: Codex's into its thread; Claude Code's into its own session, queued there
  // while it runs or while a turn of that session runs and Settings says so.
  async function message(text, items = [], upload = null, queue = false, flight = null) {
    if (agentOf(current()) !== 'claude') {
      stopped.delete(activeId);
      const pictures = items.filter(item => typeof item.text !== 'string');
      const images = pictures.length && upload ? await upload(chatId) : [];
      const body = [text, ...attachedTexts(items)].filter(Boolean).join('\n');
      await poly.post(`${view.chatPath(chatId, 'subagents')}/${enc(activeId)}/message`, { text: body, ...(images.length ? { images } : {}) });
      conversation.toEnd();
      read();
      return;
    }
    if (!own) own = { id: (await poly.post(`${view.chatPath(chatId, 'subagents')}/${enc(activeId)}/session`, {})).id, chat: null, records: [] };
    state.chatId = own.id;
    await sendTo(view, own.id, text, items, upload, queue, flight);
    conversation.toEnd();
    await readOwn();
  }
  async function stopOwn() {
    arm(false);
    try { await poly.post(view.chatPath(own.id, 'stop'), {}); await readOwn(); } catch (error) { composer?.say(error.message); }
  }
  const ownReader = shell.level(async () => {
    if (!own || closed) return;
    const { id } = own;
    const snap = ownSummaryCount;
    try {
      const result = await sessionTail(view, id, own, true);
      if (closed || own?.id !== id) return;
      Object.assign(own, result);
      if (ownSummaryCount === snap || poly.tabs.isShown(tabId)) ownLiveRunning = own.chat?.status === 'running';
    } catch (error) {
      // Brought into a chat of Poly's from History (`continueSession`): its entry is that chat's now.
      if (closed || own?.id !== id) return;
      if (error.code !== 'not-found') throw error;
      own = null;
      ownLiveRunning = false;
      state.chatId = chatId;
    } finally {
      if (!closed) {
        if (!ownRunning() && armed) arm(false);
        draw(sub);
        drawHead();
        if (own?.chat) cards.update(own.chat);
      }
    }
  }, { machine: () => view.connection() || null, shown: () => poly.tabs.isShown(tabId) });
  const readOwn = () => ownReader.read().catch(() => {});
  const offs = [
    poly.on('summary', summary => {
      if (!own || summary?.id !== own.id) return;
      ownSummaryCount += 1;
      if (!poly.tabs.isShown(tabId)) {
        ownLiveRunning = summary.status === 'running';
        if (poly.tabs.has(tabId)) poly.tabs.update(tabId, { busy: live() || ownLiveRunning });
        if (!ownLiveRunning && armed) arm(false);
      }
      ownReader.owe();
    }),
    poly.on('chat-changed', data => {
      if (own && data?.chat === own.id && (ownRunning() || !poly.tabs.isShown(tabId))) ownReader.owe();
    }),
  ];
  // Its conversation, drawn once read; the running turn's clock from when it began, and its phase from what it last did
  // (a new step, or the latest tool and tokens the chat's list gives it).
  function draw(records) {
    const now = current();
    const agent = agentOf(now);
    const facts = factsOf();
    const key = JSON.stringify([records.length, now.tools, now.tokens, now.latest, now.state]);
    if (key !== changeKey) { changeKey = key; changedAt = Date.now(); }
    const { records: log, last: lastTurn } = asLog(records, { sub: activeId, agent, model: facts.model || null, effort: facts.effort || null, startedAt: now.startedAt || null, endedAt: now.endedAt || null, state: now.state });
    let turn = null;
    if (live()) {
      // A Claude, Antigravity, OpenCode, or Kilo tool call with no result yet is the step under way, drawn as the chat draws its running step.
      const open = log.findLast(record => record.type === 'step' && record.turn === lastTurn?.id && record.output === null && (agent === 'claude' || agent === 'antigravity' || agent === 'opencode' || agent === 'kilo'));
      const kept = open ? log.filter(record => record !== open) : log;
      turn = { id: lastTurn?.id || `${activeId}:t1`, agent, model: facts.model || null, startedAt: lastTurn?.at || now.startedAt || new Date(changedAt).toISOString(),
        lastEventAt: new Date(changedAt).toISOString(), phase: null, text: null,
        requests: now.state === 'waiting' ? [{ kind: 'approval', at: new Date(changedAt).toISOString() }] : [],
        steps: open ? [{ ...open }] : [] };
      chat = { id: `subagent:${activeId}`, status: 'running', turn, cwd: view.chat()?.cwd, title: now.title };
      Object.assign(state, { records: kept, chat });
      conversation.set(kept);
      return;
    }
    // What its own session holds follows it, after a line that says so.
    const said = own?.more || own?.records.some(record => record.type === 'message' || record.type === 'step') || ownRunning();
    const prefix = said ? [...log, { type: 'message', role: 'notice', id: `${activeId}:own`, turn: null, seq: -1, agent, at: own.records[0]?.at, text: 'Continued in a session of its own, which its chat does not see.' }] : [];
    chat = said ? own.chat : { id: `subagent:${activeId}`, status: 'idle', turn: null, cwd: view.chat()?.cwd, title: now.title };
    const session = said ? own.records : log;
    Object.assign(state, { records: said && !own.more ? [...prefix, ...session] : session, chat });
    conversation.set(session, said ? own : null, prefix);
  }
  const reader = shell.level(async () => {
    if (poly.state.chatId !== chatId) return;
    drawHead();
    try {
      const answer = await poly.get(`${view.chatPath(chatId, 'subagents')}/${enc(activeId)}?${there(view)}`);
      failure?.remove();
      failure = null;
      const records = Array.isArray(answer?.records) ? answer.records : [];
      sub = records;
      if (answer?.session && answer.session !== own?.id) { own = { id: answer.session, chat: null, records: [] }; state.chatId = own.id; readOwn(); }
      hasTask = records.some(record => record.type === 'message' && record.role === 'user');
      // An answer that has not changed is drawn again only for its clock and state.
      const key = JSON.stringify(records);
      if (key !== shown || live()) { shown = key; draw(records); }
    } catch (error) {
      const now = current();
      const agent = agentOf(now);
      if (live() && !now.stoppable && (agent === 'opencode' || agent === 'kilo') && error?.code === 'not-found') {
        // Pending spawn whose child session ID has not arrived yet: show its task if known and wait for promotion.
        if (shown === null && now.task) draw([{ type: 'message', role: 'user', text: now.task, at: now.startedAt || null }]);
        return;
      }
      // Offline OpenCode/Kilo sub-agent reading normally returns records directly; fall back to opening via History's
      // `session/load` path only if an older/unreadable session still returns `not-found`.
      if (!handedOff && !live() && error?.code === 'not-found' && shown === null
        && (agent === 'opencode' || agent === 'kilo') && hasRealSessionId(agent, now) && (now.cwd || view.chat()?.cwd)) {
        handedOff = true;
        if (await openAsChatTab()) return;
      }
      // A failed read keeps what is on screen and says why under it, until a read succeeds; with nothing read yet,
      // its words alone.
      failure?.remove();
      failure = make('p', 'note note-error', error.message);
      if (shown === null) conversation.setEmpty(failure);
      else conversation.node.querySelector('.chat-tail')?.append(failure);
      if (shown === null) conversation.render();
      throw error;
    } finally {
      drawHead();
      follow();
    }
  }, { machine: () => view.connection() || null, failed: () => true });
  const read = () => reader.read().catch(() => {});
  tabs.set(tabId, { chatId, read, live, drawHead });
  read();
  return () => { closed = true; reader.drop(); ownReader.drop(); for (const off of offs) off(); tabs.delete(tabId); opened.delete(tabId); conversation.dispose(); composer?.destroy(); };
}
