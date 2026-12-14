// Action cards displayed beneath the active turn: pending CLI requests from `ChatState.turn.requests` and
// `ChatState.pending` (`src/contract.ts`, `PendingRequest`) answered via `Answer`, plus questions Codex attached to its
// last reply (until the user's next message, answered via a normal send). Each card renders the request's `title`,
// `description`, and `choices` under a heading naming the asking agent with its logo mark.
import { subagentName } from './final-frame/agents.js';
import { taskNative } from './notify.js';
const RECOMMENDED = /\s*\(recommended\)\s*$/i;

export function createCards(view) {
  const { poly, make, button } = view;
  const node = make('div', 'cards');
  let built = new Map();
  // Every card that takes the keys answers no ⏎ or digit for its first 150 ms, so a key already on its way as it appears
  // (a message's first character typed into the empty box, a Return) answers nothing. 150 ms is Claude Code's own hold
  // (2.1.318 `OO=150`, as the 0.3.4 review read it), which it keeps only for a dialog that replaces or follows close on
  // another, changes, or shows as typing stops, and for Esc too; Poly holds every arriving card, never Esc. Esc denies at
  // once, and ⏎ on a Deny that has the focus (`defaultDeny`) still denies; a digit typed into a field, or on a card no
  // digit answers (`defaultDeny`: `digits`), goes where it went before.
  const HOLD_MS = 150;
  // Longer safety hold when a stacked blocking card vanishes externally and another card shifts into its slot.
  const SHIFT_HOLD_MS = 350;
  const SHIFT_NOTICE_MS = 5000;
  let held = null;
  // Request IDs resolved directly from this page (clicking Allow/Deny/Submit/Cancel/Implement) so external resolutions
  // (e.g. Claude `/rc` on another device, terminal, or sub-agent cancel) can be told apart when cards shift.
  const resolvedLocally = new Set();
  const markResolved = id => { if (id) resolvedLocally.add(id); };
  const unmarkResolved = id => { if (id) resolvedLocally.delete(id); };
  let lastChatId = null;
  let shiftNoticeTimer = null;
  let shiftNoticeShown = false;
  const shiftNotice = make('div', 'cards-shift-notice');
  shiftNotice.setAttribute('role', 'status');
  shiftNotice.textContent = 'Previous request was answered elsewhere.';
  function clearShiftNotice(redraw = false) {
    clearTimeout(shiftNoticeTimer);
    shiftNoticeTimer = null;
    if (!shiftNoticeShown) return;
    shiftNoticeShown = false;
    if (redraw) {
      view.setChildren(node, [...built.values()].map(card => card.node));
    }
  }
  function showShiftNotice() {
    clearTimeout(shiftNoticeTimer);
    shiftNoticeShown = true;
    shiftNoticeTimer = setTimeout(() => clearShiftNotice(true), SHIFT_NOTICE_MS);
  }
  node.addEventListener('keydown', event => {
    if (held && performance.now() - held.at < (held.ms ?? HOLD_MS) && held.card.node.contains(event.target)) {
      if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
      const digit = /^[1-9]$/.test(event.key);
      if (event.key !== 'Enter' && !digit) return;
      if (event.key === 'Enter' && event.target.closest?.('.card-deny')) return;
      if (digit && (held.card.digits === false || event.target.closest?.('textarea, input[type="text"], input[type="password"]'))) return;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (shiftNoticeShown && event.target.closest?.('.card')) clearShiftNotice(true);
  }, true);
  // Clear on bubble-phase click (never capture pointerdown, which would shift the card upward under the pointer mid-click).
  node.addEventListener('click', event => {
    if (shiftNoticeShown && event.target.closest?.('.card')) clearShiftNotice(true);
  });
  // Lazy-load the card builders (`final-tasks/cards.js`) on the first card a chat needs.
  let builders = null, loading = null, latest = null;
  // Codex's "Implement this plan?" answered "No, stay in Plan mode" (or Esc), by its card's id: closed, as Codex closes
  // its prompt, until the page is opened again; the plan's turn and the chat stay as they were.
  const dismissed = new Set();
  function dismissOffer(id) {
    markResolved(id);
    dismissed.add(id);
    if (latest) update(latest);
    view.composer?.focus?.();
  }
  const load = () => (loading ||= import('./final-tasks/cards.js').then(module => { builders = module.cardBuilders(view, { planActions, hooksRead, dismissOffer, markResolved, unmarkResolved }); })
    .catch(error => { loading = null; throw error; }));
  // Review hooks card is drawn only when the chat's Codex reports hooks needing approval (enabled, unmanaged, untrusted,
  // or modified). Queried once via `hooks/list` through the running session (`reviewHooks`) the first time a Codex turn
  // becomes steerable (`turn.steerable`), so merely opening a chat neither queries nor spawns a process.
  const hookCounts = new Map();
  function hooksRead(chatId, inventory) {
    const count = (inventory?.data || []).flatMap(entry => entry.hooks || [])
      .filter(hook => hook.enabled && !hook.isManaged && ['untrusted', 'modified'].includes(hook.trustStatus)).length;
    hookCounts.set(chatId, count);
    if (latest?.id === chatId) update(latest);
    return count;
  }
  // Plan summary actions (open in side panel, download) shown at the head of a plan in the conversation (`conversation.js`
  // `planCard`). The plan tab is scoped to its own chat (`core.js` `makePanel`).
  function planActions(text, id) {
    const actions = make('span', 'plan-message-tools');
    const tool = (label, name, run) => { const node = button('icon-btn', '', run); node.title = label; node.setAttribute('aria-label', label); node.append(view.svg(name)); return node; };
    actions.append(tool('Open plan in side panel', 'panel-right', () => {
      const panelId = `plan:${poly.state.chatId}:${id}`;
      poly.panels.right.add({ id: panelId, title: 'Plan', closable: true, chat: poly.state.chatId, mount: host => {
        const body = make('div', 'brief-tab markdown');
        view.markdown(body, text);
        host.append(body);
      } });
      poly.panels.right.open(panelId);
    }), tool('Download plan', 'download', async () => {
      try {
        if (poly.app.native) await taskNative('savePlan', { text });
        else {
          const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
          const link = make('a');
          link.href = url;
          link.download = 'plan.md';
          link.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
      } catch (error) { view.fail(error); }
    }));
    return actions;
  }

  // Whether the user is currently typing: the composer has text, or focus is in another text input. The rich box
  // (`final-compose/rich.js`) holds its words in its editor, not in a field's value; empty, it is not typing either.
  function typing() {
    const active = document.activeElement;
    if (!active || active === document.body) return false;
    if (active.classList?.contains('composer-input')) return Boolean(active.value.trim());
    const rich = active.closest?.('.composer-rich');
    if (rich) return Boolean(rich.textContent.trim());
    return Boolean(active.closest?.('input, textarea, [contenteditable="true"], .xterm, .cm-editor'));
  }

  // Questions Codex attached to its last reply (valid until the user sends a follow-up), shaped for a question card.
  function replyRequest(records) {
    const index = records.findLastIndex(record => record.type === 'message' && record.role === 'assistant' && record.questions?.length);
    if (index < 0 || records.slice(index + 1).some(record => record.type === 'message' && record.role === 'user')) return null;
    const message = records[index];
    return {
      id: `reply-${message.id}`, agent: message.agent, sub: null,
      ask: { questions: message.questions.map((question, position) => ({
        id: `q${position + 1}`, header: '', question: question.title, multiple: false, other: true, secret: false,
        options: (question.options || []).map(label => ({ label, description: '', recommended: RECOMMENDED.test(label) })),
      })) },
    };
  }
  function autoReviewOffer(records) {
    const chat = view.chat();
    const review = chat?.automaticReviews;
    const supported = (chat?.background || []).filter(task => task.canMessage).map(task => task.id).join(',');
    return review?.items.length ? { id: `reviews-${review.revision}-${chat?.agents?.codex?.session}-${supported}`, kind: 'auto-review', agent: 'codex', reviews: review.items, ended: review.ended } : null;
  }
  function planOffer(records) {
    const index = records.findLastIndex(record => record.type === 'message' && record.role === 'assistant' && record.plan);
    if (index < 0) return null;
    const message = records[index];
    const after = records.slice(index + 1);
    if (after.some(record => record.type === 'turn' || (record.type === 'message' && record.role === 'user'))) return null;
    if (!after.some(record => record.type === 'turn-end' && record.turn === message.turn && record.status === 'completed')) return null;
    const id = `implement-${message.id}`;
    return dismissed.has(id) ? null : { id, kind: 'implement', agent: message.agent, sub: null, plan: typeof message.text === 'string' ? message.text : '' };
  }
  let opening = false;
  function route() {
    opening = true;
    clearShiftNotice(false);
    resolvedLocally.clear();
    held = null;
  }
  // Label an asking sub-agent using its canonical `subagentName` from the chat's list so it matches its sidebar row and
  // tab header, falling back to the name on the request.
  function asked(request) {
    const chat = latest;
    const item = request?.sub && [...(chat?.background || []), ...(chat?.subagents || [])].find(task => task.id === request.sub.id);
    return item ? { ...request, sub: { ...request.sub, name: subagentName(item) } } : request;
  }
  function update(chat) {
    const requests = [...(chat?.turn?.requests || []), ...(chat?.pending || [])];
    // Turns withdrawn by a rewind record are excluded from the conversation along with their reply questions and plan,
    // matching `withdrawnTurns` in `conversation.js`.
    const all = poly.state.records || [];
    const undone = new Set(all.filter(record => record.type === 'rewind-undo').map(record => record.rewind));
    const withdrawn = Array.isArray(chat?.withdrawn) ? new Set(chat.withdrawn)
      : new Set(all.filter(record => record.type === 'rewind' && !(record.by && undone.has(record.by))).map(record => record.turn));
    const records = withdrawn.size ? all.filter(record => !(record.turn && withdrawn.has(record.turn))) : all;
    const reply = chat && chat.status !== 'running' ? replyRequest(records) : null;
    const offer = chat && chat.status !== 'running' ? planOffer(records) : null;
    const reviews = autoReviewOffer(records);
    if (chat?.turn?.agent === 'codex' && chat.turn.steerable && !hookCounts.has(chat.id)) {
      hookCounts.set(chat.id, 0);
      poly.get(view.chatPath(chat.id, 'hooks')).then(inventory => hooksRead(chat.id, inventory), () => {});
    }
    const hookCount = chat?.selection?.agent === 'codex' ? hookCounts.get(chat.id) : 0;
    const hooks = hookCount ? { id: `hooks-${chat.id}`, kind: 'hooks', chatId: chat.id, count: hookCount } : null;
    // What waits for nothing (a reply's questions, an auto-review, hooks) takes no focus. Codex's "Implement this plan?"
    // takes it as Codex's own prompt takes its keys, so that its digits, ⏎ and Esc answer it.
    const idle = request => request === reply || ['auto-review', 'hooks'].includes(request.kind);
    const wanted = [...requests, ...[reply, offer, reviews, hooks].filter(Boolean)];
    const chatId = chat?.id ?? null;
    const sameChat = Boolean(chatId && chatId === lastChatId);
    if (!sameChat) {
      clearShiftNotice(false);
      resolvedLocally.clear();
      held = null;
      lastChatId = chatId;
    }
    latest = chat;
    if (!builders && wanted.some(request => !built.has(request.id))) { load().then(() => update(latest)).catch(view.fail); return; }
    const { hooksCard, approvalCard, questionCard, autoReviewCard, implementCard } = builders || {};
    const prevBlocking = sameChat ? [...built.values()].filter(card => !idle(card.request)) : [];
    const prevTop = prevBlocking.find(card => card.node.contains(document.activeElement)) || prevBlocking[0] || null;
    const next = new Map();
    let fresh = null;
    for (const request of wanted) {
      let card = built.get(request.id);
      if (!card) {
        if (request === offer) card = implementCard(request);
        else if (request === reviews) card = autoReviewCard(request);
        else if (request === hooks) card = hooksCard(request);
        else card = request.kind === 'approval' || request.kind === 'plan' ? approvalCard(asked(request)) : questionCard(asked(request), request === reply);
        card.request = request;
        if (!fresh && !idle(request)) fresh = card;
      }
      next.set(request.id, card);
    }
    const nextBlocking = [...next.values()].filter(card => !idle(card.request));
    // External vanish while stacked: the previously top/focused blocking card disappeared without being answered from
    // this page, promoting another blocking card into its slot. Re-arm the safety hold for 350 ms and show a brief notice.
    const shifted = sameChat && prevBlocking.length > 1 && prevTop && !next.has(prevTop.request.id)
      && !resolvedLocally.has(prevTop.request.id) && nextBlocking.length > 0;
    for (const id of [...resolvedLocally]) if (!next.has(id)) resolvedLocally.delete(id);
    if (shifted) showShiftNotice();
    else if (!nextBlocking.length) clearShiftNotice(false);
    built = next;
    view.setChildren(node, [...(shiftNoticeShown ? [shiftNotice] : []), ...[...next.values()].map(card => card.node)]);
    // Focus a newly appearing blocking card (or a newly promoted one after an external resolution) unless the user is
    // typing, or when switching to a chat with an already-waiting card once its records load.
    const promoted = shifted ? nextBlocking[0] : null;
    const target = promoted || fresh || (opening && chat ? nextBlocking[0] || null : null);
    if (chat) opening = false;
    const holdMs = shifted ? SHIFT_HOLD_MS : HOLD_MS;
    if (shifted && promoted) held = { card: promoted, at: performance.now(), ms: SHIFT_HOLD_MS };
    // Scroll any newly arriving prompt card into view even while typing so it cannot stay hidden below follow-ups or a
    // tall composer (`conversation.js` `reveal`).
    if (target) requestAnimationFrame(() => {
      if (!target.node.isConnected) return;
      if (target === fresh || shifted) view.reveal?.(target.node);
      if (typing()) return;
      target.focus();
      held = { card: target, at: performance.now(), ms: holdMs };
    });
  }
  // Esc denies a waiting approval regardless of focus: the focused card if any, otherwise the first waiting approval.
  function deny() {
    const cards = [...built.values()].filter(card => card.deny);
    const target = cards.find(card => card.node.contains(document.activeElement)) || cards[0];
    return target ? target.deny() : false;
  }
  // Else Esc skips a focused question card.
  function skipFocused() {
    const card = [...built.values()].find(item => item.skip && item.node.contains(document.activeElement));
    return card ? card.skip() : false;
  }
  return { node, update, route, deny, skipFocused, planActions };
}
