// The page's core: the shared `poly` object provided to the shell, the chat (`conversation.js`) and the workbench
// (`workbench.js`). It holds engine requests, on-screen state and server events, navigation, panels, commands, page
// storage, and native macOS bridge calls. Plain JavaScript, no build step required.
//
// `poly` is the shared API. `start` and `shell` are internal to the shell (`shell.js` and its mounted modules).


const enc = encodeURIComponent;
const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');

export const baseName = path => String(path || '').replace(/\/+$/, '').split('/').pop() || String(path || '');
export const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
export function quotePathForPrompt(path) {
  let value = String(path || '');
  if (!/[\s()[\]<>]/.test(value)) return value;
  if (/\s/.test(value) && !value.includes('/') && !value.startsWith('~')) value = `./${value}`;
  const longest = Math.max(0, ...(value.match(/`+/g) || []).map(run => run.length));
  const ticks = '`'.repeat(longest + 1);
  const pad = value.startsWith('`') || value.endsWith('`') || (value.startsWith(' ') && value.endsWith(' ')) ? ' ' : '';
  return `${ticks}${pad}${value}${pad}${ticks}`;
}
// A file attached from a page that has no path of its own for it (`app.stage`), or copied to a chat's machine
// (`/api/connections/:id/upload`), is kept in a folder of its own, and a message names it by its path alone on a line, after
// its words (`attachedTexts`). `messageParts` reads that form back: the words, and those files; `asRead`, a message in one
// piece, its files by their names.
const KEPT_IN = /\/(?:staged|staged-remote|\.poly\/drops)\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
function keptFile(line) {
  const ticks = /^`+/.exec(line)?.[0].length || 0;
  const own = ticks ? line.slice(ticks, -ticks) : line;
  // As `quotePathForPrompt` writes that path and no other way: words on its line, or a second path, make it no file.
  const path = [own, own.slice(1, -1)].find(each => each.startsWith('/') && quotePathForPrompt(each) === line);
  const at = path ? path.lastIndexOf('/') : -1;
  return path && at < path.length - 1 && KEPT_IN.test(path.slice(0, at)) ? { path, name: path.slice(at + 1) } : null;
}
export function messageParts(text) {
  let words = String(text || '');
  const files = [];
  for (let file; (file = keptFile(words.slice(words.lastIndexOf('\n') + 1)));) {
    files.unshift(file);
    words = words.slice(0, Math.max(0, words.lastIndexOf('\n')));
  }
  return { words, files };
}
export const asRead = text => { const { words, files } = messageParts(text); return [words, ...files.map(file => file.name)].filter(Boolean).join('\n'); };
export const attachedTexts = items => [false, true].flatMap(kept => items.filter(item => typeof item?.text === 'string' && Boolean(item.kept) === kept).map(item => item.text));
export const isGenericAcp = (id, agents = state.agents) => Boolean(id) && id !== 'antigravity' && (Array.isArray(agents) ? agents : []).find(item => item.id === id)?.kind === 'acp';

// ---- The page's own storage -------------------------------------------------------------------------------------------
// localStorage, as today's page keeps its drafts and choices (`public/app.js:51-54` on `main`): values are JSON under
// `poly:`. Storage is a convenience: the page works without it, so a refusal falls back to the default.
const PREFIX = 'poly:';
// What the page keeps that changes what an agent is sent, what Git or the Mac does, or what is asked first: one choice for
// the Mac and every phone paired with it, so the engine keeps it too (`Settings.page`; its names there in
// `src/contract.ts` `PAGE_SETTINGS_KEYS`) and each page follows it (`followPage`). Looks, sizes, orders, drafts and what
// belongs to one device (its microphone, its keys) stay the page's own.
const SHARED = new Set(['follow-up', 'switch-defaults', 'prompts', 'hidden-efforts', 'review-delivery', 'review-disabled', 'branch-prefix', 'pr-draft',
  'pr-merge-method', 'review-bases', 'files-auto-save', 'terminal-shell', 'voice-auto-send', 'ask-delete-worktrees', 'full-access-confirmed', 'full-access-warning-until', 'clear-unreads-ask']);
const store = {
  get(key, fallback = null) {
    try {
      const raw = localStorage.getItem(PREFIX + key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch { return fallback; }
  },
  // Answers whether the value is kept: false where storage refused it (a full one), for a caller that must know
  // (Files' untitled documents, `final-files/pane.js` `backUp`).
  set(key, value) {
    if (SHARED.has(key)) share(key, value);
    return store.keep(key, value);
  },
  // In this page alone.
  keep(key, value) {
    try {
      if (value === undefined) localStorage.removeItem(PREFIX + key);
      else localStorage.setItem(PREFIX + key, JSON.stringify(value));
      if (typeof key === 'string' && key.startsWith('draft:')) window.__polyDraftWrittenAt = performance.now();
      return true;
    } catch { return false; /* the page works without storage */ }
  },
  // The keys kept that begin with `prefix`, without `poly:` (Files' untitled documents, a key each).
  keys(prefix = '') {
    try { return Object.keys(localStorage).filter(key => key.startsWith(PREFIX + prefix)).map(key => key.slice(PREFIX.length)); } catch { return []; }
  },
};

// ---- Events between the page's parts ----------------------------------------------------------------------------------
// One listener's error is reported and does not stop the others, as the DOM reports an event handler's.
const listeners = new Map();
function on(type, fn) {
  if (!listeners.has(type)) listeners.set(type, new Set());
  listeners.get(type).add(fn);
  return () => listeners.get(type)?.delete(fn);
}
function emit(type, ...args) {
  for (const fn of [...(listeners.get(type) || [])]) {
    try { fn(...args); } catch (error) { console.error(`A "${type}" listener failed:`, error); }
  }
}

// ---- State ------------------------------------------------------------------------------------------------------------
// `project` and `chat` are what is on screen: `chatId` null is a new chat in `project`, created on its first send.
// `records` is the chat's bounded live tail; `more` says whether older records remain. `usage` is each agent's last
// plan-usage reading, kept across restarts. `connected`: whether the engine's event stream is open.
// `failedChat`: the id of the chat whose read failed, until one lands or a chat is opened (`openChat`); `failedReason`:
// that failure's words, where the screen had moved to the chat, which the conversation then shows in its own place.
// `unconfirmed`: the id of a chat drawn from what was kept of it (`keptChats`) until a read of it lands, or is refused and
// leaves nothing of it on screen; what is asked of its requests, offers or running turn waits till then (`heldForRead`).
const state = {
  projects: [], settings: null, agents: [], project: null, chatId: null, chat: null, records: [],
  usage: store.get('usage', {}) || {}, more: false, connected: false, failedChat: null, failedReason: null,
  remoteSession: null, unconfirmed: null,
};
// Each project and each chat of the list by its id, kept with `state.projects` (`takeProjects`, `applySummary`), so that a
// lookup is one step however many chats there are. A side chat is in neither: it is its project's `sides`.
const projectsById = new Map();
const chatsById = new Map();
const projectById = id => projectsById.get(id) || null;
function chatSummary(id) {
  return chatsById.get(id) || null;
}
function indexProjects() {
  projectsById.clear();
  chatsById.clear();
  for (const project of state.projects) {
    if (!projectsById.has(project.id)) projectsById.set(project.id, project);
    for (const chat of project.chats || []) if (!chatsById.has(chat.id)) chatsById.set(chat.id, chat);
  }
}
// The sidebar's order: pinned projects first, then the project order the user chose (`project-order`): `manual` (the
// user's order) or `recent` (most recently active project first, ties keeping the user's order).
const lastActivity = project => (project.chats || []).reduce((latest, chat) => (String(chat.updatedAt || '') > latest ? String(chat.updatedAt || '') : latest), '');
function ordered(projects) {
  const recent = store.get('project-order', 'manual') === 'recent';
  return [...projects].sort((a, b) => (Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)))
    || (recent ? lastActivity(b).localeCompare(lastActivity(a)) : 0)
    || ((a.order ?? 0) - (b.order ?? 0)));
}

// ---- Requests ---------------------------------------------------------------------------------------------------------
// In the browser fallback, the start-up token comes in the page URL (`?token=`); it is sent as `X-Poly-Token` on every
// request, and as `?token=` on GET requests that cannot set headers (EventSource, images). The Mac app passes none.
// POST requests also carry `X-Poly: 1`.
const token = new URLSearchParams(location.search).get('token');
const NO_ANSWER = 'Poly is not responding.';
const withQuery = (path, query) => `${path}${path.includes('?') ? '&' : '?'}${query}`;
const url = path => (token ? withQuery(path, `token=${enc(token)}`) : path);
// Files, Git and `/api/open` work in a folder: the chat's on screen (`?chatId=`), else the project's (`?projectId=`),
// added here when the caller named neither, as today's page added the project (`public/app.js:91-96` on `main`).
const FOLDER_ROUTE = /^\/api\/(?:files|git|open)(?:[/?]|$)/;
// An `/api/open` naming a `folder` alone opens a session's folder in Finder and is passed through as-is.
function address(path) {
  if (!FOLDER_ROUTE.test(path) || /[?&](?:chatId|projectId)=/.test(path)) return path;
  if (/^\/api\/open\?(?:[^#]*&)?folder=/.test(path)) return path;
  if (state.chatId) return withQuery(path, `chatId=${enc(state.chatId)}`);
  if (state.project) return withQuery(path, `projectId=${enc(state.project.id)}`);
  return path;
}
// A refusal rejects with the engine's or the CLI's own words (`message`), its `status`, and any other field of its answer
// (such as a file's `mtime` with a 409). An unreachable engine reports a disconnect; a blank answer falls back to `unsaid`.
const unsaid = status => `The request could not be completed (${status}).`;
// Abort in-flight `fetch()` calls when the page is unloading so WebKit does not log bogus "Fetch API cannot load ...
// due to access control checks." errors during a reload while background provider probes are still running.
let unloading = new AbortController();
const unloadVetos = new Set();
const addUnloadVeto = fn => {
  if (typeof fn !== 'function') return () => {};
  unloadVetos.add(fn);
  return () => unloadVetos.delete(fn);
};
function abortInFlight() {
  const current = unloading;
  unloading = new AbortController();
  current.abort();
}
// Only abort on `beforeunload` when nothing will prompt the user to stay (a cancelled `beforeunload` in the browser
// backup must never abort in-flight requests or leave awaiting callers wedged). `pagehide` still covers a confirmed leave.
window.addEventListener('beforeunload', event => {
  if (event.defaultPrevented || [...unloadVetos].some(fn => fn())) return;
  abortInFlight();
});
window.addEventListener('pagehide', abortInFlight);
function combineSignals(first, second) {
  if (typeof AbortSignal?.any === 'function') return { signal: AbortSignal.any([first, second]), cleanup: () => {} };
  const controller = new AbortController();
  const forward = () => controller.abort();
  if (first.aborted || second.aborted) { controller.abort(); return { signal: controller.signal, cleanup: () => {} }; }
  first.addEventListener('abort', forward, { once: true });
  second.addEventListener('abort', forward, { once: true });
  return {
    signal: controller.signal,
    cleanup() { second.removeEventListener('abort', forward); },
  };
}
let redirectingToPair = false;
function redirectToPair() {
  if (redirectingToPair || app.native || location.pathname === '/pair') return;
  redirectingToPair = true;
  if (eventSource) {
    try { eventSource.close(); } catch { /* ignore close errors */ }
    eventSource = null;
  }
  setConnected(false);
  // The native shell checks its own sign-in first. A tunnel's 401 should show only its offline screen.
  if (app.ios && typeof window.polyIOS?.onSessionRevoked === 'function') {
    Promise.resolve(window.polyIOS.onSessionRevoked()).catch(() => {});
    return;
  }
  state.remoteRevoked = true;
  emit('remote-revoked', { status: 401 });
  const target = state.chatId ? `/pair?chat=${enc(state.chatId)}` : '/pair';
  location.replace(target);
}
// Force restart takes back the reads that wait on an engine it may end (`holdReads`, those `age` ms old or more), and each is
// asked again once it is over (the answer, called): none fails for an engine that is well again by then, and in a browser,
// whose page has six connections, they leave it some to ask by.
const waiting = new Set();
function holdReads(age = 0) {
  let resume;
  const over = new Promise(resolve => { resume = resolve; });
  for (const read of waiting) if (performance.now() - read.at >= age) { read.over = over; read.stop.abort(); }
  return resume;
}
async function call(path, init = {}) {
  const headers = {};
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  if (init.method && init.method !== 'GET') headers['X-Poly'] = '1';
  if (token) headers['X-Poly-Token'] = token;
  const unloadSignal = init.keepalive ? null : unloading.signal;
  const own = init.signal && unloadSignal
    ? combineSignals(init.signal, unloadSignal)
    : { signal: init.signal || unloadSignal, cleanup: () => {} };
  const read = headers['X-Poly'] ? null : { at: performance.now(), stop: new AbortController(), over: null };
  const combined = read
    ? (own.signal ? combineSignals(read.stop.signal, own.signal) : { signal: read.stop.signal, cleanup: () => {} })
    : own;
  if (read) waiting.add(read);
  let response;
  try { response = await fetch(address(path), { ...init, headers, ...(combined.signal ? { signal: combined.signal } : {}) }); }
  catch (error) {
    // The page is going and tells nobody; one still here after all (a link another app took, the browser's Back) does.
    if (unloadSignal?.aborted && !init.signal?.aborted) await new Promise(back => setTimeout(back, 1000));
    else if (read?.over && !init.signal?.aborted) return read.over.then(() => call(path, init));
    else if (error?.name === 'AbortError') throw Object.assign(new Error('Cancelled.'), { name: 'AbortError', aborted: true, status: 0 });
    throw Object.assign(new Error(NO_ANSWER), { status: 0 });
  } finally {
    waiting.delete(read);
    combined.cleanup();
    own.cleanup();
  }
  if (response.ok) return response;
  if (!app.native && response.status === 401 && location.pathname !== '/pair') {
    redirectToPair();
    return new Promise(() => {});
  }
  let detail = {};
  try { detail = await response.json(); } catch { detail = {}; }
  const { error: words, ...rest } = detail && typeof detail === 'object' ? detail : {};
  // Attach the refusal's `code` (`running`, `unavailable`, …) so callers distinguish refusals by code rather than text.
  throw Object.assign(new Error(typeof words === 'string' ? words : unsaid(response.status)), rest,
    { status: response.status, code: typeof rest.code === 'string' ? rest.code : null });
}
async function parsed(response) {
  const text = await response.text();
  return text ? JSON.parse(text) : {};
}
// Plan-usage readings are kept whether they arrive with a turn or via Refresh (`GET /api/providers/:agent/usage` answers
// `{ available, reason, reading }`). Remote-machine readings are keyed under `{agent}@{connection}` from the event's
// `connection` or from the machine of the project queried with `?projectId=`.
const USAGE_ROUTE = /^\/api\/providers\/([^/?]+)\/usage(?:\?(.*))?$/;
async function get(path) {
  const answer = await call(path).then(parsed);
  const usage = USAGE_ROUTE.exec(path);
  if (usage && answer?.reading) {
    const params = new URLSearchParams(usage[2] || '');
    const conn = params.get('connection') || (params.get('projectId') && projectById(params.get('projectId'))?.connection) || null;
    keepUsage(decodeURIComponent(usage[1]), answer.reading, conn);
  }
  return answer;
}
// A Refresh's answer is the agent's whole reading, and replaces the last. A reading that comes with a turn (the engine's
// `usage` event) names only what that turn counted against (Claude's `rate_limit_event`, its windows): it brings those up
// to date, a window by its name, and the rest of the last reading stands, its time with it, so that "Checked" still says
// when the whole was last read.
function keepUsage(agent, reading, connection = null, whole = true) {
  const key = connection ? `${agent}@${connection}` : agent;
  const last = state.usage[key];
  if (!whole && last) {
    const told = new Map((reading.windows || []).map(window => [window.name, window]));
    const windows = (last.windows || []).map(window => told.get(window.name) || window);
    for (const window of told.values()) if (!windows.includes(window)) windows.push(window);
    reading = { ...last, ...reading, windows, at: last.at };
  }
  state.usage = { ...state.usage, [key]: reading };
  store.set('usage', state.usage);
  emit('usage', { type: 'usage', agent, reading, ...(connection ? { connection } : {}) });
}
// Adding, renaming, switching or connecting a remote host returns its status for `state.connections`; removing one sends
// no SSE event, so the list is re-fetched afterward (just like removing a project). The engine emits a `connection` event
// on each state transition in order. Because an event can overtake an in-flight HTTP response, a response updates a
// connection only if no event for it arrived while the request was in flight, ensuring the latest state always wins.
let toldCount = 0;
const toldAt = new Map();
const toldSince = (id, since) => (toldAt.get(id) ?? 0) > since;
const CONNECTION_WRITE = /^\/api\/connections(?:\/[^/?]+\/(update|remove|connect))?(?:\?|$)/;
// A chat drawn from what was kept of it is acted on by nothing till its read comes (`unconfirmed`, `openChat`): whatever
// asks to change it meanwhile (`POST /api/chats/:id/…`, by any control, key, card, menu or path) waits here for that
// read, then goes only where what it acts on reads as the chat was drawn, else not at all, the person told why
// (`DROPPED`) to look and act again. What each acts on: Stop, the running turn and a Continue set for the limit's
// reset, which Stop ends too (`engine.ts` `stop`), as Send now on a queued message stops that turn to send it
// (`followup-service.ts` `sendFollowUpNow`); an answer, its request, still waiting; anything else, the chat's log, its
// running and last turn, and what waits for an answer. What goes at once (`GOES_AT_ONCE`): what acts on nothing the chat
// holds (its name, pin, tags, archiving, deleting, moving or restarting it, whatever runs ending with it; choices, notes, pins,
// files, images and terminals given it); a chat made from it (a side chat, a fork at a reply read from `branch-points`,
// Continue in new chat); what names its own target (a queued message of the live list, `ChatSummary.followUps`; one
// waiting in the running turn, `queued`, sent now or, with the rest, taken back into the box; a sub-agent; a background
// task, or all of them stopped); the cancel of a send this page made (named by its request); a rewind's preview; and a
// message that names no agent, model or permission: the engine gives it to the running turn or starts the next with the
// chat's own, whatever the page last read (`composer.js` `send`).
const CHAT_REQUEST = /^\/api\/chats\/([^/?#]+)\/([^?#]+)/;
const GOES_AT_ONCE = new Set(['select', 'images', 'trust', 'notes', 'brief', 'brief-pins', 'brief-unpin', 'remote-control', 'terminals',
  'mcp/reconnect', 'resume-command', 'memories', 'branch-points', 'update', 'delete', 'folder', 'restore', 'move-project',
  'side-conversation', 'fork', 'continue-chat', 'follow-ups', 'follow-ups/resume', 'send-now', 'take-back', 'tasks/stop-all', 'restart']);
const GOES_NAMED = /^(?:follow-ups\/[^/]+\/(?:update|delete|send)|subagents\/[^/]+\/(?:message|session)|tasks\/[^/]+\/stop)$/;
const BY_TURN = /^(?:stop|follow-ups\/[^/]+\/send-now)$/;
// Why nothing was done: the read came and what it acts on is not as drawn; it was refused; the chat left the screen first.
const DROPPED = {
  changed: 'This chat changed while it was loading, so nothing was done. Check it and try again.',
  unread: "This chat couldn't be loaded, so nothing was done. Try again once it loads.",
  left: 'You switched away before this chat loaded, so nothing was done. Open it and try again.',
};
const requestIds = list => (Array.isArray(list) ? list.map(item => item?.id).join(',') : '');
const turnMark = chat => JSON.stringify([chat?.status ?? null, chat?.turn?.id ?? null, chat?.resumeAt ?? null]);
const chatMark = chat => JSON.stringify([turnMark(chat), chat?.lastSeq ?? null, chat?.last?.turn ?? null, chat?.last?.status ?? null,
  requestIds(chat?.turn?.requests), requestIds(chat?.pending)]);
// The chats on screen: the one in focus (`state`) and those in tabs beside it (`scopes`).
const chatsShown = () => [state, ...scopes.filter(scope => scope.enabled && activeScope && scope !== activeScope).map(scope => scope.own)];
const awaitingRead = id => chatsShown().some(own => own.chatId === id && own.unconfirmed === id);
const chatShown = id => chatsShown().find(own => own.chatId === id && own.chat?.id === id)?.chat || null;
// `signal`: the caller's, which ends the wait as it ends the request (`call`).
async function heldForRead(path, body, signal) {
  const asked = CHAT_REQUEST.exec(path);
  if (!asked) return;
  let id;
  try { id = decodeURIComponent(asked[1]); } catch { return; }
  if (!awaitingRead(id)) return;
  const act = asked[2];
  if (GOES_AT_ONCE.has(act) || GOES_NAMED.test(act) || (act === 'stop' && body?.requestId !== undefined) || (act === 'rewind' && body?.preview === true)
    || (act === 'send' && !body?.continue && body?.agent === undefined)) return;
  const drawn = chatShown(id);
  // The read comes, however long its engine is silent, is refused (nothing of the chat left on screen), or the chat leaves
  // the screen first.
  while (awaitingRead(id) && !signal?.aborted) await new Promise(resolve => setTimeout(resolve, 25));
  if (signal?.aborted) throw Object.assign(new Error('Cancelled.'), { name: 'AbortError', aborted: true, status: 0 });
  const read = chatShown(id);
  const goes = Boolean(read && drawn) && (act === 'answer'
    ? [...(read.turn?.requests || []), ...(read.pending || [])].some(request => request.id === body?.requestId)
    : BY_TURN.test(act) ? turnMark(read) === turnMark(drawn) : chatMark(read) === chatMark(drawn));
  if (goes) return;
  const why = read && drawn ? 'changed' : chatsShown().some(own => own.chatId === id) ? 'unread' : 'left';
  throw Object.assign(new Error(DROPPED[why]), { code: 'changed', status: 0 });
}
async function post(path, body = {}, init = {}) {
  await heldForRead(path, body, init.signal);
  const since = toldCount;
  const answer = await call(path, { ...init, method: 'POST', body: JSON.stringify(body ?? {}) }).then(parsed);
  const write = CONNECTION_WRITE.exec(path);
  if (write?.[1] === 'remove') readConnections().catch(() => {});
  else if (write && answer?.id && answer.state && !toldSince(answer.id, since)) takeConnection(answer);
  return answer;
}
// A GET's answer as it came, its headers and its bytes unread, a refusal raised as `get` raises it; `init` may carry an
// `AbortSignal` to cancel reading file bytes (`/api/files/read`).
const raw = (path, init = {}) => call(path, init);

// ---- Building the screen ----------------------------------------------------------------------------------------------
// `el` makes an element from its attributes and children. Inline `style` attributes are blocked by the page's CSP, so
// `style` is applied through the element's style object, which the policy allows.
function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  if (attrs instanceof Node || typeof attrs === 'string' || typeof attrs === 'number' || Array.isArray(attrs)) {
    children.unshift(attrs);
    attrs = null;
  }
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key === 'style') for (const [name, setting] of Object.entries(value)) node.style.setProperty(name, setting);
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (value === true) node.setAttribute(key, '');
    else if (key in node && !key.includes('-')) node[key] = value;
    else node.setAttribute(key, value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : String(child));
  }
  return node;
}
// Puts `fresh` into `parent` in order, keeping in place each child that reads the same as a fresh one (its markup), so
// that a list or a control drawn again as live updates come keeps its unchanged nodes, and with them a press under way
// (WebKit drops a click whose pressed node was taken out of the page, or moved, between press and release). Only what
// differs is removed or inserted; a kept node never moves. A kept node keeps its first drawing's handlers: what its click
// acts on is named in its markup (`data-*`) or read when clicked, never only held from that drawing.
export const keepSame = (parent, fresh) => untipped(() => {
  const old = [...parent.children];
  const spare = new Map();
  old.forEach((node, at) => { const ats = spare.get(node.outerHTML); if (ats) ats.push(at); else spare.set(node.outerHTML, [at]); });
  let from = 0;
  const nodes = fresh.map(node => {
    const ats = spare.get(node.outerHTML);
    while (ats?.length && ats[0] < from) ats.shift();
    if (!ats?.length) return node;
    from = ats.shift() + 1;
    return old[from - 1];
  });
  const kept = new Set(nodes);
  for (const node of old) if (!kept.has(node)) node.remove();
  nodes.forEach((node, at) => { if (parent.children[at] !== node) parent.insertBefore(node, parent.children[at] || null); });
});
// The control whose tooltip shows, its own `title` empty meanwhile (`mountInstantTooltips`). `untipped` runs a comparison
// of what is in the page with what was just drawn with that `title` back: else the row under the pointer never reads the
// same, and each live update replaces it there. A `title` the comparison brings to now is the tooltip's from then on.
let tipped = null;
export function untipped(compare) {
  const held = tipped;
  if (!held || held.node.title) return compare();
  held.node.title = held.title;
  try { return compare(); } finally { held.title = held.node.title; held.node.title = ''; }
}
// Runs a DOM rebuild `fn` while preserving the scroll position of `scroller` (an Element or a getter `() => Element | null`
// when `fn` replaces the scroll container itself). When `options.keep` is false, resets scroll to top-left instead.
// When `options.anchor` is provided (a CSS selector, `{ resolve(scroller), find(scroller, key) }`, or a function
// returning `{ el, find }`), pins the resolved visible element to its exact pre-rebuild viewport offset so height
// changes above it never cause a jump.
export function preserveScroll(scroller, fn, options = {}) {
  const resolveScroller = typeof scroller === 'function' ? scroller : () => scroller;
  const before = resolveScroller();
  const { keep = true, anchor = null } = options || {};
  if (!before) return fn();

  const savedTop = before.scrollTop;
  const savedLeft = before.scrollLeft;
  let held = null;
  if (keep && anchor && typeof anchor.resolve === 'function' && typeof anchor.find === 'function') {
    const scrollerRect = before.getBoundingClientRect();
    const res = anchor.resolve(before);
    if (res?.el) {
      const rect = res.el.getBoundingClientRect();
      if (rect.height > 0) held = { offset: rect.top - scrollerRect.top, find: host => anchor.find(host, res.key) };
    }
  }

  try {
    return fn();
  } finally {
    const after = resolveScroller();
    if (after) {
      if (!keep) {
        if (after.scrollTop !== 0) after.scrollTop = 0;
        if (after.scrollLeft !== 0) after.scrollLeft = 0;
      } else {
        if (after.scrollTop !== savedTop) after.scrollTop = savedTop;
        if (after.scrollLeft !== savedLeft) after.scrollLeft = savedLeft;
        if (held) {
          const next = held.find(after);
          if (next) {
            const nextRect = next.getBoundingClientRect();
            if (nextRect.height > 0) {
              const afterRect = after.getBoundingClientRect();
              const delta = (nextRect.top - afterRect.top) - held.offset;
              if (Math.abs(delta) > 0.5) after.scrollTop = Math.max(0, after.scrollTop + delta);
            }
          }
        }
      }
    }
  }
}

// Line icons on a 24-unit grid drawn in the current text colour. An unknown name returns an empty icon, never an error.
// Shared icon registry for the whole page, including chat glyphs and Revert's arrow.
const ICONS = {
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  close: 'M6 6l12 12M18 6 6 18',
  check: 'm5 12.5 4.5 4.5L19 7.5',
  approval: 'M9 12l2 2 4-4m6 2a9 9 0 1 1-18 0 9 9 0 0 1 18 0z',
  'chevron-down': 'm6 9 6 6 6-6',
  'chevron-up': 'm6 15 6-6 6 6',
  'chevron-right': 'm9 6 6 6-6 6',
  'chevron-left': 'm15 6-6 6 6 6',
  search: 'M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0zM20 20l-3.5-3.5',
  sidebar: 'M5.5 4.5h13a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-11a2 2 0 0 1 2-2zM9.5 4.5v15',
  'panel-right': 'M5.5 4.5h13a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-11a2 2 0 0 1 2-2zM14.5 4.5v15',
  'panel-bottom': 'M5.5 4.5h13a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-11a2 2 0 0 1 2-2zM3.5 14.5h17',
  split: 'M5.5 4.5h13a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-11a2 2 0 0 1 2-2zM12 4.5v15',
  // Settings is a gear, as in macOS, VS Code and Orca: Lucide's own `settings` (lucide-react 0.561.0, `icons/settings.js`),
  // its path, then its circle (cx 12, cy 12, r 3) as two arcs; ISC, THIRD_PARTY_NOTICES.md.
  settings: 'M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  // Customize icon: Lucide `sliders-horizontal` (lucide-react 0.561.0, `icons/sliders-horizontal.js`; ISC, THIRD_PARTY_NOTICES.md).
  sliders: 'M10 5H3M12 19H3M14 3v4M16 17v4M21 12h-9M21 19h-5M21 5h-7M8 10v4M8 12H3',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  home: 'M4 10.5 12 4l8 6.5M6 9v10a1 1 0 0 0 1 1h3.5v-5.5h3V20H17a1 1 0 0 0 1-1V9',
  import: 'M12 4v11M7.5 10.5 12 15l4.5-4.5M5 19h14',
  more: 'M5.5 12h.01M12 12h.01M18.5 12h.01',
  // Restore a maximized pane: two corners drawn in (VS Code's `screenNormal`).
  restore: 'M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7',
  pin: 'M9 4h6l-1 6 3 3H7l3-3-1-6zM12 13v7',
  archive: 'M4 5h16v4H4zM5 9v10h14V9M10 13h4',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3',
  pencil: 'M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16zM13.5 6.5l4 4',
  compose: 'M12 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6M9 15h3l8.5-8.5a2.1 2.1 0 0 0-3-3L9 12z',
  play: 'M7 4.5v15l12.5-7.5z',
  // Outlined run action glyph for the top bar matching the other stroked bar icons (`styles.css` fills `play`).
  run: 'M7.5 5.2v13.6a.6.6 0 0 0 .9.5l10.8-6.8a.6.6 0 0 0 0-1L8.4 4.7a.6.6 0 0 0-.9.5z',
  // The composer's Stop, as the chat drew it; nothing else on the page draws a stop.
  stop: 'M8 8h8v8H8z',
  send: 'M12 19V5M5.5 11.5 12 5l6.5 6.5',
  'arrow-down': 'M12 5v14M5.5 12.5 12 19l6.5-6.5',
  branch: 'M6 7v10M18 8v1a5 5 0 0 1-5 5H6M8 5a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM8 19a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM20 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0z',
  // A fork's mark (`sidebar.js` `forkMark`): two lines from the top joining into one, drawn as `branch` is.
  fork: 'M6 7v1a4 4 0 0 0 4 4h4a4 4 0 0 0 4-4V7M12 12v5M8 5a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM20 5a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM14 19a2 2 0 1 1-4 0 2 2 0 0 1 4 0z',
  terminal: 'm5 7 5 5-5 5M12 18h7',
  cli: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM7.5 9.5 10.5 12l-3 2.5M12.5 14.5h4',
  copy: 'M10 8h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2zM16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2',
  wrap: 'M4 6h16M4 11h12a4 4 0 0 1 0 8h-4m3-3-3 3 3 3M4 16h3',
  file: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5',
  // Step icons: new file, and a plain dot for an untyped tool call.
  'file-plus': 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5M12 11.5v6M9 14.5h6',
  tool: 'M12 7a5 5 0 1 1 0 10 5 5 0 0 1 0-10z',
  files: 'M8 3h6l5 5v9a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM14 3v5h5M4 7v12a2 2 0 0 0 2 2h9',
  review: 'M6 3h12a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM12 7v6M9 10h6M9 17h6',
  code: 'm8 8-4 4 4 4M16 8l4 4-4 4',
  alert: 'M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18zM12 7.5v5.5M12 16.5h.01',
  warning: 'M10.3 3.9 2 18a2 2 0 0 0 1.7 3h16.6a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01',
  question: 'M20.5 12a8.5 8.5 0 0 1-12.3 7.6L3.5 21l1.4-4.7A8.5 8.5 0 1 1 20.5 12zM9.7 9.5a2.4 2.4 0 1 1 3.4 2.2c-.7.4-1.1 1-1.1 1.8M12 16.6h.01',
  activity: 'M3 12h4l3-8 4 16 3-8h4',
  // Trace View (the chat bar's toggle and its own heading): steps down a timeline, apart from Activity's pulse.
  trace: 'M8 5a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM8 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM8 19a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM6 7v3M6 14v3M11 5h9M11 12h9M11 19h6',
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7',
  revert: 'M3 12a9 9 0 1 0 3-6.7M3 4v5h5',
  external: 'M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4',
  link: 'M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7',
  clock: 'M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17zM12 7.5V12l3 2',
  history: 'M3.5 12a8.5 8.5 0 1 0 2.6-6.1L3.5 8.5M3.5 3.5v5h5M12 7.5V12l3 2',
  globe: 'M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17zM3.5 12h17M12 3.5c2.5 2.6 3.5 5.5 3.5 8.5s-1 5.9-3.5 8.5c-2.5-2.6-3.5-5.5-3.5-8.5s1-5.9 3.5-8.5z',
  image: 'M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM4 16l5-5 4 4 3-3 4 4M15 9h.01',
  paperclip: 'M20 11.5l-7.8 7.8a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8',
  at: 'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0zM16 12v1.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-3.5 7.1',
  agent: 'M12 4v3M8 4.5h8M6 10a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2zM9.5 13h.01M14.5 13h.01',
  sparkle: 'M12 3.5l1.9 5.1 5.1 1.9-5.1 1.9L12 17.5l-1.9-5.1L5 10.5l5.1-1.9zM18.5 15.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z',
  shield: 'M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z',
  list: 'M4 6.2l1.6 1.6 2.9-2.9M4 12.2l1.6 1.6 2.9-2.9M4 18.2l1.6 1.6 2.9-2.9M12 6h8M12 12h8M12 18h8',
  sort: 'M7 5v14M4 8l3-3 3 3M17 19V5M14 16l3 3 3-3',
  view: 'M4 7h16M7 12h10M10 17h4',
  // The phone's chat menu (`mobile-shell.js`).
  people: 'M9 4.8a3.2 3.2 0 1 1 0 6.4 3.2 3.2 0 0 1 0-6.4zM3.5 19a5.5 5.5 0 0 1 11 0M17 6.4a2.6 2.6 0 1 1 0 5.2 2.6 2.6 0 0 1 0-5.2zM16 14.2A4.6 4.6 0 0 1 21 19',
  'check-round': 'M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17zM8.5 12.3l2.4 2.4 4.8-5',
  plug: 'M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4',
  unread: 'M12 4a8 8 0 1 1 0 16 8 8 0 0 1 0-16zM12 10.5a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3z',
  'folder-move': 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7zM10 13h6M13.5 10.5 16 13l-2.5 2.5',
  contrast: 'M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17zM12 3.5v17M13.7 4v16M15.4 4.6v14.8M17.1 5.6v12.8M18.8 7.5v9',
  laptop: 'M5.6 5h12.8A1.6 1.6 0 0 1 20 6.6V16H4V6.6A1.6 1.6 0 0 1 5.6 5zM2 19h20',
  'sign-out': 'M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4M15 16l4-4-4-4M19 12H9',
  undo: 'M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11',
  keyboard: 'M4 6h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1zM7 10h.01M11 10h.01M15 10h.01M7 14h10',
  lock: 'M7 11V8a5 5 0 0 1 10 0v3M6 11h12a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1z',
  failed: 'M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18zM9 9l6 6M15 9l-6 6',
  // Chat tab, right-panel Worktrees and Ports, and Git commit/push/pull icons.
  chat: 'M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-5 4v-4H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z',
  worktrees: 'M7 8V6a2 2 0 0 1 2-2h3l2 2h5a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-2M3 10a2 2 0 0 1 2-2h3l2 2h5a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  commit: 'M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM3 12h6M15 12h6',
  upload: 'M12 15V4M7.5 8.5 12 4l4.5 4.5M5 19h14',
  // The funnel (Settings' machine, a list's filter).
  filter: 'M4 5h16l-6 7.5V18l-4 2v-7.5z',
  // Lucide's `smartphone`, as Remote Control's mark (`composer.js` `phoneIcon`).
  phone: 'M9 2h6a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zM11 18h2',
  // Effort where a narrow composer drops its words: rising bars.
  effort: 'M6 18v-4M12 18v-8M18 18V6',
  mic: 'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM19 11a7 7 0 0 1-14 0M12 18v3',
  // Compare agents: one window in two.
  compare: 'M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5zM12 4v16M7 9h2.5M14.5 9H17M7 13h2.5M14.5 13H17',
  // A machine (2026-12-03): Lucide's own `server` (lucide-react 0.561.0, `dist/esm/icons/server.js`; the rectangles
  // written as paths), as Orca draws a host (`HostSectionHeader.tsx`); ISC, THIRD_PARTY_NOTICES.md.
  server: 'M4 2h16a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zM4 14h16a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2zM6 6h.01M6 18h.01',
  // Back and forward (2026-12-03), drawn as `arrow-down` is, turned; Orca's titlebar draws its history buttons with
  // arrows (`app-shell/chrome/TitlebarLeftControls.tsx`, `ArrowLeft`, `ArrowRight`).
  'arrow-left': 'M19 12H5M11.5 5.5 5 12l6.5 6.5',
  'arrow-right': 'M5 12h14M12.5 5.5 19 12l-6.5 6.5',
  monitor: 'M4 5h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM8 21h8M12 18v3',
  sync: 'M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8M3 3v5h5M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16M21 21v-5h-5',
  'pull-request': 'M6 6a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM6 16a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM18 16a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM6 10v6M18 16V9a2 2 0 0 0-2-2h-3l2-2M13 7l2 2',
};
const ICON_ALIAS = { x: 'close', 'arrow-up': 'send', download: 'import', browser: 'globe', edit: 'pencil', delete: 'trash', worktree: 'branch', git: 'branch', 'more-horizontal': 'more', tasks: 'list', open: 'external', 'new-chat': 'compose' };
const SVG = 'http://www.w3.org/2000/svg';
function icon(name) {
  const svg = document.createElementNS(SVG, 'svg');
  const known = ICON_ALIAS[name] || name;
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', `icon icon-${known}`);
  svg.setAttribute('aria-hidden', 'true');
  if (ICONS[known]) {
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', ICONS[known]);
    svg.append(path);
  }
  return svg;
}

// Shared notice builder for chat and Settings (`poly.ui.notice`): text, ordered action buttons (each dismissing before it
// runs), and × inside `host`, styled in danger ink when `error`. `gone` runs on dismissal and returns a dismiss handle.
// The composer's restore bar renders without × (`close: false`), with a `title`, a persistent (`keep`) primary action,
// and a disabled spinner while working (`busy`).
function notice(host, text, { actions = [], error = false, gone = null, title = null, close = true } = {}) {
  const words = title === null ? String(text) : [el('span', { class: 'notice-title' }, String(title)), el('span', { class: 'notice-body' }, String(text))];
  const node = el('div', { class: `notice${error ? ' notice-error' : ''}`, role: 'status' }, el('span', { class: title === null ? 'notice-text' : 'notice-text notice-titled' }, words));
  const dismiss = () => { node.remove(); gone?.(); };
  for (const item of actions) {
    node.append(el('button', { type: 'button', class: `btn notice-action${item.primary ? ' btn-primary' : ''}`, disabled: Boolean(item.busy), onclick: () => { if (!item.keep) dismiss(); item.run(); } },
      item.busy ? el('span', { class: 'spinner' }) : null, item.label));
  }
  if (close) node.append(el('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Dismiss', title: 'Dismiss', onclick: dismiss }, icon('close')));
  host.replaceChildren(node);
  return dismiss;
}
// Toast notice: message, optional Undo/Retry or up to two `{ label, run }` actions, and ×; error/Retry notices use
// danger ink and announce to screen readers. Returns a dismiss handle.
// Displayed as an unobtrusive stack in the lower-right corner over the page without shifting layout. Plain notices
// auto-dismiss after 4 seconds, notices with an action (Undo, Open Setting) after 8 (T3 Code's undo notice goes after 5),
// and error/Retry notices after 12, each pausing while hovered, focused, or window-inactive. Newest appears nearest the
// corner, capped at three (a fourth evicts the oldest auto-dismissing one, else the oldest). Cleared on chat switch.
// Positioned clear of the composer's Send button and the right panel's Commit button.
const TOAST_LIFE = 4000;
const ACTION_TOAST_LIFE = 8000;
const ERROR_TOAST_LIFE = 12000;
const TOAST_MOST = 3;
const toasts = [];
let toastsHeld = false;
function armToast(entry) {
  if (entry.sticky || toastsHeld || entry.timer) return;
  entry.started = Date.now();
  entry.timer = setTimeout(() => entry.dismiss(), Math.max(0, entry.left));
}
function holdToasts(held) {
  toastsHeld = held;
  for (const entry of toasts) {
    if (held && entry.timer) { clearTimeout(entry.timer); entry.timer = 0; entry.left -= Date.now() - entry.started; }
    else if (!held) armToast(entry);
  }
}
let toastHost = null;
let toastInside = false;
const syncToastHold = () => holdToasts(toastInside || document.visibilityState !== 'visible');
const reconcileToastHold = () => {
  toastInside = Boolean(toastHost && toasts.length && (toastHost.matches(':hover') || toastHost.contains(document.activeElement)));
  syncToastHold();
};
// Promote `#toasts` into the top layer as a manual popover and mount it inside the topmost open modal `<dialog>`
// while any toast is visible, so toasts render above modal backdrops and their action/dismiss buttons are not inert.
function syncToastLayer(restack = false) {
  if (!toastHost) return;
  const dialogs = [...document.querySelectorAll('dialog[open]')];
  const modal = dialogs.findLast(node => { try { return node.matches(':modal'); } catch { return true; } }) || dialogs.at(-1) || null;
  const parent = toasts.length && modal ? modal : document.body;
  const canPopover = typeof toastHost.showPopover === 'function';
  const moved = toastHost.parentElement !== parent;
  if (moved || !toasts.length) {
    if (canPopover && toastHost.matches(':popover-open')) {
      try { toastHost.hidePopover(); } catch { /* not open */ }
    }
    if (moved) parent.append(toastHost);
  }
  if (canPopover && toasts.length) {
    try {
      if (restack && toastHost.matches(':popover-open')) toastHost.hidePopover();
      if (!toastHost.matches(':popover-open')) toastHost.showPopover();
    } catch { /* unsupported or detached */ }
  }
  if (moved || !toasts.length) reconcileToastHold();
}
function toastPlace() {
  if (toastHost) return toastHost;
  toastHost = document.getElementById('toasts');
  if (!toastHost) return null;
  toastHost.addEventListener('pointerenter', () => { toastInside = true; syncToastHold(); });
  toastHost.addEventListener('pointerleave', () => { toastInside = toastHost.contains(document.activeElement); syncToastHold(); });
  toastHost.addEventListener('focusin', () => { toastInside = true; syncToastHold(); });
  toastHost.addEventListener('focusout', event => { toastInside = toastHost.contains(event.relatedTarget) || toastHost.matches(':hover'); syncToastHold(); });
  document.addEventListener('visibilitychange', syncToastHold);
  new MutationObserver(records => {
    if (records.some(record => (record.type === 'attributes' && record.target instanceof HTMLDialogElement)
      || (record.type === 'childList' && [...record.addedNodes, ...record.removedNodes].some(node => node instanceof HTMLDialogElement)))) {
      syncToastLayer(true);
    }
  }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['open'] });
  placeToasts();
  return toastHost;
}
// Pin notices to the window's lower-right corner (`frame.css` `.toasts`), clear of reading/typing areas and independent
// of pane splits, one spacing step from the right edge and lifted above the status bar whenever visible (tracked via
// ResizeObserver) and above a message box there.
let barSeen = null;
const composersSeen = new Set();
const barWatcher = new ResizeObserver(() => placeToasts());
function placeToasts() {
  if (!toastHost) return;
  const bar = document.querySelector('.status-bar');
  if (bar !== barSeen) {
    if (barSeen) barWatcher.unobserve(barSeen);
    if (bar) barWatcher.observe(bar);
    barSeen = bar;
  }
  if (toasts.length) {
    const active = new Set(document.querySelectorAll('.composer'));
    for (const node of [...composersSeen]) if (!active.has(node)) { barWatcher.unobserve(node); composersSeen.delete(node); }
    for (const node of active) if (!composersSeen.has(node)) { barWatcher.observe(node); composersSeen.add(node); }
  } else if (composersSeen.size) {
    for (const node of composersSeen) barWatcher.unobserve(node);
    composersSeen.clear();
  }
  const above = bar && bar.offsetParent ? Math.round(bar.getBoundingClientRect().height) : 0;
  // Over a message box in that corner they stand above it: its microphone and Send are what the next click is for.
  const { left, right, height } = toastHost.getBoundingClientRect();
  const floor = innerHeight - above;
  // On a phone the box is at the foot of the view, which the keyboard moves (`mobile.css` adds its height); at Home, New
  // chat and Search are.
  const boxes = height ? [...document.querySelectorAll(shell.phone ? '.composer, .phone-dock' : '.composer')].filter(node => !shell.phone || node.checkVisibility({ visibilityProperty: true })).map(node => node.getBoundingClientRect())
    .filter(box => box.height && box.left < right && box.right > left && (shell.phone || box.bottom > floor - 48)) : [];
  const lift = Math.max(above, ...boxes.map(box => Math.round(shell.phone ? box.height : innerHeight - box.top)));
  toastHost.style.setProperty('bottom', `calc(var(--space-${boxes.length ? 2 : 4}) + ${lift}px)`);
}
window.addEventListener('resize', () => placeToasts());
on('layout', () => placeToasts());
function toast(text, { action = null, run = null, error = false, actions = null, sticky = false, gone = null } = {}) {
  const host = toastPlace();
  if (!host) return () => {};
  const buttons = [...(action && run ? [{ label: action, run }] : []), ...(Array.isArray(actions) ? actions : [])].filter(item => item?.label && item.run).slice(0, 2);
  const failure = error || action === 'Retry';
  // A phone's link comes and goes: the same words stand there once, and go as Poly answers again (`setConnected`).
  if (shell.phone) dismissToasts(text);
  const slot = el('div', { class: 'toast' });
  host.append(slot);
  const life = failure ? ERROR_TOAST_LIFE : buttons.length ? ACTION_TOAST_LIFE : TOAST_LIFE;
  const entry = { slot, text, sticky: sticky === true, left: life, timer: 0, started: 0, dismiss: null };
  let closed = false;
  entry.dismiss = notice(slot, text, { actions: buttons, error: failure, gone: () => {
    if (closed) return;
    closed = true;
    clearTimeout(entry.timer);
    slot.remove();
    const at = toasts.indexOf(entry);
    if (at >= 0) toasts.splice(at, 1);
    syncToastLayer();
    placeToasts();
    gone?.();
  } });
  toasts.push(entry);
  while (toasts.length > TOAST_MOST) (toasts.find(item => !item.sticky) || toasts[0]).dismiss();
  syncToastLayer();
  placeToasts();
  armToast(entry);
  return entry.dismiss;
}
const dismissToasts = (words = null) => { for (const entry of [...toasts]) if (words === null || entry.text === words) entry.dismiss(); };
const fail = error => toast(error?.message || String(error), { error: true });

// Page-wide uncaught error catch: deduplicate distinct runtime errors/rejections per session, surface one concise
// error toast, and fire-and-forget to `/api/client-error` for `engine.log` without ever looping on logger failures.
const seenPageErrors = new Set();
let reportingPageError = false;
function stripQuery(text, { preserveStack = false } = {}) {
  let out = String(text ?? '').replace(
    /(?:\b(?:https?|wss?|poly):\/\/[^\s"'<>?#]+|(?<![\w/:])\/api\/[^\s"'<>?#]*)\?[^\s"'<>#]*/gi,
    match => {
      const tail = /[.,;:!?)}\]]+$/.exec(match)?.[0] || '';
      const body = tail ? match.slice(0, -tail.length) : match;
      const stackPos = preserveStack ? (/:\d+:\d+$/.exec(body)?.[0] || '') : '';
      return `${match.slice(0, match.indexOf('?'))}${stackPos}${tail}`;
    },
  );
  out = out.replace(/([?&]token=)[^&\s"'<>#)]+/gi, (match, prefix) => {
    const tail = /[.,;:!?}\]]+$/.exec(match)?.[0] || '';
    const body = tail ? match.slice(0, -tail.length) : match;
    const stackPos = preserveStack ? (/:\d+:\d+$/.exec(body)?.[0] || '') : '';
    return `${prefix}[redacted]${stackPos}${tail}`;
  });
  if (token) {
    out = out.replaceAll(token, '[redacted]');
    const encoded = enc(token);
    if (encoded !== token) out = out.replaceAll(encoded, '[redacted]');
  }
  return out;
}
function reportPageError(kind, message, source, stack) {
  if (reportingPageError || unloading.signal.aborted) return;
  const cleanMessage = stripQuery(String(message || 'Unexpected error')).trim() || 'Unexpected error';
  if (/^ResizeObserver loop (?:completed with undelivered notifications|limit exceeded)/i.test(cleanMessage)) return;
  const cleanSource = stripQuery(String(source || ''), { preserveStack: true }).trim();
  const key = `${kind}:${cleanMessage}\0${cleanSource}`;
  if (seenPageErrors.has(key) || seenPageErrors.size >= 100) return;
  seenPageErrors.add(key);
  reportingPageError = true;
  try {
    const brief = cleanMessage.length > 140 ? `${cleanMessage.slice(0, 137)}…` : cleanMessage;
    toast(`Unexpected page error: ${brief}`, { error: true });
    const headers = { 'Content-Type': 'application/json', 'X-Poly': '1', ...(token ? { 'X-Poly-Token': token } : {}) };
    fetch('/api/client-error', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        kind,
        message: cleanMessage.slice(0, 1000),
        source: cleanSource.slice(0, 500),
        stack: stripQuery(String(stack || ''), { preserveStack: true }).slice(0, 4000),
      }),
    }).catch(() => {});
  } catch { /* Never let error reporting itself throw. */ }
  finally { reportingPageError = false; }
}
window.addEventListener('error', event => {
  const err = event.error;
  const message = err?.message || event.message;
  if (!message && !err) return;
  const source = [stripQuery(event.filename || ''), event.lineno, event.colno].filter(Boolean).join(':');
  reportPageError('error', message || String(err), source, err?.stack || '');
});
window.addEventListener('unhandledrejection', event => {
  const reason = event.reason;
  if (reason?.aborted === true || reason?.name === 'AbortError') return;
  const message = reason instanceof Error ? (reason.message || reason.name)
    : typeof reason === 'string' ? reason : (reason?.message || String(reason || 'Unhandled promise rejection'));
  const stack = typeof reason?.stack === 'string' ? reason.stack : '';
  const source = stack.split('\n').find(line => /https?:\/\/|poly:\/\//.test(line))?.trim() || 'unhandledrejection';
  reportPageError('unhandledrejection', message, source, stack);
});

// Lazily loaded interactive overlays (`final-frame/hand.js`): dialogs (`confirm`, `prompt`), context menus, tab menus
// and inline tab renaming, and pane `+` menus. Dialogs resolve identically; menus open once the module loads.
let handLoad = null;
const hand = () => (handLoad ||= import('./final-frame/hand.js').catch(error => { handLoad = null; throw error; }));
const dialog = options => hand().then(module => module.dialog(options));
const confirm = options => hand().then(module => module.confirm(options));
// Prompt once before closing one or more unsaved file tabs (standard Mac/IDE choice: Save / Save All, Don't Save on the
// left, Cancel). Resolves to 'save', 'discard', or null.
function askToSave(names) {
  const many = names.length > 1;
  const discard = el('button', { type: 'button', class: 'btn' }, 'Don’t Save');
  return dialog({
    title: many ? `Save changes to ${names.length} files?` : `Save changes to ${names[0]}?`,
    body: [...(many ? [el('ul', { class: 'dialog-files' }, names.map(name => el('li', null, name)))] : []),
      el('p', { class: 'dialog-body' }, 'Your edits are lost if you don’t save them.')],
    submit: many ? 'Save All' : 'Save', onSubmit: () => 'save', extra: discard,
    onOpen: (_node, finish) => { discard.onclick = () => finish('discard'); },
  });
}
const prompt = options => hand().then(module => module.prompt(options));
function menu(anchor, items, options = {}) {
  let close = null;
  let closed = false;
  hand().then(module => { if (!closed) close = module.menu(anchor, items, options); }, fail);
  return () => { closed = true; close?.(); };
}
// One pop-up at a time: a menu, a popover (the model menu, the active list) or a dialog (⌘K, a confirmation) that
// opens closes every other menu or popover that is open. The browser closes auto popovers for an auto popover or a modal
// dialog, but never a manual one, and a manual one closes none; every one of them fires `beforetoggle` (WebKit 27.2).
document.addEventListener('beforetoggle', event => {
  if (event.newState !== 'open' || event.target === toastHost || event.target?.id === 'toasts' || event.target.matches('.phone-ghost')) return;
  for (const other of document.querySelectorAll(':popover-open')) {
    // The phone's Chat options stay under the menu one of their rows opens, and the picture of a sheet closing goes by itself.
    if (other !== event.target && other !== toastHost && other.id !== 'toasts' && !other.matches('.phone-options, .phone-ghost')) other.hidePopover();
  }
}, true);
// Room-aware anchored overlay placement: clears stale max-height before measuring, chooses below vs above by
// available room, clamps max-height (subtracting outer chrome when `scrollEl` is a child), and re-measures so the
// overlay never overlaps its trigger or clips outside the viewport. Exposed as `poly.ui.place`.
function anchorRectOf(anchor, edge) {
  if (anchor instanceof Element) return anchor.getBoundingClientRect();
  if (anchor && typeof anchor.top === 'number' && typeof anchor.bottom === 'number'
    && typeof anchor.left === 'number' && typeof anchor.right === 'number') return anchor;
  const x = anchor?.clientX ?? anchor?.x ?? edge;
  const y = anchor?.clientY ?? anchor?.y ?? edge;
  return { left: x, right: x, top: y, bottom: y, width: 0, height: 0 };
}
// Where a menu may stand, from top to bottom. On a phone neither under the island nor on the home bar, and what the
// keyboard covers is no room; where Safari has pushed the page up, a fixed place counts from `push` above it.
function viewRoom() {
  if (!shell.phone) return { top: 0, bottom: innerHeight, push: 0 };
  const { height, offsetTop } = visualViewport;
  const look = getComputedStyle(document.documentElement);
  const safe = name => Math.max(0, (parseFloat(look.getPropertyValue(name)) || 0) - 8);
  return { top: safe('--safe-top'), bottom: height - (document.documentElement.clientHeight - height > 1 ? 0 : safe('--safe-bottom')), push: offsetTop };
}
function place(node, anchor, opts = {}) {
  const { prefer = 'below', margin = 8, scrollEl = null, align = 'start', maxHeight = null } = opts;
  const isBox = anchor instanceof Element
    || (anchor && typeof anchor.top === 'number' && typeof anchor.bottom === 'number'
      && typeof anchor.left === 'number' && typeof anchor.right === 'number');
  const gap = opts.gap ?? (isBox ? 6 : 0);
  const target = scrollEl || node;
  const room = viewRoom();

  target.style.removeProperty('max-height');
  node.style.setProperty('left', '0px');
  node.style.setProperty('top', '0px');
  const at = anchorRectOf(anchor, margin);
  const natural = node.getBoundingClientRect();
  const availBelow = Math.max(0, room.bottom - at.bottom - gap - margin);
  const availAbove = Math.max(0, at.top - room.top - gap - margin);
  const side = prefer === 'above'
    ? (natural.height <= availAbove || availAbove >= availBelow ? 'above' : 'below')
    : (natural.height <= availBelow || availBelow >= availAbove ? 'below' : 'above');
  const chosenAvail = side === 'above' ? availAbove : availBelow;
  const chrome = scrollEl ? Math.max(0, node.offsetHeight - scrollEl.offsetHeight) : 0;
  let maxScroll = Math.max(80, Math.floor(chosenAvail - chrome));
  if (typeof maxHeight === 'number' && maxHeight > 0) maxScroll = Math.min(maxScroll, maxHeight);
  target.style.setProperty('max-height', `${maxScroll}px`);

  const box = node.getBoundingClientRect();
  const y = side === 'above'
    ? Math.max(room.top + margin, at.top - gap - box.height)
    : Math.max(room.top + margin, Math.min(at.bottom + gap, room.bottom - margin - box.height));
  const width = at.width ?? (at.right - at.left);
  let x = align === 'end' ? at.right - box.width : align === 'center' ? at.left + (width - box.width) / 2 : at.left;
  x = Math.max(margin, Math.min(x, innerWidth - box.width - margin));
  node.style.setProperty('left', `${Math.round(x)}px`);
  node.style.setProperty('top', `${Math.round(y + room.push)}px`);
  return { side, x: Math.round(x), y: Math.round(y), maxHeight: maxScroll };
}

// Shared toggle-dismiss tracking so clicking an open overlay's trigger closes it without its `click` handler
// immediately re-opening it. Exposed as `poly.ui.noteToggleDismissed` and `poly.ui.wasToggleDismissed`.
let lastDismissed = null;
function noteToggleDismissed(anchor) {
  if (anchor instanceof Element) lastDismissed = { anchor, at: performance.now() };
}
function wasToggleDismissed(anchor) {
  if (!(anchor instanceof Element) || !lastDismissed) return false;
  const hit = lastDismissed.anchor === anchor && (performance.now() - lastDismissed.at) < 400;
  if (hit) lastDismissed = null;
  return hit;
}
document.addEventListener('pointerdown', event => {
  if (lastDismissed && (!(event.target instanceof Node) || !lastDismissed.anchor.contains(event.target))) {
    lastDismissed = null;
  }
}, true);

// Shared lifecycle helper for anchored popovers and menus: tracks trigger-click toggle dismissal, window resizes,
// ancestor scroll containers, optional outside pointerdown, optional Escape, optional focusout (ignoring null
// `relatedTarget` from WebKit scrollbar drags), and Tab.
function bindOverlay(node, anchor, {
  onReposition = null,
  onClose = null,
  onEscape = null,
  closeOnScroll = true,
  closeOnOutside = false,
  closeOnFocusOut = false,
  closeOnTab = false,
} = {}) {
  let disposed = false;
  let resizing = false;
  let resizeFrame = 0;
  let pointerInside = false;
  const markResizing = () => {
    resizing = true;
    if (resizeFrame) cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(() => {
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = 0;
        resizing = false;
      });
    });
  };
  const onPointerDown = event => {
    if (disposed || !node.isConnected) return;
    const target = event.target;
    pointerInside = target instanceof Node && node.contains(target);
    const insideAnchor = anchor instanceof Element && target instanceof Node && anchor.contains(target);
    if (insideAnchor && closeOnOutside !== 'node-only') {
      noteToggleDismissed(anchor);
    }
    if (!closeOnOutside) return;
    if (pointerInside || (closeOnOutside !== 'node-only' && insideAnchor)) return;
    onClose?.();
  };
  const clearPointerInside = () => { pointerInside = false; };
  const onResize = () => {
    if (disposed || !node.isConnected) return;
    markResizing();
    if (onReposition) onReposition();
    else onClose?.();
  };
  let ro = null;
  if (onReposition && anchor instanceof Element && typeof ResizeObserver === 'function') {
    const scope = anchor.closest('.pane, .sidebar, .panel, .settings-page, .main') || document.body;
    let ready = false;
    ro = new ResizeObserver(() => {
      if (disposed || !node.isConnected) return;
      if (!ready) { ready = true; return; }
      markResizing();
      onReposition();
    });
    if (scope) ro.observe(scope);
    if (anchor.parentElement && anchor.parentElement !== scope) ro.observe(anchor.parentElement);
  }
  const anchorNode = anchor instanceof Node ? anchor : anchor?.target instanceof Node ? anchor.target : null;
  const onScroll = event => {
    if (disposed || !node.isConnected) return;
    const target = event.target;
    if (target instanceof Node && node.contains(target)) return;
    // Only react to scroll containers that can actually move `anchor` (viewport/document or an ancestor of `anchor`).
    // Ignore unrelated scrolling panes (e.g., streaming chats or terminals) so open menus and pickers stay open.
    const affectsAnchor = target === document || target === document.documentElement || target === document.body
      || (anchorNode !== null && target instanceof Node && target.contains(anchorNode));
    if (!affectsAnchor) return;
    // Ignore layout-clamp scroll events fired during a window resize when the overlay repositions on resize.
    if (resizing && onReposition) { onReposition(); return; }
    if (closeOnScroll) { onClose?.(); return; }
    if (anchor instanceof Element) {
      const rect = anchor.getBoundingClientRect();
      if ((!rect.width && !rect.height) || rect.bottom <= 0 || rect.top >= innerHeight || rect.right <= 0 || rect.left >= innerWidth) {
        onClose?.();
        return;
      }
    }
    onReposition?.();
  };
  const onFocusOut = event => {
    if (disposed || !node.isConnected || pointerInside) return;
    const next = event.relatedTarget;
    if (next === null) return;
    const allowAnchor = closeOnFocusOut !== 'node-only' && anchor instanceof Element && anchor.contains(next);
    if (next instanceof Node && !node.contains(next) && !allowAnchor) {
      onClose?.();
    }
  };
  const onEscapeKey = event => {
    if (disposed || !node.isConnected) return;
    if (node.hasAttribute?.('popover') && !node.matches?.(':popover-open')) return;
    if (event.key !== 'Escape' || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey || event.isComposing || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    onEscape();
  };
  const onKeyDown = event => {
    if (disposed || !node.isConnected) return;
    if (event.key === 'Tab') {
      event.preventDefault();
      onClose?.();
    }
  };
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('pointerup', clearPointerInside, true);
  document.addEventListener('pointercancel', clearPointerInside, true);
  document.addEventListener('contextmenu', clearPointerInside, true);
  window.addEventListener('blur', clearPointerInside);
  window.addEventListener('resize', onResize);
  document.addEventListener('scroll', onScroll, { capture: true, passive: true });
  if (typeof onEscape === 'function') document.addEventListener('keydown', onEscapeKey, true);
  if (closeOnFocusOut) node.addEventListener('focusout', onFocusOut);
  if (closeOnTab) node.addEventListener('keydown', onKeyDown);
  return () => {
    if (disposed) return;
    disposed = true;
    pointerInside = false;
    if (resizeFrame) { cancelAnimationFrame(resizeFrame); resizeFrame = 0; }
    ro?.disconnect();
    document.removeEventListener('pointerdown', onPointerDown, true);
    document.removeEventListener('pointerup', clearPointerInside, true);
    document.removeEventListener('pointercancel', clearPointerInside, true);
    document.removeEventListener('contextmenu', clearPointerInside, true);
    window.removeEventListener('blur', clearPointerInside);
    window.removeEventListener('resize', onResize);
    document.removeEventListener('scroll', onScroll, true);
    if (typeof onEscape === 'function') document.removeEventListener('keydown', onEscapeKey, true);
    if (closeOnFocusOut) node.removeEventListener('focusout', onFocusOut);
    if (closeOnTab) node.removeEventListener('keydown', onKeyDown);
  };
}

// Human-readable timestamp: time only today, otherwise date and time, omitting the current year.
const clocks = {};
function time(iso) {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const kind = date.toDateString() === now.toDateString() ? 'today' : date.getFullYear() === now.getFullYear() ? 'year' : 'older';
  clocks[kind] ||= new Intl.DateTimeFormat(undefined, {
    today: { hour: 'numeric', minute: '2-digit' },
    year: { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' },
    older: { year: 'numeric', month: 'short', day: 'numeric' },
  }[kind]);
  return clocks[kind].format(date);
}

// ---- Keys, as the commands name them ----------------------------------------------------------------------------------
// A command's key is written either with the symbols the documents use (`⌘⇧E`, `⌃\``) or with words (`Cmd+Shift+E`,
// `Ctrl+\``, `Mod+K`, `Alt+…`); both read the same. Keys of letters, digits and punctuation are matched by their place on
// the keyboard (`event.code`), so ⌥ and ⇧ do not change them. A command may name several keys, separated by `, `.
const MOD_WORDS = { cmd: 'meta', command: 'meta', meta: 'meta', super: 'meta', ctrl: 'ctrl', control: 'ctrl', alt: 'alt', option: 'alt', opt: 'alt', shift: 'shift', mod: isMac ? 'meta' : 'ctrl' };
const MOD_SYMBOLS = { '⌘': 'meta', '⌃': 'ctrl', '⌥': 'alt', '⇧': 'shift' };
const MODIFIER_CODES = {
  AltLeft: isMac ? 'Left ⌥' : 'Left Alt',
  AltRight: isMac ? 'Right ⌥' : 'Right Alt',
  MetaLeft: isMac ? 'Left ⌘' : 'Left Meta',
  MetaRight: isMac ? 'Right ⌘' : 'Right Meta',
  ControlLeft: isMac ? 'Left ⌃' : 'Left Ctrl',
  ControlRight: isMac ? 'Right ⌃' : 'Right Ctrl',
  ShiftLeft: isMac ? 'Left ⇧' : 'Left Shift',
  ShiftRight: isMac ? 'Right ⇧' : 'Right Shift',
};
const CODES = { '`': 'Backquote', '[': 'BracketLeft', ']': 'BracketRight', '.': 'Period', ',': 'Comma', '/': 'Slash', '\\': 'Backslash', ';': 'Semicolon', "'": 'Quote', '-': 'Minus', '=': 'Equal' };
const NAMED = { tab: 'Tab', enter: 'Enter', return: 'Enter', '↩': 'Enter', '⏎': 'Enter', esc: 'Escape', escape: 'Escape', '⎋': 'Escape', space: ' ', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', '↑': 'ArrowUp', '↓': 'ArrowDown', '←': 'ArrowLeft', '→': 'ArrowRight', arrowup: 'ArrowUp', arrowdown: 'ArrowDown', arrowleft: 'ArrowLeft', arrowright: 'ArrowRight', backspace: 'Backspace', delete: 'Backspace', '⌫': 'Backspace' };
const NAMED_LABEL = { Tab: 'Tab', Enter: '⏎', Escape: 'Esc', ' ': 'Space', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Backspace: '⌫' };
function parseOne(spec) {
  const mods = { meta: false, ctrl: false, alt: false, shift: false };
  let rest = spec.trim();
  let hold = false;
  if (/^hold:/i.test(rest)) { hold = true; rest = rest.slice(5).trim(); }
  if (!rest) return null;
  if (hold && Object.hasOwn(MODIFIER_CODES, rest)) {
    return { ...mods, hold: true, modifierOnly: true, code: rest, label: MODIFIER_CODES[rest] };
  }
  while (rest.length > 1 && MOD_SYMBOLS[rest[0]]) { mods[MOD_SYMBOLS[rest[0]]] = true; rest = rest.slice(1); }
  const parts = rest === '+' ? ['+'] : rest.split('+').filter(Boolean);
  if (rest.length > 1 && rest.endsWith('++')) parts.push('+');
  let last = parts.pop() || '';
  for (const part of parts) {
    const word = MOD_WORDS[part.toLowerCase()] || MOD_SYMBOLS[part];
    if (word) mods[word] = true;
  }
  while (last.length > 1 && MOD_SYMBOLS[last[0]]) { mods[MOD_SYMBOLS[last[0]]] = true; last = last.slice(1); }
  // Off a Mac, ⌘ is Ctrl, as today's page reads it (`public/app.js:17` on `main`).
  if (!isMac && mods.meta) { mods.meta = false; mods.ctrl = true; }
  const lower = last.toLowerCase();
  if (/^[a-z]$/.test(lower)) return { ...mods, hold, code: `Key${lower.toUpperCase()}`, label: last.toUpperCase() };
  if (/^[0-9]$/.test(last)) return { ...mods, hold, code: `Digit${last}`, label: last };
  if (CODES[last]) return { ...mods, hold, code: CODES[last], label: last };
  const named = NAMED[lower] || NAMED[last];
  if (named) return { ...mods, hold, key: named, label: NAMED_LABEL[named] };
  return last ? { ...mods, hold, key: last, label: last } : null;
}
// Every key a spec names: `⌘K, ⇧⌘P` is two.
function parseKey(spec) {
  if (!spec || typeof spec !== 'string') return [];
  return spec.split(/,\s+/).map(parseOne).filter(Boolean);
}
function matchesKey(parsedKey, event) {
  if (!parsedKey) return false;
  if (parsedKey.modifierOnly) {
    if (event.code !== parsedKey.code) return false;
    const isMeta = parsedKey.code.startsWith('Meta');
    const isCtrl = parsedKey.code.startsWith('Control');
    const isAlt = parsedKey.code.startsWith('Alt');
    const isShift = parsedKey.code.startsWith('Shift');
    return (isMeta || !event.metaKey) && (isCtrl || !event.ctrlKey) && (isAlt || !event.altKey) && (isShift || !event.shiftKey);
  }
  if (event.metaKey !== parsedKey.meta || event.ctrlKey !== parsedKey.ctrl || event.altKey !== parsedKey.alt || event.shiftKey !== parsedKey.shift) return false;
  return parsedKey.code ? event.code === parsedKey.code : event.key === parsedKey.key;
}
// The zoom keys are known by the character typed, as the menu bar knows its items' keys and as browsers zoom, not by the
// key's place: + is where US has - on Swedish, Norwegian, Danish and Finnish layouts and where US has ] on German; = is
// ⇧0 on those, and where US has / on French; - is where US has / on all of them. 0 is a digit on every layout, unshifted
// or (French) shifted, so its key answers by its place too, as ⌘1 to ⌘9 do (`keys.js` `bind`). Shift is part of typing
// the character. Answers 1 (in: = or +), -1 (out: -), 0 (actual size) or null; the modifiers are the caller's.
function zoomStep(event) {
  if (event.key === '=' || event.key === '+') return 1;
  if (event.key === '-') return -1;
  if (event.key === '0' || (!event.shiftKey && (event.code === 'Digit0' || event.code === 'Numpad0'))) return 0;
  return null;
}
// Plain arrow keys navigate a tab strip; modified arrows (e.g. ⌥⌘←, ⌥⌘→) belong to app shortcuts.
const unmodified = event => !event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey;
// Format the primary key binding in Mac modifier order (⌃⌥⇧⌘) for tooltips, menus and the command palette.
function keyLabel(spec) {
  const [first] = parseKey(spec);
  if (!first) return '';
  const prefix = first.hold ? 'Hold ' : '';
  if (first.modifierOnly) return `${prefix}${first.label}`;
  if (!isMac) return `${prefix}${[first.ctrl && 'Ctrl', first.alt && 'Alt', first.shift && 'Shift', first.label].filter(Boolean).join('+')}`;
  return `${prefix}${first.ctrl ? '⌃' : ''}${first.alt ? '⌥' : ''}${first.shift ? '⇧' : ''}${first.meta ? '⌘' : ''}${first.label}`;
}

// ---- Commands ---------------------------------------------------------------------------------------------------------
// Central command registry keyed by id: bound by `keys.js`, listed in the command palette, and invoked by app menus and
// notifications (`window.polyCommand`). Commands without a title are hidden from the palette. Returning `false` signals
// inapplicable so shared bindings fall through and `polyCommand` returns `false` (allowing the app to close the window
// on `tab.close`). Commands registered with `answers` return their result/promise directly to `callAsyncJavaScript`
// (e.g. `files.save-all` returning unsaved files).
// User-customized bindings are persisted in `keys` (only overrides; `null` unbinds) and take effect everywhere (`keys.js`,
// command palette, ⌘/ sheet, tooltips, and menu bar); `defaultKey` preserves the original binding.
const registry = new Map();
const keyOverrides = (() => { const saved = store.get('keys', {}); return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}; })();
const keyOf = command => (Object.hasOwn(keyOverrides, command.id) ? keyOverrides[command.id] : command.key);
const commands = {
  register(id, { title = '', key = null, run, enabled = null, answers = false }) {
    registry.set(id, { id, title, key, run, enabled, answers });
    return () => { if (registry.get(id)?.run === run) registry.delete(id); };
  },
  run(id, arg) {
    const command = registry.get(id);
    if (!command) return undefined;
    let result;
    try { result = command.run(arg); } catch (error) { fail(error); return undefined; }
    if (result && typeof result.then === 'function') result.then(null, fail);
    return result;
  },
  // `enabled`: false where a command's `enabled` says it does nothing now (New side chat, in the menus that offer it).
  list() { return [...registry.values()].map(command => ({ id: command.id, title: command.title, key: keyOf(command), defaultKey: command.key, enabled: command.enabled ? Boolean(command.enabled()) : true })); },
};
window.polyCommand = (id, arg) => {
  const command = registry.get(id);
  if (!command) return false;
  const result = commands.run(id, arg);
  return command.answers ? Promise.resolve(result) : result !== false;
};

// ---- The right panel --------------------------------------------------------------------------------------------------
// Chat tool tabs in the right panel (Changes, Files, Checks, Brief, etc.) ordered by registration rank; files and items
// they open appear in the center panes (`poly.tabs`, below). A tab's body is lazily created by `mount` on first display
// and torn down by `dispose` on removal. Closing a closable tab (×, ⌘W) consults `closing` first (`false` vetoes).
// `tools` hosts tab-specific controls at the right of the tab strip. `setHidden` toggles a tab's visibility without
// changing its position (e.g. hiding Checks outside Git repositories).
// Panel open state persists across chats and restarts, while the active tab is remembered per chat. In narrow windows
// the right panel overlays the center, controlled by the shell.
function makePanel(name, host) {
  const saved = store.get(`panel.${name}`, null) || {};
  const fronts = store.get(`panel.${name}.front`, {}) || {};
  const tabs = new Map();
  let active = null;
  let open = Boolean(saved.open);
  let wanted = null;
  const strip = el('div', { class: 'panel-tabs', role: 'tablist', 'aria-label': 'Panel' });
  // The tabs that do not fit the panel's width wait under More, by their names, the tab in front always in the row, as
  // Orca's right sidebar puts what does not fit its bar under More (`activity-bar/activity-bar-overflow.ts`,
  // `getTopActivityBarLayout`: "Tabs that still don't fit go under More; the open tab always stays in the bar").
  // Its click and its right-click alike.
  const overMenu = () => menu(moreTabs, arranged().filter(tab => tab.button.classList.contains('is-over'))
    .map(tab => ({ label: tab.badge.hidden || !tab.badge.textContent ? tab.title : `${tab.title} (${tab.badge.textContent})`, run: () => api.open(tab.id) })));
  const moreTabs = el('button', { type: 'button', class: 'icon-btn panel-more', hidden: true, title: 'More tabs', 'aria-label': 'More tabs', 'aria-haspopup': 'menu',
    onclick: overMenu, oncontextmenu: event => { event.preventDefault(); overMenu(); } }, icon('chevron-down'));
  const head = el('div', { class: 'panel-head', 'data-drag': '' }, strip, moreTabs);
  const toolSlot = el('div', { class: 'panel-tools' });
  head.append(toolSlot);
  function fitTabs() {
    const shown = arranged().filter(tab => inRow(tab));
    for (const tab of shown) tab.button.classList.remove('is-over');
    moreTabs.hidden = true;
    if (host.hidden || strip.scrollWidth <= strip.clientWidth) return;
    moreTabs.hidden = false;
    for (const tab of shown.slice().reverse()) {
      if (strip.scrollWidth <= strip.clientWidth) break;
      if (tab.id !== active) tab.button.classList.add('is-over');
    }
    const hasOver = shown.some(tab => tab.button.classList.contains('is-over'));
    moreTabs.hidden = !hasOver;
    moreTabs.classList.toggle('has-badge', hasOver && shown.some(tab => tab.button.classList.contains('is-over') && !tab.badge.hidden));
  }
  new ResizeObserver(() => fitTabs()).observe(head);
  const bodies = el('div', { class: 'panel-bodies' });
  // A place at the panel's foot, which every chat's panel shares (`.panel-foot`, plan usage: shell.js), stays under the
  // tabs of each panel made after it.
  const foot = host.querySelector(':scope > .panel-foot');
  if (foot) foot.before(head, bodies); else host.append(head, bodies);

  const chatKey = () => poly.state.chatId || `new:${poly.state.project?.id || ''}`;
  // Chat-scoped tabs (`chat`, such as an opened plan) appear in the strip only while that chat is active; shared tabs
  // follow whichever chat is on screen.
  const inRow = tab => !tab.hidden && (!tab.chat || tab.chat === chatKey());
  const visible = () => arranged().filter(inRow).map(tab => tab.id);
  // User-customizable tab order persisted by tab id (`panel.{name}.order`): any tab not yet in the saved order is
  // inserted after its predecessor in the default rank order (or first if none). Tabs can be reordered by dragging along
  // the strip or via Move Left / Move Right, and Reset Tab Order restores the default rank order.
  const orderKey = `panel.${name}.order`;
  const savedOrder = () => { const kept = store.get(orderKey, null); return Array.isArray(kept) ? kept.filter(id => typeof id === 'string') : []; };
  function arranged() {
    const ordered = [...tabs.values()].sort((a, b) => a.rank - b.rank);
    const byId = new Map(ordered.map(tab => [tab.id, tab]));
    const result = savedOrder().map(id => byId.get(id)).filter(Boolean);
    const placed = new Set(result);
    let anchor = null;
    for (const tab of ordered) {
      if (!placed.has(tab)) { result.splice(anchor ? result.indexOf(anchor) + 1 : 0, 0, tab); placed.add(tab); }
      anchor = tab;
    }
    return result;
  }
  // The row's buttons in that order, each moved only where it is out of place, the focus kept on the tab that had it.
  function layoutRow() {
    const focused = strip.contains(document.activeElement) ? document.activeElement : null;
    let previous = null;
    for (const tab of arranged()) {
      const want = previous ? previous.button.nextSibling : strip.firstChild;
      if (tab.button !== want) strip.insertBefore(tab.button, want);
      previous = tab;
    }
    if (focused && document.activeElement !== focused) focused.focus({ preventScroll: true });
  }
  // `id` to the place `to` among the row's tabs; the tabs out of the row (another chat's own) keep their places.
  function moveTab(id, to) {
    const row = visible();
    const from = row.indexOf(id);
    if (from < 0 || to < 0 || to >= row.length || from === to) return;
    row.splice(from, 1);
    row.splice(to, 0, id);
    const inRowIds = new Set(row);
    let next = 0;
    store.set(orderKey, arranged().map(tab => (inRowIds.has(tab.id) ? row[next++] : tab.id)));
    layoutRow();
    fitTabs();
    const tab = tabs.get(id);
    if (tab && !tab.button.classList.contains('is-over')) reveal(tab.button);
  }
  function tabMenu(anchor, id) {
    const row = visible();
    const at = row.indexOf(id);
    menu(anchor, [
      { label: 'Move Left', disabled: at <= 0, run: () => moveTab(id, at - 1) },
      { label: 'Move Right', disabled: at < 0 || at >= row.length - 1, run: () => moveTab(id, at + 1) },
      '-',
      { label: 'Reset Tab Order', disabled: !savedOrder().length, run: () => { store.set(orderKey, undefined); layoutRow(); fitTabs(); } },
    ]);
  }
  // A tab dragged along the row: a line where it would land, between the tabs, as a pane's tabs show theirs
  // (`.tab-drop-line`); dropped, it takes that place. Only this panel's tabs are taken, by their own type.
  const DRAG_TYPE = 'application/x-poly-panel-tab';
  let dropLine = null;
  let draggingButton = null;
  const barTabs = () => visible().map(id => tabs.get(id)).filter(tab => tab && !tab.button.classList.contains('is-over'));
  const dropAt = x => {
    const bar = barTabs();
    const at = bar.findIndex(tab => { const box = tab.button.getBoundingClientRect(); return x < box.left + box.width / 2; });
    return { bar, at: at < 0 ? bar.length : at };
  };
  function showDrop(x) {
    const { bar, at } = dropAt(x);
    if (!bar.length) return;
    const box = (bar[Math.min(at, bar.length - 1)]).button.getBoundingClientRect();
    const left = at >= bar.length ? box.right + 1 : box.left - 2;
    dropLine ||= el('div', { class: 'tab-drop-line' });
    if (!dropLine.isConnected) document.body.append(dropLine);
    Object.assign(dropLine.style, { left: `${Math.round(left)}px`, top: `${Math.round(box.top + 4)}px`, width: '2px', height: `${Math.round(box.height - 8)}px` });
  }
  const hideDrop = () => dropLine?.remove();
  const endPanelDrag = () => {
    document.removeEventListener('dragend', endPanelDrag, true);
    document.removeEventListener('drop', endPanelDrag);
    window.removeEventListener('blur', endPanelDrag);
    if (draggingButton) { draggingButton.classList.remove('dragging'); draggingButton = null; }
    hideDrop();
  };
  for (const type of ['dragenter', 'dragover']) strip.addEventListener(type, event => {
    if (!event.dataTransfer?.types.includes(DRAG_TYPE)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    showDrop(event.clientX);
  });
  strip.addEventListener('dragleave', event => { if (!strip.contains(event.relatedTarget)) hideDrop(); });
  strip.addEventListener('drop', event => {
    const id = event.dataTransfer?.getData(DRAG_TYPE);
    endPanelDrag();
    if (!id || !tabs.has(id)) return;
    event.preventDefault();
    const row = visible();
    const from = row.indexOf(id);
    if (from < 0) return;
    const { bar, at } = dropAt(event.clientX);
    const into = at < bar.length ? row.indexOf(bar[at].id)
      : bar.length ? row.indexOf(bar[bar.length - 1].id) + 1 : row.length;
    if (into < 0) return;
    moveTab(id, into > from ? into - 1 : into);
  });
  // The panel of a chat without the focus (chats as tabs) keeps its tabs out of sight and leaves the panel's place, which
  // it shares with the others, to the chat in focus's.
  let away = false;
  function apply() {
    if (away) return;
    const shown = open && visible().length > 0;
    if (host.hidden !== !shown) {
      if (!shown && host.contains(document.activeElement)) poly.composer?.focus?.();
      host.hidden = !shown;
      emit('layout');
    }
    fitTabs();
  }
  // Panel visibility and per-chat active tab are persisted only on explicit user action (selecting a tab, toggling the
  // panel, or closing the last tab); programmatic tab additions or removals during chat switches or startup leave them
  // unchanged.
  function persist() {
    store.set(`panel.${name}`, { open });
    if (active) { fronts[chatKey()] = active; store.set(`panel.${name}.front`, fronts); }
  }
  // Scroll the active tab into view cleanly so no tab's leading edge is clipped.
  function reveal(button) {
    const left = button.offsetLeft;
    const right = left + button.offsetWidth;
    if (left < strip.scrollLeft) strip.scrollLeft = left;
    else if (right > strip.scrollLeft + strip.clientWidth) {
      const need = right - strip.clientWidth;
      const start = [...strip.children].map(node => node.offsetLeft).find(at => at >= need);
      strip.scrollLeft = start ?? left;
    }
  }
  function select(id) {
    const tab = tabs.get(id);
    if (!tab) return;
    if (active && active !== id && tabs.has(active)) {
      const before = tabs.get(active);
      before.button.setAttribute('aria-selected', 'false');
      before.button.tabIndex = -1;
      before.body.hidden = true;
    }
    active = id;
    tab.button.setAttribute('aria-selected', 'true');
    tab.button.tabIndex = 0;
    tab.body.hidden = false;
    fitTabs();
    reveal(tab.button);
    if (!tab.mounted) {
      tab.mounted = true;
      try {
        Promise.resolve(tab.mount?.(tab.body)).then(dispose => { tab.dispose = typeof dispose === 'function' ? dispose : null; }, fail);
      } catch (error) { fail(error); }
    }
    emit('layout');
  }
  // The tab in front leaves the row: it is no longer drawn in front, and a focus in its body goes to the composer.
  function unselect() {
    const tab = tabs.get(active);
    active = null;
    if (!tab) return;
    tab.button.setAttribute('aria-selected', 'false');
    tab.button.tabIndex = -1;
    tab.body.hidden = true;
    if (tab.body.contains(document.activeElement)) poly.composer?.focus?.();
  }
  // Show only the active chat's own tabs in the strip, hiding other chats' scoped tabs and unselecting if needed.
  function own() {
    for (const tab of tabs.values()) if (tab.chat) tab.button.hidden = !inRow(tab);
    const front = tabs.get(active);
    if (front && !inRow(front)) unselect();
    fitTabs();
  }
  const order = visible;
  // Panel tabs display text labels ("Changes", "Files", etc.) alongside optional shortcut tooltips (`command`) and
  // status/count badges (`badge`), ordered by `order` regardless of registration sequence.
  const tipOf = tab => [tab.tooltip || tab.title, tab.command ? keyLabel(keyOf(registry.get(tab.command) || {}) || '') : ''].filter(Boolean).join(' ');
  const api = {
    add({ id, title, tooltip = null, closable = false, mount, closing = null, hidden = false, chat = null, order: rank = 100, command = null }) {
      const known = tabs.get(id);
      // Re-adding an existing tab keeps its body and tooltip while updating its title and optional hover tooltip
      // (e.g. a renamed terminal or edited file).
      if (known) {
        if (tooltip) known.tooltip = tooltip;
        known.title = title;
        known.label.textContent = title;
        known.button.title = tipOf(known);
        return;
      }
      const label = el('span', { class: 'panel-tab-label' }, title);
      const badge = el('span', { class: 'panel-tab-badge', hidden: true });
      const button = el('div', {
        class: 'panel-tab', role: 'tab', tabIndex: -1, 'aria-selected': 'false', 'aria-label': title, title: tooltip || title, dataset: { panelTab: id },
        onclick: event => { if (!event.target.closest('.panel-tab-close')) api.open(id); },
        onauxclick: event => { if (event.button === 1 && closable) closeByOwner(id); },
        onkeydown: event => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); api.open(id); }
          else if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && unmodified(event)) { event.preventDefault(); step(event.key === 'ArrowRight' ? 1 : -1); tabs.get(active)?.button.focus(); }
        },
      }, label, badge, closable ? el('button', { type: 'button', class: 'panel-tab-close', 'aria-label': `Close ${title}`, title: 'Close ⌘W', tabIndex: -1, onclick: () => closeByOwner(id) }, icon('close')) : null);
      const body = el('div', { class: 'panel-body', role: 'tabpanel', hidden: true });
      const tab = { id, title, closable, mount, closing, tooltip, hidden: Boolean(hidden), chat, dispose: null, mounted: false, button, label, badge, body, rank, command };
      button.draggable = true;
      button.addEventListener('dragstart', event => {
        endPanelDrag();
        event.dataTransfer.setData(DRAG_TYPE, id);
        event.dataTransfer.effectAllowed = 'move';
        draggingButton = button;
        button.classList.add('dragging');
        document.addEventListener('dragend', endPanelDrag, true);
        document.addEventListener('drop', endPanelDrag);
        window.addEventListener('blur', endPanelDrag);
      });
      button.addEventListener('dragend', endPanelDrag);
      button.addEventListener('contextmenu', event => { event.preventDefault(); tabMenu(event, id); });
      button.title = tipOf(tab);
      // Read shortcut lazily on hover since commands may register after tabs and bindings can be customized.
      button.addEventListener('pointerenter', () => { button.title = tipOf(tab); });
      button.hidden = !inRow(tab);
      tabs.set(id, tab);
      strip.append(button);
      layoutRow();
      bodies.append(body);
      if (open && inRow(tab) && (!active || id === wanted)) select(id);
      apply();
    },
    open(id) {
      if (!tabs.has(id) || !inRow(tabs.get(id))) return;
      select(id);
      open = true;
      apply();
      persist();
    },
    async close(id) {
      const tab = tabs.get(id);
      if (!tab) return false;
      if (draggingButton === tab.button) endPanelDrag();
      try { await tab.dispose?.(); } catch (error) { fail(error); }
      const at = order().indexOf(id);
      tabs.delete(id);
      tab.button.remove();
      tab.body.remove();
      if (active === id) {
        active = null;
        const ids = order();
        const next = ids[Math.min(Math.max(at, 0), ids.length - 1)];
        if (next) select(next);
      }
      apply();
      return true;
    },
    has: id => tabs.has(id),
    // Update a tab's badge: `{ text, tone }` (tone 'busy', 'fail', 'pass', 'warn' or none), or null to clear.
    badge(id, value) {
      const tab = tabs.get(id);
      if (!tab) return;
      const text = value?.text == null ? '' : String(value.text);
      tab.badge.hidden = !value || (!text && !value.tone);
      tab.badge.textContent = text;
      tab.badge.dataset.tone = value?.tone || '';
      tab.badge.classList.toggle('panel-tab-dot', Boolean(value) && !text);
      fitTabs();
      emit('panel-badge', { id, text, tone: value?.tone || '' });
    },
    // Hide or show a tab in place; if the active tab is hidden, advance to the next visible tab.
    setHidden(id, hidden) {
      const tab = tabs.get(id);
      if (!tab || tab.hidden === Boolean(hidden)) return;
      if (hidden && draggingButton === tab.button) endPanelDrag();
      const at = order().indexOf(id);
      tab.hidden = Boolean(hidden);
      tab.button.hidden = !inRow(tab);
      if (tab.hidden && active === id) {
        unselect();
        const ids = order();
        const next = ids[Math.min(Math.max(at, 0), ids.length - 1)];
        if (next) select(next);
      } else if (inRow(tab) && open && (!active || id === wanted)) select(id);
      apply();
    },
    toggle() {
      if (!host.hidden) { open = false; apply(); persist(); return; }
      if (!order().length) return;
      open = true;
      // Restore the chat's active tab, which a module may have re-added while the panel was closed.
      const front = fronts[chatKey()];
      if (tabs.has(front) && !tabs.get(front).hidden) select(front);
      else if (!active || !tabs.has(active) || tabs.get(active).hidden) select(order()[0]);
      apply();
      persist();
    },
    isOpen: () => !host.hidden,
    active: () => active,
    tools(mount) {
      const place = el('div', { class: 'panel-tool' });
      toolSlot.append(place);
      let dispose = null;
      try { dispose = mount(place); } catch (error) { fail(error); }
      return () => { if (typeof dispose === 'function') dispose(); place.remove(); };
    },
  };
  // User closes a tab: its `closing` callback runs first, and returning `false` keeps it open.
  async function closeByOwner(id) {
    const tab = tabs.get(id);
    if (!tab) return false;
    if (tab.closing) {
      let answer;
      try { answer = await tab.closing(); } catch (error) { fail(error); return false; }
      if (answer === false) return false;
    }
    await api.close(id);
    if (!order().length) { open = false; apply(); }
    persist();
    return true;
  }
  // The shell's own: the tab before or after; the tab in front closed where it can be; each chat's tab in front.
  function step(delta) {
    const ids = order();
    if (!ids.length || host.hidden) return false;
    const at = ids.indexOf(active);
    api.open(ids[(at + delta + ids.length) % ids.length]);
    return true;
  }
  return {
    api, host, step,
    closeActive() {
      if (host.hidden || !active || !tabs.get(active)?.closable) return false;
      closeByOwner(active);
      return true;
    },
    // A chat's tab in front comes back to the front when the chat is opened, or when a tab of that id is added (`add`).
    // Another chat's own tab leaves the row; where it was in front, the chat's own front takes its place, else the first.
    route() {
      own();
      wanted = fronts[chatKey()] || null;
      if (wanted && tabs.has(wanted) && inRow(tabs.get(wanted))) select(wanted);
      else if (open && !active && order().length) select(order()[0]);
      apply();
    },
    settle() { if (open && !active && order().length) select(order()[0]); apply(); },
    // Away while its chat has not the focus; given the focus, it shows open or closed as `opened` says.
    setAway(value, opened = open) {
      away = value;
      if (value) endPanelDrag();
      head.hidden = value;
      bodies.hidden = value;
      if (value) return;
      open = opened;
      if (open && (!active || !tabs.has(active)) && order().length) select(order()[0]);
      apply();
    },
  };
}
const panelParts = {};
const panels = {
  get right() { return panelParts.right?.api; },
};

// ---- Native macOS app bridge ------------------------------------------------------------------------------------------
// In the Mac app the page communicates through WKWebView message handlers (`pickFolder`, `notify`, `startWindowDrag`,
// `titleBarDoubleClick`, `droppedPaths`, etc.). In the browser fallback `native` is false, notifications use the Web
// Notifications API, and Mac-only actions no-op.
const handlers = window.webkit?.messageHandlers;
function ask(name, body = {}) {
  if (!handlers?.[name]) return Promise.resolve(null);
  try { return Promise.resolve(handlers[name].postMessage(body)); } catch (error) { return Promise.reject(error); }
}
function browserNotify({ title, body, chat }) {
  if (state.remoteSession?.remote !== false || !('Notification' in window)) return;
  const show = () => {
    const note = new Notification(title, { body, tag: chat || undefined });
    note.onclick = () => { window.focus(); note.close(); if (chat) commands.run('chat.open', chat); };
  };
  if (Notification.permission === 'granted') show();
  else if (Notification.permission === 'default') Notification.requestPermission().then(answer => { if (answer === 'granted') show(); });
}
const app = {
  native: Boolean(handlers?.pickFolder),
  get ios() { return Boolean(window.polyIOS); },
  async pickFolder({ folder = '', title = '', prompt = '' } = {}) {
    const path = await ask('pickFolder', { ...(folder ? { folder } : {}), ...(title ? { title } : {}), ...(prompt ? { prompt } : {}) });
    return typeof path === 'string' && path ? path : null;
  },
  // Save As of an untitled document (New File): the Mac's own save panel, in `folder`, offering `name`; the file's whole
  // path, or null where it was cancelled. Only in an app whose build has the panel (`canPickSave`); a browser, or an
  // older build, asks for a typed path instead (`final-files/pane.js` `askWhere`). New Project on this Mac gives the
  // panel its own `title`, `prompt` (its button) and `nameFieldLabel` (`final-projects/dialogs.js` `newProject`).
  canPickSave: Boolean(handlers?.pickSaveFile),
  async pickSaveFile({ folder = '', name = '', title = '', prompt = '', nameFieldLabel = '' } = {}) {
    const path = await ask('pickSaveFile', { folder, name, ...(title ? { title } : {}), ...(prompt ? { prompt } : {}), ...(nameFieldLabel ? { nameFieldLabel } : {}) });
    return typeof path === 'string' && path ? path : null;
  },
  // Downloads one or more remote SSH files/folders (`POST /api/files/download`), honoring the Mac app's download
  // preference: OS Save/Folder dialog by default, or direct to the configured folder when `downloadToDefault` is on.
  async downloadRemote(items) {
    const list = Array.isArray(items) ? items.filter(item => item?.url && item?.path) : [];
    if (!list.length) return { paths: [], cancelled: false };
    const cleanName = raw => {
      const name = String(raw || '').replace(/\/+$/, '').split('/').pop() || '';
      return !name || name === '.' || name === '..' ? 'download' : name;
    };
    let targetBody = {};
    if (app.canPickSave) {
      const prefs = (handlers?.mac ? await ask('mac', { action: 'preferences' }).catch(() => null) : null) || {};
      const toDefault = prefs.downloadToDefault === true || prefs.downloadToDefault === 'on';
      const configured = typeof prefs.downloadFolder === 'string' ? prefs.downloadFolder : '';
      const startFolder = configured || '~/Downloads';
      if (!toDefault) {
        if (list.length === 1) {
          const destination = await app.pickSaveFile({
            folder: startFolder,
            name: cleanName(list[0].name || list[0].path),
            title: 'Download',
            prompt: 'Save',
          });
          if (!destination) return { paths: [], cancelled: true };
          targetBody = { destination };
        } else {
          const folder = await app.pickFolder({
            folder: startFolder,
            title: 'Download To',
            prompt: 'Save Here',
          });
          if (!folder) return { paths: [], cancelled: true };
          targetBody = { folder };
        }
      } else if (configured) {
        targetBody = { folder: configured };
      }
    }
    const saved = [];
    for (const item of list) {
      const id = `remote:${randomId()}`;
      const displayName = cleanName(item.name || item.path);
      emit('download-update', { id, source: 'remote', name: displayName, state: 'downloading' });
      try {
        const answer = await post(item.url, { path: item.path, ...targetBody });
        if (answer?.path) saved.push(answer.path);
        emit('download-update', { id, source: 'remote', name: displayName, state: 'done', path: answer?.path || '' });
      } catch (error) {
        emit('download-update', { id, source: 'remote', name: displayName, state: 'failed', error: error?.message || 'Download failed' });
        fail(error);
      }
    }
    if (saved.length === 1) {
      toast(`Downloaded to ${saved[0]}`);
    } else if (saved.length > 1) {
      const parent = saved[saved.length - 1].replace(/\/+$/, '').replace(/\/[^/]*$/, '') || '/';
      const folderName = baseName(parent) || parent;
      toast(`Downloaded ${saved.length} items to ${folderName}`);
    }
    return { paths: saved, cancelled: false };
  },
  // `sound` is `default` (or absent), `none`, or a macOS sound name (Basso, Glass, Ping, Pop, Purr, Tink) passed through
  // to the native app; browser notifications do not take a sound argument.
  notify({ title, body = '', chat = null, sound = undefined }) {
    if (!handlers?.notify) { browserNotify({ title, body, chat }); return Promise.resolve(null); }
    // Resolves with null when posted, or a reason string if macOS declined to post the notification.
    return ask('notify', { title, body, chat, ...(sound ? { sound } : {}) });
  },
  startWindowDrag() { ask('startWindowDrag').catch(error => console.error('The window drag did not start:', error)); },
  titleBarDoubleClick() { ask('titleBarDoubleClick').catch(error => console.error('The double-click was not taken:', error)); },
  async droppedPaths() {
    const paths = await ask('droppedPaths');
    return Array.isArray(paths) ? paths : [];
  },
  // The files picked, by their paths: in the Mac's own panel, or a paired device's own files, each given a path by the
  // engine (`stage`).
  async pickFiles() {
    if (state.remoteSession?.remote !== true) {
      const paths = await ask('pickFiles');
      return Array.isArray(paths) ? paths : [];
    }
    const input = Object.assign(document.createElement('input'), { type: 'file', multiple: true });
    const picked = await new Promise(resolve => {
      input.onchange = () => resolve([...input.files]);
      input.oncancel = () => resolve([]);
      input.click();
    });
    const paths = [];
    for (const file of picked) paths.push(await app.stage(file));
    return paths;
  },
  // A file of this browser's, kept by the engine so that it has a path there (`POST /api/files/stage?name=`): its path.
  async stage(file) {
    const headers = { 'X-Poly': '1', 'Content-Type': 'application/octet-stream', ...(token ? { 'X-Poly-Token': token } : {}) };
    const response = await fetch(`/api/files/stage?name=${enc(file.name || 'file')}`, { method: 'POST', headers, body: file });
    const answer = await response.json().catch(() => ({}));
    if (!response.ok || typeof answer.path !== 'string') throw new Error(typeof answer.error === 'string' ? answer.error : `${file.name || 'The file'} couldn't be attached.`);
    return answer.path;
  },
  // Finder file paths currently on the macOS pasteboard (`pastedPaths` bridge handler); empty in a browser.
  async pastedPaths() {
    if (!handlers?.pastedPaths) return [];
    const paths = await ask('pastedPaths');
    return Array.isArray(paths) ? paths : [];
  },
  // Return a `data:` URI for an image path granted by the app in this launch, or null in a browser.
  async thumbnail(path) {
    const address = await ask('thumbnail', { path });
    return typeof address === 'string' && address.startsWith('data:') ? address : null;
  },
};
// Drag and double-click-to-zoom the native window from empty space inside `[data-drag]` regions (ignoring interactive
// controls).
const CONTROL = 'button, a, input, textarea, select, label, summary, [role="tab"], [role="button"], [role="menuitem"], [contenteditable=""], [contenteditable="true"], [draggable="true"], [data-no-drag]';
function inDragRegion(event) {
  const target = event.target instanceof Element ? event.target : null;
  return Boolean(target?.closest('[data-drag]') && !target.closest(CONTROL));
}
document.addEventListener('mousedown', event => {
  if (!app.native || event.button !== 0 || event.detail > 1 || !inDragRegion(event)) return;
  event.preventDefault();
  app.startWindowDrag();
});
document.addEventListener('dblclick', event => { if (app.native && inDragRegion(event)) app.titleBarDoubleClick(); });
// A right-click shows Poly's own menu where a part of the page has one (its handler took the event first), WebKit's own
// where it serves, and nothing elsewhere, as Orca and Codex show nothing on a button (Orca's `editable-context-menu.ts`
// keeps the system's for editable text and a selection only): a text field's edit menu (a box, the code editor), text
// the person selected outside a control, and an image's Copy Image. Never WebKit's "Reload" on a button, nor its Look Up
// of a word no one selected (such as "Look Up Added" on an unselected label): WebKit selects the word under the pointer
// between the press and this event, so the selection that counts is
// the one at the press (`atPress`), and where the menu is none, or a control's own, the one WebKit made goes and theirs
// comes back (`putBack`). `CONTROLS` are the controls whose labels are never selected (styles.css). A browser tab's page
// is a web view of its own (`Browser.swift`) and keeps its whole menu.
const EDITABLE = 'textarea, input:not([type="checkbox"], [type="radio"], [type="button"], [type="submit"], [type="reset"], [type="range"], [type="color"], [type="file"], [type="image"]), [contenteditable]:not([contenteditable="false"])';
const CONTROLS = 'button, select, summary, [role="button"]:not(span, code, img), [role="tab"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], [role="radio"], [role="switch"], [role="treeitem"]';
const rangesOf = selection => Array.from({ length: selection?.rangeCount || 0 }, (_, at) => selection.getRangeAt(at).cloneRange());
// The selection at a right-click's press (a secondary button, or ⌃ with the primary), or null: a menu from the keyboard
// has no press, and WebKit selects nothing for it.
let atPress = null;
document.addEventListener('mousedown', event => {
  atPress = event.button === 2 || (event.button === 0 && event.ctrlKey) ? rangesOf(getSelection()) : null;
}, true);
const under = (ranges, { clientX: x, clientY: y }) => ranges.some(range => !range.collapsed
  && [...range.getClientRects()].some(box => x >= box.left - 1 && x <= box.right + 1 && y >= box.top - 1 && y <= box.bottom + 1));
const sameRanges = (one, other) => one.length === other.length && one.every((range, at) => range.startContainer === other[at].startContainer
  && range.startOffset === other[at].startOffset && range.endContainer === other[at].endContainer && range.endOffset === other[at].endOffset);
// The person's selection as it stood at the press, where WebKit changed it; a caret alone is not put back, so that no
// box takes the keys from it.
function putBack(before) {
  const selection = getSelection();
  if (!selection || sameRanges(rangesOf(selection), before)) return;
  selection.removeAllRanges();
  for (const range of before) if (!range.collapsed) selection.addRange(range);
}
// Genuine selected text for a custom context menu (e.g. an assistant reply's Copy / Add to chat / Ask in side chat):
// for a pointer right-click, only a selection that already stood at the press under the pointer (`atPress`), never the
// word WebKit auto-selected between `mousedown` and `contextmenu`; for a keyboard-triggered menu (`atPress === null`),
// the current selection. Restores `atPress` when WebKit altered it so the full selection stays highlighted.
function rightClickSelection(event, within = null) {
  const ranges = atPress || rangesOf(getSelection());
  const active = ranges.filter(range => !range.collapsed);
  if (!active.length || (within && active.some(range => !within.contains(range.startContainer) || !within.contains(range.endContainer)))) return '';
  if (atPress && !under(active, event)) return '';
  if (atPress) putBack(atPress);
  return getSelection()?.toString() || '';
}
document.addEventListener('contextmenu', event => {
  const before = atPress;
  atPress = null;
  const target = event.target instanceof Element ? event.target : null;
  const control = target?.closest(CONTROLS);
  // A custom menu (a link's, a tab's, a row's) never leaves WebKit's auto-selected word highlighted; a selection menu's
  // `before` is the selection it acted on, so putting it back keeps it intact.
  if (event.defaultPrevented) { if (before) putBack(before); return; }
  if (target?.closest(EDITABLE)) return;
  // An image may be a control itself (a message's, which opens on a click), never one inside another (a button's).
  const image = target?.closest('img');
  if (image && !image.parentElement?.closest(CONTROLS)) return;
  if (target && !control && under(before || rangesOf(getSelection()), event)) {
    // Theirs whole, where a focus leaving a box at the press took it and WebKit selected one word of it: its menu, built
    // after this event, acts on what they selected.
    if (before) putBack(before);
    return;
  }
  event.preventDefault();
  if (before) putBack(before);
});
// What stays on the Mac (`server/kept-on-mac.ts`, which refuses it), by the name its controls ask for here: a paired device
// is not offered them.
const KEPT_ON_MAC = new Set([
  'open', // The Mac's own apps, Finder, its Downloads folder and macOS's permission panes.
  'keys', // API keys, the providers they go to, and what holds or names one: a provider's form, a configuration file as written.
  'sign-in', // An agent's Sign in and Sign out on this Mac; an SSH host's run in its own terminal.
  'pairing', // Remote Access: its switch, its addresses and its devices.
]);
const offers = what => state.remoteSession?.remote !== true || !KEPT_ON_MAC.has(what);
// `POST /api/open`: a web address in the browser, a file in the application "Open files in" names, or a path in Finder;
// for the chat on screen, or for the project named. An empty `path` with `finder` is the folder itself.
// On paired remote devices, external http(s) links open locally in a new browser tab instead of invoking `/api/open` on the Mac.
function open(target, { url: address = null, path, app: application = null, projectId = null } = {}) {
  if (target === 'browser' && (state.remoteSession?.remote === true || app.ios)) {
    let parsed = null;
    try { parsed = new URL(String(address || '')); } catch { /* refused below */ }
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      return Promise.reject(new Error('Only a web address opens in the browser.'));
    }
    if (app.ios && typeof window.polyIOS?.openExternal === 'function') {
      return Promise.resolve(window.polyIOS.openExternal(parsed.href)).then(() => ({}));
    }
    window.open(parsed.href, '_blank', 'noopener,noreferrer');
    return Promise.resolve({});
  }
  const where = projectId ? `/api/open?projectId=${enc(projectId)}` : '/api/open';
  return post(where, { target, ...(address ? { url: address } : {}), ...(path !== undefined ? { path } : {}), ...(application ? { app: application } : {}) });
}

// Live-region announcer for screen readers.
let speaker = null;
function speak(text) {
  if (!speaker) { speaker = el('div', { class: 'sr-only', role: 'status', 'aria-live': 'polite' }); document.body.append(speaker); }
  speaker.textContent = text;
}

// ---- Navigation -------------------------------------------------------------------------------------------------------
// `route` increments on every navigation so stale async reads arriving after the user moved on are discarded.
let route = 0;
// The middle's own chat, whose panes the next start shows again with the chats beside it.
function remember() {
  const own = scopes.length ? ownOf(scopes[0]) : state;
  store.set('route', { projectId: own.project?.id ?? null, chatId: own.chatId });
}
function announceRoute({ reveal = false } = {}) {
  remember();
  dismissToasts();
  emit('route', { projectId: state.project?.id ?? null, chatId: state.chatId, reveal: Boolean(reveal) });
}
// `focus`: the person opened this chat by their own act (its row clicked or Returned, New chat, a chat chosen in ⌘K), so it
// takes the keys once it shows (`focusOpened`), as does the chat the window opens at launch (`firstRoute`); a chat opened
// on its own (by a notice, by the engine) leaves the focus where it is.
async function openChat(id, { reveal = false, focus = false } = {}) {
  if (!id) return;
  // A chat on screen in a tab beside the middle's own is not opened twice: its tab takes the focus. Any other chat opens
  // in the middle's own (`scopes[0]`), whose panes the middle shows, as a chat opened from the sidebar always did.
  const holder = activeScope && scopes.find(scope => scope.enabled && scope !== scopes[0] && ownOf(scope).chatId === id);
  if (holder) { showScope(holder, { reveal }); if (focus) focusOpened(); return; }
  if (activeScope && activeScope !== scopes[0]) focusScope(scopes[0]);
  // Clicking the already-open chat's row restores and focuses its Chat tab; switching to another chat restores that
  // chat's remembered active tab and focused pane (reopening Chat only if every tab in its saved layout was closed).
  if (id === state.chatId) { reopenChat(); bringFront('chat'); }
  else {
    const saved = layouts[id];
    if (saved && leavesOf(saved.root).every(leaf => leaf.tabs.every(entry => entry.closed))) reopenChat(id);
  }
  const sameChat = id === state.chatId;
  const version = ++route;
  const summary = chatSummary(id);
  // The chat leaving the screen is kept, and the one coming is drawn from what was kept of it, if anything (`keptChats`).
  keepChat(state);
  const kept = takeKept(id, summary);
  const keptProject = kept && (summary ? null : projectById(kept.chat.project));
  const drawKept = Boolean(kept) && (Boolean(summary) || Boolean(keptProject));
  const bare = { chat: null, records: [], more: false, failedChat: null, failedReason: null, unconfirmed: null };
  const drawn = drawKept ? { chat: kept.chat, records: kept.records, more: kept.more, unconfirmed: id } : null;
  Object.assign(state, bare, { chatId: id }, drawn);
  // Re-check worktree recovery status whenever opening a chat whose summary marks its worktree as removed.
  removed = null;
  // The chat's read goes out first, before the requests the parts of the page make as the screen moves (Git, branches,
  // terminals, ports), so on another machine's link it is not queued behind them.
  arriving = { id, reveal, told: Boolean(summary || drawKept || (sameChat && !(arriving?.id === id && !arriving.told))) };
  const reading = chatLevel(id).read();
  // Refresh project folder status only if our cached list is older than the engine's latest `index` event, avoiding a
  // redundant full-list fetch on startup.
  if (listSeq < indexSeq) readProjects().catch(() => {});
  // A chat the sidebar lists moves the screen at once; one it does not (archived, found by search) once it is read, or at
  // once where it was kept. Every part is told of the new route with no chat in hand, as before it is read, and then
  // given the chat kept, in the same task: the screen is drawn once, never emptied first. Drawn, not confirmed: what is
  // asked of it waits for the read (`unconfirmed`).
  Object.assign(state, bare);
  if (summary || drawKept) {
    state.project = (summary ? projectById(summary.project) : keptProject) || state.project;
    if (summary) askRemoved();
    announceRoute({ reveal });
    Object.assign(state, drawn);
    emit('chat', { replace: true });
    if (focus) focusOpened();
  }
  if (drawKept) speak(`Opened ${kept.chat.title || 'New chat'}.`);
  // A read that fails is told, and made again, by its keeper (`level`).
  try { await reading; } catch { return; }
  if (version !== route || !state.chat) return;
  if (focus && !summary && !drawKept) focusOpened();
  if (!drawKept) speak(`Opened ${state.chat.title || 'New chat'}.`);
}
// A project opens at its most recent chat, or a new one, as today (`selectProject`, `public/app.js:1647` on `main`).
function openProject(id, { reveal = false, focus = false } = {}) {
  const project = projectById(id);
  if (!project) return undefined;
  const newest = [...(project.chats || [])].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0];
  return newest ? openChat(newest.id, { reveal, focus }) : newChat(id, { reveal, focus });
}
// A new chat is persisted on its first send or first terminal: New chat opens the composer, offering Local or Worktree
// when the project is a Git repository. If the project already has an empty draft chat (created by an earlier terminal),
// reuse that chat instead of creating a second one.
async function newChat(projectId, { reveal = false, focus = false } = {}) {
  const project = projectById(projectId);
  if (!project) return;
  // A new chat opens in the middle's own chat, as any chat not on screen does (`openChat`).
  if (activeScope && activeScope !== scopes[0]) focusScope(scopes[0]);
  const empty = [...(project.chats || [])].filter(chat => chat.empty === true && !chat.worktree)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0];
  if (empty) { reopenChat(empty.id); await openChat(empty.id, { reveal }); bringFront('chat'); if (focus) focusOpened(); return; }
  reopenChat(`new:${project.id}`);
  ++route;
  keepChat(state);
  Object.assign(state, { project, chatId: null, chat: null, records: [], more: false, unconfirmed: null });
  removed = null;
  askStart();
  announceRoute({ reveal });
  emit('chat', { replace: true });
  if (focus) focusOpened();
}
// The chat just opened takes the keys, as Codex's, Claude's and T3 Code's do (T3 Code's `useFocusComposerOnThreadOpen`):
// the caret goes to its message box; where another of its tabs is in front instead (its layout kept a file or a terminal
// there), to that tab, as a key bringing a tab forward does (`focusTab`).
// A dialog holding the focus as the chat opens (Open Folder…, Clone, Import Projects opening the chat they added) keeps
// it; the chat takes it as that dialog closes (`returnFocus`), never the button the dialog came from.
let openedUnder = null;
function focusOpened() {
  // On the phone a chat opens to be read: its box takes the keys, and the keyboard the screen, when it is tapped.
  if (shell.phone) return;
  const holder = document.activeElement?.closest?.('dialog[open]');
  if (holder) { openedUnder = holder; return; }
  openedUnder = null;
  poly.composer?.focus?.();
  if (chatRecord.body.contains(document.activeElement)) return;
  const leaf = byRecency(currentLayout()).find(shownLeaf);
  const front = leaf && frontOf(leaf);
  if (front) focusTab(front);
}
// ---- Where the focus goes back (`focusBefore`, `returnFocus`) ---------------------------------------------------------
// One rule for all that takes the focus and gives it back (a menu, a dialog, History, Settings, a closed tab): a chat the
// person opened while a dialog held the focus (`openedUnder`); else the element that had it before, where it is still in
// the page, shown, enabled and not inert; else the message box of the chat on screen; else the front tab of the pane last
// used; else nothing, and the page's selection is cleared so that no key types into a box out of sight (WebKit types
// where its selection was left). A press of the pointer moves the focus before the
// act it starts (Chromium focuses a pressed button, WebKit does not), so the element that had the focus as the press began
// is kept for a moment (`pressed`): a menu opened by a click gives the focus back where the person was typing, as a Mac
// app's menus and T3 Code's thread actions leave the caret in its box.
let pressed = null;
document.addEventListener('pointerdown', () => { pressed = { from: document.activeElement, at: Date.now() }; }, true);
document.addEventListener('keydown', () => { pressed = null; }, true);
// Each menu or dialog open now, with where its focus goes back: one opened from inside another (a dialog from a menu's
// item) gives it back where that one would.
const focusHomes = new WeakMap();
const canFocus = node => node instanceof HTMLElement && node !== document.body && node.isConnected && !node.disabled
  && !node.closest('[inert], [hidden]') && node.getClientRects().length > 0;
function focusBefore(node = null) {
  const recent = pressed && Date.now() - pressed.at < 1000 && pressed.from?.isConnected && pressed.from !== document.body ? pressed.from : null;
  let from = recent || document.activeElement;
  for (let at = from; at; at = at.parentElement) if (focusHomes.has(at)) { from = focusHomes.get(at); break; }
  if (from === document.body) from = null;
  if (node) focusHomes.set(node, from);
  return from;
}
function returnFocus(before = null) {
  if (openedUnder && !openedUnder.open) {
    focusOpened();
    if (canFocus(document.activeElement)) return document.activeElement;
  }
  if (canFocus(before)) {
    before.focus({ preventScroll: true });
    if (document.activeElement === before) return before;
  }
  if (!shell.phone && canFocus(chatRecord.body)) {
    poly.composer?.focus?.();
    if (chatRecord.body.contains(document.activeElement)) return document.activeElement;
  }
  const leaf = byRecency(currentLayout()).find(shownLeaf);
  const front = leaf && frontOf(leaf);
  if (!shell.phone && front && canFocus(tabRecords.get(front)?.body)) {
    focusTab(front);
    if (canFocus(document.activeElement)) return document.activeElement;
  }
  if (document.activeElement !== document.body) document.activeElement?.blur?.();
  const selection = document.getSelection();
  const at = selection?.anchorNode;
  if (at && !canFocus(at.nodeType === Node.ELEMENT_NODE ? at : at.parentElement)) selection.removeAllRanges();
  return null;
}
// The window coming back to the front with nothing focused gives the keys to the chat on screen's box, as T3 Code does
// (`ChatView.tsx`, `shouldRefocusComposerOnWindowFocus`): not over a selection being kept, a dialog, or Settings.
window.addEventListener('focus', () => {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (shell.phone) return;
    if (document.activeElement && document.activeElement !== document.body) return;
    if (document.getSelection()?.isCollapsed === false) return;
    if ([...document.body.children].some(node => (node.localName === 'dialog' && node.open) || node.classList.contains('settings-page'))) return;
    if (!canFocus(chatRecord.body)) return;
    poly.composer?.focus?.();
  }));
});
// Materialize the on-screen new chat if it has not been created yet: coalesces concurrent callers into a single request
// so a first send and a terminal opened simultaneously never create two chats. Returns null (with a notice) if no
// project is selected. When Worktree mode is selected in the composer, creates the chat in its own worktree once the
// worktree check resolves.
let making = null;
function ensureChat() {
  if (state.chatId) return Promise.resolve(state.chatId);
  const project = state.project;
  if (!project) { toast('Add a project to continue.', { error: true }); return Promise.resolve(null); }
  if (making && making.projectId === project.id && making.route === route) return making.promise;
  const version = route;
  // The chat tab that asked, which keeps the chat made though the focus has gone to another meanwhile.
  const column = activeScope;
  const asked = startAsk?.projectId === project.id && startAsk.route === version ? startAsk : null;
  const entry = { projectId: project.id, route: version, worktree: false, promise: null };
  making = entry;
  entry.promise = Promise.resolve(asked?.promise).then(() => {
    const now = projectById(project.id) || project;
    entry.worktree = Boolean(asked?.answer?.available) && now.available !== false && !away(now) && poly.worktree.mode(now) === 'worktree';
    if (entry.worktree) emit('worktree');
    // Start a worktree from the composer's chosen branch and carry-changes option (`CreateChatOptions`: `branch`,
    // `carry`); when unspecified, `options` is empty and the default branch is used.
    return post(`/api/projects/${enc(project.id)}/chats`, entry.worktree ? { worktree: true, ...poly.worktree.options(now) } : {}).catch(error => {
      if (entry.worktree && error.message === unsaid(error.status)) error.message = 'Could not create the worktree chat';
      throw error;
    });
  }).then(summary => {
    const own = column && column !== activeScope ? column.own : state;
    if ((own === state ? version === route : column.nav.route === version) && !own.chatId && own.project?.id === project.id) {
      // Preserve the panes that were open while this chat was still unsaved.
      rekeyLayout(`new:${project.id}`, summary.id);
      own.chatId = summary.id;
      if (own === state) remember(); else refresh(summary.id);
      navMade(project.id, summary.id);
      emit('chat-made', { projectId: project.id, chatId: summary.id });
    }
    applySummary(summary);
    return summary.id;
  }).finally(() => {
    if (making === entry) making = null;
    if (entry.worktree) emit('worktree');
  });
  return entry.promise;
}

// ---- Worktree chats ---------------------------------------------------------------------------------------------------
// `startAsk`: cached `GET /api/projects/:id/worktree` response for the current new chat, fetched when opening a new chat
// or when its folder/machine returns (skipped while the folder is missing or the machine is disconnected). `removed`:
// `GET /api/chats/:id/worktree` status for an open chat whose summary marks `checkout.removed`, fetched on open, when
// `checkout.removed` flips true (`followRemoved`), on reconnect, or on Retry (failed requests report `unavailable`).
// Never polled on a timer; updates emit the `worktree` event.
let startAsk = null;
let removed = null;
const away = project => Boolean(project?.connection) && state.connections.find(item => item.id === project.connection)?.state !== 'connected';
function askStart() {
  const project = state.project;
  if (state.chatId || !project) return;
  const can = project.available !== false && !away(project);
  if (startAsk?.projectId === project.id && startAsk.route === route && (startAsk.asked || !can)) return;
  const entry = { projectId: project.id, route, asked: can, answer: null, promise: Promise.resolve() };
  startAsk = entry;
  if (!can) return;
  entry.promise = get(`/api/projects/${enc(project.id)}/worktree`).then(answer => {
    entry.answer = { available: answer?.available === true, repository: typeof answer?.repository === 'string' ? answer.repository : null };
  }, error => {
    entry.answer = { available: false, repository: null };
    if (startAsk === entry) toast(error.message, { action: 'Retry', run: () => { if (startAsk === entry) { startAsk = null; askStart(); } } });
  }).finally(() => {
    if (startAsk === entry) { emit('worktree'); return; }
    // A chat tab that lost the focus before its answer came keeps it as its own (`nav.startAsk`, which its
    // `worktree.start` reads) and is told, as `ensureChat` keeps a chat for the chat tab that asked.
    const owner = scopes.find(scope => scope !== activeScope && scope.nav.startAsk === entry);
    if (owner) scopeEmit(owner, 'worktree');
  });
}
const KINDS = new Set(['none', 'available', 'restorable', 'gone', 'unavailable']);
const isFolderMissing = (summary, chat) => Boolean(summary?.checkout?.removed || summary?.checkout?.missing || chat?.folderMissing);
function askRemoved() {
  const chatId = state.chatId;
  if (!chatId || removed?.chatId === chatId || !isFolderMissing(chatSummary(chatId), state.chat) || away(state.project)) return;
  checkRemoved(chatId);
}
function checkRemoved(chatId) {
  const entry = removed?.chatId === chatId ? removed : { chatId, kind: null, folder: '', recovery: null, checking: false, promise: null };
  removed = entry;
  entry.checking = true;
  const promise = get(`/api/chats/${enc(chatId)}/worktree`).then(
    answer => ({ kind: KINDS.has(answer?.kind) ? answer.kind : 'unavailable', folder: typeof answer?.folder === 'string' ? answer.folder : '', recovery: answer?.recovery || null }),
    () => ({ kind: 'unavailable', folder: state.chat?.cwd || chatSummary(chatId)?.checkout?.folder || '', recovery: null }),
  ).then(({ kind, folder, recovery }) => {
    if (removed !== entry || entry.promise !== promise) return;
    if (kind === 'none' || kind === 'available') {
      removed = null;
      if (state.chat?.id === chatId && state.chat.folderMissing) delete state.chat.folderMissing;
      emit('worktree');
      return;
    }
    Object.assign(entry, { kind, folder, recovery, checking: false });
    emit('worktree');
  });
  entry.promise = promise;
  // The bar's Retry shows its spinner meanwhile; a first ask has no bar yet.
  if (entry.kind) emit('worktree');
}
on('index', askStart);
on('connection', event => {
  if (!event?.status?.id || event.status.id !== state.project?.connection) return;
  askStart();
  askRemoved();
});
// The chat on screen's summary turns missing (`checkout.removed` or `checkout.missing`) while it is on screen, or turns
// back (a Restore or Choose folder… made elsewhere): it is asked about as on opening, or its bar goes.
function followRemoved(summary = chatSummary(state.chatId)) {
  const chatId = state.chatId;
  if (!chatId || summary?.id !== chatId) return;
  const gone = Boolean(summary.checkout?.removed || summary.checkout?.missing);
  if (!gone && state.chat?.id === chatId && state.chat.folderMissing) delete state.chat.folderMissing;
  const shown = removed?.chatId === chatId && (!removed.kind || Boolean(MISSING[removed.kind]));
  if (gone === shown) return;
  removed = null;
  if (gone) askRemoved(); else emit('worktree');
}
on('summary', summary => followRemoved(summary));
on('index', () => followRemoved());
// True while the new-chat worktree toggle is visible and set to Worktree.
function worktreeChosen(project) {
  const answer = startAnswer();
  return Boolean(answer?.available) && poly.worktree.mode(project) === 'worktree';
}
function startAnswer(own = state, ask = startAsk, at = route) {
  const project = own.project;
  if (own.chatId || !project || project.available === false || away(project)) return null;
  return ask?.projectId === project.id && ask.route === at ? ask.answer : null;
}
const READY = 'Available when the chat is ready';
// Shared missing-worktree status copy for tooltips and toasts.
const MISSING = {
  restorable: 'Restore the worktree or choose another folder to continue',
  unavailable: 'Retry checking the folder or choose another folder to continue',
  gone: 'Choose another folder to continue this chat',
};
function worktreePlace() {
  const project = state.project;
  if (!project) return null;
  if (!state.chatId) {
    if (making?.worktree && making.projectId === project.id && making.route === route) return { kind: 'waiting', words: READY, making: true };
    if (project.available === false || away(project)) return null;
    if (!(startAsk?.projectId === project.id && startAsk.route === route) || (startAsk.asked && !startAsk.answer)) return { kind: 'asking', words: '' };
    return worktreeChosen(project) ? { kind: 'waiting', words: READY, making: false } : null;
  }
  if (removed?.chatId !== state.chatId) return null;
  if (!removed.kind) return { kind: 'asking', words: '' };
  if (!MISSING[removed.kind]) return null;
  const folder = removed.folder || state.chat?.cwd || chatSummary(state.chatId)?.checkout?.folder || '';
  return { kind: 'missing', state: removed.kind, folder, recovery: removed.recovery || null, words: MISSING[removed.kind], checking: removed.checking };
}
function worktreeSettled() {
  if (!state.chatId) return startAsk?.projectId === state.project?.id && startAsk.route === route ? startAsk.promise : Promise.resolve();
  return removed?.chatId === state.chatId && !removed.kind ? removed.promise : Promise.resolve();
}
// Restore worktree recreates a missing Poly, Codex, or Git worktree at its exact path.
async function restoreWorktree() {
  const chatId = state.chatId;
  if (!chatId || removed?.chatId !== chatId) return;
  const summary = await post(`/api/chats/${enc(chatId)}/restore`, {});
  removed = null;
  if (state.chat?.id === chatId && state.chat.folderMissing) delete state.chat.folderMissing;
  applySummary(summary);
  emit('worktree');
  if (state.chatId === chatId) await refresh(chatId);
  readProjects().catch(fail);
}
// A chat moved to another folder (Choose folder…, the worktree switchers, a chat dropped on a worktree): the engine refuses
// a move that would end the chat's work (background commands, sub-agents, wake-ups, Remote Control) with `running`, as it
// refuses Archive (`src/services/worktree-service.ts` `moveChatFolder`); it is asked as Archive asks ("Stop and archive
// this chat?", `projects.js`), and sent again with `stop`. Null where the person says no.
async function moveChatFolder(chatId, folder) {
  const send = stop => post(`/api/chats/${enc(chatId)}/folder`, { folder, ...(stop ? { stop: true } : {}) });
  try { return await send(false); }
  catch (error) {
    if (error?.code !== 'running') throw error;
    const title = chatSummary(chatId)?.title;
    const yes = await confirm({ title: 'Stop and move this chat?', body: `Moving ${title ? `“${title}”` : 'this chat'} will stop any ongoing work.`, confirm: 'Stop and move' });
    return yes ? send(true) : null;
  }
}
// Choose folder… continues the same chat in another existing folder via Poly's move mechanism.
async function chooseChatFolder(folder) {
  const chatId = state.chatId;
  if (!chatId) return null;
  const summary = await moveChatFolder(chatId, folder);
  if (!summary) return null;
  removed = null;
  if (state.chat?.id === chatId && state.chat.folderMissing) delete state.chat.folderMissing;
  applySummary(summary);
  emit('worktree');
  if (state.chatId === chatId) await refresh(chatId);
  readProjects().catch(fail);
  return summary;
}
// Orca's structured session retention: keep 1,024 items and allow a 128-item live burst before trimming.
// A Poly record owns one seq. Count its encoded size once so a run of large tool outputs is bounded too.
// Keep at least one whole record even if it alone exceeds the budget. Weak keys hold no discarded payload.
const recordBytes = new WeakMap();
const encoder = new TextEncoder();
function sizeOfRecord(record) {
  let bytes = recordBytes.get(record);
  if (bytes === undefined) {
    bytes = encoder.encode(JSON.stringify(record)).byteLength;
    recordBytes.set(record, bytes);
  }
  return bytes;
}
export function trimChatRecords(records, direction = 'newer', live = false) {
  if (records.length < 2) return records;
  const older = direction === 'older';
  let bytes = 0;
  let keep = 0;
  for (let i = 0; i < records.length; i++) {
    bytes += sizeOfRecord(records[older ? i : records.length - i - 1]);
    if (!i || (i < 1024 && bytes <= 8 * 1024 * 1024)) keep = i + 1;
    if (i >= (live ? 1152 : 1024) || bytes > (live ? 9 : 8) * 1024 * 1024) {
      return older ? records.slice(0, keep) : records.slice(-keep);
    }
  }
  return records;
}
export function takeTail(target, view, replace) {
  target.chat = view.chat;
  if (view.importedTurn && target.chat) target.chat.importedTurn = view.importedTurn;
  // A log only grows, a record's `seq` with it: a read that overlapped another (a chat brought up to date as it opened
  // while `refresh` read it too) adds only what the tail does not hold yet.
  const last = target.records.at(-1)?.seq ?? 0;
  const added = replace ? null : (view.records || []).filter(record => !(record.seq <= last));
  if (!replace && !added.length) return;
  const rows = replace ? view.records || [] : target.records.concat(added);
  target.records = trimChatRecords(rows, 'newer', true);
  target.more = target.records !== rows || Boolean(replace ? view.more : target.more);
}
// ---- Chats kept for a quick return -------------------------------------------------------------------------------------
// The chats the middle showed last, each as it was when it left the screen (`chat`, `records`, `more`; side-by-side tabs'
// too, `disableChatTab`): opened again (`openChat`, `enableChatTab`), one is drawn at once from here, then brought up to
// date by a read of what came after its last record, as `refresh` reads the chat on screen, so the screen is never
// emptied to wait on the engine, or on another machine's link. Slack and Discord keep recent channels this way.
// Bounded by count and by size (records' encoded bytes, `sizeOfRecord`, already counted by `trimChatRecords`): a chat's
// window is read in at most 1 MiB (`chat-index.ts` `WINDOW_BYTES`) and grows to at most 9 MiB while on screen, so 16
// MiB holds a dozen ordinary chats and never more than a couple of the largest; least recently left goes first.
const KEPT_CHATS = 12;
const KEPT_BYTES = 16 * 1024 * 1024;
const keptChats = new Map();
function keepChat(own) {
  const id = own.chatId;
  if (!id || !own.chat || own.chat.id !== id || own.failedChat === id) return;
  keptChats.delete(id);
  keptChats.set(id, { chat: own.chat, records: own.records, more: own.more, bytes: own.records.reduce((sum, record) => sum + sizeOfRecord(record), 0) });
  let count = 0;
  let bytes = 0;
  for (const [key, entry] of [...keptChats].reverse()) {
    count += 1;
    bytes += entry.bytes;
    if (count > KEPT_CHATS || (count > 1 && bytes > KEPT_BYTES)) keptChats.delete(key);
  }
}
// What was kept of a chat, taken out (it becomes the screen's own until it leaves again): none where the chat is listed in
// another project now (moved), whose log may not be the one kept.
function takeKept(id, summary = chatSummary(id)) {
  const entry = keptChats.get(id);
  if (!entry) return null;
  keptChats.delete(id);
  return summary && summary.project !== entry.chat.project ? null : entry;
}

// ---- Level with the engine --------------------------------------------------------------------------------------------
// Whatever the page shows of the engine is read by a keeper (`level`), which ends with the screen equal to what the engine
// holds, however long the engine, its machine or the link was silent and whatever was lost meanwhile. A thing is owed a
// read from when it may have changed until one begun after that lands: `owe` asks for one shortly (a burst of changes is
// read once), `read` for one now. Each thing has one read out at a time, and waits for no other's; one asked for while it
// is out is made once, after it, and every asker waits for that one. A read that fails is made again after 1 s, doubling
// to 30 s, and at once where the engine or its machine is back (`ready`, `connection`); not where the engine refused it
// (4xx), nor while its machine's link is down. Failures have one notice, once the second try fails too, gone as the last
// of them lands; none while the event stream or the link is lost, which the bar says (`renderOffline`). `machine`: the
// connection it is read from; `shown`: whether it is in sight, else it is read as it comes on screen; `failed(error,
// refused)`: true where what shows it says so itself.
const levels = new Set();
const unread = new Set();
let unreadNotice = null;
function readAgain() { unreadNotice?.(); unreadNotice = null; for (const each of [...unread]) each.read().catch(() => {}); }
function keeper(read, { machine = () => null, shown = () => true, failed = () => false } = {}) {
  let running = null;
  let next = null;
  let timer = 0;
  let owed = false;
  let tries = 0;
  let again = false;
  let hidden = false;
  const later = wait => { clearTimeout(timer); timer = setTimeout(() => { timer = 0; own.read().catch(() => {}); }, wait); };
  const answered = () => {
    tries = 0;
    unread.delete(own);
    if (!unread.size) { unreadNotice?.(); unreadNotice = null; }
  };
  const missed = error => {
    const refused = error.status >= 400 && error.status < 500 && error.code !== 'unavailable';
    const told = failed(error, refused);
    if (refused || (machine() && (dropped.has(machine()) || away({ connection: machine() })))) {
      answered();
      if (refused && !told) toast(error.message, { action: 'Retry', run: () => { own.read().catch(() => {}); } });
      return;
    }
    unread.add(own);
    if (tries && !told && state.connected && !unreadNotice) {
      let dismiss = null;
      dismiss = toast(error.message, {
        action: 'Retry',
        run: readAgain,
        gone: () => { if (unreadNotice === dismiss) unreadNotice = null; },
      });
      unreadNotice = dismiss;
    }
    later(Math.min(30_000, 1000 * 2 ** tries));
    tries += 1;
  };
  const own = {
    machine,
    busy: () => Boolean(running),
    read() {
      if (running) return next ||= running.catch(() => {}).then(() => { next = null; return own.read(); });
      clearTimeout(timer);
      timer = 0;
      owed = false;
      hidden = false;
      running = read().then(value => { answered(); return value; }, error => { missed(error); throw error; })
        .finally(() => { running = null; if (again) { again = false; own.owe(); } });
      return running;
    },
    owe(recover = false) {
      if (running) again = true;
      else if (!shown()) hidden = true;
      else if (tries && timer && !recover) return;
      else if (!owed || recover) { owed = true; later(120); }
    },
    // What shows it may have come on screen, having changed out of sight.
    look() { if (hidden && shown()) own.read().catch(() => {}); },
    drop() { clearTimeout(timer); timer = 0; levels.delete(own); answered(); },
  };
  return own;
}
// A keeper of what the engine's events tell of (a chat on screen, a side chat's tab): read again each time the event
// stream opens and its machine connects, as what changed meanwhile was not told.
function level(read, options) {
  const own = keeper(read, options);
  levels.add(own);
  return own;
}
const oweAll = (of = () => true) => { for (const each of levels) if (of(each)) each.owe(true); };
for (const type of ['layout', 'tabs']) on(type, () => { for (const each of levels) each.look(); });

// The chats on screen, each by its keeper: the one in focus (`state`) and those in tabs beside it (`scopes`), wherever the
// focus is as a read lands. A chat reads the records after the last one it has; one more than a page behind, or whose log
// is shorter than that (`ChatState.lastSeq`, a log cut back), the newest again. The active chat always keeps `state.chat`
// live for companion tabs (files, diffs, sub-agents, outputs), panels and status bar; hidden conversation DOM redraws are
// deferred in `conversation.js`.
const chatLevels = new Map();
const refresh = id => chatLevel(id).read().catch(() => {});
// What `openChat` began that the chat's first read ends: the route of a chat no list names, told once its project is known.
let arriving = null;
function shownAt(id) {
  if (state.chatId === id) return { own: state, tell: detail => emit('chat', detail) };
  const scope = activeScope && scopes.find(each => each.enabled && each !== activeScope && each.own.chatId === id);
  return scope ? { own: scope.own, scope, tell: detail => scopeEmit(scope, 'chat', detail) } : null;
}
function chatLevel(id) {
  if (!chatLevels.has(id)) {
    for (const [left, each] of chatLevels) if (!shownAt(left) && !each.busy()) { each.drop(); chatLevels.delete(left); }
    chatLevels.set(id, level(() => readChat(id), {
      machine: () => {
        const at = shownAt(id);
        const projectId = chatSummary(id)?.project
          || at?.own.chat?.project
          || (at?.own === state && arriving?.id === id && !arriving.told ? null : at?.own.project?.id);
        return projectById(projectId)?.connection || null;
      },
      // One drawn from what was kept of it is read at once, as what is asked of it waits for the read (`heldForRead`).
      shown: () => { const at = shownAt(id); return Boolean(at) && (!at.scope || !at.own.chat || at.own.unconfirmed === id || scopeNeedsLive(at.scope)); },
      failed: (error, refused) => chatUnread(id, error, refused),
    }));
  }
  return chatLevels.get(id);
}
const lastSeq = own => own.records.at(-1)?.seq ?? 0;
async function readChat(id) {
  const at = shownAt(id);
  if (!at) return;
  const after = at.own.chat ? lastSeq(at.own) : null;
  const machine = chatLevel(id).machine();
  // Its machine by name: an engine started again knows no other machine's chats before it has read that machine's list.
  const path = `/api/chats/${enc(id)}?window=1${machine ? `&connection=${enc(machine)}` : ''}`;
  let view = await get(after === null ? path : `${path}&after=${after}`);
  const whole = after === null || Boolean(view.more) || view.chat?.lastSeq < after;
  if (whole && after !== null) view = await get(path);
  const { own, tell } = shownAt(id) || {};
  if (!own) return;
  // Left and opened again meanwhile with less in hand than this tail follows.
  if (!whole && !(own.chat && lastSeq(own) >= after)) { await readChat(id); return; }
  // Nothing came while it was away and the chat reads as it did: what is on screen is the chat as it is, not drawn again
  // (`same`: the parts that waited for the read are told it came). `kept`: what was drawn is brought up to date, not a chat
  // newly come; the conversation says nothing of a turn that ended while the chat was away, as it says nothing of one that
  // ended before it was opened.
  const kept = own.unconfirmed === id;
  const same = kept && !whole && !view.records?.length && JSON.stringify(view.chat) === JSON.stringify(own.chat);
  if (!same) takeTail(own, view, whole);
  Object.assign(own, { failedChat: null, failedReason: null, unconfirmed: null });
  if (own === state && arriving?.id === id) {
    const { reveal, told } = arriving;
    arriving = null;
    const project = projectById(view.chat?.project);
    if (!told || (project && project !== state.project)) { state.project = project || state.project; askRemoved(); announceRoute({ reveal }); }
    else if (view.chat?.folderMissing) askRemoved();
  }
  tell(same ? { kept, same } : { replace: whole, kept });
}
// A chat's read failed. One drawn stays as it is; one with nothing drawn, or that the engine will not give, says why in its
// place, with Retry (`conversation.js`, `view.failed`), as a machine that is away does. True where it says so there.
function chatUnread(id, error, refused) {
  const { own, tell } = shownAt(id) || {};
  if (!own) return true;
  if (own.chat && !(refused && own.unconfirmed === id)) return Boolean(away(own.project));
  // The middle's own says it in its place; a chat beside it, and one whose route is not told yet, in a notice.
  const middle = !scopes.length || ownOf(scopes[0]) === own;
  const says = middle && (arriving?.id !== id || arriving.told);
  const changed = Boolean(own.chat) || (says && own.failedReason !== error.message);
  Object.assign(own, { chat: null, records: [], more: false, unconfirmed: null, failedChat: middle ? id : null, failedReason: says ? error.message : null });
  if (changed) tell({ replace: !middle });
  return says;
}
// Update one chat's summary in place (removing archived chats) and pass both old and new summaries to listeners so they
// can detect turn completions.
function applySummary(summary) {
  if (!summary?.id) return;
  // The list held is no longer the one last read as it came: the next read takes the engine's whole (`readProjects`).
  listVersion = null;
  const project = projectById(summary.project);
  let previous = null;
  if (project) {
    // A side chat is kept in its project's `sides`, never its `chats` (`sidesApart`); one of a History session has no chat
    // to stand under and is kept in neither. An archived one leaves either. When a side chat is promoted (`!sideParent`),
    // splice any stale entry out of `project.sides` so parent rows never keep ghost spinners before `readProjects()`.
    const list = summary.sideParent ? (project.sides ||= []) : (project.chats ||= []);
    const at = list.findIndex(chat => chat.id === summary.id);
    previous = at >= 0 ? list[at] : null;
    if (!summary.sideParent && Array.isArray(project.sides)) {
      const sideAt = project.sides.findIndex(chat => chat.id === summary.id);
      if (sideAt >= 0) {
        const removed = project.sides.splice(sideAt, 1)[0];
        if (!previous) previous = removed;
      }
    }
    // An answer from a host whose Poly is older than `state` comes as it was sent; its next event says it (`remote.ts`).
    if (!summary.state && previous) summary.state = previous.state;
    const gone = summary.archived || String(summary.sideParent || '').startsWith('session:');
    if (gone) { if (at >= 0) list.splice(at, 1); }
    else if (at >= 0) list[at] = summary;
    else list.push(summary);
    if (!summary.sideParent) {
      if (gone) chatsById.delete(summary.id);
      else chatsById.set(summary.id, summary);
    }
  }
  emit('summary', summary, previous);
}
// The whole list is read at startup, when the event stream opens again (`connect`, `ready`), on each `index` event, as the
// window takes focus and where a change of the page's own asks for it (no timer). The events keep the chats current, but
// what only a read tells does not come as one: a folder moved or deleted, a folder that became a repository, a chat's
// branch, a connected machine's own list (`src/services/project-service.ts` `toProject`, `server/routes.ts`
// `projectList`). A read names the version of the list last read (`listVersion`) while the page holds that list as it
// came, and the engine answers 204 with nothing while its list is still that one (`listReply`): the list is sent, parsed
// and drawn only when it changed. A burst of `index` events reads the list twice at most (`keeper`).
let listVersion = null;
// Connections already known to be `connected` when the latest completed `readProjects()` started.
const remoteProjectsLoaded = new Set();
// Count of `index` events received vs the count when the latest list refresh began.
let indexSeq = 0;
let listSeq = -1;
const projectList = keeper(async () => {
  listSeq = indexSeq;
  const connectedAtStart = state.connections.filter(status => status.state === 'connected').map(status => status.id);
  const response = await call(listVersion ? `/api/projects?unless=${enc(listVersion)}` : '/api/projects');
  const projects = response.status === 204 ? null : await parsed(response);
  remoteProjectsLoaded.clear();
  for (const id of connectedAtStart) remoteProjectsLoaded.add(id);
  // Unchanged, the list's readers are still told it was read: some read beside it what no event tells (Worktrees'
  // trees, `sidebar.js`; scheduled tasks, `notify.js`).
  if (!projects) { emit('index'); return; }
  listVersion = response.headers.get('X-Poly-List');
  await takeProjects(projects);
});
const readProjects = () => projectList.read();
// A project's side chats come with its chats (`chats` `{ sides: true }`) and are kept apart from them, in `sides`: every
// reader of a project's chats takes them as the list's rows, which a side chat is not; the sidebar draws one under its
// chat where its option asks (`sidebar.js`, working side chats).
function sidesApart(project) {
  const chats = Array.isArray(project?.chats) ? project.chats : [];
  return { ...project, chats: chats.filter(chat => !chat.sideParent), sides: chats.filter(chat => chat.sideParent) };
}
async function takeProjects(projects) {
  state.projects = Array.isArray(projects) ? projects.map(sidesApart) : [];
  indexProjects();
  const shown = state.project && projectById(state.project.id);
  if (shown) state.project = shown;
  emit('index');
  // The project of the middle's own chat was removed: the screen moves to the first one, or to the empty window. A chat
  // beside it whose project went has left the screen already (`index`, below).
  const home = scopes.length ? ownOf(scopes[0]) : state;
  if (home.project && !projectById(home.project.id)) {
    if (activeScope && activeScope !== scopes[0]) focusScope(scopes[0]);
    const next = ordered(state.projects)[0];
    emit('chat-gone');
    if (next) await openProject(next.id, { reveal: false });
    else {
      ++route;
      Object.assign(state, { project: null, chatId: null, chat: null, records: [], more: false });
      announceRoute({ reveal: false });
      emit('chat', { replace: true });
    }
  }
}
// `told`: another page may have changed them (the `settings` event), this one's own changes among them.
async function readSettings(told = false) {
  const settings = await get('/api/settings');
  if (told && same(settings, state.settings)) return;
  state.settings = settings;
  if (!app.native && !state.remoteSession) await readRemoteSession().catch(() => {});
  followPage();
  emit('settings', state.settings);
  if (told) await readAgents();
}
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
// The choices of `SHARED`, whose change the engine has not answered yet.
const sharing = new Map();
function share(key, value) {
  if (!sharing.has(key) && same(state.settings?.page?.[key], value)) return;
  const asked = {};
  sharing.set(key, asked);
  post('/api/settings', { page: { [key]: value ?? null } }).then(saved => { state.settings = saved; }, fail).finally(() => {
    if (sharing.get(key) !== asked) return;
    sharing.delete(key);
    followPage();
  });
}
// The engine's choices taken by this page. Those made before the engine kept them are given to it once, by the Mac app's
// page (`moved`), whose own win; until then a browser's page on the Mac gives the ones nobody has given. `page-choices`
// tells what shows them that some are other than they were.
function followPage() {
  if (!state.settings) return;
  const own = app.native || state.remoteSession?.remote === false;
  const early = own && !state.settings.page?.moved;
  const made = {};
  let changed = false;
  for (const key of SHARED) {
    const kept = store.get(key, null);
    const next = state.settings.page?.[key] ?? null;
    if (sharing.has(key) || same(kept, next)) continue;
    if (early && kept !== null && (app.native || next === null)) { made[key] = kept; continue; }
    if (next === null && !own && !state.remoteSession) continue;
    store.keep(key, next ?? undefined);
    emit('prefs', { key });
    changed = true;
  }
  if (changed) emit('page-choices');
  if (early && (app.native || Object.keys(made).length)) post('/api/settings', { page: { ...made, ...(app.native ? { moved: true } : {}) } }).then(saved => { state.settings = saved; }, fail);
}
const settingsByHost = new Map(), settingsReadsByHost = new Map();
// A remote owns its CLI configuration and credentials. Poly's harness preferences always come from this
// window's primary engine, including while a previous read of a remote's settings is still in flight.
export const HARNESS_KEYS = new Set(['order', 'start', 'hidden', 'hiddenModels', 'agentDefaults', 'agents', 'atLimit', 'bypassNeverAsks', 'continueEnabled', 'chatMessageLimit']);
export function withHarnessSettings(host) {
  if (!host || !state.settings || host === state.settings) return host;
  const merged = { ...host };
  for (const key of HARNESS_KEYS) merged[key] = state.settings[key];
  return merged;
}
export const settingsForHost = connection => connection ? withHarnessSettings(settingsByHost.get(connection)) ?? null : state.settings;
export function rememberHostSettings(connection, value) {
  if (connection) { settingsByHost.set(connection, value); settingsReadsByHost.delete(connection); }
  else state.settings = value;
  emit('settings', value);
}
export function readSettingsForHost(connection, refresh = false) {
  if (!connection) return Promise.resolve(state.settings);
  if (!refresh && settingsByHost.has(connection)) return Promise.resolve(settingsByHost.get(connection));
  if (settingsReadsByHost.has(connection)) return settingsReadsByHost.get(connection);
  const read = get(`/api/settings?connection=${enc(connection)}`).then(value => {
    if (settingsReadsByHost.get(connection) === read) rememberHostSettings(connection, value);
    return settingsByHost.get(connection);
  }).finally(() => { if (settingsReadsByHost.get(connection) === read) settingsReadsByHost.delete(connection); });
  settingsReadsByHost.set(connection, read);
  return read;
}
on('connection', ({ status } = {}) => {
  if (!status) return;
  if (status.state === 'connected') { void readSettingsForHost(status.id).catch(fail); return; }
  settingsByHost.delete(status.id); settingsReadsByHost.delete(status.id);
});
async function readAgents() {
  const agents = await get('/api/agents');
  state.agents = Array.isArray(agents) ? agents : [];
  emit('agents', state.agents);
}
// A command the app sends as the page finishes loading (a notification's click, a folder given to the Dock icon) waits
// for this: the lists read and the first chat on screen, so the command's chat is not replaced by the first route.
let markReady;
const ready = new Promise(resolve => { markReady = resolve; });
// The iOS app's bridge (there from document start) opens a notification's chat by it.
if (window.polyIOS) window.polyIOS.onOpenChat = (chatId, requestId = null) => {
  if (typeof chatId !== 'string' || !chatId) return Promise.resolve();
  const req = typeof requestId === 'string' && requestId ? requestId : null;
  return ready.then(() => openDeepLinkChat(chatId, { reveal: true, focus: !req, requestId: req })).catch(fail);
};
let firstRead = true;
const lists = keeper(async () => {
  // Menus and dialogs come from the engine, and Force restart is needed where one no longer answers: loaded first.
  if (firstRead) hand().catch(() => {});
  // The other machines and engine unread state are read beside the lists without holding the window back.
  // Remote-session identity is awaited before `firstRoute()` so cold-loaded approval cards immediately know remote state.
  readConnections().catch(() => {});
  readUnread();
  await Promise.all([
    readProjects(),
    readSettings(),
    readAgents(),
    readRemoteSession().catch(error => { fail(error); return null; }),
  ]);
  if (firstRead) { firstRead = false; firstRoute().catch(fail).then(markReady); }
  else if (state.chatId) emit('terminals', { type: 'terminals', chat: state.chatId });
  sendPresence();
});
// Everything the page shows, as the event stream opens: what changed while it was shut was not told.
function readAll() {
  lists.read().catch(() => {});
  oweAll();
}

// ---- Remote machines --------------------------------------------------------------------------------------------------
// `state.connections` tracks `GET /api/connections` kept live by `connection` events; `state.remoteAgents` caches each
// machine's agents when it reaches Connected (`GET /api/agents?connection=`). Reconnecting refreshes its projects and
// active chat.
const connectionList = keeper(async () => {
  const since = toldCount;
  const list = await get('/api/connections');
  const gone = new Set(state.connections.map(status => status.id));
  for (const status of Array.isArray(list) ? list : []) { gone.delete(status.id); if (!toldSince(status.id, since)) takeConnection(status); }
  for (const id of gone) if (toldSince(id, since)) gone.delete(id);
  if (gone.size) {
    state.connections = state.connections.filter(status => !gone.has(status.id));
    for (const id of gone) { delete state.remoteAgents[id]; clearTimeout(dropped.get(id)?.timer); dropped.delete(id); }
    renderOffline();
  }
});
const readConnections = () => connectionList.read();
// A dropped link is mostly back within seconds, so nothing on screen changes for it: the machine stays as it was here
// and what is asked of it waits for the link (`src/remote.ts` `linked`), the bar alone saying "Reconnecting…" after 5 s
// (`.offline`). Away a minute, it is shown as not connected; any other state shows at once. VS Code keeps a remote window
// the same way, its prompt after 40 s (`contrib/remote/browser/remote.ts`, `DISCONNECT_PROMPT_TIME`).
const AWAY_AFTER = 60_000;
const dropped = new Map();
// Each machine's agents, by its id, read as it connects.
const agentLevels = new Map();
function takeConnection(status, gone = false) {
  if (!status?.id) return;
  const before = state.connections.find(item => item.id === status.id) || null;
  const drop = dropped.get(status.id);
  if (status.state === 'reconnecting' && before?.state === 'connected' && !gone) {
    if (drop) drop.status = status;
    else dropped.set(status.id, { status, timer: setTimeout(() => takeConnection(dropped.get(status.id).status, true), AWAY_AFTER) });
    renderOffline();
    return;
  }
  clearTimeout(drop?.timer);
  dropped.delete(status.id);
  state.connections = before ? state.connections.map(item => (item.id === status.id ? status : item)) : [...state.connections, status];
  if (status.state !== 'connected') remoteProjectsLoaded.delete(status.id);
  emit('connection', { type: 'connection', status });
  renderOffline();
  if (status.state !== 'connected') return;
  if (drop || !(before?.state === 'connected' && state.remoteAgents[status.id])) {
    const { id } = status;
    if (!agentLevels.has(id)) agentLevels.set(id, keeper(async () => {
      const agents = await get(`/api/agents?connection=${enc(id)}`);
      state.remoteAgents = { ...state.remoteAgents, [id]: Array.isArray(agents) ? agents : [] };
      emit('agents', state.agents);
    }, { machine: () => id }));
    agentLevels.get(id).read().catch(() => {});
  }
  const needsProjects = drop || !remoteProjectsLoaded.has(status.id) || (before !== null && before.state !== 'connected');
  if (!needsProjects) return;
  readProjects().catch(() => {});
  oweAll(each => each.machine() === status.id);
}
// Reconnection bar: "Reconnecting to Poly…" when the engine stream drops, or "Reconnecting to {name}…" when the open
// chat's remote machine is reconnecting.
function renderOffline() {
  const machine = state.project?.connection ? state.connections.find(status => status.id === state.project.connection) : null;
  const away = Boolean(machine) && (dropped.has(machine.id) || (machine.state !== 'connected' && machine.state !== 'off'));
  const words = state.connected ? (away ? `Reconnecting to ${machine.name}…` : '') : 'Reconnecting to Poly…';
  // The phone has one over Home's list too, each with Retry: a phone that slept or changed networks is asked to try now.
  for (const bar of document.querySelectorAll('.offline')) {
    bar.replaceChildren(...(shell.phone && !state.connected
      ? [el('span', { class: 'spinner', 'aria-hidden': 'true' }), el('span', null, words), el('button', { type: 'button', class: 'btn', onclick: reconnect }, 'Retry')] : [words]));
    bar.hidden = state.connected && !away;
  }
}
on('route', renderOffline);
on('index', renderOffline);
function findSideChat(id) {
  for (const project of state.projects) {
    const side = (project.sides || []).find(item => item.id === id);
    if (side) return side;
  }
  return null;
}
let focusCardTicket = 0;
function focusRequestCard(requestId) {
  if (typeof requestId !== 'string' || !requestId) return;
  const ticket = ++focusCardTicket;
  const selector = `[data-request-id="${CSS.escape(requestId)}"]`;
  const tryFocus = () => {
    if (ticket !== focusCardTicket) return true;
    const matches = [...document.querySelectorAll(`#panes ${selector}`), ...document.querySelectorAll(selector)];
    const target = matches.find(node => !node.closest('[hidden]')) || matches[0] || null;
    if (!target) return false;
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (typeof target.focus === 'function') target.focus({ preventScroll: true });
    return true;
  };
  if (tryFocus()) return;
  const host = document.getElementById('panes') || document.getElementById('conversation') || document.body;
  const observer = new MutationObserver(() => {
    if (tryFocus()) {
      observer.disconnect();
      clearTimeout(timer);
    }
  });
  observer.observe(host, { childList: true, subtree: true });
  const timer = setTimeout(() => {
    observer.disconnect();
    tryFocus();
  }, 3500);
}
async function openDeepLinkChat(chatId, { reveal = true, focus = false, requestId = null } = {}) {
  if (!chatId) return undefined;
  emit('deep-link', { chatId, requestId });
  let summary = chatSummary(chatId);
  let side = summary ? null : findSideChat(chatId);
  if (!summary && !side) {
    try { await readProjects(); } catch { /* fall through and try opening directly */ }
    summary = chatSummary(chatId);
    side = summary ? null : findSideChat(chatId);
  }
  const hasRealParent = item => Boolean(item?.sideParent && !String(item.sideParent).startsWith('session:'));
  const openSideUnderParent = async (parentId, sideInfo) => {
    if (ownChatTab() === 'chat') reopenChat();
    bringFront(ownChatTab());
    // Ensure split view is active (never maximized/full-view or chat-only) so the main chat and side chat show together.
    const layout = currentLayout();
    if (!shell.phone && (layout.view !== 'split' || layout.fullDefault)) {
      layout.view = 'split';
      layout.fullDefault = false;
      changed();
    }
    const { reopenSideChat } = await import('./final-conversation/side.js');
    await reopenSideChat(poly, {
      parentId,
      sideId: sideInfo.id,
      agent: sideInfo.agent || null,
      title: sideInfo.title || null,
      focus: !requestId && focus,
      where: 'thread',
    });
  };
  // A notification or thread link names a conversation, even when its saved workspace left a file or terminal in front.
  const owner = hasRealParent(side) ? side.sideParent : chatId;
  await openChat(owner, { reveal, focus: hasRealParent(side) || requestId ? false : focus });
  if (state.chatId !== owner || (!summary && !side && !state.chat)) return;
  shell.closeOverlays();
  if (!hasRealParent(side) && !state.chat?.archived && hasRealParent(state.chat)) {
    const parent = state.chat.sideParent;
    const loaded = state.chat;
    await openChat(parent, { reveal, focus: false });
    if (state.chatId === parent) await openSideUnderParent(parent, loaded);
    if (requestId) focusRequestCard(requestId);
    return;
  }
  if (hasRealParent(side)) {
    await openSideUnderParent(side.sideParent, side);
  } else {
    bringFront(ownChatTab());
  }
  if (requestId) focusRequestCard(requestId);
}
const openThread = (chatId, options = {}) => openDeepLinkChat(chatId, { reveal: true, focus: true, ...options });
// At startup restore the last open chat or project, otherwise the first project; its box takes the keys, as a launched
// Codex, Claude or T3 Code window's does, so the first letters typed are not lost (unless the person is already in a field).
async function firstRoute() {
  const last = store.get('route', null) || {};
  const focus = !shell.phone && (!document.activeElement || document.activeElement === document.body);
  const params = new URLSearchParams(location.search);
  const requestedChat = params.get('chat');
  const focusApproval = params.get('focusApproval');
  if (requestedChat || focusApproval) {
    params.delete('chat');
    params.delete('focusApproval');
    const nextSearch = params.toString();
    try {
      history.replaceState(history.state, document.title, `${location.pathname}${nextSearch ? `?${nextSearch}` : ''}${location.hash}`);
    } catch { /* ignore history restrictions */ }
  }
  // A chat's read is not waited for: its machine may be silent.
  if (requestedChat) { openDeepLinkChat(requestedChat, { reveal: true, focus: !focusApproval && focus, requestId: focusApproval || null }).catch(fail); return undefined; }
  if (last.chatId && chatSummary(last.chatId)) { openChat(last.chatId, { reveal: false, focus }); return undefined; }
  if (last.projectId && projectById(last.projectId)) { openProject(last.projectId, { reveal: false, focus }); return undefined; }
  const first = ordered(state.projects)[0];
  if (first) { openProject(first.id, { reveal: false, focus }); return undefined; }
  announceRoute({ reveal: false });
  emit('chat', { replace: true });
  return undefined;
}
// While the event stream is lost a banner across the chat's top reports it and clears once the stream returns.
function setConnected(value) {
  const changed = state.connected !== value;
  state.connected = value;
  renderOffline();
  if (changed && value && shell.phone) dismissToasts(NO_ANSWER);
  if (changed) emit('chat', {});
}
const parse = event => { try { return JSON.parse(event.data); } catch { return null; } };
// Per-tab client presence and engine-backed unread sync (`GET /api/unread`, `POST /api/presence`).
// Non-secure HTTP contexts have Web Crypto's random bytes but no secure-context-only randomUUID.
export function randomId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
const clientId = randomId();
function sideChatIdOf(record) {
  if (!record || record.kind !== 'agent' || record.agentKind !== 'side') return null;
  const prefix = record.chat ? `side:${record.chat}:` : 'side:';
  if (record.id.startsWith(prefix)) return record.id.slice(prefix.length) || null;
  const parts = record.id.split(':');
  return parts.length >= 3 ? parts.slice(2).join(':') : null;
}
function visibleChatIds() {
  if (shell.chatsCovered()) return [];
  const ids = chatsOnScreen();
  for (const record of tabRecords.values()) {
    const sideId = sideChatIdOf(record);
    if (sideId && tabOnScreen(record.id)) ids.add(sideId);
  }
  return [...ids];
}
// A chat can own the focused terminal or file without its conversation being visible.
// Coalesce tab + layout notifications in the same task, without delaying the next visibility change.
let presenceQueued = false;
let lastPresence = '';
const isWindowLooking = () => document.visibilityState === 'visible' && document.hasFocus();
function sendPresence(force = true) {
  if (!state.connected) return;
  const presence = { clientId, chatIds: visibleChatIds(), visible: isWindowLooking() };
  const key = JSON.stringify(presence);
  if (!force && lastPresence === key) return;
  lastPresence = key;
  // On a reload WebKit can deliver the last visibility change after pagehide. Let that small POST finish.
  post('/api/presence', presence, { keepalive: !app.native && document.hidden }).catch(() => { lastPresence = ''; });
}
function schedulePresence() {
  if (presenceQueued) return;
  presenceQueued = true;
  queueMicrotask(() => { presenceQueued = false; sendPresence(false); });
}
let unreadRequest = 0;
function readUnread() {
  const request = ++unreadRequest;
  get('/api/unread').then(answer => {
    if (request === unreadRequest && Array.isArray(answer?.ids)) emit('unread', { type: 'unread', ids: answer.ids });
  }, fail);
}
let checkingSession = null;
export function readRemoteSession() {
  return checkingSession ??= get('/api/remote-access/session').then(answer => {
    if (typeof answer?.remote !== 'boolean') throw new Error('Unable to identify this device.');
    state.remoteSession = answer;
    emit('remote-session', answer);
    return answer;
  }).finally(() => { checkingSession = null; });
}
// Screen Wake Lock in mobile browsers while the active chat is running a turn.
let wakeLockSentinel = null;
let wakeLockPending = false;
function activeChatIsRunning() {
  if (state.chat?.status === 'running' || state.chat?.turn) return true;
  return Boolean(state.chatId && chatSummary(state.chatId)?.status === 'running');
}
function syncWakeLock() {
  if (app.native || !navigator.wakeLock?.request) return;
  const want = !document.hidden && activeChatIsRunning();
  if (want && !wakeLockSentinel && !wakeLockPending) {
    wakeLockPending = true;
    navigator.wakeLock.request('screen').then(sentinel => {
      wakeLockPending = false;
      if (document.hidden || !activeChatIsRunning()) {
        sentinel.release().catch(() => {});
        return;
      }
      wakeLockSentinel = sentinel;
      sentinel.addEventListener('release', () => {
        if (wakeLockSentinel === sentinel) wakeLockSentinel = null;
      });
    }, () => { wakeLockPending = false; });
  } else if (!want && wakeLockSentinel) {
    const sentinel = wakeLockSentinel;
    wakeLockSentinel = null;
    sentinel.release().catch(() => {});
  }
}
// One event stream from the engine: `ready` each time it opens (the server and the app's bridge both send it), then each
// `EngineEvent` by its type. EventSource opens it again by itself after it drops (sleep, an engine restarted), and each
// `ready` reads the lists again (`readAll`), so what changed while it was down is not missed. A `ping` watchdog and
// foreground/online checks catch silently wedged mobile sockets.
let eventSource = null;
let lastEventAt = Date.now();
let lastAuthProbeAt = 0;
let explained = false;
function probeRemoteAuth() {
  if (app.native || token || redirectingToPair || location.pathname === '/pair') return;
  const now = Date.now();
  if (now - lastAuthProbeAt < 5_000) return;
  lastAuthProbeAt = now;
  call('/api/remote-access/session').catch(() => {});
}
function reconnect() {
  if (redirectingToPair) return;
  if (eventSource) {
    try { eventSource.close(); } catch { /* ignore close errors */ }
    eventSource = null;
  }
  setConnected(false);
  lastEventAt = Date.now();
  connect();
}
function connect() {
  const events = new EventSource(url('/api/events'));
  eventSource = events;
  lastEventAt = Date.now();
  let opened = false;
  const live = () => eventSource === events;
  const touch = () => { lastEventAt = Date.now(); };
  events.addEventListener('ready', () => { if (!live()) return; touch(); opened = true; explained = false; setConnected(true); readAll(); });
  events.addEventListener('ping', () => { if (!live()) return; touch(); });
  events.addEventListener('error', () => {
    if (!live()) return;
    setConnected(false);
    // On paired remote browsers (cookie auth, no `?token=`), an SSE error/close may mean the device was revoked;
    // probe `/api/remote-access/session` (throttled) so a 401 redirects to `/pair` immediately instead of looping.
    if (!app.native && !token && (opened || events.readyState === EventSource.CLOSED)) {
      probeRemoteAuth();
    }
    // A stream refused before it ever opened says nothing of why; reading the lists once shows the engine's own words.
    if (!opened && !explained) { explained = true; readAll(); }
  });
  events.addEventListener('chat', event => { if (!live()) return; touch(); const data = parse(event); chatLevels.get(data?.chat)?.owe(); emit('chat-changed', data); });
  events.addEventListener('index', () => { if (!live()) return; touch(); indexSeq += 1; readProjects().catch(() => {}); });
  events.addEventListener('summary', event => { if (!live()) return; touch(); applySummary(parse(event)?.summary); });
  events.addEventListener('settings', () => { if (!live()) return; touch(); readSettings(true).catch(() => {}); });
  for (const type of ['terminal', 'terminals', 'terminal-reset', 'terminal-resized', 'cua', 'agent-lists', 'unread', 'alert', 'remote-access', 'speech']) {
    events.addEventListener(type, event => {
      if (!live()) return;
      touch();
      const data = parse(event);
      if (data && type === 'unread') unreadRequest += 1; // A newer event supersedes an in-flight snapshot.
      if (data || type === 'remote-access' || type === 'speech') emit(type, data || { type });
    });
  }
  events.addEventListener('usage', event => {
    if (!live()) return;
    touch();
    const data = parse(event);
    if (data?.agent && data.reading) keepUsage(data.agent, data.reading, typeof data.connection === 'string' ? data.connection : null, false);
  });
  // Keep each connection's live state in `state.connections` and emit the page's `connection` event.
  events.addEventListener('connection', event => {
    if (!live()) return;
    touch();
    const status = parse(event)?.status;
    if (status?.id) toldAt.set(status.id, ++toldCount);
    takeConnection(status);
  });
}
function checkStreamHealth() {
  if (document.hidden || redirectingToPair) return;
  const stale = !state.connected || (!app.native && Date.now() - lastEventAt > 35_000) || !eventSource || eventSource.readyState === EventSource.CLOSED;
  if (stale) {
    reconnect();
    return;
  }
  if (!firstRead) {
    chatLevels.get(state.chatId)?.owe();
    readUnread();
  }
}
function start() {
  connect();
  window.addEventListener('focus', () => {
    sendPresence();
    if (!firstRead) readProjects().catch(() => {});
  });
  window.addEventListener('blur', () => sendPresence(false));
  on('route', syncWakeLock);
  on('layout', schedulePresence); // changed() emits layout after a route or tab change.
  on('sidebar-view', schedulePresence);
  on('settings-view', schedulePresence);
  on('chat', syncWakeLock);
  on('summary', syncWakeLock);

  document.addEventListener('visibilitychange', () => {
    sendPresence();
    syncWakeLock();
    if (!document.hidden) checkStreamHealth();
  });
  window.addEventListener('online', () => {
    checkStreamHealth();
    sendPresence();
  });

  setInterval(() => { if (isWindowLooking()) sendPresence(); }, 45_000);

  if (!app.native) {
    setInterval(() => {
      if (document.hidden || redirectingToPair) return;
      if (!eventSource || eventSource.readyState === EventSource.CLOSED || Date.now() - lastEventAt > 40_000) reconnect();
    }, 15_000);

    // Register service worker for Web Push notifications and deep-link clicks.
    if (window.isSecureContext && 'serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
      navigator.serviceWorker.addEventListener('message', event => {
        const msg = event.data;
        if (msg?.type === 'poly:open-chat' && typeof msg.chatId === 'string' && msg.chatId) {
          const req = typeof msg.requestId === 'string' && msg.requestId ? msg.requestId : null;
          ready.then(() => openDeepLinkChat(msg.chatId, { reveal: true, focus: !req, requestId: req })).catch(fail);
        }
      });
    }

    // Ask for persistent storage when installed as a standalone PWA.
    if (window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true) {
      navigator.storage?.persist?.().catch(() => {});
    }

    // Track mobile virtual keyboard height via `visualViewport` for composer inset.
    if (window.visualViewport) {
      const syncKeyboard = () => {
        const narrow = shell.phone || window.matchMedia('(max-width: 768px)').matches;
        if (!narrow) {
          document.documentElement.style.setProperty('--vv-keyboard', '0px');
          return;
        }
        const vv = window.visualViewport;
        const inset = (shell.phone ? document.documentElement.clientHeight - vv.height * vv.scale : window.innerHeight - vv.height) - vv.offsetTop;
        document.documentElement.style.setProperty('--vv-keyboard', `${Math.max(0, Math.round(inset))}px`);
        // Safari pushes the whole page up over the keyboard, header and all: a phone's pages then begin where the view does.
        if (shell.phone) document.documentElement.style.setProperty('--vv-top', `${Math.round(vv.offsetTop)}px`);
      };
      window.visualViewport.addEventListener('resize', syncKeyboard);
      window.visualViewport.addEventListener('scroll', syncKeyboard);
      window.addEventListener('resize', syncKeyboard);
      syncKeyboard();
    }
  }
}
// ---- Panes and tabs ---------------------------------------------------------------------------------------------------
// The middle of the window is a binary tree of panes, each holding a row of tabs (including the chat's own "Chat" tab):
// leaves are panes and splits hold two children (`dir` 'row' side by side or 'column' stacked), allowing arbitrary
// nesting. A new pane starts at 380 px wide or 260 px tall (or its class's remembered size); thereafter splits preserve
// their proportional ratios when the sidebar/right panel toggles, a divider drags, or the window resizes. Each pane is
// positioned by explicit box coordinates so DOM nodes never remount on tree changes, preserving conversation scroll and
// terminal state. Each chat persists its own pane tree by tab id, retaining slots for tabs temporarily unmounted during
// navigation so they return in place. Any second chat opened beside the main one is a tab (`chat:{id}`) backed by its
// own `poly` scope (`createScope`, below) with each tab tagged by its `owner` chat.
// Every tab displays its kind via icon and label: chat, agent session (side chat, sub-agent, CLI session with its
// agent's logo), terminal, file, diff, command output, or browser page.
const TAB_KINDS = new Set(['chat', 'terminal', 'file', 'diff', 'output', 'agent', 'browser', 'cua']);
const TAB_MARKS = { chat: 'chat', terminal: 'terminal', file: 'file', diff: 'review', output: 'code', agent: 'agent', browser: 'globe', cua: 'monitor' };
const KIND_WORDS = { chat: 'Chat', terminal: 'Terminal', file: 'File', diff: 'Changes', output: 'Output', agent: 'Agent session', browser: 'Browser', cua: 'Live CUA' };
// Placement classes, each remembered where the user last placed one of its kind: terminals, side chats, and other tabs.
const classOf = (kind, id = '') => (kind === 'terminal' ? 'terminals' : kind === 'chat' ? null : String(id).startsWith('side:') ? 'sides' : 'items');
const START_SIZE = { row: 380, column: 260 };
// Minimum pane dimensions: never restore a size below these bounds (preventing 0-px slivers). Chat panes keep at least
// 320×160 px; other panes keep at least 200×120 px so panes never overlap.
const LEAST_SIZE = { row: 200, column: 120 };
const CHAT_LEAST = { row: 320, column: 160 };
// A crowded split's fold waiting for the size to settle (`foldCrowded`).
let foldTimer = 0;
const SIDES = new Set(['chat', 'right', 'down', 'left', 'up']);
const axisOf = side => (side === 'right' || side === 'left' ? 'row' : 'column');
let paneSerial = 0;
const newPaneId = () => `pane-${Date.now().toString(36)}-${(paneSerial += 1).toString(36)}`;
const makeLeaf = (tabs = [], front = null) => ({ id: newPaneId(), tabs, front, hidden: false });
const defaultLayout = () => ({ root: makeLeaf([{ id: 'chat', kind: 'chat' }], 'chat'), recent: [], view: 'split', fullDefault: Boolean(store.get('default-full-view', false)) });
// The chat whose `poly` the pane functions work for now (`inPaneScope`), else the one that has the focus: the chat a tab
// opened now is of. With one chat on screen, as before, the chat on screen.
let paneScope = null;
let activeScope = null;
const paneState = () => (paneScope && paneScope !== activeScope ? paneScope.own : state);
const chatKeyOf = own => own.chatId || `new:${own.project?.id || ''}`;
const chatKeyNow = () => chatKeyOf(paneState());
// The tree on screen: the middle's own chat's.
const screenKey = () => chatKeyOf(scopes.length ? ownOf(scopes[0]) : state);
// The id of the tab of the chat the pane functions work for: 'chat' for the middle's own.
const ownChatTab = () => (paneScope || activeScope)?.record.id || 'chat';

// The tree's own helpers. A leaf: `{ id, tabs: [{ id, kind }], front, hidden }`; a split: `{ dir, a, b, fixed, share }`,
// `share` the part of the split's room its `fixed` child takes (the newer pane's side), the other the rest; until the
// split is first laid out, `size` in px instead, which that layout turns into its share (`placeNode`).
// A split's size as kept: its share, else its px size not yet laid out.
const sizing = node => (typeof node.share === 'number' ? { share: node.share } : { size: node.size });
function leavesOf(node, out = []) {
  if (node.tabs) out.push(node);
  else { leavesOf(node.a, out); leavesOf(node.b, out); }
  return out;
}
const holds = (leaf, id) => leaf.tabs.some(entry => entry.id === id);
const paneById = (layout, id) => leavesOf(layout.root).find(leaf => leaf.id === id) || null;
const paneHolding = (layout, id) => leavesOf(layout.root).find(leaf => holds(leaf, id)) || null;
const chatPaneOf = layout => paneHolding(layout, ownChatTab()) || paneHolding(layout, 'chat');
// A pane holding a chat's tab, which is never hidden and keeps a chat's minimum size.
// The primary chat tab is non-closable by default (no ×, middle-click, or ⌘W); when explicitly hidden via its context
// menu (`closeOwnChat`), its entry stays in place marked `closed` so clicking its sidebar row, ⇧⌘T, `+` → Chat, or the
// empty state's Chat action restores it there (`reopenChat`). A closed entry is not an open tab of its pane.
const isLive = entry => tabRecords.has(entry.id) && !entry.closed;
const chatIn = leaf => leaf.tabs.some(entry => entry.kind === 'chat' && !entry.closed);
const liveIn = leaf => leaf.tabs.filter(isLive);
// A pane holding an agent session (main chat or side chat) keeps `CHAT_LEAST` so its title and composer model picker
// stay legible even in narrow windows.
const sessionIn = leaf => chatIn(leaf) || leaf.tabs.some(entry => entry.kind === 'agent' && isLive(entry));
const hasVisibleContent = leaf => !leaf.hidden && liveIn(leaf).length > 0;
const activeNode = node => (node.tabs ? hasVisibleContent(node) : activeNode(node.a) || activeNode(node.b));
function activeChild(node) {
  let cur = node;
  while (cur && !cur.tabs) {
    const a = activeNode(cur.a);
    const b = activeNode(cur.b);
    if (a && !b) cur = cur.a;
    else if (!a && b) cur = cur.b;
    else break;
  }
  return cur;
}
function sameAxisChainRoot(root, node, dir) {
  let top = node;
  for (let parent = parentOf(root, node); parent; parent = parentOf(root, parent)) {
    if (parent.dir === dir) { top = parent; continue; }
    if (activeNode(parent.a) && activeNode(parent.b)) break;
  }
  return top;
}
function axisUnits(node, dir) {
  const cur = activeChild(node);
  if (!cur || !activeNode(cur)) return 0;
  if (cur.tabs || cur.dir !== dir) return 1;
  return axisUnits(cur.a, dir) + axisUnits(cur.b, dir);
}
function distributeAxis(node, dir) {
  const cur = activeChild(node);
  if (!cur || cur.tabs || cur.dir !== dir) return;
  const a = axisUnits(cur.a, dir);
  const b = axisUnits(cur.b, dir);
  if (a > 0 && b > 0) {
    cur.share = (cur.fixed === 'a' ? a : b) / (a + b);
    delete cur.size;
  }
  distributeAxis(cur.a, dir);
  distributeAxis(cur.b, dir);
}
function chainSpan(node, dir) {
  const boxes = leavesOf(node).map(item => paneBoxes.get(item)).filter(Boolean);
  if (!boxes.length) return null;
  const row = dir === 'row';
  const start = Math.min(...boxes.map(item => (row ? item.x : item.y)));
  const end = Math.max(...boxes.map(item => (row ? item.x + item.w : item.y + item.h)));
  return end - start;
}
function ensureFreshPaneBoxes() {
  const host = hostOfPanes();
  if (!host || !host.clientWidth || !host.clientHeight) return;
  let maxX = 0;
  let maxY = 0;
  for (const box of paneBoxes.values()) {
    if (box.x + box.w > maxX) maxX = box.x + box.w;
    if (box.y + box.h > maxY) maxY = box.y + box.h;
  }
  if (!paneBoxes.size || Math.abs(maxX - host.clientWidth) > 1 || Math.abs(maxY - host.clientHeight) > 1) {
    placePanes();
  }
}
const shownLeaf = leaf => {
  if (!hasVisibleContent(leaf)) return false;
  const layout = currentLayout();
  const leaves = leavesOf(layout.root);
  if (!leaves.includes(leaf)) return true;
  // A phone shows one pane, the last used, whatever a wider window of this device left open beside it.
  if (shell.phone) return leaf === byRecency(layout).find(hasVisibleContent);
  if (layout.view === 'chat') return leaf === chatPaneOf(layout);
  if (layout.view !== 'full') return true;
  const kept = paneById(layout, layout.fullPane);
  return leaf === (kept && hasVisibleContent(kept) ? kept : leaves.find(hasVisibleContent));
};
const shownNode = node => (node.tabs ? shownLeaf(node) : shownNode(node.a) || shownNode(node.b));
function parentOf(node, target) {
  if (node.tabs) return null;
  if (node.a === target || node.b === target) return node;
  return parentOf(node.a, target) || parentOf(node.b, target);
}
function replaceNode(layout, target, replacement) {
  if (layout.root === target) { layout.root = replacement; return; }
  const parent = parentOf(layout.root, target);
  if (!parent) return;
  if (parent.a === target) parent.a = replacement; else parent.b = replacement;
}
// Remove a pane so its sibling takes its space. The chat's pane is never removed.
function removeLeaf(layout, leaf) {
  if (holds(leaf, 'chat')) return;
  const parent = parentOf(layout.root, leaf);
  if (!parent) return;
  replaceNode(layout, parent, parent.a === leaf ? parent.b : parent.a);
  layout.recent = layout.recent.filter(id => id !== leaf.id);
}
// Whether the contiguous same-axis chain holding `leaf` has room for a new pane of tab `kind` at `side`, at minimum
// sizes: what a split asks before it splits (`splitLeaf`), and what a drop asks before it shows that side
// (`dropTargetAt`), so that the mark shown is what the drop does.
function roomBeside(leaf, side, kind = 'file') {
  const layout = currentLayout();
  const dir = axisOf(side);
  const chain = sameAxisChainRoot(layout.root, leaf, dir);
  const span = chainSpan(chain, dir);
  if (span === null) return true;
  const need = splitChainNeed(layout, leaf, side, kind);
  return need === null || span >= need;
}
// A new, empty pane at a side of `leaf`, at half its room (even distribution across its same-axis chain runs in
// `placeTab` once the new tab is placed and any emptied source pane is removed).
function splitLeaf(layout, leaf, side, kind = 'file') {
  // When the pane chain lacks room for the new pane at minimum sizes, open the new tab in the current pane instead of
  // splitting (matching VS Code when a new editor group would not fit).
  if (!roomBeside(leaf, side, kind)) return leaf;
  const fresh = makeLeaf();
  const before = side === 'left' || side === 'up';
  replaceNode(layout, leaf, { dir: axisOf(side), a: before ? fresh : leaf, b: before ? leaf : fresh, fixed: before ? 'a' : 'b', share: 0.5 });
  return fresh;
}
// Active tab in a pane: the remembered front tab, or its nearest open neighbour while that tab is unmounted.
function frontOf(leaf) {
  if (currentLayout().view === 'chat' && leaf === chatPaneOf(currentLayout()) && chatIn(leaf)) return holds(leaf, ownChatTab()) ? ownChatTab() : 'chat';
  const live = liveIn(leaf);
  if (!live.length) return null;
  if (live.some(entry => entry.id === leaf.front)) return leaf.front;
  const at = leaf.tabs.findIndex(entry => entry.id === leaf.front);
  if (at >= 0) {
    const near = neighbour(leaf, at);
    if (near) return near.id;
  }
  return live[0].id;
}
function neighbour(leaf, at) {
  let best = null;
  let bestAt = 0;
  for (let i = 0; i < leaf.tabs.length; i += 1) {
    if (i === at || !isLive(leaf.tabs[i])) continue;
    const seen = tabRecords.get(leaf.tabs[i].id)?.frontedAt || 0;
    if (seen > bestAt) { best = leaf.tabs[i]; bestAt = seen; }
  }
  return best || leaf.tabs.slice(at + 1).find(isLive) || leaf.tabs.slice(0, at).reverse().find(isLive) || null;
}
// Panes ordered by most recent focus; the chat's pane stays first until the user focuses another.
function touch(layout, leaf, preferred = null) {
  layout.recent = [leaf.id, ...layout.recent.filter(id => id !== leaf.id)];
  if (layout === currentLayout()) markFocusedPane(preferred);
}
function byRecency(layout) {
  const leaves = leavesOf(layout.root);
  const chat = chatPaneOf(layout);
  const rank = leaf => {
    const at = layout.recent.indexOf(leaf.id);
    if (at >= 0) return at;
    return leaf === chat ? layout.recent.length : layout.recent.length + 1 + leaves.indexOf(leaf);
  };
  return [...leaves].sort((x, y) => rank(x) - rank(y));
}
// Which side of the chat's pane a pane stands on, determined by their separating split (`pane-places`).
function sideOf(layout, leaf) {
  const chat = chatPaneOf(layout);
  if (!chat || leaf === chat) return 'chat';
  const path = (node, target, trail = []) => {
    if (node === target) return trail;
    if (node.tabs) return null;
    return path(node.a, target, [...trail, [node, 'a']]) || path(node.b, target, [...trail, [node, 'b']]);
  };
  const mine = path(layout.root, leaf);
  const theirs = path(layout.root, chat);
  if (!mine || !theirs) return null;
  let at = 0;
  while (at < mine.length && at < theirs.length && mine[at][1] === theirs[at][1]) at += 1;
  const [split, branch] = mine[at] || [];
  if (!split) return null;
  return split.dir === 'row' ? (branch === 'b' ? 'right' : 'left') : (branch === 'b' ? 'down' : 'up');
}

// ---- Persistence: `panes` (each chat's tree by key) and `pane-places` (last side per tab class) -----------------------
// A tree containing only the chat tab is not persisted. On reload, saved trees retain every pane plus file, diff and
// terminal tab slots in order so modules restore them in place; slots for exited shells hold the terminal pane's place
// until a new terminal opens (`openTab`). Command outputs and sub-agents are not restored across reloads and are pruned.
// Empty panes are dropped.
function readNode(node, seen) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node.tabs)) {
    // Custom tab `name` and `pinned` state persisted per tab; `owner` identifies another chat opened in this tree.
    // Side chats (`side:...`) persist alongside files/diffs/terminals (`side-tabs.<chat>`); transient outputs and
    // sub-agent tabs are pruned on reload.
    const tabs = node.tabs.filter(entry => entry && typeof entry.id === 'string' && TAB_KINDS.has(entry.kind)
      && entry.kind !== 'output' && !(entry.kind === 'agent' && !String(entry.id).startsWith('side:'))
      && !String(entry.id).startsWith('untitled:') && !seen.has(entry.id) && seen.add(entry.id))
      .map(({ id, kind, name, pinned, owner, closed }) => ({ id, kind, ...(typeof name === 'string' && name ? { name } : {}), ...(pinned === true && kind !== 'chat' ? { pinned: true } : {}), ...(typeof owner === 'string' && owner ? { owner } : {}), ...(closed === true && id === 'chat' ? { closed: true } : {}) }));
    if (!tabs.length) return null;
    // A pane stays hidden only when hidden by the terminal toggle (`hideKind`), which ⌘J restores; any pane left hidden
    // by an older layout state without a terminal toggle is unhidden so it cannot be stranded.
    const front = tabs.find(entry => entry.id === node.front);
    const hidden = Boolean(node.hidden) && !tabs.some(entry => entry.kind === 'chat') && front?.kind === 'terminal' && !front.owner;
    return { id: typeof node.id === 'string' && node.id ? node.id : newPaneId(), tabs, front: typeof node.front === 'string' ? node.front : null, hidden };
  }
  if (node.dir !== 'row' && node.dir !== 'column') return null;
  const a = readNode(node.a, seen);
  const b = readNode(node.b, seen);
  if (!a || !b) return a || b;
  // A tree kept before shares holds the fixed side's px size: its first layout turns it into a share at the size it
  // shows now (`placeNode`), so that nothing moves as it loads.
  const share = Number(node.share);
  const sized = share > 0 && share < 1 ? { share }
    : { size: Number(node.size) >= LEAST_SIZE[node.dir] ? Math.round(Number(node.size)) : START_SIZE[node.dir] };
  return { dir: node.dir, a, b, fixed: node.fixed === 'a' ? 'a' : 'b', ...sized };
}
function readLayouts() {
  const saved = store.get('panes', {});
  const out = {};
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return out;
  for (const [key, value] of Object.entries(saved)) {
    const root = readNode(value?.root, new Set());
    if (root && paneHolding({ root }, 'chat')) {
      const recent = Array.isArray(value.recent) ? value.recent.filter(id => typeof id === 'string' && paneById({ root }, id)) : [];
      out[key] = { root, recent, view: ['full', 'chat'].includes(value.view) ? value.view : 'split', fullPane: value.fullPane };
    }
  }
  return out;
}
const writeNode = node => (node.tabs
  ? { id: node.id, tabs: node.tabs.map(({ id, kind, name, pinned, owner, closed }) => ({ id, kind, ...(name ? { name } : {}), ...(pinned ? { pinned: true } : {}), ...(owner ? { owner } : {}), ...(closed ? { closed: true } : {}) })), front: node.front, hidden: node.hidden }
  : { dir: node.dir, fixed: node.fixed, ...sizing(node), a: writeNode(node.a), b: writeNode(node.b) });
let savingLayouts = false;
function saveLayouts() {
  if (savingLayouts) return;
  savingLayouts = true;
  queueMicrotask(() => {
    savingLayouts = false;
    const out = {};
    for (const [key, layout] of Object.entries(layouts)) {
      const root = layout.folds?.length ? unfoldAll(layout) : layout.root;
      if (root.tabs && root.tabs.length === 1 && !root.hidden && !root.tabs[0].closed) continue;
      out[key] = { root: writeNode(root), recent: layout.recent, view: layout.view, fullPane: layout.fullPane };
    }
    store.set('panes', out);
  });
}
// Remembered placement side per tab class (`pane-places`); split sizes are proportional shares of `#panes`.
const validPlace = place => (place && SIDES.has(place.side) ? { side: place.side } : null);
const PLACE_CLASSES = ['terminals', 'sides', 'items'];
function readPlaces() {
  const saved = store.get('pane-places', null) || {};
  return Object.fromEntries(PLACE_CLASSES.map(name => [name, validPlace(saved[name])]));
}
function savePlaces(value) {
  const out = {};
  for (const name of PLACE_CLASSES) if (value[name]) out[name] = value[name];
  store.set('pane-places', out);
}
const places = readPlaces();
const layouts = readLayouts();
const layoutFor = key => (layouts[key] ||= defaultLayout());
const currentLayout = () => layoutFor(screenKey());
// When a draft chat is persisted (`ensureChat`), migrate its layout key while keeping its open panes.
function rekeyLayout(from, to) {
  if (!layouts[from] || layouts[to]) return;
  layouts[to] = layouts[from];
  delete layouts[from];
  for (const record of tabRecords.values()) {
    if (record.chat === from) record.chat = to;
    if (record.tree === from) record.tree = to;
  }
  if (closedTabs.has(from)) { closedTabs.set(to, closedTabs.get(from)); closedTabs.delete(from); }
  for (const pin of contentPins) if (pin.chat === from) {
    const reopen = pinReopen.get(pinKey(pin));
    pinReopen.delete(pinKey(pin));
    pin.chat = to;
    if (reopen) pinReopen.set(pinKey(pin), reopen);
  }
  store.set('content-pins', contentPins);
  emit('content-pins');
  saveLayouts();
}

// ---- The open tabs ------------------------------------------------------------------------------------------------------
// One record for each open tab, by id. A tab belongs to the chat it opens for (`chat`, its key) and stands in the tree on
// screen when it opens (`tree`, its key); each chat tab holds its conversation and composer: the primary "Chat" tab uses
// `#conversation` and `#composer`, and additional side-by-side chat tabs use scoped containers (`shell.js` `makeChatTab`).
const tabRecords = new Map();
let frontClock = 0;
const recordLayout = record => (record.kind === 'chat' ? currentLayout() : layoutFor(record.tree));
function makeTabItem(record) {
  const mark = el('span', { class: 'pane-tab-mark', 'aria-hidden': 'true' });
  // Pin glyph before a pinned tab's title.
  const pin = el('span', { class: 'pane-tab-pin', 'aria-hidden': 'true', hidden: true }, icon('pin'));
  const label = el('span', { class: 'pane-tab-label' });
  // Disambiguating parent folder label when multiple open file tabs share the same filename (`describeFiles`).
  const description = el('span', { class: 'pane-tab-description', hidden: true });
  const close = record.closable ? el('button', {
    type: 'button', class: 'pane-tab-close', tabIndex: -1, title: 'Close (⌘W)',
    onclick: event => { event.stopPropagation(); closeByOwner(record.id); },
  }, icon('close')) : null;
  const item = el('div', { class: 'pane-tab', role: 'tab', tabIndex: -1, 'aria-selected': 'false', dataset: { tab: record.id, kind: record.kind } }, mark, pin, label, description, close);
  item.addEventListener('click', event => {
    if (event.button !== 0 || event.target.closest('.pane-tab-close') || record.renaming || event.target.closest('input')) return;
    bringFront(record.id);
    focusTab(record.id);
  });
  // Double-clicking a tab title renames it inline (renaming a chat tab renames the chat); promotes preview tabs first.
  item.addEventListener('dblclick', event => {
    if (event.target.closest('.pane-tab-close')) return;
    if (record.preview) { keepTab(record); return; }
    renameInPlace(record);
  });
  item.addEventListener('mousedown', event => { if (event.button === 1) event.preventDefault(); });
  item.addEventListener('auxclick', event => { if (event.button === 1 && record.closable) { event.preventDefault(); closeByOwner(record.id); } });
  item.addEventListener('contextmenu', event => { event.preventDefault(); tabMenu(event, record.id); });
  item.draggable = true;
  // Track whether the press started on × (for dragstart), and switch tabs on primary non-touch press so trackpad jitter never drops clicks while touch swipes still scroll.
  item.addEventListener('pointerdown', event => {
    record.pressedClose = Boolean(event.target.closest('.pane-tab-close'));
    if (event.button === 0 && event.pointerType !== 'touch' && !record.pressedClose && !event.target.closest('input')) {
      const leaf = paneHolding(recordLayout(record), record.id);
      if (leaf && leaf.front !== record.id) bringFront(record.id);
    }
  });
  item.addEventListener('dragstart', event => startTabDrag(event, record));
  item.addEventListener('dragend', () => endTabDrag(record));
  item.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); bringFront(record.id); focusTab(record.id); }
    else if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && unmodified(event)) {
      event.preventDefault();
      const leaf = paneHolding(recordLayout(record), record.id);
      const next = leaf && stepIn(leaf, event.key === 'ArrowRight' ? 1 : -1);
      if (next) tabRecords.get(next)?.item.focus({ preventScroll: true });
    }
  });
  record.parts = { mark, pin, label, description, close };
  return item;
}
// Tab presentation: its kind icon (or spinner while running / warning when unsaved edits failed to save), custom user
// title if renamed, tooltip identifying tab kind, and agent logo for agent sessions (lazily loaded from `marks.js`).
const shownTitle = record => record.name || record.title;
const agentName = id => (state.agents || []).find(agent => agent.id === id)?.name || (id ? id[0].toUpperCase() + id.slice(1) : '');
// Clearly distinguish agent session kinds in tooltips (e.g. "Side chat · Claude", "Sub-agent · Claude", or History).
const AGENT_KINDS = { side: 'Side chat', subagent: 'Sub-agent' };
const kindWords = record => (record.kind !== 'agent' ? KIND_WORDS[record.kind] || ''
  : AGENT_KINDS[record.agentKind] ? [AGENT_KINDS[record.agentKind], record.agent ? agentName(record.agent) : ''].filter(Boolean).join(' · ')
    : record.agent ? `${agentName(record.agent)} session` : KIND_WORDS.agent);
let marksModule = null;
const logoOf = agent => (marksModule ||= import('./marks.js').catch(() => null)).then(module => {
  try { return module?.agentLogo?.(agent, 16) || null; } catch { return null; }
});
function drawItem(record) {
  const { mark, pin, label, close } = record.parts;
  // Its title's words written only where they changed: the same words written again are a new text node, and a click
  // pressed on the old one is lost (WebKit). Its mark's children take no press (`styles.css` `.pane-tab-mark > *`).
  if (label.textContent !== shownTitle(record)) label.textContent = shownTitle(record);
  if (record.kind === 'file') describeFiles();
  const words = kindWords(record);
  const tip = record.tooltip || shownTitle(record);
  record.item.title = words && words !== tip ? `${tip}\n${words}` : tip;
  close?.setAttribute('aria-label', `Close ${shownTitle(record)}`);
  record.item.classList.toggle('dirty', Boolean(record.dirty));
  pin.hidden = !record.pinned;
  // Use dedicated `.pane-tab-preview` class rather than `.preview` (History's code-preview class in `styles.css`).
  record.item.classList.toggle('pane-tab-preview', Boolean(record.preview));
  mark.hidden = false;
  mark.classList.toggle('warning', Boolean(record.warning) && !record.busy);
  // Unread indicator (`.unread-dot`, "Unread response") for unseen replies in background chat/side-chat tabs.
  // A terminal's program waiting on the person (OSC 7501's `blocked`, `terminals.js`): the warning colour's dot, and
  // what it waits for in words, as the sidebar says it of a chat ("Awaiting approval", "Needs input").
  const attention = !record.busy && record.attention ? record.attention : null;
  const description = attention || (record.unread && !record.busy ? 'Unread response' : record.dirty ? 'Not saved' : null);
  if (description) record.item.setAttribute('aria-description', description); else record.item.removeAttribute('aria-description');
  const plain = !record.busy && !record.unread && !record.warning && !attention;
  const isFolder = Boolean(record.id?.startsWith('folder:'));
  const wantLogo = plain && (record.kind === 'agent' || record.kind === 'terminal') && record.agent ? record.agent : '';
  const markKey = `${record.busy ? 'b' : ''}|${attention ? 'a' : ''}|${record.unread ? 'u' : ''}|${record.warning ? 'w' : ''}|${record.kind}|${isFolder ? 'f' : ''}|${wantLogo}`;
  if (record.markKey !== markKey) {
    record.markKey = markKey;
    mark.replaceChildren(record.busy ? el('span', { class: 'spinner' }) : attention ? el('span', { class: 'attention-dot' })
      : record.unread ? el('span', { class: 'unread-dot' }) : icon(record.warning ? 'warning' : isFolder ? 'folder' : TAB_MARKS[record.kind]));
    // An agent session's logo; a terminal's where its program named its agent (OSC 7501's `app`).
    if (wantLogo) {
      const asked = wantLogo;
      logoOf(asked).then(node => {
        if (node && record.markKey === markKey && record.agent === asked && !record.busy && !record.unread && !record.warning && !record.attention) {
          mark.replaceChildren(node);
        }
      });
    }
  }
  // The tab in front renamed (a side chat named by its first message) is kept in view at its new width.
  const strip = record.item.parentElement;
  if (record.item.getAttribute('aria-selected') === 'true' && strip?.classList.contains('pane-tabs')) requestAnimationFrame(() => revealTab(strip, record.item));
}
// Disambiguate same-named file tabs across all open panes by appending the shortest unique parent folder segment for
// each (computed from the relative path in the tab's tooltip). Singletons and untitled documents show no suffix.
let describing = false;
function describeFiles() {
  if (describing) return;
  describing = true;
  queueMicrotask(() => {
    describing = false;
    const byName = new Map();
    for (const record of tabRecords.values()) {
      if (record.kind !== 'file' || !record.parts?.description) continue;
      const name = shownTitle(record);
      if (!byName.has(name)) byName.set(name, []);
      byName.get(name).push(record);
    }
    for (const records of byName.values()) {
      const folders = records.map(record => (record.tooltip && records.length > 1 ? record.tooltip.split('\n')[0].replace(/\/?[^/]*$/, '') : null));
      const distinct = [...new Set(folders.filter(folder => folder !== null))];
      const short = distinct.length > 1 ? shortenPaths(distinct) : [];
      records.forEach((record, index) => {
        const at = folders[index] === null ? -1 : distinct.indexOf(folders[index]);
        const words = at >= 0 && short.length ? short[at] : '';
        const node = record.parts.description;
        if (node.textContent !== words) node.textContent = words;
        node.hidden = !words;
      });
    }
  });
}
// VS Code's `shorten` (src/vs/base/common/labels.ts): for each path, the first shortest run of its segments, from the
// end back, that no other path holds (a run at the end counted held only where another path ends with it), with "…"
// for what is left out; a root's `/` or `~` and its first segment kept; an empty path is "./"; a path with no run of its
// own stays whole.
function shortenPaths(paths) {
  const sep = '/';
  const out = new Array(paths.length);
  let match = false;
  paths.forEach((original, index) => {
    if (original === '') { out[index] = `.${sep}`; return; }
    if (!original) { out[index] = original; return; }
    match = true;
    let prefix = '';
    let trimmed = original;
    if (trimmed.startsWith(sep) || trimmed.startsWith('~')) { prefix = trimmed[0]; trimmed = trimmed.slice(1); }
    const segments = trimmed.split(sep);
    for (let length = 1; match && length <= segments.length; length++) {
      for (let start = segments.length - length; match && start >= 0; start--) {
        match = false;
        let sub = segments.slice(start, start + length).join(sep);
        for (let other = 0; !match && other < paths.length; other++) {
          if (other === index || !paths[other] || !paths[other].includes(sub)) continue;
          const ending = start + length === segments.length;
          const withSep = start > 0 && paths[other].includes(sep) ? sep + sub : sub;
          match = !ending || paths[other].endsWith(withSep);
        }
        if (match) continue;
        let result = '';
        let from = start;
        let count = length;
        if (segments[0].endsWith(':') || prefix) {
          if (from === 1) { from = 0; count++; sub = segments[0] + sep + sub; }
          if (from > 0) result = segments[0] + sep;
          result = prefix + result;
        }
        if (from > 0) result += `\u2026${sep}`;
        result += sub;
        if (from + count < segments.length) result += from + count === segments.length - 1 && segments.at(-1) === '' ? sep : `${sep}\u2026`;
        out[index] = result;
      }
    }
    if (match) out[index] = original;
  });
  return out;
}
// Where the focus last was in a tab, for a key that brings the tab back to the front (`focusTab`).
const keepFocus = record => record.body.addEventListener('focusin', event => { record.lastFocus = event.target; });
// Chat tabs: the primary chat (`'chat'`, non-closable so ×/middle-click/⌘W cannot accidentally dismiss it) and
// side-by-side chats (`chat:{id}`, closable without deleting the chat).
// Chat tab tools (e.g. CLI button from `shell.js` `makeHeader`), given the host and the tab's chat.
let chatTools = null;
function makeChatRecord(id = 'chat') {
  const record = { id, kind: 'chat', title: 'New chat', tooltip: null, closable: id !== 'chat', mount: null, closing: null, tools: null, menu: null, focus: null, busy: false, warning: false, chat: '*', tree: '*', mounted: true, dispose: null, frontedAt: 0 };
  record.focus = () => {
    const scope = scopes.find(each => each.record === record);
    if (scope?.enabled && scope !== activeScope) focusScope(scope);
    (scope?.composer || poly.composer)?.focus?.();
  };
  record.tools = host => (chatTools ? chatTools(host, () => chatOfTab(record)) : null);
  record.body = el('div', { class: 'tab-body tab-chat', role: 'tabpanel', dataset: { kind: 'chat' } });
  keepFocus(record);
  record.item = makeTabItem(record);
  drawItem(record);
  return record;
}
let chatRecord = makeChatRecord();
tabRecords.set('chat', chatRecord);

function openTab(tab) {
  if (!tab || typeof tab.id !== 'string' || !tab.id || tab.id === 'chat') throw new Error('A tab needs an id of its own.');
  if (!TAB_KINDS.has(tab.kind) || tab.kind === 'chat') throw new Error(`"${tab.kind}" is not a kind of tab.`);
  const front = tab.front !== false;
  const known = tabRecords.get(tab.id);
  if (known) {
    if (typeof tab.title === 'string') known.title = tab.title;
    if (tab.tooltip !== undefined) known.tooltip = tab.tooltip || null;
    if (typeof tab.agent === 'string') known.agent = tab.agent;
    // Re-opening a preview tab permanently (double-click or edit) promotes it out of preview mode.
    if (known.preview && tab.preview !== true) known.preview = false;
    drawItem(known);
    // Let go on a pane (a Files entry, `dropOpen`) or chosen from Split → Open file…: move open tab there (`placeTab`).
    if (isTarget(tab.pane)) {
      const layoutNow = currentLayout();
      if (front && (tab.pane.type === 'edge' || tab.pane.type === 'root')) {
        layoutNow.fullDefault = false;
        if (layoutNow.view !== 'split') { layoutNow.view = 'split'; changed(); }
      }
      const from = paneHolding(layoutNow, known.id);
      const dest = placeTab(known.id, tab.pane);
      if (tab.pane.type === 'edge' && (dest === tab.pane.leaf || (!dest && from === tab.pane.leaf && liveIn(from).length >= 2))) {
        toast('No room for a pane beside this one');
      }
      if (dest) return known.id;
    }
    if (front) bringFront(known.id); else changed();
    return known.id;
  }
  const layout = currentLayout();
  const record = {
    id: tab.id, kind: tab.kind, title: String(tab.title ?? ''), tooltip: tab.tooltip || null, closable: tab.closable !== false,
    mount: typeof tab.mount === 'function' ? tab.mount : null, closing: typeof tab.closing === 'function' ? tab.closing : null,
    tools: typeof tab.tools === 'function' ? tab.tools : null, menu: typeof tab.menu === 'function' ? tab.menu : null,
    focus: typeof tab.focus === 'function' ? tab.focus : null, reopen: typeof tab.reopen === 'function' ? tab.reopen : null,
    // A tab whose title is a chat's (a side chat's): its rename renames the chat (`hand.js` `renameInPlace`).
    rename: typeof tab.rename === 'function' ? tab.rename : null,
    // A tab whose Split is its own (a terminal's: a new shell in a new pane beside it, `splitTab`), given 'right' or 'down'.
    split: typeof tab.split === 'function' ? tab.split : null,
    // A tab whose close would ask about unsaved edits: the name it is asked by (a file tab's), so that several closed at
    // once are asked about once (`closeMany`).
    unsaved: typeof tab.unsaved === 'function' ? tab.unsaved : null,
    busy: false, warning: false, chat: chatKeyNow(), tree: screenKey(), mounted: false, dispose: null, frontedAt: 0, toolsHost: null, toolsDispose: null,
    name: null, pinned: false, agent: typeof tab.agent === 'string' && tab.agent ? tab.agent : null, preview: tab.preview === true,
    agentKind: tab.kind === 'agent' && Object.hasOwn(AGENT_KINDS, tab.agentKind) ? tab.agentKind : null,
  };
  // A tab of a chat beside the tree's own is marked with its chat, so that its places are that chat's (`placeFor`).
  const owner = record.chat !== record.tree ? record.chat : null;
  record.body = el('div', { class: 'tab-body', role: 'tabpanel', hidden: true, dataset: { kind: tab.kind } });
  keepFocus(record);
  record.item = makeTabItem(record);
  drawItem(record);
  tabRecords.set(record.id, record);
  // Tab placement priority: (1) its existing slot in this chat, an explicit target pane (`+`), or drop target; (2) most
  // recently focused pane holding its class; (3) last side used for its class; (4) most recently focused pane
  // (`placeFor`). New tabs insert after the active tab (background restores append to preserve order) and never among
  // leading pinned tabs.
  const entry = { id: record.id, kind: record.kind, ...(owner ? { owner } : {}) };
  const kept = paneHolding(layout, record.id);
  const named = typeof tab.pane === 'string' ? paneById(layout, tab.pane) : null;
  const asked = isTarget(tab.pane) ? tab.pane : named ? { type: 'into', leaf: named } : null;
  const wantsSplit = Boolean(
    (asked && (asked.type === 'edge' || asked.type === 'root'))
    || (!asked && !kept && tab.beside && (tab.beside.side === 'right' || tab.beside.side === 'down'))
  );
  // Explicit splits exit maximize/chat-alone and clear default-full-view BEFORE `placeTab` measures `paneBoxes`.
  if (wantsSplit && front) {
    layout.fullDefault = false;
    if (layout.view !== 'split') { layout.view = 'split'; changed(); }
  }
  const opening = { entry, front, opening: true };
  let leaf = asked && !(asked.type === 'into' && asked.leaf === kept) ? placeTab(record.id, asked, opening) : null;
  const placed = Boolean(leaf);
  if (placed && asked?.type === 'edge' && leaf === asked.leaf) toast('No room for a pane beside this one');
  leaf ||= kept;
  // A tab opened in a new pane split from the pane of another tab, `beside: { tab, side }`: a terminal or browser tab's
  // Split opens a new tab as a pane beside its parent's group, half the pane's room, collapsing the right panel if
  // needed; where the pane has no room for two, it opens as a tab inside it (`placeTab`).
  if (!leaf && tab.beside && (tab.beside.side === 'right' || tab.beside.side === 'down')) {
    const from = paneHolding(layout, String(tab.beside.tab || ''));
    if (from) {
      leaf = placeTab(record.id, { type: 'edge', leaf: from, side: tab.beside.side, room: true }, opening);
      if (leaf === from) toast('No room for a pane beside this one');
    }
  }
  if (!leaf) {
    // A tab opened by itself (`room: false`, the Live CUA viewer's) never closes the right panel to make room beside the chat.
    const where = placeFor(layout, record, owner, tab.place);
    if (tab.room === false && where?.room) where.room = false;
    leaf = placeTab(record.id, where, opening);
  }
  // Preview tabs (single-click in Files) replace any existing preview tab in the pane; permanent opens or edits keep it.
  if (record.preview && (placed || !kept)) {
    const old = liveIn(leaf).map(item => tabRecords.get(item.id)).find(other => other?.preview && other.id !== record.id);
    if (old) {
      const previewAt = leaf.tabs.findIndex(item => item.id === old.id);
      old.leaving = true;
      Promise.resolve(old.dispose?.()).catch(fail);
      disposeTools(old);
      tabRecords.delete(old.id);
      old.item.remove();
      old.body.remove();
      leaf.tabs.splice(previewAt, 1);
      if (leaf.front === old.id) leaf.front = null;
      const [mine] = leaf.tabs.splice(leaf.tabs.findIndex(item => item.id === record.id), 1);
      leaf.tabs.splice(Math.max(Math.min(previewAt, leaf.tabs.length), pinnedCount(leaf)), 0, mine);
    }
  }
  // Restore any custom title and pinned state saved for this tab in the chat's layout.
  const spot = leaf.tabs.find(item => item.id === record.id);
  record.name = typeof spot?.name === 'string' && spot.name ? spot.name : null;
  record.pinned = spot?.pinned === true;
  drawItem(record);
  if (front) { leaf.front = record.id; leaf.hidden = false; }
  if (front && (layout.fullDefault || layout.view === 'full')) { layout.view = 'full'; layout.fullPane = leaf.id; }
  // A newly opened terminal without a saved slot prunes stale saved slots for exited shells; background restores
  // (`front: false`) leave sibling panes untouched while other terminals finish loading.
  if (front && !kept && record.kind === 'terminal') {
    for (const pane of leavesOf(layout.root)) pane.tabs = pane.tabs.filter(entry => entry.kind !== 'terminal' || tabRecords.has(entry.id) || (entry.owner || null) !== owner);
    for (const pane of leavesOf(layout.root)) if (!pane.tabs.length) removeLeaf(layout, pane);
  }
  if (front) bringFront(record.id); else changed();
  return record.id;
}
// Unified placement rule for new tabs: honours an explicit target (`right`, `left`, `down`, `chat`, `other`) or `last`
// (reusing a pane of the same class, else its remembered side, else right of chat for terminals/side chats, else last
// focused pane). Terminals follow Settings' "Where terminals open", side chats follow Settings' "Open side chats" (or
// ⌥-click to open right), and other kinds use `last`. Opening beside the chat joins an existing pane on that side
// (preferring one of the same class) and splits the chat pane only when none exists, collapsing the right panel if
// needed (`makeRoomBeside`).
// Files, diffs, browser tabs and other items never open a third middle pane when two or more visible panes already exist
// (excluding ⌘J-hidden panes): they join a pane of their class or the last focused pane without covering the owning chat
// when another pane is available. With only the chat pane open, they open in front of the chat or at their class's
// remembered side. Returns a target for `placeTab`.
const PLACES = new Set(['right', 'left', 'down', 'chat', 'other', 'last']);
function preferenceOf(record) {
  if (record.kind !== 'terminal') return 'last';
  const side = store.get('terminal-location', '');
  return side === 'down' || side === 'right' ? side : 'last';
}
function placeFor(layout, record, owner = null, preference = null) {
  const cls = classOf(record.kind, record.id);
  const chat = chatPaneOf(layout);
  const into = leaf => ({ type: 'into', leaf });
  if (!chat) return into(byRecency(layout).find(shownLeaf) || leavesOf(layout.root)[0]);
  // The phone shows one tab at a time, a page over the chat: none stands beside it.
  if (shell.phone) return into(chat);
  const same = leaf => leaf.tabs.some(entry => classOf(entry.kind, entry.id) === cls && (entry.owner || null) === owner);
  const beside = side => {
    const there = byRecency(layout).filter(leaf => leaf !== chat && sideOf(layout, leaf) === side);
    const held = there.find(same) || there.find(hasVisibleContent);
    return held ? into(held) : { type: 'edge', leaf: chat, side, room: true };
  };
  const want = PLACES.has(preference) ? preference : preferenceOf(record);
  if (want === 'chat') return into(chat);
  if (want === 'other') { const other = byRecency(layout).find(leaf => leaf !== chat && shownLeaf(leaf)); return other ? into(other) : beside('right'); }
  if (want !== 'last') return beside(want);
  if (cls === 'items' && leavesOf(layout.root).filter(hasVisibleContent).length > 1) {
    const free = byRecency(layout).filter(leaf => hasVisibleContent(leaf) && !(leaf === chat && tabRecords.get(frontOf(leaf))?.kind === 'chat'));
    return into(free.find(leaf => liveIn(leaf).some(entry => classOf(entry.kind, entry.id) === cls)) || free[0]);
  }
  const holding = byRecency(layout).find(same);
  if (holding) return into(holding);
  const place = places[cls];
  if (place?.side === 'chat') return into(chat);
  if (place) return beside(place.side);
  if (cls === 'terminals' || cls === 'sides') return beside('right');
  return into(byRecency(layout).find(shownLeaf) || chat);
}
// When opening a split beside the chat and the right panel leaves insufficient width for both panes at their minimums,
// close the right panel to make room (accounting for any sidebar restoration width via `shell.sidebarBack`). If even
// closing the panel is not enough, leave the panel alone and open the tab inside the existing pane (`splitLeaf`).
function makeRoomBeside(leaf, side, kind = 'file') {
  if (axisOf(side) !== 'row') return;
  const panel = panelParts.right;
  if (!panel?.api.isOpen()) return;
  const layout = currentLayout();
  const chain = sameAxisChainRoot(layout.root, leaf, 'row');
  const span = chainSpan(chain, 'row');
  const need = splitChainNeed(layout, leaf, side, kind);
  if (span === null || need === null) return;
  const width = panel.host.getBoundingClientRect().width - (shell.sidebarBack?.() || 0);
  const edges = edgesOf(chain, layout.root);
  const needAfter = need + (edges.top && edges.right ? barRoom.corner : 0);
  if (span >= need || span + width < needAfter) return;
  panel.api.toggle();
  // Expand the rightmost cached box in the chain by the reclaimed width so `splitLeaf` sees it immediately even while
  // the right panel's `allow-discrete` hide transition is in flight.
  const gain = Math.max(0, width);
  let rightmost = null;
  let maxEnd = -Infinity;
  for (const item of leavesOf(chain)) {
    const box = paneBoxes.get(item);
    if (box && box.x + box.w > maxEnd) { maxEnd = box.x + box.w; rightmost = item; }
  }
  if (rightmost && gain > 0) {
    const box = paneBoxes.get(rightmost);
    paneBoxes.set(rightmost, { ...box, w: box.w + gain });
  }
}
function bringFront(id) {
  const record = tabRecords.get(id);
  if (!record) return false;
  const leaf = paneHolding(recordLayout(record), id);
  if (!leaf) return false;
  // Re-opening a closed chat tab restores it in its remembered slot.
  const entry = leaf.tabs.find(item => item.id === id);
  if (entry?.closed) delete entry.closed;
  leaf.front = id;
  leaf.hidden = false;
  const layout = recordLayout(record);
  if (layout.view === 'full') layout.fullPane = leaf.id;
  if (layout.view === 'chat' && record.kind !== 'chat') layout.view = 'split';
  if (!focusedPane()) touch(layout, leaf);
  changed();
  return true;
}
// Rename an open tab's id in place (`poly.tabs.rename`), keeping its record, DOM element and body intact and updating
// persisted pane layouts.
function renameTab(id, to) {
  const record = tabRecords.get(id);
  if (!record || record.leaving || record.kind === 'chat' || typeof to !== 'string' || !to || tabRecords.has(to)) return false;
  const layout = recordLayout(record);
  const leaves = leavesOf(layout.root);
  if (leaves.some(leaf => holds(leaf, to))) return false;
  tabRecords.delete(id);
  tabRecords.set(to, record);
  record.id = to;
  record.item.dataset.tab = to;
  for (const leaf of leaves) {
    for (const entry of leaf.tabs) if (entry.id === id) entry.id = to;
    if (leaf.front === id) leaf.front = to;
    const parts = paneParts.get(leaf);
    if (parts?.shownFront === id) parts.shownFront = to;
  }
  const renamePacked = node => {
    if (node.tabs) {
      for (let i = 0; i < node.tabs.length; i += 1) if (node.tabs[i] === id) node.tabs[i] = to;
      if (node.front === id) node.front = to;
    } else {
      renamePacked(node.a);
      renamePacked(node.b);
    }
  };
  for (const memory of layout.folds || []) {
    if (memory.targetFront === id) memory.targetFront = to;
    if (memory.chatFront === id) memory.chatFront = to;
    renamePacked(memory.other);
  }
  saveLayouts();
  return true;
}
// Programmatically remove a tab: runs `dispose` without consulting `closing`, preserving its slot unless `forget`.
async function closeTab(id, { forget = false } = {}) {
  const record = tabRecords.get(id);
  if (!record || record.kind === 'chat' || record.leaving) return false;
  if (draggedTab === record) clearTabDrag();
  record.leaving = true;
  try { await record.dispose?.(); } catch (error) { fail(error); }
  disposeTools(record);
  tabRecords.delete(id);
  if (record.kind === 'file') describeFiles();
  record.item.remove();
  record.body.remove();
  const layout = layouts[record.tree];
  const leaf = layout && paneHolding(layout, id);
  if (leaf && forget) {
    const at = leaf.tabs.findIndex(entry => entry.id === id);
    if (leaf.front === id) leaf.front = neighbour(leaf, at)?.id ?? null;
    leaf.tabs.splice(at, 1);
    if (!leaf.tabs.length) removeLeaf(layout, leaf);
  }
  changed();
  // Closed for good, not put away with its chat: what is kept for the tab alone goes with it (its zoom, `workbench.js`).
  if (forget) emit('tab-closed', { id, kind: record.kind });
  return true;
}
// User closes a tab (×, middle-click, ⌘W, Close menu): consults `closing` first (`false` vetoes), forgets its slot, and
// removes any pane left empty.
async function closeByOwner(id, choice) {
  const record = tabRecords.get(id);
  if (!record?.closable) return false;
  // Closing a chat tab hides the tab without deleting the chat: the main chat remembers its slot for restoration from
  // the sidebar, while side-by-side chats leave the pane tree.
  if (record.kind === 'chat') return record === scopes[0]?.record ? closeOwnChat(record) : closeChatTab(record);
  // Prompt before closing a pinned tab; if reopened later, it opens unpinned.
  if (record.pinned && !(await confirm({ title: 'Close pinned tab?', body: `“${shownTitle(record)}” will also be unpinned`, confirm: 'Close tab' }))) return false;
  if (record.closing) {
    let answer;
    // `choice`: what was answered for several tabs at once (`closeMany`), so that this one does not ask again.
    try { answer = await record.closing(choice); } catch (error) { fail(error); return false; }
    if (answer === false) return false;
  }
  if (tabRecords.get(record.id) !== record) return false;
  const layout = layouts[record.tree];
  const leaf = layout && paneHolding(layout, record.id);
  const focused = record.body.contains(document.activeElement) || record.item.contains(document.activeElement);
  // Push onto the per-chat recently-closed stack so ⇧⌘T can reopen it in place.
  if (record.reopen && leaf) rememberClosed(record.chat, { reopen: record.reopen, pane: leaf.id, index: leaf.tabs.findIndex(entry => entry.id === record.id), name: record.name });
  await closeTab(record.id, { forget: true });
  if (layout && leaf && leavesOf(layout.root).includes(leaf) && !liveIn(leaf).length) { removeLeaf(layout, leaf); changed(); }
  if (focused) refocus(leaf);
  return true;
}
// Where the focus was in what went away: the pane's tab now in front, else where `returnFocus` gives it (the box of the
// chat on screen, else the front tab), never a box closed out of sight.
function refocus(leaf) {
  const layout = currentLayout();
  const front = leaf && leavesOf(layout.root).includes(leaf) && shownLeaf(leaf) ? frontOf(leaf) : null;
  const item = front && tabRecords.get(front)?.item;
  if (item?.isConnected && item.offsetParent) focusTab(front);
  else returnFocus();
}
// The tab before or after in a pane, brought to the front; answers its id.
function stepIn(leaf, delta) {
  const live = liveIn(leaf);
  if (live.length < 2) return null;
  const at = live.findIndex(entry => entry.id === frontOf(leaf));
  const next = live[(at + delta + live.length) % live.length].id;
  bringFront(next);
  return next;
}
// ---- Unified tab placement (`placeTab`) -------------------------------------------------------------------------------
// Single operation shared by drag-and-drop, Split right/down, move shortcuts, Open to the side, ⇧⌘T reopen, and opening
// new tabs (`placeFor`). `target` describes the destination (`dropTargetAt`): `{ type: 'row', leaf, index }`,
// `{ type: 'into', leaf }`, `{ type: 'edge', leaf, side }`, or `{ type: 'root', side }`; `room` allows collapsing the
// right panel when needed (`makeRoomBeside`).
// - If a pane lacks room to split at minimum sizes, the tab joins that pane (`splitLeaf`); a tab already there stays put.
// - Dropping a pane's sole tab onto its own edge is a no-op.
// - Tabs are moved rather than duplicated; DOM nodes move in place (`renderPanes`) so chats keep drafts, terminals keep
//   running processes, and editors keep undo history.
// - Emptied panes are removed (`removeLeaf`), except the main chat's pane.
// - Explicit splits exit maximize/focus mode first so the new pane is visible; background opens preserve current mode.
// `entry`: tab record when not yet in a pane. `front`: activate in destination pane. `opening`: defer draw/placement
// memory to `openTab`. Otherwise remembers the class's placement, draws in front, and optionally focuses. Returns the
// destination pane, or null if no move occurred.
function isTarget(value) { return Boolean(value && typeof value === 'object' && ['row', 'into', 'edge', 'root'].includes(value.type)); }
function placeTab(id, target, { entry = null, front = true, opening = false, focus = !opening } = {}) {
  const layout = currentLayout();
  const record = tabRecords.get(id);
  const from = paneHolding(layout, id);
  if (!isTarget(target) || (!from && !entry) || (target.type !== 'root' && !leavesOf(layout.root).includes(target.leaf))) return null;
  if (target.type === 'into' && target.leaf === from) return null;
  if (target.type === 'edge' && target.leaf === from && liveIn(from).length < 2) return null;
  if ((target.type === 'edge' || target.type === 'root') && front && !opening && layout.view !== 'split') {
    layout.view = 'split';
    changed();
  }
  const kind = record?.kind ?? entry?.kind ?? 'file';
  let leaf = target.leaf;
  if (target.type === 'root' || target.type === 'edge') ensureFreshPaneBoxes();
  if (target.type === 'root') leaf = splitRoot(layout, target.side);
  else if (target.type === 'edge') {
    if (target.room) makeRoomBeside(target.leaf, target.side, kind);
    leaf = splitLeaf(layout, target.leaf, target.side, kind);
  }
  const didSplit = target.type === 'root' || (target.type === 'edge' && leaf !== target.leaf);
  if (leaf === from && target.type !== 'row') return null;
  // Detach from the old pane (promoting its neighbour) and insert at the target index, keeping pinned tabs grouped first.
  const fromAt = from ? from.tabs.findIndex(item => item.id === id) : -1;
  const next = from ? neighbour(from, fromAt) : null;
  const moving = from ? from.tabs.splice(fromAt, 1)[0] : entry;
  let at = target.type === 'row' ? target.index - (from === leaf && target.index > fromAt ? 1 : 0) : leaf.tabs.length;
  const after = opening && front && target.type !== 'row' ? leaf.tabs.findIndex(item => item.id === frontOf(leaf)) : -1;
  if (after >= 0) at = after + 1;
  at = moving.pinned ? Math.min(at, pinnedCount(leaf)) : Math.max(at, pinnedCount(leaf));
  leaf.tabs.splice(Math.max(0, Math.min(at, leaf.tabs.length)), 0, moving);
  if (from && from !== leaf && from.front === id) from.front = next?.id ?? null;
  if (front) { leaf.front = id; leaf.hidden = false; }
  // The pane it left goes where nothing of it is open; where a tab is being opened, a pane keeping the places of tabs not
  // open again yet keeps them.
  if (from && from !== leaf && (opening ? !from.tabs.length : !liveIn(from).length)) removeLeaf(layout, from);
  // Evenly distribute shares across the contiguous same-axis chain (50/50, 33/33/33, 25/25/25/25) relative to `#panes`.
  if (didSplit) {
    const dir = axisOf(target.side);
    distributeAxis(sameAxisChainRoot(layout.root, leaf, dir), dir);
  }
  if (opening) return leaf;
  // Remember where this tab class was placed for future opens, clearing stale slots for closed tabs of the same class.
  const cls = record ? classOf(record.kind, record.id) : null;
  if (cls) for (const pane of leavesOf(layout.root)) if (pane !== leaf) pane.tabs = pane.tabs.filter(item => tabRecords.has(item.id) || classOf(item.kind, item.id) !== cls || (item.owner || null) !== (moving.owner || null));
  for (const pane of leavesOf(layout.root)) if (!pane.tabs.length) removeLeaf(layout, pane);
  if (record) disposeTools(record);
  touch(layout, leaf);
  // The chat shown alone shows only its own tab: a tab put anywhere else shows the panes.
  if (layout.view === 'chat' && !(leaf === chatPaneOf(layout) && frontOf(leaf) === id)) layout.view = 'split';
  if (!(front && bringFront(id))) changed();
  if (record) rememberPlace(record, leaf);
  if (focus) record?.item.focus({ preventScroll: true });
  if (target.type === 'row' && front && record) {
    const strip = paneParts.get(leaf)?.strip;
    if (strip) revealTab(strip, record.item);
  }
  return leaf;
}
// Split right and Split down (a pane's Split, ⌥ for down; its ⋯ and a tab's menu; ⌘\ and ⌥⌘\): the tab in a new pane at
// that side of its own (Orca's Move Tab to Split, `tab-move-to-pane-column.ts`, `dropUnifiedTab` with a
// `splitDirection`). A terminal's is a new shell in a new pane beside it, as VS Code's terminal in the editor area splits
// (its `split`, then `openTab`'s `beside`).
function splitTab(id, side) {
  const record = tabRecords.get(id);
  const from = paneHolding(currentLayout(), id);
  if (!record || !from) return;
  // Splitting restores a maximized pane back to the grid first so both panes are visible side by side; terminal splits
  // restore before opening the new shell, and other tabs restore inside `placeTab`.
  if (record.split && (side === 'right' || side === 'down')) { restorePanes(); record.split(side); return; }
  if (liveIn(from).length < 2) return;
  // No room for a pane beside this one at minimum sizes (`splitLeaf`): the tab stays where it is, and says why.
  if (!placeTab(id, { type: 'edge', leaf: from, side })) toast('No room for a pane beside this one');
}
function rememberPlace(record, leaf) {
  const cls = classOf(record.kind, record.id);
  if (!cls) return;
  const side = sideOf(currentLayout(), leaf);
  if (!side) return;
  places[cls] = { side };
  savePlaces(places);
}
// Maximize one pane over the grid while keeping other panes open behind it (⇧⌘F; restore via Restore, Esc, or ⇧⌘F).
function maximizePane(leaf) {
  const layout = currentLayout();
  layout.view = 'full';
  layout.fullDefault = false;
  layout.fullPane = leaf.id;
  touch(layout, leaf);
  changed();
}
function restorePanes() {
  const layout = currentLayout();
  if (layout.view !== 'full') return false;
  layout.view = 'split';
  changed();
  return true;
}

// Tab context menu: chat tabs reuse the sidebar chat menu with Split right/down (plus Close for side-by-side chats);
// other tabs show Split right/down, tab-specific items, and Close.
let chatMenuOf = null;
let chatRenameOf = null;

const tabMenu = (event, id, options) => hand().then(module => module.tabMenu(event, id, options), fail);
const renameInPlace = record => hand().then(module => module.renameInPlace(record), fail);
const newTabMenu = (anchor, paneId) => { hand().then(module => module.newTabMenu(anchor, paneId), fail); };
const splitMenu = (anchor, leaf, side) => { hand().then(module => module.splitMenu(anchor, leaf, side), fail); };
const splitDefault = (anchor, leaf, side) => { hand().then(module => module.splitDefault(anchor, leaf, side), fail); };
// Split's tooltip says where its menu went (`shell.js` `holdAlt` says it too). Its click opens a menu only where the pane
// would ask (a 1-tab pane whose tab splits none of its own) and Settings' "Split opens" is Show the menu (`splitDefault`).
const SPLIT_HINT = 'Right-click for more';
function splitPopup(leaf) {
  const split = paneParts.get(leaf)?.split;
  if (!split) return;
  if (canMoveSplit(leaf) || store.get('split-opens', 'terminal') !== 'menu') split.removeAttribute('aria-haspopup');
  else split.setAttribute('aria-haspopup', 'menu');
}
on('prefs', event => { if (event?.key === 'split-opens') for (const leaf of leavesOf(currentLayout().root)) splitPopup(leaf); });
// ---- Tab management: rename, pin, batch close, and reopen closed tab --------------------------------------------------
// Pinned tabs stay grouped at the start of their pane in order.
const pinnedCount = leaf => leaf.tabs.filter(entry => entry.pinned).length;
// The name and the pin are kept with the tab's place in its chat's panes (`panes`), so they come back with it.
const placeOf = record => paneHolding(recordLayout(record), record.id)?.tabs.find(entry => entry.id === record.id) || null;
function nameTab(record, name) {
  record.name = name || null;
  const entry = placeOf(record);
  if (entry) { if (record.name) entry.name = record.name; else delete entry.name; }
  for (const pin of contentPins) if (pin.id === record.id && pin.chat === record.chat) pin.title = shownTitle(record);
  store.set('content-pins', contentPins);
  emit('content-pins');
  drawItem(record);
  changed();
}
// Sidebar pins are bookmarks, separate from the existing in-pane close protection.
let contentPins = store.get('content-pins', []);
if (!Array.isArray(contentPins)) contentPins = [];
const pinReopen = new Map();
const pinKey = pin => `${pin.chat}\n${pin.id}`;
let requestedPin = null;
function toggleContentPin(record) {
  const key = pinKey({ chat: record.chat, id: record.id });
  if (contentPins.some(pin => pinKey(pin) === key)) contentPins = contentPins.filter(pin => pinKey(pin) !== key);
  else {
    contentPins.push({ id: record.id, chat: record.chat, title: shownTitle(record), kind: record.kind });
    if (record.reopen) pinReopen.set(key, record.reopen);
  }
  store.set('content-pins', contentPins);
  emit('content-pins');
}
function finishPinnedTab() {
  if (!requestedPin || chatKeyNow() !== requestedPin.chat || !tabRecords.has(requestedPin.id)) return;
  const pin = requestedPin;
  requestedPin = null;
  bringFront(pin.id);
}
on('tabs', finishPinnedTab);
on('route', () => { if (requestedPin && chatKeyNow() !== requestedPin.chat) requestedPin = null; });
// Collect open, closable, unpinned tabs for batch close (`others`, `right`, or `all`), prompting each via its closing hook.
function closableIn(leaf, id, which) {
  const live = liveIn(leaf).map(entry => tabRecords.get(entry.id));
  const at = live.findIndex(record => record.id === id);
  return live.filter((record, index) => record.closable && !record.pinned
    && (which === 'all' || (which === 'others' ? record.id !== id : index > at))).map(record => record.id);
}
async function closeMany(ids) {
  const names = ids.map(id => tabRecords.get(id)?.unsaved?.()).filter(Boolean);
  let choice;
  if (names.length > 1) {
    choice = await askToSave(names);
    if (!choice) return;
  }
  for (const id of ids) await closeByOwner(id, choice);
}
// Target pane for tab shortcuts: the focused pane, or the most recently focused visible pane.
function keyPane() {
  const focused = focusedPane();
  return focused && shownLeaf(focused) ? focused : byRecency(currentLayout()).find(shownLeaf) || null;
}
// ⌥⌘W (the Codex app's `closeOtherTabs`): every tab of that pane but the one in front; false where there is none.
function closeOthers() {
  const leaf = keyPane();
  const ids = leaf ? closableIn(leaf, frontOf(leaf), 'others') : [];
  if (!ids.length) return false;
  closeMany(ids);
  return true;
}
// ⌘T opens a new browser tab in the active pane (or a terminal in the browser fallback where native browser tabs are
// unavailable); returns false when no project is open. The `+` menu still offers every tab kind.
function newTabKey() {
  if (!state.project) return false;
  const leaf = keyPane();
  const parts = leaf && paneParts.get(leaf);
  const pane = parts?.node.offsetParent ? leaf.id : chatPaneOf(currentLayout())?.id || null;
  if (poly.browser?.available) { Promise.resolve(poly.browser.open({ pane })).catch(fail); return true; }
  if (!poly.workbench?.terminal) return false;
  Promise.resolve(poly.workbench.terminal({ pane })).catch(fail);
  return true;
}
// ⇧⌘T reopens the most recently closed tab for the current chat (up to 30 kept, newest first): delegates recreation to
// the tab's `reopen` handler (e.g. re-reading a file or starting a fresh shell) and restores it into its original pane
// with any custom title (unpinned). Returns false when nothing is on the stack.
const CLOSED_LIMIT = 30;
const closedTabs = new Map();
function rememberClosed(chatKey, item) {
  closedTabs.set(chatKey, [item, ...(closedTabs.get(chatKey) || [])].slice(0, CLOSED_LIMIT));
}
function canReopenTab() {
  return Boolean(closedTabs.get(chatKeyNow())?.length);
}
function reopenTab() {
  const key = chatKeyNow();
  const item = closedTabs.get(key)?.shift();
  if (!item) return false;
  let opened;
  try { opened = item.reopen(); } catch (error) { fail(error); return true; }
  Promise.resolve(opened).then(id => {
    const record = typeof id === 'string' ? tabRecords.get(id) : null;
    if (!record || record.chat !== key || chatKeyNow() !== key) return;
    if (item.name && !record.name) nameTab(record, item.name);
    const pane = paneById(currentLayout(), item.pane);
    if (pane && item.index >= 0) placeTab(record.id, { type: 'row', leaf: pane, index: item.index });
  }, fail);
  return true;
}

// ---- Drawing the panes --------------------------------------------------------------------------------------------------
// Each pane renders a 36 px tab strip and its tab bodies. Bodies mount lazily on first display; inactive bodies hide
// except "Chat", which stays laid out underneath so conversation scroll position is preserved.
const paneParts = new WeakMap();
const splitParts = new WeakMap();
const paneBoxes = new Map();
let panesHost = null;
function hostOfPanes() {
  if (panesHost?.isConnected) return panesHost;
  panesHost = document.getElementById('panes');
  if (panesHost) { new ResizeObserver(() => placePanes()).observe(panesHost); watchDrops(panesHost); watchScrolls(panesHost); }
  return panesHost;
}
// Keep pane control tooltips synced with active keyboard shortcuts whenever keybindings change; `hint`, a line's end after
// them (Split's "Right-click for more", as the sidebar's Add tag says its right-click).
// Each button is held weakly: a pane closed lets go of its buttons, and with them of the pane and its observers, while one
// still held (on screen, or kept off it) is drawn again as before. Gone ones leave the list as it is read or grows.
let titled = [];
let titledSweep = 64;
const drawTitle = (item, node) => { const key = commands.keyLabel(item.command); node.title = `${key ? `${item.label} (${key})` : item.label}${item.hint ? ` · ${item.hint}` : ''}`; };
function titleOf(node, label, command, hint = '') {
  const item = { ref: new WeakRef(node), label, command, hint };
  if (titled.length >= titledSweep) { titled = titled.filter(each => each.ref.deref()); titledSweep = Math.max(64, titled.length * 2); }
  titled.push(item);
  drawTitle(item, node);
}
on('keys', () => {
  titled = titled.filter(item => {
    const node = item.ref.deref();
    if (node) drawTitle(item, node);
    return Boolean(node);
  });
});
function partsOf(leaf) {
  let parts = paneParts.get(leaf);
  if (parts) return parts;
  const strip = el('div', { class: 'pane-tabs', role: 'tablist', 'aria-label': 'Tabs' });
  const tools = el('div', { class: 'pane-tools' });
  // Tab bar layout: tabs followed immediately by `+`, then right-aligned controls consistent across every pane: active
  // tab tools, Restore (when maximized), Split (when room permits), and ⋯ last.
  // A button that opens a menu opens it on a right-click too, so that one is never a dead end (the sidebar's Add project).
  const plus = el('button', { type: 'button', class: 'icon-btn pane-new', 'aria-label': 'New tab', onclick: event => newTabMenu(event.currentTarget, leaf.id),
    oncontextmenu: event => { event.preventDefault(); newTabMenu(event.currentTarget, leaf.id); } }, icon('plus'));
  titleOf(plus, 'New tab', 'tab.new');
  const restore = el('button', { type: 'button', class: 'icon-btn pane-restore', hidden: true, 'aria-label': 'Restore pane', onclick: () => restorePanes() }, icon('restore'));
  titleOf(restore, 'Restore pane', 'view.full');
  // Split acts on this pane's front tab: a terminal or browser tab opens a fresh one in a new pane beside, a pane with more
  // tabs moves its front tab into a new pane, and a pane holding one other tab opens what Settings' "Split opens" names
  // (`splitDefault`: New terminal unless chosen, as Orca's split button opens a terminal). ⌥ splits down, as VS Code's
  // Split Editor does. Its right-click is the Split menu at the pointer (`splitMenu`), as Codex's New tab lists the kinds
  // of tab on its right-click.
  const split = el('button', { type: 'button', class: 'icon-btn pane-split', hidden: true, 'aria-label': 'Split right',
    onclick: event => {
      const id = frontOf(leaf);
      if (!id) return;
      const side = event.altKey ? 'down' : 'right';
      if (canMoveSplit(leaf)) splitTab(id, side);
      else splitDefault(event.currentTarget, leaf, side);
    },
    oncontextmenu: event => { event.preventDefault(); if (frontOf(leaf)) splitMenu(event, leaf, event.altKey ? 'down' : 'right'); } }, icon('split'));
  titleOf(split, 'Split right', 'tab.split-right', SPLIT_HINT);
  // Maximize pane (⋯, ⇧⌘F) and Restore expand a pane in place rather than hiding panes.
  const paneMenu = anchor => {
    const id = frontOf(leaf);
    if (id && tabRecords.has(id)) tabMenu(anchor, id, { pane: true });
  };
  const more = el('button', { type: 'button', class: 'icon-btn pane-more', 'aria-label': 'More actions', 'aria-haspopup': 'menu', onclick: event => paneMenu(event.currentTarget),
    oncontextmenu: event => { event.preventDefault(); paneMenu(event.currentTarget); } }, icon('more'));
  more.title = 'More actions';
  strip.append(plus);
  const row = el('div', { class: 'pane-row' }, strip, el('div', { class: 'pane-end' }, tools, restore, split, more));
  const bodies = el('div', { class: 'pane-bodies' });
  const node = el('div', { class: 'pane', role: 'group', 'aria-label': 'Pane', dataset: { pane: leaf.id } }, row, bodies);
  const noteFocus = event => {
    const layout = currentLayout();
    if (!leavesOf(layout.root).includes(leaf)) return;
    if (event?.type === 'pointerdown' && document.activeElement instanceof HTMLElement && !node.contains(document.activeElement) && document.activeElement.closest?.('.pane')) {
      document.activeElement.blur();
    }
    touch(layout, leaf, event?.type === 'pointerdown' ? leaf : null);
  };
  node.addEventListener('focusin', noteFocus);
  node.addEventListener('pointerdown', noteFocus, true);
  // Translate vertical wheel scrolling into horizontal scrolling across the tab strip.
  strip.addEventListener('wheel', event => {
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    event.preventDefault();
    strip.scrollLeft += event.deltaY;
  }, { passive: false });
  strip.addEventListener('scroll', () => markEnds(strip), { passive: true });
  // A row given another width (the + at its end shown or hidden with it, frame.css) keeps its front tab in view.
  new ResizeObserver(() => {
    const front = strip.querySelector(':scope > .pane-tab[aria-selected="true"]');
    if (front) revealTab(strip, front); else markEnds(strip);
  }).observe(strip);
  new MutationObserver(() => markEnds(strip)).observe(strip, { childList: true });
  parts = { node, row, strip, tools, plus, restore, split, more, bodies, shownFront: null };
  paneParts.set(leaf, parts);
  return parts;
}
// The width each pane last had, by which a pane given another one reveals its front tab again (`placePanes`).
const revealedAt = new WeakMap();
// Scroll the active tab fully into view while leaving a hint of adjacent overflow tabs visible under the fade
// (`markEnds`); if a tab is wider than the strip, align its start so the beginning of its title stays readable.
const FADE = 24;
function revealTab(strip, item) {
  // Its place in the row's scrolled content, measured against the row itself: `offsetLeft` counts from the row's offset
  // parent, which the ‹ before the row moves.
  const left = item.getBoundingClientRect().left - strip.getBoundingClientRect().left - strip.clientLeft + strip.scrollLeft;
  const right = left + item.offsetWidth;
  const held = strip.querySelector(':scope > .pane-new')?.offsetWidth || 0;
  const room = strip.clientWidth - held;
  // The slivers beside it take only the room the tab leaves (a tab is never wider than the row, frame.css).
  const spare = Math.max(0, room - (right - left));
  const before = item.previousElementSibling?.classList.contains('pane-tab') ? Math.min(FADE, spare) : 0;
  const after = item.nextElementSibling?.classList.contains('pane-tab') ? Math.min(FADE, spare - before) : 0;
  if (!item.previousElementSibling?.classList.contains('pane-tab') && right <= room) strip.scrollLeft = 0;
  else if (left - before < strip.scrollLeft || right - left > room) strip.scrollLeft = left - before;
  else if (right + after > strip.scrollLeft + room) strip.scrollLeft = right + after - room;
  markEnds(strip);
}
// B2 (two side chats in a side pane: the first out of sight, nothing saying so): where tabs are out of sight, that end of
// the row fades, as Orca's tab strip does (`tab-strip-scroll-metrics.ts` `getTabStripScrollMaskClassName`, `main.css`
// `.terminal-tab-strip--fade-start`, `--fade-end`, 1.5rem); the + held at the row's end stays whole (`--held`, frame.css).
function markEnds(strip) {
  const held = strip.querySelector(':scope > .pane-new')?.offsetWidth || 0;
  const box = strip.getBoundingClientRect();
  const tabs = [...strip.querySelectorAll(':scope > .pane-tab')].map(tab => ({ box: tab.getBoundingClientRect(), front: tab.getAttribute('aria-selected') === 'true' }));
  const end = box.right - held;
  const before = tabs.some(tab => tab.box.left < box.left - 1);
  const after = tabs.some(tab => tab.box.right > end + 1);
  // The fade falls on a tab cut at that end, never on the tab in front, whose mark and × stay plain.
  strip.classList.toggle('fade-start', tabs.some(tab => !tab.front && tab.box.left < box.left - 1 && tab.box.right > box.left + 1));
  strip.classList.toggle('fade-end', tabs.some(tab => !tab.front && tab.box.right > end + 1 && tab.box.left < end - 1));
  strip.style.setProperty('--held', `${held}px`);
  strip.classList.toggle('overflowing', before || after);
}
function mountBody(record) {
  if (record.mounted) return;
  record.mounted = true;
  try {
    Promise.resolve(record.mount?.(record.body)).then(dispose => { record.dispose = typeof dispose === 'function' ? dispose : null; }, fail);
  } catch (error) { fail(error); }
}
function disposeTools(record) {
  if (!record.toolsHost) return;
  const dispose = record.toolsDispose;
  record.toolsHost = null;
  record.toolsDispose = null;
  try { dispose?.(); } catch (error) { fail(error); }
}
// ---- Preserving tab scroll positions across pane moves ---------------------------------------------------------------
// Reparenting a tab body across panes (`renderPanes`) resets scroll offsets in WebKit and Chromium, and hidden moves
// discard scroll state (WebKit lacks `Element.moveBefore`, so one path handles both engines). Track scroll offsets as
// scroll events occur inside each `.tab-body` (terminals, step output, etc.) and restore them once laid out in the new
// pane (`putScrollsBack`), keeping elements pinned to the bottom at the bottom and restoring explicit offsets elsewhere.
// An element that keeps its own place by what it shows (a conversation, by the message and the text at its top or its
// end: `conversation.js` `placeAsLeft`, `final-conversation/side.js` `putBack`; a file's editor, by its line at the top
// or its end: `editor.js`) is marked `data-keeps-place`: the panes record nothing of it and put nothing back, and tell it
// the move is over with a `tab-moved` event once its body is laid out, so that its place has one keeper, read from the
// text it shows, which a pane of another width makes another height.
const scrollsSeen = new WeakMap();
const scrollsOwed = new Set();
function watchScrolls(host) {
  host.addEventListener('scroll', event => {
    const node = event.target;
    const body = node instanceof Element && !node.hasAttribute('data-keeps-place') ? node.closest('.tab-body') : null;
    if (!body) return;
    let seen = scrollsSeen.get(body);
    if (!seen) scrollsSeen.set(body, (seen = new Map()));
    if (!node.scrollTop && !node.scrollLeft) { seen.delete(node); return; }
    // A new element seen: those no longer in the tab (drawn again, gone) are let go.
    if (!seen.has(node)) for (const old of seen.keys()) if (!body.contains(old)) seen.delete(old);
    seen.set(node, { top: node.scrollTop, left: node.scrollLeft, end: node.scrollHeight - node.scrollTop - node.clientHeight <= 1 });
  }, { capture: true, passive: true });
}
function putScrollsBack() {
  for (const body of scrollsOwed) {
    if (!body.isConnected) { scrollsOwed.delete(body); continue; }
    // Hidden (a tab behind another, a pane out of view): when it shows.
    if (!body.getClientRects().length) continue;
    scrollsOwed.delete(body);
    const seen = scrollsSeen.get(body);
    for (const [node, { top, left, end }] of seen || []) {
      if (!body.contains(node)) { seen.delete(node); continue; }
      const to = end ? node.scrollHeight - node.clientHeight : top;
      if (node.scrollTop !== to) node.scrollTop = to;
      if (node.scrollLeft !== left) node.scrollLeft = left;
    }
    for (const keeper of body.querySelectorAll('[data-keeps-place]')) keeper.dispatchEvent(new Event('tab-moved'));
  }
}
function renderPanes() {
  const host = hostOfPanes();
  if (!host) return;
  // A body moved into another pane's element (the chat's, when another chat comes on screen) drops the focus it holds;
  // it gets it back below, so that ⌘N from the composer leaves typing in the new chat's composer, as before panes.
  const had = document.activeElement;
  const layout = currentLayout();
  document.getElementById('shell')?.classList.toggle('workspace-full', layout.view === 'full');
  const leaves = leavesOf(layout.root);
  const kept = new Set();
  const wantTools = new Map();
  for (const leaf of leaves) {
    const parts = partsOf(leaf);
    kept.add(parts.node);
    if (parts.node.parentNode !== host) host.append(parts.node);
    const visible = shownLeaf(leaf);
    parts.node.hidden = !visible;
    parts.split.hidden = !canSplit(leaf);
    splitPopup(leaf);
    parts.restore.hidden = !(layout.view === 'full' && visible);
    // A closed chat tab stays laid out hidden underneath so its scroll and state survive reopening.
    for (const entry of leaf.tabs) if (entry.closed) tabRecords.get(entry.id)?.body.classList.add('behind');
    const live = liveIn(leaf).map(entry => tabRecords.get(entry.id));
    const items = [...live.map(record => record.item), parts.plus];
    const strip = parts.strip;
    if (items.length !== strip.children.length || items.some((item, at) => strip.children[at] !== item)) {
      // Reconcile the tab strip in place rather than `replaceChildren`, which empties the strip and resets `scrollLeft`
      // back to the first tab whenever tabs are reordered, opened, or closed in an overflowing strip.
      const scrollBefore = strip.scrollLeft;
      const focused = strip.contains(document.activeElement) ? document.activeElement : null;
      const keep = new Set(items);
      for (const child of [...strip.children]) if (!keep.has(child)) child.remove();
      let cursor = strip.firstChild;
      for (const item of items) {
        if (cursor === item) { cursor = cursor.nextSibling; continue; }
        strip.insertBefore(item, cursor);
      }
      if (strip.scrollLeft !== scrollBefore) strip.scrollLeft = scrollBefore;
      if (focused && document.activeElement !== focused && strip.contains(focused)) focused.focus({ preventScroll: true });
      markEnds(strip);
    }
    const front = frontOf(leaf);
    for (const record of live) {
      if (record.body.parentNode !== parts.bodies) {
        // Moved within these panes, it keeps its scrolls (`putScrollsBack`); the chat's own body going into another chat's
        // panes is that chat's, put where it was left by the conversation (`placeAsLeft`), and what was seen of the last
        // goes.
        if (record.shownIn === layout) scrollsOwed.add(record.body);
        else scrollsSeen.delete(record.body);
        parts.bodies.append(record.body);
      }
      record.shownIn = layout;
      const inFront = record.id === front;
      record.item.setAttribute('aria-selected', String(inFront));
      record.item.tabIndex = inFront ? 0 : -1;
      if (record.kind === 'chat') {
        record.body.classList.toggle('behind', !inFront);
        // With chats beside one another, each but the one in focus is marked, so that what acts on the composer in focus
        // finds that one (`media.js`), and drawn dimmed, so that the one in focus is seen (`styles.css`).
        record.body.classList.toggle('chat-away', Boolean(activeScope) && record !== chatRecord);
      } else record.body.hidden = !inFront;
    }
    const record = front ? tabRecords.get(front) : null;
    if (record?.tools) wantTools.set(record, parts.tools);
    if (parts.shownFront !== front) {
      parts.shownFront = front;
      if (record) record.frontedAt = ++frontClock;
      if (record && visible) requestAnimationFrame(() => revealTab(parts.strip, record.item));
    }
    if (record && visible) mountBody(record);
  }
  for (const child of [...host.children]) if (child.classList.contains('pane') && !kept.has(child)) child.remove();
  // Mount the active tab's controls at the right end of its pane's tab strip.
  for (const record of tabRecords.values()) {
    const want = wantTools.get(record) || null;
    if (record.toolsHost && record.toolsHost !== want) disposeTools(record);
    if (want && !record.toolsHost) {
      const place = el('div', { class: 'pane-tool' });
      want.append(place);
      let dispose = null;
      try { dispose = record.tools(place); } catch (error) { fail(error); }
      record.toolsHost = want;
      record.toolsDispose = () => { if (typeof dispose === 'function') dispose(); place.remove(); };
    }
  }
  if (document.activeElement === document.body && host.contains(had)) had.focus({ preventScroll: true });
  placePanes();
  putScrollsBack();
  drawNothingOpen(host, leaves.some(shownLeaf));
  rescueFocus();
  markFocusedPane();
}
// Mark the active pane across all split panes (`panes-split` on `#panes`, `pane-focused` on the active `.pane`) so
// split views always show which pane holds focus; single-pane views stay unmarked.
function markFocusedPane(preferred = null) {
  const host = hostOfPanes();
  if (!host) return;
  const layout = currentLayout();
  const leaves = leavesOf(layout.root);
  const split = leaves.filter(shownLeaf).length > 1;
  host.classList.toggle('panes-split', split);
  const active = split ? (preferred && shownLeaf(preferred) ? preferred : keyPane()) : null;
  for (const leaf of leaves) paneParts.get(leaf)?.node.classList.toggle('pane-focused', Boolean(active && leaf === active));
}
// Empty center state when all tabs are closed: quick actions to reopen the chat, a terminal, or a file.
let nothingOpen = null;
function drawNothingOpen(host, any) {
  if (any || !state.project) { if (nothingOpen) nothingOpen.hidden = true; return; }
  if (!nothingOpen) nothingOpen = el('div', { class: 'panes-empty' });
  if (nothingOpen.parentNode !== host) host.append(nothingOpen);
  nothingOpen.hidden = false;
  const own = scopes.length ? ownOf(scopes[0]) : state;
  const title = own.chatId ? (own.chat?.id === own.chatId && own.chat?.title) || chatSummary(own.chatId)?.title || 'Chat' : 'New chat';
  const chatWords = nothingOpen.querySelector(':scope > [data-empty-action="chat"] > .panes-empty-words');
  if (chatWords && chatWords.textContent !== title) chatWords.textContent = title;
  const action = (id, mark, words, key, run) => el('button', { type: 'button', class: 'panes-empty-action', dataset: { emptyAction: id }, onclick: run },
    icon(mark), el('span', { class: 'panes-empty-words' }, words), key ? el('kbd', { class: 'menu-key' }, key) : null);
  keepSame(nothingOpen, [
    action('chat', 'chat', title, null, () => { if (activeScope && activeScope !== scopes[0]) focusScope(scopes[0]); reopenChat(); poly.composer?.focus?.(); }),
    action('terminal', 'terminal', 'New terminal', commands.keyLabel('terminal.new'), () => commands.run('terminal.new')),
    ...(registry.has('file.new') ? [action('file-new', 'file-plus', 'New file', commands.keyLabel('file.new'), () => commands.run('file.new'))] : []),
    action('file-open', 'file', 'Open file…', commands.keyLabel('file.find'), () => commands.run('file.find')),
  ]);
}
// Top-row pane strips double as the draggable window title bar (`data-drag`) with fixed window control overlays
// (`shell.js` `makeHeader`): left group (`bar.lead`) when sidebar is hidden, Run/Actions/terminal toggle (`bar.end`) at
// top right of the grid, and right-panel toggle (`bar.corner`) at the window's top-right corner. Rather than reparenting
// controls on split/close/drag, top strips reserve matching inset variables (`--bar-lead`, `--bar-end`, `--bar-corner`).
let bar = null;
let barWatch = null;
function watchBar() {
  barWatch?.disconnect();
  if (!bar) return;
  const shellNode = document.getElementById('shell');
  const measure = () => {
    // Shown: laid out at all (`getClientRects`), as the panel's toggle, fixed at the window's corner, has no `offsetParent`.
    const width = node => (node && !node.hidden && node.getClientRects().length ? Math.ceil(node.getBoundingClientRect().width) : 0);
    for (const [name, node] of [['lead', bar.lead], ['end', bar.end], ['corner', bar.corner]]) shellNode?.style.setProperty(`--bar-${name}`, `${width(node)}px`);
    // The left group is laid out while hidden (frame.css), so that its room is known before the sidebar gives way to
    // it: from the grid's left edge, past the traffic lights in the app, to its end.
    const from = bar.lead?.parentNode?.getBoundingClientRect().left ?? 0;
    const lead = bar.lead?.offsetParent ? Math.max(0, Math.ceil(bar.lead.getBoundingClientRect().right - from)) : 0;
    const next = { lead, end: width(bar.end), corner: width(bar.corner) };
    if (next.lead === barRoom.lead && next.end === barRoom.end && next.corner === barRoom.corner) return;
    Object.assign(barRoom, next);
    // After this observer's turn, so that what the new room moves is not measured again in the same frame.
    requestAnimationFrame(() => { placePanes(); emit('layout'); });
  };
  // What changes a group's width is measured at once, before the frame is laid out, so that the rows and the right
  // panel's head under the groups take the room they leave in that same frame: a control put in a group or taken out
  // (Compare, `compare.js`), a group or one of its controls shown or hidden (`shell.js` `makeHeader`; the left group
  // keeps its size while hidden, frame.css, so that is heard only here), and the right panel shown or hidden, by its own
  // toggle or by full view coming or going (`renderPanes`, `workspace-full`), which gives the grid's group its right
  // padding or takes it (frame.css). Their writers write only what changed; of the frame's other classes none is heard.
  const full = () => Boolean(shellNode?.classList.contains('workspace-full'));
  const shown = new MutationObserver(records => {
    if (records.some(record => record.target !== shellNode || /(^|\s)workspace-full(\s|$)/.test(record.oldValue || '') !== full())) measure();
  });
  for (const node of [bar.lead, bar.end, bar.corner]) if (node) shown.observe(node, { attributes: true, attributeFilter: ['hidden'], childList: true, subtree: true });
  const panel = document.getElementById('panel-right');
  if (panel) shown.observe(panel, { attributes: true, attributeFilter: ['hidden'] });
  if (shellNode) shown.observe(shellNode, { attributes: true, attributeFilter: ['class'], attributeOldValue: true });
  // A size no write of the page's changes (a font as it loads) is measured in the next frame, never in this observer's
  // turn: the room written there resizes the right panel's head, at the groups' own depth and already given its size in
  // that turn, which the browser then holds to the next frame and reports as a ResizeObserver loop (`fitTabs` a frame late).
  let later = 0;
  const resized = new ResizeObserver(() => { later ||= requestAnimationFrame(() => { later = 0; measure(); }); });
  for (const node of [bar.lead, bar.end, bar.corner]) if (node) resized.observe(node, { box: 'border-box' });
  barWatch = { disconnect: () => { resized.disconnect(); shown.disconnect(); cancelAnimationFrame(later); later = 0; } };
  measure();
}
function placeBar(boxes) {
  if (!bar) return;
  const empty = document.getElementById('shell')?.classList.contains('empty');
  const top = [...boxes].filter(([, box]) => box.y === 0).map(([leaf, box]) => ({ leaf, box }));
  const first = top.reduce((best, item) => (!best || item.box.x < best.box.x ? item : best), null);
  const last = top.reduce((best, item) => (!best || item.box.x + item.box.w > best.box.x + best.box.w ? item : best), null);
  for (const leaf of leavesOf(currentLayout().root)) {
    const parts = paneParts.get(leaf);
    if (!parts) continue;
    const atTop = top.some(item => item.leaf === leaf);
    parts.row.classList.toggle('pane-row-top', atTop);
    parts.row.classList.toggle('pane-row-first', Boolean(first && first.leaf === leaf));
    parts.row.classList.toggle('pane-row-last', Boolean(last && last.leaf === leaf));
    if (atTop) parts.row.setAttribute('data-drag', ''); else parts.row.removeAttribute('data-drag');
  }
  document.getElementById('shell')?.classList.toggle('bar-home', Boolean(empty || !first || !last));
}
// The focus does not stay in what went out of view: it goes to the tab now in front of its pane, else the composer.
function rescueFocus() {
  const host = hostOfPanes();
  const active = document.activeElement;
  if (!host || !active || !host.contains(active) || !active.closest('.pane[hidden], .tab-body[hidden], .tab-body.behind')) return;
  if (shell.phone) { active.blur(); return; }
  const leaf = focusedPane();
  const front = leaf && shownLeaf(leaf) ? frontOf(leaf) : null;
  const item = front ? tabRecords.get(front)?.item : null;
  if (item?.offsetParent) focusTab(front);
  else if (!chatRecord.body.classList.contains('behind')) poly.composer?.focus?.();
  else active.blur();
}

// Minimum pane dimensions (`CHAT_LEAST` 320×160, `LEAST_SIZE` 200×120): panes scale proportionally until one reaches its
// minimum, then the sibling yields; below the combined minimum both scale proportionally to their minimums so panes never
// overlap (`splitLeaf` merges into the existing pane instead of creating an overlapping split).
// Top-row panes also add the reserved width of fixed window controls (`bar.lead`, `bar.end`, `bar.corner`) plus
// `ROW_LEAST` (216 px: one 144 px minimum tab + `+` + `⋯` + 8 px padding) so narrow windows fold sidebars or splits
// (`shell.js` `fit`, `crowdedSplit`) before truncating tab labels away.
const ROW_LEAST = 216;
// A chat's row keeps room for the chat tab's own tool as well, Resume in terminal (shell.js `drawCli`: a 28 px button and
// its 4 px gap), so that the window's controls over the chat's row never hide it (frame.css, the narrow row: shown from
// 240 px of row, `ROW_LEAST` and this less the padding).
const CHAT_TOOL = 32;
const rowLeast = leaf => (chatIn(leaf) ? ROW_LEAST + CHAT_TOOL : ROW_LEAST);
// The room each group takes from the grid's edge, measured (`watchBar`); `leadAs`, while `tabs.least({ lead })` asks
// how the grid would be with the left group shown or not; `roomAs` false, while `tabs.least({ controls: false })` asks
// for the panes' own least, without the groups' room.
const barRoom = { lead: 0, end: 0, corner: 0 };
let leadAs = null;
let roomAs = true;
// The right panel shut for the window's controls: hidden, or an open panel full view hides (styles.css `workspace-full`),
// as frame.css has it: the grid's group then stands before the corner's toggle.
const panelShut = () => Boolean(panelParts.right?.host.hidden) || Boolean(document.getElementById('shell')?.classList.contains('workspace-full'));
// Where a node of the tree `root` (the current layout's, else a copy, `unfoldedRoot`) stands: at the grid's top, its
// left, its right (one outside the tree: all three).
function edgesOf(node, root = currentLayout().root) {
  const edges = { top: true, left: true, right: true };
  for (let child = node, parent = parentOf(root, node); parent; child = parent, parent = parentOf(root, parent)) {
    if (!shownNode(parent.a) || !shownNode(parent.b)) continue;
    const first = parent.a === child;
    if (parent.dir === 'column') { if (!first) edges.top = false; } else if (first) edges.right = false; else edges.left = false;
  }
  return edges;
}
function leastAt(base, edges, row = ROW_LEAST) {
  if (!edges.top || !bar || !roomAs) return base;
  const leadShown = leadAs ?? Boolean(bar.lead && !bar.lead.hidden);
  const lead = edges.left && leadShown ? barRoom.lead : 0;
  const end = edges.right ? barRoom.end + (panelShut() ? barRoom.corner : 0) : 0;
  return lead || end ? Math.max(base, row + lead + end) : base;
}
// Minimum size of the contiguous same-axis chain holding `leaf` after inserting a new pane at `side`, accounting for
// top-row window controls (`edgesOf`, `barRoom`).
function splitChainNeed(layout, leaf, side, kind = 'file') {
  const dir = axisOf(side);
  const simulated = copyTree(layout.root);
  const target = paneById({ root: simulated }, leaf.id);
  if (!target) return null;
  const freshKind = kind === 'chat' || kind === 'agent' ? kind : 'file';
  const freshId = '__split_probe__';
  const fresh = { id: '__split_probe_pane__', tabs: [{ id: freshId, kind: freshKind }], front: freshId, hidden: false };
  const before = side === 'left' || side === 'up';
  const split = { dir, a: before ? fresh : target, b: before ? target : fresh, fixed: before ? 'a' : 'b', share: 0.5 };
  let root = simulated;
  if (simulated === target) {
    root = split;
  } else {
    const parent = parentOf(simulated, target);
    if (!parent) return null;
    if (parent.a === target) parent.a = split; else parent.b = split;
  }
  const chain = sameAxisChainRoot(root, split, dir);
  tabRecords.set(freshId, { id: freshId, kind: freshKind });
  try {
    return dir === 'row' ? leastWidth(chain, root) : leastHeight(chain);
  } finally {
    tabRecords.delete(freshId);
  }
}
function leastWidth(node, root = currentLayout().root) {
  if (!shownNode(node)) return 0;
  if (node.tabs) return leastAt(sessionIn(node) ? CHAT_LEAST.row : LEAST_SIZE.row, edgesOf(node, root), rowLeast(node));
  const a = leastWidth(node.a, root);
  const b = leastWidth(node.b, root);
  return node.dir === 'row' ? a + b : Math.max(a, b);
}
function leastHeight(node) {
  if (!shownNode(node)) return 0;
  if (node.tabs) return sessionIn(node) ? CHAT_LEAST.column : LEAST_SIZE.column;
  const a = leastHeight(node.a);
  const b = leastHeight(node.b);
  return node.dir === 'column' ? a + b : Math.max(a, b);
}
function placeNode(node, box, out, root = node, dry = false) {
  if (!shownNode(node)) return;
  if (node.tabs) { out.boxes.set(node, { ...box }); return; }
  const showA = shownNode(node.a);
  const showB = shownNode(node.b);
  if (!showA || !showB) { placeNode(showA ? node.a : node.b, box, out, root, dry); return; }
  const row = node.dir === 'row';
  const first = node.fixed === 'a';
  const fixed = first ? node.a : node.b;
  const flex = first ? node.b : node.a;
  const total = row ? box.w : box.h;
  const fixedLeast = row ? leastWidth(fixed, root) : leastHeight(fixed);
  const flexLeast = row ? leastWidth(flex, root) : leastHeight(flex);
  const fits = total >= fixedLeast + flexLeast;
  // A split not laid out before (a new pane at its px size, a tree kept before shares) shows that size, held to the
  // least sizes as ever, and keeps the share it comes to: VS Code saves its views' proportions from their sizes once
  // they are laid out (`splitview.ts` `saveProportions`, after `addView`'s layout and in its constructor).
  if (!dry && typeof node.share !== 'number' && fits && total > 0) {
    node.share = Math.max(fixedLeast, Math.min(node.size, total - flexLeast)) / total;
    delete node.size;
    saveLayouts();
  }
  // Each side its share of the room while the two fit, held to its least (VS Code's `layout`: `clamp(proportion * size,
  // minimumSize, maximumSize)`); below that, each its share in proportion to its least. Only the person's acts change a
  // share (`paneDivider`), never a layout, so that narrowing to the least sizes and widening back brings the same split
  // (VS Code saves proportions at a sash's end, never in `layout`).
  const share = typeof node.share === 'number' ? node.share : (total > 0 ? node.size / total : 0.5);
  const size = fits ? Math.max(fixedLeast, Math.min(Math.round(share * total), total - flexLeast))
    : Math.round(total * fixedLeast / Math.max(1, fixedLeast + flexLeast));
  const start = row ? box.x : box.y;
  const at = first ? start : start + total - size;
  const fixedBox = row ? { x: at, y: box.y, w: size, h: box.h } : { x: box.x, y: at, w: box.w, h: size };
  const flexBox = row
    ? { x: first ? start + size : start, y: box.y, w: total - size, h: box.h }
    : { x: box.x, y: first ? start + size : start, w: box.w, h: total - size };
  placeNode(flex, flexBox, out, root, dry);
  placeNode(fixed, fixedBox, out, root, dry);
  const bounds = [Math.min(fixedLeast, size), Math.max(Math.min(fixedLeast, size), total - flexLeast)];
  out.dividers.push({ node, row, line: first ? at + size : at, box, bounds, size });
}
// Responsive split folding for arbitrary 1..N pane trees: when the viewport narrows below a split's combined minimum
// size, fold one minimal crowded branch into its adjacent kept leaf (preserving the chat's branch whenever present) and
// record the exact split geometry in `layout.folds` so widening or switching back restores every pane and width intact.
// Folding never overwrites the persisted unfolded layout (`saveLayouts` writes `unfoldAll(layout)`), and switching away
// while tabs detach never clears `layout.folds`.
function crowdedSplit(layout, boxes) {
  const chat = chatPaneOf(layout);
  let best = null;
  const walk = (node, depth) => {
    if (!node || node.tabs) return;
    walk(node.a, depth + 1);
    walk(node.b, depth + 1);
    if (!shownNode(node.a) || !shownNode(node.b)) return;
    const seen = leavesOf(node).map(leaf => boxes.get(leaf)).filter(Boolean);
    if (!seen.length) return;
    const row = node.dir === 'row';
    const start = Math.min(...seen.map(item => (row ? item.x : item.y)));
    const total = Math.max(...seen.map(item => (row ? item.x + item.w : item.y + item.h))) - start;
    const need = row ? leastWidth(node.a, layout.root) + leastWidth(node.b, layout.root) : leastHeight(node.a) + leastHeight(node.b);
    if (!(total > 0 && total < need)) return;
    const aHasChat = Boolean(chat && leavesOf(node.a).includes(chat));
    const bHasChat = Boolean(chat && leavesOf(node.b).includes(chat));
    const kept = bHasChat && !aHasChat ? node.b : node.a;
    const other = kept === node.a ? node.b : node.a;
    const otherLeaves = leavesOf(other).filter(shownLeaf).length;
    if (!otherLeaves) return;
    // Fold the smallest crowded branch first (1 leaf before multi-pane subtrees), breaking ties outermost-first so
    // an N-pane row folds cleanly from the far end one pane at a time (N -> N-1 -> ... -> 1) regardless of tree nesting.
    if (!best || otherLeaves < best.otherLeaves || (otherLeaves === best.otherLeaves && depth < best.depth)) {
      best = { node, kept, other, otherLeaves, depth };
    }
  };
  walk(layout.root, 0);
  return best;
}
function foldTargetLeaf(kept, keptSide, chat) {
  const visible = leavesOf(kept).filter(shownLeaf);
  if (!visible.length) return chat && leavesOf(kept).includes(chat) ? chat : leavesOf(kept)[0] || null;
  if (visible.length === 1) return visible[0];
  return keptSide === 'a' ? visible.at(-1) : visible[0];
}
const shapeOf = node => (node.tabs ? node.id : [node.dir, shapeOf(node.a), shapeOf(node.b)]);
const sameShape = (x, y) => JSON.stringify(x) === JSON.stringify(y);
const packNode = node => (node.tabs ? { id: node.id, front: node.front ?? null, hidden: Boolean(node.hidden), tabs: node.tabs.map(entry => entry.id) }
  : { dir: node.dir, fixed: node.fixed, ...sizing(node), a: packNode(node.a), b: packNode(node.b) });
const packedIds = node => (node.tabs ? node.tabs : [...packedIds(node.a), ...packedIds(node.b)]);
// Undoes one fold `memory` in `root` using persisted tab slots (independent of whether detached off-screen tabs have
// finished remounting into `tabRecords`), restoring exact split direction, fixed side, and proportional share.
function undoFold(root, memory) {
  if (!sameShape(shapeOf(root), memory.shape)) return null;
  const targetId = memory.target || memory.chat;
  const target = leavesOf(root).find(leaf => leaf.id === targetId);
  if (!target) return null;
  const entries = packedIds(memory.other).map(id => target.tabs.find(entry => entry.id === id));
  if (entries.some(entry => !entry)) return null;
  let kept = target;
  while (kept && !sameShape(shapeOf(kept), memory.keptShape)) kept = parentOf(root, kept);
  if (!kept) return null;
  const unpack = node => (node.tabs ? { id: node.id, front: node.front, hidden: node.hidden, tabs: node.tabs.map(id => entries.find(entry => entry.id === id)) }
    : { dir: node.dir, fixed: node.fixed, ...sizing(node), a: unpack(node.a), b: unpack(node.b) });
  const other = unpack(memory.other);
  const split = { dir: memory.dir, fixed: memory.fixed, ...sizing(memory), a: memory.keptSide === 'a' ? kept : other, b: memory.keptSide === 'a' ? other : kept };
  const parent = parentOf(root, kept);
  if (parent) { if (parent.a === kept) parent.a = split; else parent.b = split; }
  target.tabs = target.tabs.filter(entry => !entries.includes(entry));
  return { root: parent ? root : split, split, target, kept, other, entries };
}
// A copy of a tree, each pane with its own list of the same tabs, for a fold undone without touching the panes.
const copyTree = node => (node.tabs ? { ...node, tabs: [...node.tabs] } : { ...node, a: copyTree(node.a), b: copyTree(node.b) });
function unfoldAll(layout) {
  if (!layout.folds?.length) return layout.root;
  let root = copyTree(layout.root);
  for (let at = layout.folds.length - 1; at >= 0; at -= 1) {
    const undone = undoFold(root, layout.folds[at]);
    if (!undone) return at === layout.folds.length - 1 ? layout.root : root;
    root = undone.root;
  }
  return root;
}
function unfoldedRoot(layout) {
  if (!layout.folds?.length || ['chat', 'full'].includes(layout.view)) return layout.root;
  return unfoldAll(layout);
}
// Checks whether any live fold can unfold now without re-crowding the resulting tree. Walks down from the top of
// `layout.folds` so a fold holding only dead, archived, or still-loading slots (0 px when unfolded) never gates live
// folds underneath it, while still waiting untouched when no folded tab has remounted yet during a session switch.
function restorable(layout, hostBox) {
  if (!layout.folds?.length || !hostBox?.w || !hostBox?.h) return null;
  let root = copyTree(layout.root);
  for (let at = layout.folds.length - 1; at >= 0; at -= 1) {
    const undone = undoFold(root, layout.folds[at]);
    if (!undone) { layout.folds.splice(0, at + 1); return null; }
    root = undone.root;
    if (!shownNode(undone.other)) continue;
    const probe = { boxes: new Map(), dividers: [] };
    placeNode(root, hostBox, probe, root, true);
    if (crowdedSplit({ ...layout, root }, probe.boxes)) return null;
    return layout.folds.length - at;
  }
  return null;
}
function restoreOneFold(layout) {
  const memory = layout.folds?.at(-1);
  if (!memory) return false;
  const undone = undoFold(layout.root, memory);
  if (!undone) { layout.folds = []; return false; }
  const { root, target, other } = undone;
  for (const leaf of leavesOf(other)) if (!leaf.tabs.some(entry => entry.id === leaf.front)) leaf.front = leaf.tabs[0]?.id ?? null;
  const prevFront = memory.targetFront ?? memory.chatFront;
  if (target.tabs.some(entry => entry.id === prevFront)) target.front = prevFront;
  else if (!target.tabs.some(entry => entry.id === target.front)) target.front = liveIn(target)[0]?.id ?? null;
  layout.root = root;
  layout.folds.pop();
  return true;
}
function restoreFold(layout, count, { quiet = false } = {}) {
  let restored = false;
  for (let step = 0; step < count; step += 1) {
    if (!restoreOneFold(layout)) break;
    restored = true;
  }
  if (restored && !quiet) changed();
  return restored;
}
// Settle all crowded splits or all restorable folds in one pass so arbitrary N-pane layouts fold/unfold cleanly without
// stalling. Each fold removes at least one leaf and each restore pops one fold, so both loops always terminate.
function settlePanes() {
  foldTimer = 0;
  const host = hostOfPanes();
  const layout = currentLayout();
  if (!host?.clientWidth || !host.clientHeight || ['chat', 'full'].includes(layout.view)) return;
  const hostBox = { x: 0, y: 0, w: host.clientWidth, h: host.clientHeight };
  const measure = () => {
    const out = { boxes: new Map(), dividers: [] };
    placeNode(layout.root, hostBox, out);
    return out;
  };
  let mutated = false;
  for (let limit = leavesOf(layout.root).length; limit > 0; limit -= 1) {
    const out = measure();
    if (!crowdedSplit(layout, out.boxes)) break;
    if (!foldCrowded(layout, out.boxes, { quiet: true })) break;
    mutated = true;
  }
  if (!mutated) {
    for (let limit = layout.folds?.length || 0; limit > 0; limit -= 1) {
      const back = restorable(layout, hostBox);
      if (!back) break;
      restoreFold(layout, back, { quiet: true });
      mutated = true;
    }
  }
  if (mutated) changed();
}
function foldCrowded(layout, boxes, { quiet = false } = {}) {
  const crowded = crowdedSplit(layout, boxes);
  const chat = chatPaneOf(layout);
  if (!crowded) return false;
  const keptSide = crowded.node.a === crowded.kept ? 'a' : 'b';
  const target = foldTargetLeaf(crowded.kept, keptSide, chat);
  if (!target) return false;
  // The split's share goes with it, and comes back as it was (`restoreFold`): the person's split, not the one the
  // narrow window left.
  const memory = { target: target.id, targetFront: target.front ?? null, dir: crowded.node.dir, fixed: crowded.node.fixed, ...sizing(crowded.node),
    keptSide, keptShape: shapeOf(crowded.kept), other: packNode(crowded.other) };
  const folded = leavesOf(crowded.other);
  const last = byRecency(layout).find(leaf => folded.includes(leaf) || leaf === target);
  const front = last && last !== target ? frontOf(last) : null;
  for (const leaf of folded) {
    for (const entry of leaf.tabs) {
      if (entry.pinned) target.tabs.splice(pinnedCount(target), 0, entry); else target.tabs.push(entry);
    }
    leaf.tabs = [];
  }
  replaceNode(layout, crowded.node, crowded.kept);
  layout.recent = layout.recent.filter(id => !folded.some(leaf => leaf.id === id));
  if (front) target.front = front;
  target.hidden = false;
  memory.shape = shapeOf(layout.root);
  (layout.folds ||= []).push(memory);
  if (!quiet) changed();
  return true;
}
function placePanes() {
  const host = hostOfPanes();
  if (!host) return;
  const layout = currentLayout();
  const out = { boxes: new Map(), dividers: [] };
  const box = { x: 0, y: 0, w: host.clientWidth, h: host.clientHeight };
  const single = ['chat', 'full'].includes(layout.view) ? leavesOf(layout.root).find(shownLeaf) : null;
  if (single) out.boxes.set(single, { ...box });
  else placeNode(layout.root, box, out);
  clearTimeout(foldTimer);
  if (!single && (crowdedSplit(layout, out.boxes) || restorable(layout, box))) foldTimer = setTimeout(settlePanes, 400);
  paneBoxes.clear();
  placeBar(out.boxes);
  for (const leaf of leavesOf(layout.root)) {
    const box = out.boxes.get(leaf);
    const node = paneParts.get(leaf)?.node;
    if (!node) continue;
    if (!box) { node.hidden = true; continue; }
    node.hidden = false;
    paneBoxes.set(leaf, box);
    node.style.setProperty('left', `${box.x}px`);
    node.style.setProperty('top', `${box.y}px`);
    node.style.setProperty('width', `${box.w}px`);
    node.style.setProperty('height', `${box.h}px`);
    // When a pane's width changes, keep its active tab scrolled into view (`frame.css`).
    if (revealedAt.get(leaf) !== box.w) {
      revealedAt.set(leaf, box.w);
      const front = tabRecords.get(frontOf(leaf));
      const strip = paneParts.get(leaf)?.strip;
      if (front && strip) requestAnimationFrame(() => revealTab(strip, front.item));
    }
  }
  const used = new Set();
  for (const divider of out.dividers) {
    const handle = paneDivider(divider.node);
    handle.place = divider;
    used.add(handle);
    if (handle.parentNode !== host) host.append(handle);
    const { row, line, box } = divider;
    handle.className = `divider pane-divider ${row ? 'divider-x' : 'divider-y'}${handle.classList.contains('dragging') ? ' dragging' : ''}`;
    handle.setAttribute('aria-orientation', row ? 'vertical' : 'horizontal');
    handle.style.setProperty('left', `${row ? line - 3 : box.x}px`);
    handle.style.setProperty('top', `${row ? box.y : line - 3}px`);
    handle.style.setProperty('width', row ? '7px' : `${box.w}px`);
    handle.style.setProperty('height', row ? `${box.h}px` : '7px');
  }
  for (const child of [...host.children]) if (child.classList.contains('pane-divider') && !used.has(child)) child.remove();
}
// ---- Shared resize sash -----------------------------------------------------------------------------------------------
// Used between split panes, beside the sidebar and right panel, and above the sidebar's "This chat" section. A 7 px hit
// strip with no grip at rest, highlighting in focus colour after 300 ms of hover or while dragging; dragging resizes via
// `start`/`move`, Esc ends the drag in place, double-click resets (`reset`, never collapsing), and arrow keys nudge by
// 16 px (48 px with ⇧) while focused (`step`). Out of the Tab order, as VS Code's sashes, T3 Code's sidebar rail and
// terminal handle (`tabIndex={-1}`) and a Mac split view's divider are: in WebKit, where Tab skips buttons, it was the
// first stop after the message box. A press never focuses it either, so a drag leaves the caret where it was.
function sash({ axis, label, start = () => {}, move = () => {}, end = () => {}, reset = () => {}, step = () => {} }) {
  const handle = el('div', {
    class: `divider divider-${axis}`, role: 'separator', tabIndex: -1, 'aria-orientation': axis === 'x' ? 'vertical' : 'horizontal', 'aria-label': label,
  });
  let drag = null;
  const at = event => (axis === 'x' ? event.clientX : event.clientY);
  // Esc anywhere ends a drag: heard on the page only while one is under way, so that no divider leaves a listener behind.
  const escape = event => { if (event.key === 'Escape' && drag) { event.preventDefault(); stop(true); } };
  const onWindowEnd = () => stop();
  const onWindowBlur = () => stop(true);
  const onWindowMove = () => { if (drag && !handle.isConnected) stop(true); };
  handle.addEventListener('pointerdown', event => {
    if (event.button !== 0 || event.detail > 1) return;
    event.preventDefault();
    drag = { pointer: event.pointerId, from: at(event), cover: el('div', { class: `resize-cover ${axis}` }) };
    document.body.append(drag.cover);
    document.addEventListener('keydown', escape, true);
    window.addEventListener('pointerup', onWindowEnd);
    window.addEventListener('pointercancel', onWindowEnd);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('pointermove', onWindowMove);
    handle.classList.add('dragging');
    handle.setPointerCapture(event.pointerId);
    start();
  });
  handle.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.pointer) return;
    if (!handle.isConnected) { stop(true); return; }
    move(at(event) - drag.from);
  });
  // Esc ends the drag where it is (`stop(true)`), as today's dividers do; `end` hears that it was Esc, so that a region
  // marked as going (shell.js `divider`) stays rather than collapsing.
  const stop = (escaped = false) => {
    if (!drag) return;
    const { cover, pointer } = drag;
    drag = null;
    document.removeEventListener('keydown', escape, true);
    window.removeEventListener('pointerup', onWindowEnd);
    window.removeEventListener('pointercancel', onWindowEnd);
    window.removeEventListener('blur', onWindowBlur);
    window.removeEventListener('pointermove', onWindowMove);
    cover.remove();
    handle.classList.remove('dragging');
    if (handle.hasPointerCapture(pointer)) handle.releasePointerCapture(pointer);
    end(escaped);
  };
  handle.addEventListener('pointerup', () => stop());
  handle.addEventListener('pointercancel', () => stop());
  handle.addEventListener('lostpointercapture', () => stop());
  handle.addEventListener('keydown', event => {
    if (event.key === 'Escape' && drag) { event.preventDefault(); event.stopPropagation(); stop(true); return; }
    const keys = axis === 'x' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    step((event.shiftKey ? 48 : 16) * (event.key === keys[1] ? 1 : -1));
  });
  handle.addEventListener('dblclick', event => { event.preventDefault(); reset(); });
  return handle;
}
// A split's divider. Its double-click evens the two sides out, as VS Code's grid does where neither view has a preferred
// size (`grid.ts` `onDidSashReset` → `distributeViewSizes`; no editor group has one): each side half the split's room, held
// to their least sizes. A drag, an arrow or the double-click sets the split's share, from the sizes shown (VS Code's
// `onSashEnd` → `saveProportions`), which the room's changes then keep.
function paneDivider(split) {
  let handle = splitParts.get(split);
  if (handle) return handle;
  const sign = () => (split.fixed === 'b' ? -1 : 1);
  // The fixed side's px where the divider stands now (`placeNode`).
  const shown = () => handle.place?.size ?? 0;
  const setSize = value => {
    const place = handle.place;
    const room = place ? (place.row ? place.box.w : place.box.h) : 0;
    if (!room) return;
    const [low, high] = place.bounds;
    split.share = Math.round(Math.min(high, Math.max(low, value))) / room;
    delete split.size;
    placePanes();
  };
  const finish = () => {
    saveLayouts();
    emit('layout');
  };
  let from = 0;
  handle = sash({
    axis: split.dir === 'row' ? 'x' : 'y', label: 'Resize the pane',
    start: () => { from = shown(); },
    move: delta => setSize(from + sign() * delta),
    end: finish,
    reset: () => {
      const room = handle.place ? (handle.place.row ? handle.place.box.w : handle.place.box.h) : null;
      if (room) setSize(Math.round(room / 2));
      finish();
    },
    step: delta => { setSize(shown() + sign() * delta); finish(); },
  });
  handle.classList.add('pane-divider');
  splitParts.set(split, handle);
  return handle;
}


// ---- Dragging onto the panes: tabs, sidebar chat rows, and Files items ------------------------------------------------
// Unified drop-target system so tabs, chats, and files preview and land consistently. Tabs use HTML5 drag-and-drop
// (`draggable: true`) so the browser renders the drag image cleanly across panes and edges; the dragged tab id is kept
// in memory during the drag since DataTransfer payloads are only readable on drop. Sidebar chat rows
// (`application/x-poly-chat`) and Files entries (`application/x-poly-path`) share the same drop targets.
const TAB_DRAG = 'application/x-poly-tab';
const DROPS = [TAB_DRAG, 'application/x-poly-chat', 'application/x-poly-path'];
const dropping = event => DROPS.find(type => event.dataTransfer?.types?.includes(type)) || null;
let draggedTab = null;
// A chat's row or a Files entry picked up in this page: its type and what it carries (the chat's id, the file's path),
// kept from its `dragstart` as a tab's id is, since a drag's data is read only at its drop. Where that chat or file is a
// tab open in these panes, its drop moves that tab (`dropOpen`), and its mark asks what that tab's own drag asks
// (`openRecordOf`, `dropTargetAt`). A drag from outside the page (Finder, another app) has none and is marked as before.
// Heard after the row's or the entry's own `dragstart` has set the data; let go of by `dragend` and by the panes' drop.
let draggedItem = null;
function clearTabDrag() {
  if (draggedTab) {
    draggedTab.item.classList.remove('dragging');
    draggedTab = null;
  }
  draggedItem = null;
  document.body.classList.remove('tab-dragging');
  dropMark(null);
}
document.addEventListener('dragstart', event => {
  const type = DROPS.find(name => name !== TAB_DRAG && event.dataTransfer?.types?.includes(name));
  draggedItem = type ? { type, value: event.dataTransfer.getData(type) } : null;
});
document.addEventListener('dragend', clearTabDrag, true);
document.addEventListener('drop', clearTabDrag);
window.addEventListener('blur', clearTabDrag);
// The band at each edge of a pane that splits there: a fifth of the pane, at least 40 px, so that it is easy to aim at in
// a narrow pane and leaves the middle for "move it here" in a wide one; at most half the pane.
const bandOf = length => Math.min(length / 2, Math.max(40, length * 0.2));
// The outermost strip of the whole grid where a drop makes a pane across every pane (a full-width row, a full-height
// column): the one way to put a pane beside a split rather than inside it.
const ROOT_BAND = 24;
let dropShown = null;
function dropMark(target) {
  dropShown ||= { line: el('div', { class: 'tab-drop-line', hidden: true }), zone: el('div', { class: 'tab-drop-zone', hidden: true }) };
  const { line, zone } = dropShown;
  if (!line.isConnected) document.body.append(line, zone);
  line.hidden = target?.type !== 'row';
  zone.hidden = !target || target.type === 'row';
  if (!target) return;
  const node = target.type === 'row' ? line : zone;
  for (const [name, value] of [['left', target.box.x], ['top', target.box.y], ['width', target.box.w], ['height', target.box.h]]) node.style.setProperty(name, `${Math.round(value)}px`);
}
// Where a drop at (x, y) lands, given the tab dragged (null for a chat's row or a file) and the kind of tab it makes
// there: `row` (among a pane's tabs, at `index`), `into` (a pane takes it), `edge` (a new pane at `side` of `leaf`),
// `root` (a new pane at `side` of the whole grid), each the place the one placement takes (`placeTab`); null where it
// would do nothing. `fronts`: `record` is the open tab of a chat's row or a Files entry, whose drop brings it to the
// front where it stands when it moves nowhere (`dropOpen`), so its own pane takes it where it is behind another tab.
function dropTargetAt(x, y, record = null, kind = record?.kind ?? null, fronts = false) {
  const layout = currentLayout();
  const host = hostOfPanes();
  if (!host) return null;
  ensureFreshPaneBoxes();
  const grid = host.getBoundingClientRect();
  // The pane under the point by the panes' own places, so that a divider or anything else drawn over the panes (a
  // divider's grab strip lies across two panes' edges) never leaves the pointer over no pane.
  const gx = x - grid.left;
  const gy = y - grid.top;
  const leaf = [...paneBoxes].find(([, box]) => gx >= box.x && gx <= box.x + box.w && gy >= box.y && gy <= box.y + box.h)?.[0] || null;
  if (!leaf || !paneParts.get(leaf)) return null;
  const parts = paneParts.get(leaf);
  const from = record ? paneHolding(layout, record.id) : null;
  const alone = from && liveIn(from).length < 2;
  const rowBox = parts.row.getBoundingClientRect();
  const inRow = y >= rowBox.top && y <= rowBox.bottom;
  const shown = leavesOf(layout.root).filter(item => paneBoxes.has(item));
  // The grid's own edges, where more than one pane shows and the pane under the pointer does not already reach along
  // that whole side (where it does, splitting it is the same thing).
  if (shown.length > 1 && !(alone && shown.length === 2 && shown.includes(from))) {
    const box = paneBoxes.get(leaf);
    const sides = [
      ['left', x - grid.left, box && box.x === 0 && box.h >= grid.height - 1],
      ['right', grid.right - x, box && Math.abs(box.x + box.w - grid.width) < 1 && box.h >= grid.height - 1],
      ['up', y - grid.top, box && box.y === 0 && box.w >= grid.width - 1],
      ['down', grid.bottom - y, box && Math.abs(box.y + box.h - grid.height) < 1 && box.w >= grid.width - 1],
    ].filter(([, gap, spans]) => gap >= 0 && gap <= ROOT_BAND && !spans).sort((a, b) => a[1] - b[1]);
    if (sides.length && !(sides[0][0] === 'up' && inRow)) {
      const side = sides[0][0];
      const dir = axisOf(side);
      const row = dir === 'row';
      const size = (row ? grid.width : grid.height) / (axisUnits(layout.root, dir) + 1);
      const at = { x: grid.left, y: grid.top, w: grid.width, h: grid.height };
      if (side === 'left') at.w = size; else if (side === 'right') { at.x = grid.right - size; at.w = size; }
      else if (side === 'up') at.h = size; else { at.y = grid.bottom - size; at.h = size; }
      return { type: 'root', side, box: at };
    }
  }
  if (inRow) {
    const items = [...parts.strip.querySelectorAll(':scope > .pane-tab')];
    let at = items.findIndex(item => { const box = item.getBoundingClientRect(); return x < box.left + box.width / 2; });
    if (at < 0) at = items.length;
    const strip = parts.strip.getBoundingClientRect();
    const edge = at < items.length ? items[at].getBoundingClientRect().left : items.length ? items[items.length - 1].getBoundingClientRect().right : strip.left;
    const index = at < items.length ? leaf.tabs.findIndex(entry => entry.id === items[at].dataset.tab) : leaf.tabs.length;
    return { type: 'row', leaf, index, box: { x: Math.max(strip.left, Math.min(edge, strip.right)) - 1, y: strip.top + 6, w: 2, h: strip.height - 12 } };
  }
  const body = parts.bodies.getBoundingClientRect();
  if (!(x >= body.left && x <= body.right && y >= body.top && y <= body.bottom)) return null;
  const whole = { x: body.left, y: body.top, w: body.width, h: body.height };
  const into = leaf === from && !(fronts && frontOf(leaf) !== record.id) ? null : { type: 'into', leaf, box: whole };
  // The nearest edge's band; where two meet, the nearer edge wins.
  const bands = [
    ['left', (x - body.left) / bandOf(body.width)], ['right', (body.right - x) / bandOf(body.width)],
    ['up', (y - body.top) / bandOf(body.height)], ['down', (body.bottom - y) / bandOf(body.height)],
  ].filter(([, at]) => at <= 1).sort((a, b) => a[1] - b[1]);
  if (!bands.length) return into;
  // A pane's only tab on its own edge would leave it empty: nothing happens (VS Code's `editorDropTarget.ts`).
  if (leaf === from && alone) return null;
  const side = bands[0][0];
  // Where the pane chain has no room for a new pane at minimum sizes, it takes the tab instead, as the drop does
  // (`placeTab`, `splitLeaf`): the same question, so that the mark is what the drop does.
  if (!roomBeside(leaf, side, kind)) return into;
  // The half the new pane takes, as VS Code's drop overlay shows it, and as the drop makes it.
  const half = { ...whole };
  if (side === 'left') half.w = body.width / 2; else if (side === 'right') { half.x = body.left + body.width / 2; half.w = body.width / 2; }
  else if (side === 'up') half.h = body.height / 2; else { half.y = body.top + body.height / 2; half.h = body.height / 2; }
  return { type: 'edge', leaf, side, box: half };
}
// A new, empty pane at `side` of the whole grid: the grid's root split (proportional `share` distributed in `placeTab`).
function splitRoot(layout, side) {
  const fresh = makeLeaf();
  const before = side === 'left' || side === 'up';
  layout.root = { dir: axisOf(side), a: before ? fresh : layout.root, b: before ? layout.root : fresh, fixed: before ? 'a' : 'b', share: 0.5 };
  return fresh;
}
// A drop lands where its mark showed, by the one placement (`placeTab`): a tab moves there, in front and focused.
function dropTab(record, target) {
  if (placeTab(record.id, target)) record.focus?.();
}
// A chat's row from the sidebar: the middle's own chat's tab goes there; another chat opens there in a tab of its own
// (`openToSide`). A file from Files opens there, or, open already, goes there (`openTab` takes the drop's place as its
// pane), so that no pane is made before the file opens, nor left empty where it does not. A file let go on an edge
// leaves a maximized pane first, as every drop that makes a pane does (`placeTab`); its opening keeps the view as it is.
function dropOpen(type, value, target) {
  if (type === 'application/x-poly-chat') {
    if (value === ownOf(scopes[0])?.chatId) { reopenChat(); placeTab('chat', target); return; }
    openToSide(value, { target });
    return;
  }
  if (target.type === 'edge' || target.type === 'root') restorePanes();
  Promise.resolve(poly.workbench?.openFile?.(value, { pane: target })).catch(fail);
}
// Route internal drags to the panes (`watchDrops`): tabs and chat rows drop anywhere, while Files items drop anywhere
// outside a chat area (dropping onto a chat attaches them as mentions via `composer.js`).
const chatArea = node => Boolean(node?.closest?.('.tab-chat, .agent-session'));
// The kind of tab a drag makes where it lands: the tab's own, a chat's for a chat's row, a file's for a Files entry.
const kindOf = (type, record) => (record ? record.kind : type === 'application/x-poly-chat' ? 'chat' : 'file');
// The tab a chat's row or a Files entry picked up here moves where it is let go (`dropOpen`): the middle's own chat's tab,
// a chat's tab beside it, the file's tab (Files' own lookup, `openTabOf`), where it is open in these panes; null where its
// drop opens one (a chat or file not open, the middle's chat closed: it comes back where it stood).
function openRecordOf(item) {
  if (!item?.value) return null;
  const id = item.type === 'application/x-poly-chat'
    ? (item.value === ownOf(scopes[0])?.chatId ? 'chat' : scopes.find(scope => scope.enabled && ownOf(scope).chatId === item.value)?.record.id)
    : poly.workbench?.openTabOf?.(item.value);
  const record = id ? tabRecords.get(id) : null;
  const leaf = record ? paneHolding(currentLayout(), record.id) : null;
  return leaf && liveIn(leaf).some(entry => entry.id === record.id) ? record : null;
}
function watchDrops(host) {
  let target = null;
  let leaving = 0;
  const clear = () => { clearTimeout(leaving); target = null; dropMark(null); };
  // A drag-enter is answered as a drag-over is: WebKit decides whether a drop is allowed by the drag-enter alone wherever
  // the pointer enters a new element (WebCore `EventHandler::updateDragAndDrop`), so a drag-over answered alone would be
  // refused in the app's window (0.2.4's fix, which sidebar reorders and chats dragged into the middle needed too).
  // What a drag moves: the tab dragged, or the open tab of a chat's row or Files entry picked up here (`draggedItem`, of
  // this drag's type; at the drop, carrying what the drop carries, so that one whose `dragend` went with its row is not).
  const moving = (type, value = null) => {
    if (type === TAB_DRAG) return { record: draggedTab, fronts: false };
    const record = draggedItem?.type === type && (value === null || draggedItem.value === value) ? openRecordOf(draggedItem) : null;
    return { record, fronts: Boolean(record) };
  };
  const over = event => {
    const type = dropping(event);
    if (!type) return;
    const { record, fronts } = moving(type);
    if (type === TAB_DRAG && !record) return;
    clearTimeout(leaving);
    target = event.defaultPrevented ? null : dropTargetAt(event.clientX, event.clientY, record, kindOf(type, record), fronts);
    if (!target) { dropMark(null); return; }
    event.preventDefault();
    event.dataTransfer.dropEffect = type === TAB_DRAG ? 'move' : 'copy';
    dropMark(target);
  };
  const drop = event => {
    const type = dropping(event);
    if (!type) return;
    const value = type === TAB_DRAG ? null : event.dataTransfer.getData(type);
    const { record, fronts } = moving(type, value);
    // The place the mark showed, but where it was drawn for something else picked up before (a stale `draggedItem`).
    const shown = type === TAB_DRAG || !draggedItem || draggedItem.value === value ? target : null;
    const at = event.defaultPrevented ? null : shown || dropTargetAt(event.clientX, event.clientY, record, kindOf(type, record), fronts);
    clear();
    clearTabDrag();
    if (!at) return;
    event.preventDefault();
    if (type === TAB_DRAG) { if (record) dropTab(record, at); return; }
    if (value) dropOpen(type, value, at);
  };
  // Caught on the way down, before what is under the pointer hears it: a file's editor, a message box, a terminal or a
  // field would otherwise take the drag's text as typing, a tab's name written into a file (and saved by Auto save).
  // A file from Files over a chat's area goes on down to it, and is the panes' on the way back up only where nothing
  // there took it (`defaultPrevented`): a sub-agent's tab with no box.
  const ownNow = event => { const type = dropping(event); return Boolean(type) && (type !== 'application/x-poly-path' || !chatArea(event.target)); };
  for (const [name, act] of [['dragenter', over], ['dragover', over], ['drop', drop]]) {
    host.addEventListener(name, event => { if (ownNow(event)) { event.stopPropagation(); act(event); } }, true);
    host.addEventListener(name, event => { if (!ownNow(event)) act(event); });
  }
  // Leaving one child for another fires a leave first; the mark goes only where no drag-over follows.
  host.addEventListener('dragleave', () => { clearTimeout(leaving); leaving = setTimeout(() => { target = null; dropMark(null); }, 60); });
  document.addEventListener('dragend', clear);
  // Nor is a tab or a chat's row typed into a field outside the panes (the sidebar's filter, Files' fields): let go
  // there, it lands nowhere, the pointer saying so (a chat's row carries its title as text, `sidebar.js`).
  const field = node => Boolean(node?.closest?.('input, textarea, [contenteditable]:not([contenteditable="false"])'));
  for (const name of ['dragenter', 'dragover', 'drop']) {
    document.addEventListener(name, event => {
      const type = dropping(event);
      if (!type || type === 'application/x-poly-path' || host.contains(event.target) || !field(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'none';
    }, true);
  }
}
// A tab picked up: its picture under the pointer where it was taken, its id kept for the drop; Esc, or a release where
// nothing takes it, leaves it where it was. It carries Poly's own type alone: its name as text would be typed where it
// fell outside the panes (a field in the sidebar or the right panel) or made a clipping in Finder, of use to no one.
function startTabDrag(event, record) {
  // Letters dragged out of the rename field are the field's own drag (`hand.js` `renameInPlace`).
  if (record.renaming) return;
  if (record.pressedClose || !event.dataTransfer) { event.preventDefault(); return; }
  draggedTab = record;
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData(TAB_DRAG, record.id);
  const box = record.item.getBoundingClientRect();
  event.dataTransfer.setDragImage(record.item, event.clientX - box.left, event.clientY - box.top);
  record.item.classList.add('dragging');
  document.body.classList.add('tab-dragging');
}
function endTabDrag(record) {
  record.item.classList.remove('dragging');
  clearTabDrag();
}
// ---- Pane keyboard actions: ⌘W, next/previous tab, ⌃` and ⌘J ---------------------------------------------------------
const focusedPane = () => {
  const node = document.activeElement?.closest?.('.pane');
  return node ? leavesOf(currentLayout().root).find(leaf => paneParts.get(leaf)?.node === node) || null : null;
};
// ⌘W closes the active tab in the focused pane (or most recently focused pane). When that tab is the non-closable
// primary chat, close the most recently active visible secondary tab in another split pane instead (side chats first,
// then any other closable tab), never closing hidden background tabs or the primary chat. Returns false when only the
// primary chat is visible so macOS handles window close (honoring the close confirmation guard).
function closeFront() {
  const layout = currentLayout();
  const leaf = keyPane();
  const id = leaf ? frontOf(leaf) : null;
  const record = id ? tabRecords.get(id) : null;
  if (record?.closable) {
    closeByOwner(id);
    return true;
  }
  const visibleOthers = byRecency(layout)
    .filter(other => other !== leaf && shownLeaf(other))
    .map(other => tabRecords.get(frontOf(other)))
    .filter(otherRec => otherRec?.closable);
  const target = visibleOthers.find(otherRec => otherRec.kind === 'agent' && otherRec.agentKind === 'side') || visibleOthers[0] || null;
  if (!target) return false;
  closeByOwner(target.id);
  return true;
}
// Split and move shortcuts: ⌘\ splits right, ⌥⌘\ splits down, each doing what the pane's Split does on a click (VS
// Code's ⌘\ and its Split Editor button are one); ⌃⌘← / ⌃⌘→ move the active tab across panes (creating a pane on the
// right if needed); ⌃⇧⌘← / ⌃⇧⌘→ reorder it within its strip. Returns false on no-op.
function splitFront(side) {
  const leaf = keyPane();
  const id = leaf ? frontOf(leaf) : null;
  if (!id || !canSplit(leaf)) return false;
  if (canMoveSplit(leaf)) { splitTab(id, side); return true; }
  const parts = paneParts.get(leaf);
  const anchor = parts?.split?.offsetParent ? parts.split : parts?.more?.offsetParent ? parts.more : tabRecords.get(id)?.item || parts?.row;
  if (anchor) splitDefault(anchor, leaf, side);
  return true;
}
// Every pane with a front tab offers Split; multi-tab panes and self-splitting tabs (terminals, browser) split directly,
// while 1-tab panes open what Settings' "Split opens" names (`splitDefault`).
const canSplit = leaf => Boolean(frontOf(leaf));
const canMoveSplit = leaf => { const id = frontOf(leaf); return Boolean(id && (tabRecords.get(id)?.split || liveIn(leaf).length > 1)); };
function moveFrontAcross(delta) {
  const leaf = keyPane();
  const id = leaf ? frontOf(leaf) : null;
  if (!id) return false;
  const shown = leavesOf(currentLayout().root).filter(shownLeaf);
  const target = shown[shown.indexOf(leaf) + delta];
  if (!target) return delta > 0 && canMoveSplit(leaf) ? splitFront('right') : false;
  placeTab(id, { type: 'into', leaf: target });
  focusTab(id);
  return true;
}
function moveFrontWithin(delta) {
  const leaf = keyPane();
  const id = leaf ? frontOf(leaf) : null;
  if (!id) return false;
  const live = liveIn(leaf);
  const next = live[live.findIndex(entry => entry.id === id) + delta];
  if (!next) return false;
  const at = leaf.tabs.indexOf(next);
  placeTab(id, { type: 'row', leaf, index: delta > 0 ? at + 1 : at });
  return true;
}
// ⇧⌘[ ⇧⌘] ⌃⇧Tab ⌃Tab cycle tabs in the focused pane or right panel; when the chat pane only has "Chat", cycle the open
// right panel; from outside (e.g. composer or sidebar), cycle the most recently focused pane that has multiple tabs.
// Focus follows into the newly active tab only when focus was already inside that pane.
function stepFront(delta) {
  const right = panelParts.right;
  if (right?.host.contains(document.activeElement)) return right.step(delta);
  const steps = leaf => Boolean(leaf && shownLeaf(leaf) && liveIn(leaf).length > 1);
  const recent = byRecency(currentLayout());
  const focused = focusedPane();
  const leaf = focused || recent.find(shownLeaf);
  if (!steps(leaf) && right?.api.isOpen()) return right.step(delta);
  const pane = steps(leaf) ? leaf : !focused || chatIn(focused) ? recent.find(steps) : null;
  if (!pane) return false;
  const next = stepIn(pane, delta);
  if (pane === focused) focusTab(next);
  return true;
}
// The tab's own `focus`, where it gives one (a terminal's: its shell, now or once drawn); else where the focus last was in
// the tab, else the first place in it that takes typing (a file's editor), else the tab itself.
function focusTab(id) {
  const record = tabRecords.get(id);
  if (!record) return;
  if (record.focus) { try { record.focus(); } catch (error) { fail(error); } return; }
  const last = record.lastFocus && record.body.contains(record.lastFocus) ? [record.lastFocus] : [];
  for (const place of [...last, ...record.body.querySelectorAll('textarea, input, [contenteditable="true"]')]) {
    place.focus({ preventScroll: true });
    if (document.activeElement === place) return;
  }
  record.item.focus({ preventScroll: true });
}
// A tab of the asking chat: with chats beside one another, a chat's ⌃`, ⌘J and Split Terminal act on its own terminals.
// With one chat on screen every open tab is its.
const ofChat = record => record?.chat === chatKeyNow();
const frontIsKind = (leaf, kind, own = false) => { const record = tabRecords.get(frontOf(leaf)); return record?.kind === kind && (!own || ofChat(record)); };
const latestOf = (leaf, kind, not = false, own = false) => liveIn(leaf).map(entry => tabRecords.get(entry.id))
  .filter(record => (record.kind === kind) !== not && (!own || ofChat(record))).sort((x, y) => y.frontedAt - x.frontedAt)[0] || null;
function onChatRoute() {
  syncChatTabs();
  changed();
}
function changed() {
  titleChatTabs();
  renderPanes();
  saveLayouts();
  emit('tabs', { chat: paneState().chatId || null });
  emit('layout');
}
on('route', onChatRoute);

// `theme.js` paints the initial theme before first draw; observe `data-theme` and `data-palette` mutations here to
// notify listeners when the user or system changes appearance.
new MutationObserver(() => emit('theme', document.documentElement.dataset.theme)).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-palette'] });

export const poly = {
  get, post, raw, url, state, on,
  openChat, openThread, openProject, newChat, ensureChat,
  ui: { el, icon, toast, notice, confirm, prompt, menu, place, noteToggleDismissed, wasToggleDismissed, bindOverlay, time, sash },
  panels, commands, store,
  nonce: document.querySelector('meta[name="poly-style-nonce"]')?.getAttribute('content') || '',
  app, open, offers,
  composer: null,
  workbench: null,
};

// ==== Shared page module API ===========================================================================================
// Core defines the namespace objects below with throwing stubs that feature modules populate during mount via
// `Object.assign(poly.<name>, { … })` (preserving object identity for early references). Stubs are only called at
// interaction/event time once all modules have mounted.

// Remote machine state maintained from engine responses and `connection` events: live connections and per-host agents.
Object.assign(state, { connections: [], remoteAgents: {} });

// Agents available for a project: local (`state.agents`) for local projects, or the remote host's agents for remote
// projects (empty until connected and fetched). Used by the model control and sidebar Agents view.
poly.agentsOf = function agentsOf(projectId) {
  const connection = projectById(projectId)?.connection || null;
  return connection ? state.remoteAgents[connection] || [] : state.agents;
};

// ---- Worktree state API (`poly.worktree`). `mode` is filled by `composer.js`; emits `worktree` on changes -------------
poly.worktree = {
  // Initial checkout mode for a new chat in `project`: 'local' or 'worktree' (`startMode`).
  mode(project) { throw new Error('not built'); },
  // Composer-selected start options for a new worktree in `project`: `{}` until a branch is chosen, then
  // `{ branch, carry }` (`CreateChatOptions`), populated by `composer.js`.
  options(project) { return {}; },
  // Worktree availability for the new chat on screen: `{ available, repository }`, or null while pending, failed,
  // already persisted, missing folder, or disconnected.
  start: startAnswer,
  // Non-ready folder status for the active chat: null when a folder is ready; `{ kind: 'asking', words: '' }` while
  // checking; `{ kind: 'waiting', words, making }` for a new chat awaiting worktree creation; or
  // `{ kind: 'missing', state ('restorable' | 'gone' | 'unavailable'), words, checking }` when the worktree is missing.
  place: worktreePlace,
  // Resolves once the chat on screen's place is no longer 'asking'.
  settled: worktreeSettled,
  // Re-check the active chat's folder/worktree state now and refresh the project list.
  check() {
    if (!state.chatId || away(state.project)) return;
    checkRemoved(state.chatId);
    readProjects().catch(fail);
  },
  // Restore a missing worktree at its path; rejects with the engine's error message.
  restore: restoreWorktree,
  // Choose folder… — continues the chat in another existing folder.
  chooseFolder: chooseChatFolder,
};

// Whether the open tab `id` is on screen now: in front of its pane, its pane shown (`poly.tabs.isShown`, `poly.onScreen`).
function tabOnScreen(id) {
  const leaf = paneHolding(currentLayout(), id);
  return Boolean(leaf && shownLeaf(leaf) && frontOf(leaf) === id && paneBoxes.has(leaf) && hostOfPanes()?.offsetParent);
}

// ---- Panes and tabs API (`poly.tabs`) ---------------------------------------------------------------------------------
// Tabs live in center panes. Kinds and icons: `chat` (chat tabs `'chat'` and `chat:{id}`), `terminal` ('terminal'),
// `file` ('file'), `diff` ('review'), `output` ('code'), `agent` ('agent'). Tab ids are caller-owned, unique, and
// stable across reloads for persisted tabs. Emits `tabs` (`{ chat }`) on tab changes and `layout` on geometry changes.
poly.tabs = {
  pinned: () => contentPins.map(pin => ({ ...pin })),
  unpin(pin) { contentPins = contentPins.filter(item => pinKey(item) !== pinKey(pin)); store.set('content-pins', contentPins); emit('content-pins'); },
  async openPinned(pin) {
    if (pin.chat !== chatKeyNow()) {
      if (pin.chat.startsWith('new:')) await newChat(pin.chat.slice(4)); else await openChat(pin.chat);
    }
    if (chatKeyNow() !== pin.chat) throw new Error('The pinned tab’s chat could not be opened.');
    requestedPin = pin;
    finishPinnedTab();
    if (!requestedPin) return;
    const reopen = pinReopen.get(pinKey(pin));
    if (reopen) { const id = await reopen(); if (typeof id === 'string') requestedPin = { ...pin, id }; finishPinnedTab(); }
    if (requestedPin) toast('Tab preview unavailable. Reopen its content from the chat.', { error: true });
  },
  // Open a tab: `{ id, kind, title, tooltip?, closable? (default true), mount(body) -> dispose | Promise | undefined,
  // closing?() -> false | Promise<false>, tools?(host) -> dispose, menu?() -> menu items, focus?(), pane?, front? (true),
  // preview?, agent?, reopen?() -> id | Promise<id>, place?, room? (false: never closes the right panel for room) }`.
  // If `id` is already open, activates it (or moves it to an explicit drop target) and updates title/tooltip; otherwise
  // places it according to `placeFor` and saved pane layouts. `preview` marks single-click preview tabs replaced by the
  // next preview until kept; `agent` renders the agent's logo for agent-session tabs. Returns the tab id.
  open(tab) { return openTab(tab); },
  // Promote a preview tab to a permanent tab (e.g. on edit or double-click).
  keep(id) { keepTab(tabRecords.get(id)); },
  // Programmatically close a tab (`dispose` runs; `closing` is skipped). Keeps its slot in the chat's saved layout
  // unless `forget` is true. User-initiated closes (×, middle-click, ⌘W) consult `closing` and forget the slot.
  close(id, { forget = false } = {}) { return closeTab(id, { forget }); },
  // Rename open tab `id` to `to` in place, preserving its DOM, pane slot, visibility and focus, and updating persisted
  // layouts (used when an unsaved chat gets its real id). Returns false without changes if `id` is missing/'chat' or
  // `to` is invalid/already taken.
  rename(id, to) { return renameTab(id, to); },
  // Activate tab `id` in its pane (unhiding its pane if needed). Returns whether it is open.
  // Here and in `has`/`isShown`, `'chat'` refers to the caller scope's own chat tab.
  front(id) { id = ownId(id); bringFront(id); return tabRecords.has(id); },
  // Update tab state: `title`, `tooltip`, `busy` (spinner), `warning`, `unread` dot, or `dirty` dot (replacing the close
  // glyph at rest until hover). Returns nothing.
  update(id, { title, tooltip, busy, warning, unread, dirty, agent, attention } = {}) {
    const record = tabRecords.get(id);
    if (!record || record.kind === 'chat') return;
    if (attention !== undefined) record.attention = attention ? String(attention) : null;
    if (title !== undefined) record.title = String(title ?? '');
    if (tooltip !== undefined) record.tooltip = tooltip || null;
    if (busy !== undefined) record.busy = Boolean(busy);
    if (warning !== undefined) record.warning = Boolean(warning);
    if (unread !== undefined) record.unread = Boolean(unread);
    if (dirty !== undefined) record.dirty = Boolean(dirty);
    if (agent !== undefined) record.agent = typeof agent === 'string' && agent ? agent : null;
    drawItem(record);
    if (shell.phone) emit('tab-look', { id: record.id });
  },
  // Split a tab into a pane beside its current one and query whether a tab shares the chat pane.
  split(id, side = 'right') { splitTab(ownId(id), side); return true; },
  inChatPane(id) {
    const layout = currentLayout();
    const leaf = paneHolding(layout, ownId(id));
    return Boolean(leaf && chatIn(leaf));
  },
  // Whether a tab of that id is open.
  has(id) { return tabRecords.has(ownId(id)); },
  // The body an open tab's `mount` was given, or null: where the zoom keys set a tab's level (`workbench.js` `zoomTab`).
  body(id) { return tabRecords.get(ownId(id))?.body || null; },
  // Whether the open tab is pinned in its pane's row (the tab menu's Pin), in whichever chat's panes it is.
  isPinned(id) { return tabRecords.get(ownId(id))?.pinned === true; },
  // Whether the tab's body is on screen now (open, in front of its pane, its pane shown) and of the chat in focus: `list`
  // tells of every chat's in the panes.
  isShown(id) {
    id = ownId(id);
    const record = tabRecords.get(id);
    if (!record || (record.kind !== 'chat' && record.chat !== chatKeyNow())) return false;
    return tabOnScreen(id);
  },
  // List the active chat's tabs in pane order: `[{ id, kind, title, tooltip, pane, front, shown }]` (using custom tab
  // names where renamed).
  list() {
    return leavesOf(currentLayout().root).flatMap(leaf => {
      const front = frontOf(leaf);
      const shown = shownLeaf(leaf);
      return liveIn(leaf).map(entry => {
        const record = tabRecords.get(entry.id);
        return { id: record.id, kind: record.kind, title: shownTitle(record), tooltip: record.tooltip, pane: leaf.id, front: record.id === front, shown: shown && record.id === front, preview: Boolean(record.preview), closable: record.closable, dirty: Boolean(record.dirty) };
      });
    });
  },
  // The id of the tab in front of the pane last in focus, or with `kind`, of the pane last in focus that holds one of
  // that kind (the terminal that Split Terminal splits, T3); null when there is none.
  active(kind = null) {
    const order = byRecency(currentLayout());
    if (!kind) { const leaf = order.find(shownLeaf); return leaf ? frontOf(leaf) : null; }
    for (const leaf of order) {
      if (frontIsKind(leaf, kind, true)) return frontOf(leaf);
      const latest = latestOf(leaf, kind, false, true);
      if (latest) return latest.id;
    }
    return null;
  },
  // Toggle helpers for ⌃` and ⌘J: check visibility of `kind`, bring tabs of `kind` into view (returning false if none),
  // or hide them (restoring the previous front tab and hiding empty panes, moving focus back to composer only if hidden).
  kindInView(kind) { return leavesOf(currentLayout().root).some(leaf => shownLeaf(leaf) && frontIsKind(leaf, kind, true)); },
  showKind(kind) {
    const layout = currentLayout();
    // A pane put out of view first, else the one last in focus holding one: a pane in view with the chat's terminal
    // behind another tab (`hideKind`) never keeps a hidden one out of reach.
    const holding = item => latestOf(item, kind, false, true);
    const leaf = byRecency(layout).find(item => item.hidden && holding(item)) || byRecency(layout).find(holding);
    if (!leaf) return false;
    const id = frontIsKind(leaf, kind, true) ? frontOf(leaf) : holding(leaf).id;
    // When re-showing a hidden terminal pane, remove the stale hidden pane and re-place its tabs via `placeFor` according
    // to "Where terminals open" (unless it is the chat's own pane, which simply un-hides in place).
    if (leaf.hidden && !chatIn(leaf)) {
      const record = tabRecords.get(id);
      const owner = record && record.chat !== record.tree ? record.chat : null;
      const entries = [...leaf.tabs];
      removeLeaf(layout, leaf);
      if (!leavesOf(layout.root).includes(leaf)) {
        // Its tabs, in their order, where the one placement puts that one (`placeTab`), brought to the front below.
        const target = placeTab(id, placeFor(layout, record || { kind, id }, owner), { entry: entries.find(entry => entry.id === id), front: false, opening: true });
        if (target) target.tabs.splice(target.tabs.findIndex(entry => entry.id === id), 1, ...entries.filter(entry => entry.id === id || !holds(target, entry.id)));
      }
    }
    return bringFront(id);
  },
  hideKind(kind) {
    const going = [];
    for (const leaf of leavesOf(currentLayout().root)) {
      if (!shownLeaf(leaf) || !frontIsKind(leaf, kind, true)) continue;
      going.push(paneParts.get(leaf)?.node);
      // Out of view goes only what is the chat's of `kind`: a pane holding anything else (the chat, a side chat, a file,
      // another chat's terminal, which a placement may have put with it, `placeFor`) brings back the one in front last,
      // and is hidden only where it holds nothing else.
      const back = liveIn(leaf).map(entry => tabRecords.get(entry.id)).filter(record => record.kind !== kind || !ofChat(record))
        .sort((x, y) => y.frontedAt - x.frontedAt)[0];
      if (back) leaf.front = back.id;
      else leaf.hidden = true;
    }
    if (!going.length) return;
    const focused = going.some(node => node?.contains(document.activeElement)) && !chatRecord.body.contains(document.activeElement);
    changed();
    if (focused) poly.composer?.focus?.();
  },
};

// ---- Custom keyboard shortcuts (`poly.keys`) --------------------------------------------------------------------------
// `commands.list()` exposes each command's active `key` and `defaultKey`. Overrides persist in `keys`, update `keys.js`,
// sync to the macOS menu bar (`menuKeys`), and emit the `keys` event.
Object.assign(commands, {
  // Gives a command the key `spec` (the notation commands register with, `⌘T`), or no key with null.
  setKey(id, spec) {
    if (spec !== null && (typeof spec !== 'string' || !parseKey(spec).length)) throw new Error(`"${spec}" is not a key.`);
    const command = registry.get(id);
    if (command && spec === command.key) delete keyOverrides[id];
    else keyOverrides[id] = spec;
    keysChanged();
  },
  // Gives one command its own key again; `resetKeys` gives every command its own ("Reset all to defaults").
  resetKey(id) {
    if (!Object.hasOwn(keyOverrides, id)) return;
    delete keyOverrides[id];
    keysChanged();
  },
  resetKeys() {
    for (const id of Object.keys(keyOverrides)) delete keyOverrides[id];
    keysChanged();
  },
  // The label of a command's key in force, as menus and tooltips show it (`⌘N`); '' where it has none.
  keyLabel(id) {
    const command = registry.get(id);
    return command ? keyLabel(keyOf(command)) : '';
  },
  // True if `event` matches a user-configured shortcut override: focused terminals pass overrides through to the page
  // (just like ⌘ shortcuts) while leaving default bindings unchanged.
  ownersKey(event) {
    return Object.entries(keyOverrides).some(([id, spec]) => registry.has(id) && parseKey(spec).some(key => matchesKey(key, event)));
  },
  // The id of the command that holds the key `spec` now, or null ("Already used by {command}").
  // A press binding and a long-press binding on the same non-modifier key chord still collide on keydown.
  holder(spec) {
    const wanted = parseKey(spec);
    const same = (p, q) => Boolean(p.modifierOnly) === Boolean(q.modifierOnly)
      && p.meta === q.meta && p.ctrl === q.ctrl && p.alt === q.alt && p.shift === q.shift
      && (p.code || q.code ? p.code === q.code : p.key === q.key);
    for (const command of registry.values()) {
      if (!command.title) continue;
      if (parseKey(keyOf(command)).some(held => wanted.some(key => same(held, key)))) return command.id;
    }
    return null;
  },
});
// Persist key changes and emit `keys` so `keys.js` updates the menu bar and menus/tooltips refresh shortcut labels.
function keysChanged() {
  store.set('keys', keyOverrides);
  emit('keys');
}

// ---- History (`poly.history`), populated by `history.js` --------------------------------------------------------------
poly.history = {
  // Opens History in the sidebar: `{ project?, show? ('all' | 'poly' | 'cli' | 'archived'), chat? }`.
  open(options = {}) { throw new Error('not built'); },
};

// ---- Settings (`poly.settings`), populated by `settings.js` -----------------------------------------------------------
poly.settings = {
  // Opens Settings on `page` ('general', 'agents', 'appearance', 'terminal', 'notifications', 'keys', 'worktrees',
  // 'connections'; unknown names open General), scrolling to and highlighting `row` if provided. Returns true.
  open(page = 'general', row = null) { throw new Error('not built'); },
  // Searchable index of all settings rows: `[{ page, pageTitle, row, title, keywords }]`.
  rows() { throw new Error('not built'); },
  // Opens `agent`'s ('claude' | 'codex') provider dialog on the machine `connection` names (null: this Mac) with the
  // catalogue's maker `maker` chosen (the limit row's "Set up <maker>…"). Resolves true once it is saved, null when it is
  // cancelled.
  setUpProvider(agent, maker, connection = null) { throw new Error('not built'); },
  // Settings › Agents' Install for `agent` (an entry of `state.agents` with its `install` line): the line shown, then run
  // in a terminal tab of this Mac's open project. Resolves true once it runs, false when cancelled or refused.
  install(agent) { throw new Error('not built'); },
  signIn(agent, connection = null) { throw new Error('not built'); },
  signOut(agent, connection = null) { throw new Error('not built'); },
  openAgent(agent, connection = null) { throw new Error('not built'); },
};

// ---- Background tasks (`poly.background`), populated by `background.js` -----------------------------------------------
poly.background = {
  // Opens a background item's tab. Returns nothing.
  open(task) { throw new Error('not built'); },
};

// ---- Git review status (`poly.review`), populated by `review.js` ------------------------------------------------------
// Emits `review` (`{ chat }`) after each status refresh.
poly.review = {
  // The last reading of that chat's folder in this run, or null: { repo, changed, added, removed } (`added` and
  // `removed` null where the repository has no commit).
  reading(chatId) { throw new Error('not built'); },
};

// ---- Switch brief (`poly.brief`), populated by `brief.js` -----------------------------------------------------------
poly.brief = {
  // Opens the right panel's Brief, the next note to the agent chosen readable and editable, the person's notes under it.
  open() { throw new Error('not built'); },
};

// ---- Plan usage (`poly.usage`), populated by `usage.js` (`connection` is null for local, or a connection id) ----------
poly.usage = {
  // Trigger a single CLI usage refresh (coalescing concurrent requests for the same agent) and emit `usage` events.
  refresh(agent, connection = null) { throw new Error('not built'); },
  // Human-readable billing/plan label ('Claude Max', 'API key'), or null.
  runsOn(agent, connection = null) { throw new Error('not built'); },
  // Every plan's usage shown, on every machine, read again.
  refreshEverything() { throw new Error('not built'); },
};

// ---- Standalone model/effort picker (`poly.modelControl`), populated by `model-picker.js` -----------------------------
poly.models = {
  // Mount model and effort controls inside `host` for `{ agent, model, effort, options }`, invoking `onChange(value)` on
  // update. Passing `agent` restricts the menu to that agent alone, with "{agent} default" omitting effort; `acpOptions`
  // offers another ACP agent's own effort, picked into `options`. Returns `{ set, dispose }`.
  control(host, { value, heading, onChange, agent, acpOptions }) { throw new Error('not built'); },
};
// ---- App-level undo/redo (`poly.undo`) --------------------------------------------------------------------------------
// Handles undoable sidebar and composer actions (pin, rename, archive, remove project, delete follow-up): pushing an
// entry clears the redo stack; ⌘Z runs the newest entry's `undo` and shows its `label` in a toast; ⇧⌘Z runs `redo`
// silently; entries expire after 60 s (`expiresAfterMs`); failures drop the entry and display the error. Runs serially.
// Text inputs retain their own native ⌘Z / ⇧⌘Z (`keys.js`).
const UNDO_LIFE = 60_000;
let undoEntries = [];
let undoQueue = Promise.resolve();
let undoPushes = 0;
function settleUndo() {
  const now = Date.now();
  undoEntries = undoEntries.filter(entry => entry.side && now - entry.at < UNDO_LIFE);
}
function runUndo(entry, way) {
  if (entry.side !== way || (way === 'redo' && !entry.redo)) return false;
  entry.side = null;
  const since = undoPushes;
  undoQueue = undoQueue.then(async () => {
    // The notice the entry's undo put up goes as the entry runs again, as the app's runner takes an entry's notice away
    // as the entry leaves its stack (`FbPV`, `C`, `dismiss`): no notice stays to say what a redo has made untrue.
    entry.shown?.();
    entry.shown = null;
    try {
      if (!(way === 'undo' && entry.restoreFirst)) await navigateUndo(entry.location);
      await (way === 'undo' ? entry.undo() : entry.redo());
      if (way === 'undo' && entry.restoreFirst) await navigateUndo(entry.location);
    } catch (error) { fail(error); return; }
    if (way === 'undo') entry.shown = toast(entry.label || 'Action undone');
    // An action taken while this one was undone has cleared what could be redone, this one with it (the app's
    // `redoInvalidatedThroughOrder`); one with no `redo` cannot be.
    if (way === 'undo' && (undoPushes !== since || !entry.redo)) return;
    Object.assign(entry, { side: way === 'undo' ? 'redo' : 'undo', at: Date.now() });
    settleUndo();
    if (!undoEntries.includes(entry)) undoEntries.push(entry);
  });
  return true;
}
function newestUndo(side) {
  settleUndo();
  return undoEntries.reduce((last, entry) => (entry.side === side && (!last || entry.at >= last.at) ? entry : last), null);
}
// The screen goes to the action's place only where it is elsewhere, as the app's runner prepares a navigation only for a
// location that differs from the one in hand (`FbPV`, `I`).
async function navigateUndo(location) {
  if (location?.chatId) {
    if (state.chatId === location.chatId && state.chat?.id === location.chatId) return;
    await openChat(location.chatId);
    if (state.chat?.id !== location.chatId) throw new Error('The action’s chat could not be reopened.');
  } else if (location?.projectId) {
    if (!projectById(location.projectId)) throw new Error('The action’s project is no longer available.');
    if (state.project?.id === location.projectId) return;
    await openProject(location.projectId);
  }
}
poly.undo = {
  // Record an undoable user action: `label` is shown in a toast on undo; `undo()` and `redo()` may return promises and
  // reject with an error message. Returns `{ undo(), redo() }` so a toast's Undo button invokes the same one-shot entry.
  push({ label = '', undo, redo = null, location = { chatId: state.chatId, projectId: state.project?.id }, restoreFirst = false }) {
    if (typeof undo !== 'function') throw new Error('An action to undo needs its undo.');
    undoPushes += 1;
    for (const entry of undoEntries) if (entry.side === 'redo') entry.side = null;
    settleUndo();
    const entry = { label: String(label || ''), undo, redo: typeof redo === 'function' ? redo : null, location: { ...location }, restoreFirst, side: 'undo', at: Date.now() };
    undoEntries.push(entry);
    return { undo: () => runUndo(entry, 'undo'), redo: () => runUndo(entry, 'redo') };
  },
  // ⌘Z and ⇧⌘Z: the newest entry the keys reach, undone or redone; false where there is none.
  undo() { const entry = newestUndo('undo'); return entry ? runUndo(entry, 'undo') : false; },
  redo() { const entry = newestUndo('redo'); return entry ? runUndo(entry, 'redo') : false; },
};

// ---- Navigation history (`poly.nav`): back/forward and recently viewed chats ------------------------------------------
// Keeps up to 50 visited routes (oldest first) for the session; consecutive duplicate routes are ignored, navigating
// forward trims stale future entries, and back/forward skip deleted, archived, or removed chats/projects.
const NAV_LIMIT = 50;
let navEntries = [];
let navAt = -1;
let navigating = false;
let viewed = [];
const sameRoute = (a, b) => ((a.chatId || b.chatId) ? a.chatId === b.chatId : a.projectId === b.projectId);
const liveRoute = entry => (entry.chatId ? Boolean(chatSummary(entry.chatId)) : Boolean(projectById(entry.projectId)));
function navGoes(step) {
  for (let at = navAt + step; at >= 0 && at < navEntries.length; at += step) if (liveRoute(navEntries[at])) return at;
  return -1;
}
const tellNav = () => emit('nav', { back: navGoes(-1) >= 0, forward: navGoes(1) >= 0 });
function recordRoute({ projectId = null, chatId = null } = {}) {
  if (!projectId && !chatId) return;
  const route = { projectId, chatId };
  if (chatId) viewed = [chatId, ...viewed.filter(id => id !== chatId)].slice(0, NAV_LIMIT);
  const current = navEntries[navAt];
  if (current && (navigating || sameRoute(current, route))) navEntries[navAt] = route;
  else {
    navEntries = [...navEntries.slice(0, navAt + 1), route].slice(-NAV_LIMIT);
    navAt = navEntries.length - 1;
  }
  tellNav();
}
on('route', recordRoute);
// The new chat on screen was made (`ensureChat`): its entry, and the chats viewed, take its id.
function navMade(projectId, chatId) {
  const current = navEntries[navAt];
  if (current && !current.chatId && current.projectId === projectId) navEntries[navAt] = { projectId, chatId };
  viewed = [chatId, ...viewed.filter(id => id !== chatId)].slice(0, NAV_LIMIT);
  tellNav();
}
function navGo(step) {
  const at = navGoes(step);
  if (at < 0) return false;
  const entry = navEntries[at];
  navAt = at;
  const was = navigating;
  navigating = true;
  try {
    const opened = entry.chatId ? openChat(entry.chatId, { reveal: true }) : newChat(entry.projectId, { reveal: true });
    Promise.resolve(opened).catch(fail);
  } finally { navigating = was; }
  tellNav();
  return true;
}
poly.nav = {
  // ⌘[ and ⌘]: the route before or after, the screen moved to it; false where there is none.
  back: () => navGo(-1),
  forward: () => navGo(1),
  // The chats viewed in this run, the latest first (the chat on screen first, where one is), each once, those no longer
  // listed left out: [chat id].
  recent: () => viewed.filter(id => chatSummary(id)),
};
// Emit `nav` (`{ back, forward }`) whenever navigation availability changes.

// ---- Multi-chat split view (chats as tabs) ----------------------------------------------------------------------------
// Every chat can be opened as a tab alongside the main chat (`scopes[0]`) via Open to the side or ⌥-click, and splits,
// moves, and closes like any other tab. Each mounted chat gets its own scoped `poly` (`api`) delegating to its own
// state, right panel, and focus-scoped commands (`adopt`). The global `state` reflects whichever chat currently has
// focus so the sidebar, "This chat", right panel and shortcuts target it; background chat scopes keep their own state
// (`own`, read by `chatLevel`) and isolated navigation counters. While only one chat is open, `activeScope` is
// null and the main scope uses the page `api` directly.
const CHAT_FIELDS = ['project', 'chatId', 'chat', 'records', 'more', 'failedChat', 'failedReason', 'unconfirmed'];
const SCOPE_EVENTS = new Set(['route', 'chat', 'worktree', 'take-back']);
const SCOPE_PARTS = ['background', 'review', 'usage', 'models', 'worktree', 'brief'];
const scopes = [];
const dispatched = new Set();
let swapping = false;
// Makes the `poly` of a chat opened beside the middle's own, its parts mounted (shell.js `makeChatTab`).
let makeChatTab = null;
const ownOf = scope => (!activeScope || scope === activeScope ? state : scope.own);
const ownId = id => (id === 'chat' ? ownChatTab() : id);
// The pane functions for a chat other than the one in focus: the chat a tab opens for, and whose pane it opens by.
function inPaneScope(scope, run) {
  if (!activeScope || scope === activeScope || scope === paneScope) return run();
  const kept = paneScope;
  paneScope = scope;
  try { return run(); } finally { paneScope = kept; }
}
function scopeEmit(scope, type, ...args) {
  for (const fn of [...(scope.listeners.get(type) || [])]) {
    try { fn(...args); } catch (error) { console.error(`A "${type}" listener failed:`, error); }
  }
}
const emptyChat = () => ({ project: null, chatId: null, chat: null, records: [], more: false, failedChat: null, failedReason: null, unconfirmed: null });
function createScope({ panel = null } = {}) {
  const first = !scopes.length;
  const scope = {
    panel, record: first ? chatRecord : makeChatRecord(`chat-tab-${scopes.length}`), enabled: first,
    own: Object.assign(Object.create(state), emptyChat()), commands: new Map(), listeners: new Map(), parts: {}, place: null,
    nav: { route: scopes.length * 1e9, startAsk: null, removed: null }, composer: null, workbench: null,
  };
  const mine = () => !activeScope || activeScope === scope;
  // Files, Git and `/api/open` in the chat's own folder where it asks while another has the focus (`address`).
  const near = path => {
    if (mine() || !FOLDER_ROUTE.test(path) || /[?&](?:chatId|projectId)=/.test(path) || /^\/api\/open\?(?:[^#]*&)?folder=/.test(path)) return path;
    if (scope.own.chatId) return withQuery(path, `chatId=${enc(scope.own.chatId)}`);
    return scope.own.project ? withQuery(path, `projectId=${enc(scope.own.project.id)}`) : path;
  };
  scope.parts.worktree = Object.create(poly.worktree, {
    start: { value: () => (mine() ? startAnswer() : startAnswer(scope.own, scope.nav.startAsk, scope.nav.route)), configurable: true },
    place: { value: () => (mine() ? worktreePlace() : scope.place), configurable: true },
    settled: { value: () => (mine() ? worktreeSettled() : Promise.resolve()), configurable: true },
  });
  for (const name of SCOPE_PARTS) scope.parts[name] ||= Object.create(poly[name]);
  scope.api = Object.create(poly, {
    state: { get: () => (mine() ? state : scope.own) },
    composer: { get: () => scope.composer, set: value => { scope.composer = value; if (mine()) poly.composer = value; } },
    workbench: { get: () => scope.workbench, set: value => { scope.workbench = value; if (mine()) poly.workbench = value; } },
    ...Object.fromEntries(SCOPE_PARTS.map(name => [name, { get: () => scope.parts[name] }])),
  });
  Object.assign(scope.api, {
    // The page's own `poly`, which follows the focus; the chat's own tab body, for a part that looks for its composer.
    root: poly,
    column: scope.record.body,
    isFocused: mine,
    get: path => get(near(path)),
    post: (path, body, init) => post(near(path), body, init),
    raw: (path, init) => raw(near(path), init),
    on(type, fn) {
      if (!SCOPE_EVENTS.has(type)) return on(type, fn);
      if (!scope.listeners.has(type)) scope.listeners.set(type, new Set());
      scope.listeners.get(type).add(fn);
      const off = on(type, (...args) => { if (mine() && !swapping) fn(...args); });
      return () => { scope.listeners.get(type)?.delete(fn); off(); };
    },
    tabs: new Proxy(poly.tabs, { get: (tabs, name) => (typeof tabs[name] === 'function' ? (...args) => inPaneScope(scope, () => tabs[name](...args)) : tabs[name]) }),
    panels: Object.create(panels, { right: { get: () => scope.panel?.api ?? panels.right } }),
    // A command registered by a chat runs in the chat that has the focus, which registered its own the same way.
    commands: Object.create(commands, { register: { value(id, command) {
      scope.commands.set(id, command);
      if (!dispatched.has(id)) {
        dispatched.add(id);
        commands.register(id, {
          ...command,
          ...(command.enabled !== undefined ? { enabled: () => { const own = (activeScope || scopes[0])?.commands.get(id); return own ? (typeof own.enabled === 'function' ? own.enabled() : own.enabled !== false) : false; } } : {}),
          run: arg => { const own = (activeScope || scopes[0])?.commands.get(id); return own ? own.run(arg) : false; },
        });
      }
      return () => { if (scope.commands.get(id) === command) scope.commands.delete(id); };
    } } }),
    // A chat opened or made new from a chat on screen opens as from the sidebar (`openChat`, `newChat`); the chat a tab
    // without the focus makes for itself is its own.
    ensureChat: () => { if (!mine()) focusScope(scope); return ensureChat(); },
  });
  scopes.push(scope);
  return scope;
}
// The page takes the shared names the chat's parts filled: its composer, its workbench, its `poly.worktree.mode` …
function adopt(scope) {
  poly.composer = scope.composer;
  poly.workbench = scope.workbench;
  for (const name of SCOPE_PARTS) Object.assign(poly[name], scope.parts[name]);
}
// Move focus to another visible chat without redrawing either chat's body (`swapping`).
function focusScope(scope, { reveal = false, leaf = null, blurOther = false } = {}) {
  if (!activeScope || !scope?.enabled || activeScope === scope) return false;
  const from = activeScope;
  for (const key of CHAT_FIELDS) from.own[key] = state[key];
  from.place = worktreePlace();
  Object.assign(from.nav, { route, startAsk, removed });
  activeScope = scope;
  ({ route, startAsk, removed } = scope.nav);
  for (const key of CHAT_FIELDS) state[key] = scope.own[key];
  chatRecord = scope.record;
  const layout = currentLayout();
  const scopeLeaf = (leaf && leavesOf(layout.root).includes(leaf) ? leaf : null) || paneHolding(layout, scope.record.id);
  if (scopeLeaf) {
    const scopeNode = paneParts.get(scopeLeaf)?.node;
    if (blurOther && document.activeElement instanceof HTMLElement && scopeNode && !scopeNode.contains(document.activeElement) && document.activeElement.closest?.('.pane')) document.activeElement.blur();
    touch(layout, scopeLeaf, scopeLeaf);
  }
  // Display only the focused chat's right panel, preserving its open/closed state across focus switches.
  const open = from.panel.api.isOpen();
  from.panel.setAway(true);
  scope.panel.setAway(false, open);
  panelParts.right = scope.panel;
  adopt(scope);
  askStart();
  askRemoved();
  swapping = true;
  try { announceRoute({ reveal }); emit('chat', {}); } finally { swapping = false; }
  chatLevels.get(state.chatId)?.look();
  return true;
}
const showScope = (scope, options) => { bringFront(scope.record.id); focusScope(scope, options); };

// Whether a non-active chat tab, or any live companion tab of its chat (file, diff, sub-agent, command output;
// side chats have their own events), is currently on screen.
function scopeNeedsLive(scope) {
  if (!scope?.enabled) return false;
  if (tabOnScreen(scope.record.id)) return true;
  const key = chatKeyOf(ownOf(scope));
  for (const record of tabRecords.values()) {
    if (record.kind === 'chat' || record.chat !== key) continue;
    if (record.kind === 'agent' && record.agentKind === 'side') continue;
    if ((record.kind === 'file' || record.kind === 'diff' || record.kind === 'output' || record.kind === 'agent') && tabOnScreen(record.id)) return true;
  }
  return false;
}

// A chat counts as visible (for clearing unread marks and suppressing notifications) only while its tab is active in a
// visible pane — not behind another tab or hidden by another maximized pane.
const chatsOnScreen = () => new Set(scopes.filter(scope => scope.enabled && tabOnScreen(scope.record.id)).map(scope => ownOf(scope).chatId).filter(Boolean));
poly.onScreen = id => Boolean(id) && chatsOnScreen().has(id);
// A chat that comes on screen is told (`on-screen`, its id), so that the unread mark it took while out of sight clears as
// it does when the chat is opened (`sidebar.js`), as Orca's scan acknowledges what comes on screen by the same test it
// marks by (`on-screen-attention-scan.ts`, `startOnScreenAttentionScan`).
let shownChats = new Set();
on('layout', () => {
  const before = shownChats;
  shownChats = chatsOnScreen();
  for (const id of shownChats) if (!before.has(id)) emit('on-screen', id);
});

// ---- A chat beside the middle's own: opened, shown with its panes, closed ---------------------------------------------
// The middle's own chat takes the focus as the first chat opens beside it; from then a click, or the focus coming in, on a
// chat's tab or on a tab of that chat's gives that chat the focus.
function beginScopes() {
  if (activeScope || !scopes.length) return;
  activeScope = scopes[0];
  const take = event => {
    const elTarget = event.target instanceof Element ? event.target : null;
    const paneEl = elTarget?.closest('.pane[data-pane]') || null;
    const leaf = paneEl ? paneById(currentLayout(), paneEl.dataset.pane) : null;
    const node = elTarget?.closest('.pane-tab, .tab-body') || null;
    let record = node && (node.classList.contains('pane-tab') ? tabRecords.get(node.dataset.tab) : [...tabRecords.values()].find(item => item.body === node));
    if (!record && leaf) {
      const frontId = frontOf(leaf);
      if (frontId) record = tabRecords.get(frontId) || null;
    }
    const scope = record && scopes.find(each => each.enabled && (record.kind === 'chat' ? each.record === record : chatKeyOf(ownOf(each)) === record.chat));
    if (scope) focusScope(scope, { leaf, blurOther: event.type === 'pointerdown' });
  };
  hostOfPanes()?.addEventListener('pointerdown', take, true);
  hostOfPanes()?.addEventListener('focusin', take);
}
// The chat `chatId` comes on screen in its tab `id`, which stands in the panes on screen: a chat tab's `poly` left by an
// earlier chat takes it, else one is made; its chat is read, the focus left where it is.
function enableChatTab(id, chatId) {
  beginScopes();
  const scope = scopes.find((each, at) => at > 0 && !each.enabled) || makeChatTab?.();
  if (!scope) return null;
  scope.record.id = id;
  scope.record.item.dataset.tab = id;
  tabRecords.set(id, scope.record);
  scope.enabled = true;
  Object.assign(scope.own, emptyChat(), { project: projectById(chatSummary(chatId)?.project) || null, chatId });
  scope.place = null;
  scope.nav.route += 1;
  scopeEmit(scope, 'route', { projectId: scope.own.project?.id ?? null, chatId });
  // What was kept of the chat is drawn at once, as `openChat` draws it, and brought up to date by its read.
  const kept = takeKept(chatId);
  if (kept) Object.assign(scope.own, { chat: kept.chat, records: kept.records, more: kept.more, unconfirmed: chatId });
  scopeEmit(scope, 'chat', { replace: true });
  refresh(chatId);
  return scope;
}
// Unmount a side-by-side chat when closed or navigated away, keeping its tab slots saved and pooling its scope for reuse.
function disableChatTab(scope) {
  if (draggedTab === scope.record) clearTabDrag();
  scope.enabled = false;
  if (scope === activeScope) {
    const ownEntry = paneHolding(currentLayout(), 'chat')?.tabs.find(item => item.id === 'chat');
    const fallback = (ownEntry?.closed && scopes.find((each, index) => index > 0 && each.enabled && each !== scope)) || scopes[0];
    focusScope(fallback);
  }
  keepChat(scope.own);
  Object.assign(scope.own, emptyChat());
  scope.nav.route += 1;
  scopeEmit(scope, 'route', { projectId: null, chatId: null });
  scopeEmit(scope, 'chat', { replace: true });
  tabRecords.delete(scope.record.id);
  scope.record.item.remove();
  scope.record.body.remove();
}
// The chats beside the middle's own follow the panes on screen: those its chat's panes hold come on screen with them (that
// chat opened, the page's start), and each other leaves. One whose chat the list does not hold (archived, deleted, a
// machine's not read) is not shown, its tab kept in its place. Answers whether one came or went.
function syncChatTabs() {
  if (!scopes.length) return false;
  const home = ownOf(scopes[0]).chatId;
  const wanted = new Map();
  for (const leaf of leavesOf(currentLayout().root)) {
    for (const entry of leaf.tabs) {
      const chatId = entry.kind === 'chat' && entry.id.startsWith('chat:') ? entry.id.slice(5) : null;
      if (chatId && chatId !== home && chatSummary(chatId) && !wanted.has(chatId)) wanted.set(chatId, entry.id);
    }
  }
  let moved = false;
  for (const scope of scopes.slice(1)) {
    if (!scope.enabled) continue;
    const chatId = ownOf(scope).chatId;
    if (wanted.get(chatId) === scope.record.id) wanted.delete(chatId);
    else { disableChatTab(scope); moved = true; }
  }
  for (const [chatId, id] of wanted) if (enableChatTab(id, chatId)) moved = true;
  return moved;
}
on('index', () => {
  for (const scope of scopes) if (scope.enabled && scope !== activeScope && scope.own.project) scope.own.project = projectById(scope.own.project.id) || scope.own.project;
  if (syncChatTabs()) changed(); else titleChatTabs();
});
// Keep chat tab titles synchronized with their chat summaries (`titleChatTabs`, updating only changed labels).
on('chat', () => titleChatTabs());
on('summary', () => {
  if (activeScope && syncChatTabs()) changed(); else titleChatTabs();
});
// Detach a side-by-side chat tab from its leaf and disable its scope without prompting (used by `closeChatTab` after
// settling unsaved files, and by `detachForPromote` when moving a chat to `scopes[0]` while keeping its unsaved state).
function detachChatTab(scope) {
  const layout = currentLayout();
  const record = scope.record;
  const leaf = paneHolding(layout, record.id);
  if (!scope.enabled || !leaf) return false;
  const focused = record.body.contains(document.activeElement) || record.item.contains(document.activeElement);
  // Its place goes first, so that the focus going back to the middle's own chat does not bring it back (`syncChatTabs`).
  const at = leaf.tabs.findIndex(entry => entry.id === record.id);
  if (leaf.front === record.id) leaf.front = neighbour(leaf, at)?.id ?? null;
  leaf.tabs.splice(at, 1);
  disableChatTab(scope);
  if (leavesOf(layout.root).includes(leaf) && !liveIn(leaf).length) removeLeaf(layout, leaf);
  changed();
  if (focused) refocus(leaf);
  return true;
}
// User closes a side-by-side chat tab (×, ⌘W, menu): removes it from panes and drops any emptied pane.
async function closeChatTab(record) {
  const scope = scopes.find(each => each.record === record);
  if (!scope?.enabled || !paneHolding(currentLayout(), record.id)) return false;
  // Its file tabs with unsaved edits are asked about once, by name; a Save that fails keeps the chat open.
  const files = scope.workbench?.unsavedFiles?.() || [];
  if (files.length) {
    const choice = await askToSave(files);
    if (!choice || !scope.enabled) return false;
    if (!(await scope.workbench.settleUnsaved(choice))) return false;
  }
  return detachChatTab(scope);
}
// User closes the main chat tab: keeps its closed slot in place so clicking its sidebar row, ⇧⌘T, or the empty-state
// Chat action restores it without ending the chat.
function closeOwnChat(record) {
  if (draggedTab === record) clearTabDrag();
  const layout = currentLayout();
  const leaf = paneHolding(layout, 'chat');
  const entry = leaf?.tabs.find(item => item.id === 'chat');
  if (!entry || entry.closed) return false;
  const focused = record.body.contains(document.activeElement) || record.item.contains(document.activeElement);
  const at = leaf.tabs.indexOf(entry);
  entry.closed = true;
  if (leaf.front === 'chat') leaf.front = neighbour(leaf, at)?.id ?? null;
  if (layout.view === 'chat') layout.view = 'split';
  rememberClosed(screenKey(), { reopen: () => (reopenChat() ? 'chat' : null), pane: leaf.id, index: at, name: null });
  // A chat beside it on screen takes the focus, so that the keys act on a chat that shows.
  const other = scopes.find((scope, index) => index > 0 && scope.enabled);
  if (other && activeScope === scopes[0]) focusScope(other);
  changed();
  if (focused) refocus(leaf);
  return true;
}
// The middle's own chat's tab put back where it stood and brought to the front, in the tree on screen or in the kept
// tree of the chat `key` about to come on screen. Answers whether it was closed.
function reopenChat(key = null) {
  const layout = key ? layouts[key] : currentLayout();
  const leaf = layout && paneHolding(layout, 'chat');
  const entry = leaf?.tabs.find(item => item.id === 'chat');
  if (!entry) return false;
  const was = Boolean(entry.closed);
  delete entry.closed;
  leaf.front = 'chat';
  leaf.hidden = false;
  if (layout.view === 'full') layout.fullPane = leaf.id;
  if (!key) changed();
  return was;
}
// Promote a preview tab to permanent (edited, double-clicked, or explicitly reopened).
function keepTab(record) {
  if (!record?.preview) return;
  record.preview = false;
  drawItem(record);
}
// Open a chat to the side in a half-width split beside the active pane (focusing it if already open), or at an explicit
// drop `target` (`dropTargetAt`) via unified `placeTab` so existing chat tabs move in place rather than duplicating.
function openToSide(chatId, { side = 'right', focus = true, target = null } = {}) {
  // A phone has no side: the chat asked for takes the screen, and one opened beside others waits on Home.
  if (shell.phone) { if (focus) void openChat(chatId).catch(fail); return true; }
  const holder = scopes.find(scope => scope.enabled && ownOf(scope).chatId === chatId);
  if (holder) {
    if (target) placeTab(holder.record.id, target, { focus: false });
    if (focus) showScope(holder);
    return true;
  }
  if (!chatSummary(chatId) || !makeChatTab) return false;
  const id = `chat:${chatId}`;
  const scope = enableChatTab(id, chatId);
  if (!scope) return false;
  const layout = currentLayout();
  const at = target || { type: 'edge', leaf: keyPane() || chatPaneOf(layout), side, room: true };
  if (at.type === 'edge' || at.type === 'root') {
    layout.fullDefault = false;
    if (layout.view !== 'split') { layout.view = 'split'; changed(); }
  }
  // Let go on its own pane's side where it is that pane's only tab, it moves nothing, and shows where it stood; a place
  // gone from the screen since the drag began leaves it nowhere, and it does not come.
  const placed = placeTab(id, at, { entry: { id, kind: 'chat' }, focus: false });
  if (!placed && !bringFront(id)) {
    disableChatTab(scope);
    changed();
    return false;
  }
  if (at.type === 'edge' && placed === at.leaf) toast('No room for a pane beside this one');
  if (focus) { focusScope(scope); scope.composer?.focus?.(); }
  return true;
}
// Create a brand-new chat in the current project (or General when none) and open it directly in a new split
// pane beside `leaf`, leaving the current chat untouched. Checks room before creating so no orphan chat is left behind.
async function newChatToSide(leaf, side = 'right') {
  const project = state.project;
  if (project && away(project)) {
    toast('Connect this machine to start a new chat');
    return false;
  }
  const layout = currentLayout();
  const current = leaf && leavesOf(layout.root).includes(leaf) ? leaf : keyPane() || chatPaneOf(layout);
  if (!current) return false;
  const leafId = current.id;
  layout.fullDefault = false;
  if (layout.view !== 'split') { layout.view = 'split'; changed(); }
  ensureFreshPaneBoxes();
  makeRoomBeside(current, side, 'chat');
  if (!roomBeside(current, side, 'chat')) {
    toast('No room for a pane beside this one');
    return false;
  }
  const summary = project
    ? await post(`/api/projects/${enc(project.id)}/chats`, {})
    : await post('/api/standalone-chat', {});
  applySummary(summary);
  if (!chatSummary(summary.id)) await readProjects();
  const liveLayout = currentLayout();
  const dest = paneById(liveLayout, leafId) || keyPane() || chatPaneOf(liveLayout);
  const target = dest ? { type: 'edge', leaf: dest, side, room: true } : null;
  if (!openToSide(summary.id, { side, target })) {
    toast('No room for a pane beside this one');
    return false;
  }
  return true;
}
// Other non-archived, non-empty chats eligible to open side-by-side (excluding chats already open in a pane), current
// project first then other projects, newest first.
function openableChats(limit = 12) {
  const openIds = new Set(scopes.filter(scope => scope.enabled).map(scope => ownOf(scope).chatId).filter(Boolean));
  const currentProjectId = state.project?.id || null;
  const list = [];
  for (const project of state.projects || []) {
    for (const chat of project.chats || []) {
      if (chat.archived || chat.empty || chat.sideParent || openIds.has(chat.id)) continue;
      list.push({ id: chat.id, title: chat.title || 'New chat', projectId: project.id, projectName: project.standalone ? '' : project.name || '', updatedAt: String(chat.updatedAt || '') });
    }
  }
  list.sort((a, b) => {
    const aSame = a.projectId === currentProjectId ? 0 : 1;
    const bSame = b.projectId === currentProjectId ? 0 : 1;
    if (aSame !== bSame) return aSame - bSame;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
  return list.slice(0, limit);
}
// What a fork's tab and sidebar row say of the chat it was forked from (`ChatSummary.forkedFrom`).
export const forkedWords = fork => `Forked from “${fork.title || 'New chat'}”`;
// A chat tab displays the chat's title directly in the tab strip, with its project and any missing-folder note on hover.
function titleChatTabs() {
  for (const scope of scopes) {
    if (!scope.enabled) continue;
    const own = ownOf(scope);
    // Derive the tab title from the chat summary (matching the sidebar), falling back to chat state only if unlisted.
    const summary = own.chatId ? chatSummary(own.chatId) : null;
    const title = (summary ? summary.title : own.chat?.id === own.chatId ? own.chat?.title : null) || 'New chat';
    const project = own.project;
    const gone = project?.available === false && !away(project);
    // A fork's tooltip names the chat it was forked from while that chat exists.
    const forkLine = summary?.forkedFrom ? `\n${forkedWords(summary.forkedFrom)}` : '';
    const tooltip = project ? `${title}${forkLine}\n${project.name}${gone ? ' · This project folder was deleted or moved' : ''}` : null;
    if (scope.record.title === title && scope.record.tooltip === tooltip && scope.record.warning === gone) continue;
    Object.assign(scope.record, { title, tooltip, warning: gone });
    drawItem(scope.record);
  }
}
// The chat a chat's tab shows, for its menu (`final-frame/hand.js`).
const chatOfTab = record => { const scope = scopes.find(each => each.record === record); return scope ? ownOf(scope).chatId : null; };
const chatTabs = {
  create: createScope,
  makePanel,
  adopt,
  openToSide,
  // Whether a chat is on screen in a chat's tab.
  onScreen: id => scopes.some(scope => scope.enabled && ownOf(scope).chatId === id),
  // Detach a side chat tab without prompting on its unsaved editors so `openChat(id)` can promote it into `scopes[0]`
  // while `final-files/pane.js` carries its unsaved buffers and untitled documents across scopes.
  detachForPromote(id) {
    const scope = scopes.find((each, index) => index > 0 && each.enabled && ownOf(each).chatId === id);
    return scope ? detachChatTab(scope) : false;
  },
  // Prompt and settle unsaved editor tabs across the given on-screen chats before archiving or removing their worktrees.
  async settleUnsaved(ids) {
    const wanted = new Set((ids || []).filter(Boolean));
    const dirty = scopes
      .filter(scope => scope.enabled && wanted.has(ownOf(scope).chatId))
      .map(scope => ({ scope, files: scope.workbench?.unsavedFiles?.() || [] }))
      .filter(item => item.files.length > 0);
    if (!dirty.length) return true;
    const choice = await askToSave(dirty.flatMap(item => item.files));
    if (!choice) return false;
    for (const { scope } of dirty) {
      if (!scope.enabled) continue;
      if (!(await scope.workbench.settleUnsaved(choice))) return false;
    }
    return true;
  },
  // The tabs of a chat on screen (the middle's own, or one beside it): a tab opened through them is that chat's and is
  // placed by its pane (`inPaneScope`), as one its own parts open; null where the chat is not on screen.
  tabsOf: id => scopes.find(scope => scope.enabled && ownOf(scope).chatId === id)?.api.tabs || null,
  // Every chat in the panes, the middle's own first: its project and chat (`own`), and its `poly.tabs` as `tabsOf` gives it.
  all: () => scopes.filter(scope => scope.enabled).map(scope => ({ own: ownOf(scope), tabs: scope.api.tabs })),
  use(make) { makeChatTab = make; },
};

// The phone's layout (`mobile-shell.js`, `mobile.css`): the iOS app, or a paired device with a phone's screen, upright or
// on its side. Before the page is told which it is, one opened without the Mac's own `?token=` is a paired one, so that
// the desktop's frame never shows first. `shell.phone` and the class on the root say so; `phone` tells of a change.
const phoneScreen = window.matchMedia('(max-width: 768px), (max-height: 500px) and (pointer: coarse)');
const wantsPhone = () => !app.native && (app.ios || (phoneScreen.matches && (state.remoteSession ? state.remoteSession.remote === true : !token)));
function syncPhone() {
  const on = wantsPhone();
  if (on === shell.phone) return;
  shell.phone = on;
  document.documentElement.classList.toggle('phone-ui', on);
  renderPanes();
  emit('phone', on);
}
// The shell's own, for shell.js and the files it mounts.
export const shell = {
  phone: false,
  chatTabs,
  // The chat menu's first items for a chat, `items(chatId)`, given by shell.js, read by `projects.js` `chatMenu`.
  columns: {},
  emit, dialog, askToSave, fail, ordered, applySummary, level, readProjects, readSettings, readAgents, keyLabel, parseKey, matchesKey, zoomStep, isMac, rightClickSelection, addUnloadVeto,
  focusBefore, returnFocus, reconnect, holdReads,
  chatSummary, projectById, ready, moveChatFolder,
  panel(name, host) { panelParts[name] = makePanel(name, host); return panelParts[name]; },
  panelParts,
  // Internal pane hooks exposed to `shell.js`: main chat body (`#conversation` + `#composer`), render trigger, ⌘W and
  // tab-cycle handlers, minimum center width, and chat tab context menu.
  tabs: {
    // A tab's own menu, and its close as its × does it, asking where the tab asks: a phone's page has them (`mobile-pages.js`).
    menu: tabMenu,
    close: closeByOwner,
    toggleContent() {
      const layout = currentLayout();
      if (layout.view !== 'full') { this.setView(layout.view === 'chat' ? 'split' : 'chat'); return true; }
      const leaf = paneById(layout, layout.fullPane) || chatPaneOf(layout);
      const record = tabRecords.get(frontOf(leaf))?.kind === 'chat'
        ? [...tabRecords.values()].filter(tab => tab.chat === chatKeyNow() && tab.kind !== 'chat').sort((a, b) => b.frontedAt - a.frontedAt)[0]
        : chatRecord;
      if (!record) return false;
      const target = paneHolding(layout, record.id);
      if (!target) return false;
      layout.fullPane = target.id;
      target.front = record.id;
      target.hidden = false;
      touch(layout, target);
      changed();
      if (record === chatRecord) poly.composer?.focus?.(); else record.focus?.();
      return true;
    },
    view: () => currentLayout().view || 'split',
    setView(view) {
      const layout = currentLayout();
      // Focusing the chat view restores a closed main chat tab if needed.
      if (view === 'chat') reopenChat();
      const pane = byRecency(layout).find(shownLeaf) || chatPaneOf(layout);
      layout.view = view;
      layout.fullDefault = false;
      layout.fullPane = pane.id;
      changed();
    },
    chatBody: chatRecord.body,
    render: changed,
    closeFront,
    step: stepFront,
    // Tab shortcut hooks (⌘T, ⌥⌘W, ⇧⌘T); each returns false if inapplicable.
    newTab: newTabKey,
    closeOthers,
    reopen: reopenTab,
    // The middle's least width; `{ lead }` as it would be with the left group shown (true) or not (false); `{ unfolded }`
    // as it would be with its folded splits back (`unfoldedRoot`); `{ controls: false }` the panes' own, without the room
    // the window's controls over the top row take.
    least({ lead = null, unfolded = false, controls = true } = {}) {
      leadAs = lead;
      roomAs = controls;
      const root = unfolded ? unfoldedRoot(currentLayout()) : currentLayout().root;
      try { return leastWidth(root, root) || 320; } finally { leadAs = null; roomAs = true; }
    },
    setChatMenu(fn) { chatMenuOf = typeof fn === 'function' ? fn : null; },
    // Inline rename of a chat tab delegates to `projects.js` `setChatTitle` (provided by `shell.js`).
    setChatRename(fn) { chatRenameOf = typeof fn === 'function' ? fn : null; },
    // Top-bar control overlays (`placeBar`): `{ lead, end, home() }`, with `home` returning them to `#header` when no pane shows.
    setBar(parts) { bar = parts; watchBar(); placePanes(); },
    setChatTools(fn) {
      chatTools = typeof fn === 'function' ? fn : null;
      for (const record of tabRecords.values()) if (record.kind === 'chat') disposeTools(record);
      changed();
    },
    splitFront,
    moveAcross: moveFrontAcross,
    moveWithin: moveFrontWithin,
    reopenChat: () => { if (activeScope && activeScope !== scopes[0]) focusScope(scopes[0]); return reopenChat(); },
  },
};
phoneScreen.addEventListener('change', syncPhone);
on('remote-session', syncPhone);
syncPhone();
// Instant WKWebView hover tooltips — macOS WKWebView delays or drops native `title` tooltips, so interactive
// toolbar/chrome controls use a single crisp floating tooltip (220ms open, 0ms when gliding across siblings), including
// the "This chat" card (`.lower-section`) where MCP server counts and Reconnect details live, and the window's own
// controls over the top row (`.bar-lead`, `.bar-end`, `.bar-corner`: sidebar, New chat, Back/Forward, Run, Compare,
// terminal, right panel), as VS Code's action bar gives every title-bar button its own hover (`actionViewItems.ts`
// `updateTooltip` → `setupManagedHover`), never the native `title`.
(function mountInstantTooltips() {
  if (typeof document === 'undefined' || !document.body) return;
  const SCOPE = '.pane-row, #header, .bar-lead, .bar-end, .bar-corner, #status-bar, .sidebar-top, .side-head, .heading-tools, .composer, .message-rail, .row-tools, .browser-toolbar, .lower-section, .chat-tags-compact';
  const tip = el('div', { class: 'poly-tooltip', role: 'tooltip', hidden: true });
  document.body.append(tip);
  let active = null;
  let timer = null;
  let closedAt = 0;
  const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };
  // The browser's own tooltip is off while ours shows: the control's `title` is empty, its place among the attributes kept.
  const take = node => { if (node.title) { tipped = { node, title: node.title }; node.title = ''; } };
  const restore = () => { if (tipped && !tipped.node.title) tipped.node.title = tipped.title; tipped = null; };
  const hide = (markClosed = false) => {
    clearTimer();
    if (!tip.hidden && markClosed) closedAt = Date.now();
    tip.hidden = true;
    if (active) { restore(); active = null; }
  };
  const targetOf = node => {
    if (shell.phone) return null;
    const found = node?.closest?.('[title], [data-tip]');
    if (!found || !found.closest(SCOPE)) return null;
    if (found.getAttribute('aria-expanded') === 'true') return null;
    const text = (found.dataset.tip || found.getAttribute('title') || '').trim();
    return text ? { node: found, text } : null;
  };
  const placeTip = node => {
    if (!node.isConnected || !node.getClientRects().length) { hide(false); return; }
    const rect = node.getBoundingClientRect();
    if (!rect.width && !rect.height) { hide(false); return; }
    const pad = 8;
    const gap = 6;
    const tr = tip.getBoundingClientRect();
    const inRail = Boolean(node.closest('.message-rail'));
    const nearTop = rect.top < 80;
    // A browser tab's own row: above it, clear of the page, which a tooltip over it would stop (`browser.js` `covered`).
    const overPage = Boolean(node.closest('.browser-toolbar'));
    const nearBottom = overPage || Boolean(node.closest('#status-bar, .composer')) || rect.bottom + gap + tr.height + pad > window.innerHeight;
    let left;
    let top;
    if (inRail) {
      left = rect.right + gap;
      if (left + tr.width + pad > window.innerWidth) left = rect.left - gap - tr.width;
      top = rect.top + (rect.height - tr.height) / 2;
    } else {
      left = rect.left + (rect.width - tr.width) / 2;
      top = (!nearBottom || (nearTop && !overPage)) ? rect.bottom + gap : rect.top - gap - tr.height;
      if (top < pad) top = rect.bottom + gap;
      if (top + tr.height + pad > window.innerHeight) top = Math.max(pad, rect.top - gap - tr.height);
    }
    left = Math.max(pad, Math.min(window.innerWidth - tr.width - pad, left));
    top = Math.max(pad, Math.min(window.innerHeight - tr.height - pad, top));
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  };
  const showFor = (node, text, immediate = false) => {
    if (active && active !== node) restore();
    active = node;
    take(node);
    clearTimer();
    const reveal = () => {
      if (active !== node || !node.isConnected || !node.getClientRects().length) { hide(false); return; }
      const fresh = (node.dataset.tip || node.title || tipped?.title || text || '').trim();
      if (!fresh) { hide(false); return; }
      take(node);
      tip.textContent = fresh;
      tip.hidden = false;
      placeTip(node);
    };
    const fast = immediate || !tip.hidden || (Date.now() - closedAt < 350);
    if (fast) reveal();
    else timer = setTimeout(reveal, 220);
  };
  document.addEventListener('pointerover', event => {
    const hit = targetOf(event.target);
    if (!hit) { if (active && !active.contains(event.target)) hide(true); return; }
    if (hit.node === active && !tip.hidden) return;
    showFor(hit.node, hit.text, false);
  }, true);
  document.addEventListener('pointerout', event => {
    if (!active) return;
    if (event.relatedTarget && active.contains(event.relatedTarget)) return;
    hide(true);
  }, true);
  document.addEventListener('focusin', event => {
    if (!event.target?.matches?.(':focus-visible')) return;
    const hit = targetOf(event.target);
    if (hit) showFor(hit.node, hit.text, false);
  }, true);
  document.addEventListener('focusout', () => { if (active) hide(true); }, true);
  document.addEventListener('pointerdown', () => hide(false), true);
  document.addEventListener('keydown', () => hide(false), true);
  document.addEventListener('scroll', () => { if (!tip.hidden) hide(false); }, true);
  window.addEventListener('resize', () => hide(false));
  window.addEventListener('blur', () => hide(false));
  for (const type of ['tabs', 'layout', 'route']) on(type, () => { if (active) hide(false); });
  for (const type of ['chat', 'index', 'summary']) on(type, () => { if (active && (!active.isConnected || !active.getClientRects().length)) hide(false); });
})();

export { start };
// Internal helpers passed to lazily loaded `final-frame/hand.js`.
export { el, icon, keyLabel, place, viewRoom, state, commands, fail, focusBefore, returnFocus, chatOfTab, tabRecords, paneHolding, recordLayout, liveIn, splitTab, maximizePane, restorePanes, frontOf, closableIn, closeMany, chatMenuOf, chatRenameOf, keepTab, contentPins, toggleContentPin, closeByOwner, closeOwnChat, canReopenTab, reopenTab, shownTitle, nameTab, drawItem, bringFront, currentLayout, leavesOf, placeTab, changed, openToSide, newChatToSide, openableChats, toast };
