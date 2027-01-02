// Action cards displayed beneath the active turn: pending CLI requests from `ChatState.turn.requests` and
// `ChatState.pending` (`src/contract.ts`, `PendingRequest`) answered via `Answer`, plus questions Codex attached to its
// last reply (until the user's next message, answered via a normal send). Each card renders the request's `title`,
// `description`, and `choices` under a heading naming the asking agent with its logo mark.
import { subagentName } from './final-frame/agents.js';
import { poly, shell } from './core.js';
import { taskNative } from './notify.js';
const RECOMMENDED = /\s*\(recommended\)\s*$/i;

// A user-level approval can resolve the same hook in another open chat. Notify only mounted cards on that host.
export function hooksApproved(connection, selected, sender = null) {
  for (const target of document.querySelectorAll('.cards')) {
    if (target !== sender) target.dispatchEvent(new CustomEvent('hooks-approved', { detail: { connection, selected } }));
  }
}
// Markdown to a file the person names in the app's save panel, or a browser download; false where they cancelled.
export async function saveMarkdown(text, name = 'plan.md', title = '') {
  if (poly.app.native) return taskNative('savePlan', { text, name, title });
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  Object.assign(document.createElement('a'), { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return true;
}
const needsApproval = hook => hook.enabled && !hook.isManaged && ['untrusted', 'modified'].includes(hook.trustStatus);
const approvalFailed = run => /^(failed|error|blocked)$/.test(run?.status) && /hook approval required/i.test(run.output || '');

export function createCards(view) {
  const { poly, make, button } = view;
  const node = make('div', 'cards');
  let built = new Map();
  // Every card that takes the keys answers no ⏎, digit, or affirmative/choice pointer click for its first 150 ms, so a
  // key or click already on its way as it appears (a message's first character typed into the empty box, a Return, or a
  // click where the card just landed) answers nothing. 150 ms is Claude Code's own hold (2.1.318 `OO=150`, as the 0.3.4
  // review read it), which it keeps only for a dialog that replaces or follows close on another, changes, or shows as
  // typing stops, and for Esc too; Poly holds every arriving card, never Esc or Deny. Esc denies at once, ⏎ on a Deny
  // that has the focus (`defaultDeny`) still denies, clicks on Deny/Note/<summary>/non-action elements always pass, and a
  // digit typed into a field, or on a card no digit answers (`defaultDeny`: `digits`), goes where it went before.
  const HOLD_MS = 150;
  // Longer safety hold when a stacked blocking card vanishes externally and another card shifts into its slot.
  const SHIFT_HOLD_MS = 350;
  const SHIFT_NOTICE_MS = 5000;
  // Affirmative and option controls guarded against accidental clicks during arrival/shift holds.
  const GUARDED_CLICK = '.card-allow, .card-choice, .btn-primary, .question-send-anyway, .question-option';
  let heldUntil = new WeakMap();
  const armHold = (card, ms, now = performance.now()) => {
    const prev = heldUntil.get(card.node);
    const prevUntil = prev ? prev.at + prev.ms : 0;
    if (now + ms > prevUntil) heldUntil.set(card.node, { at: now, ms, card });
  };
  let focusSeq = 0;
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
    const cardEl = event.target?.closest?.('.card');
    const entry = cardEl ? heldUntil.get(cardEl) : null;
    if (entry && performance.now() - entry.at < entry.ms) {
      if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
      const digit = /^[1-9]$/.test(event.key);
      if (event.key !== 'Enter' && !digit) return;
      if (event.key === 'Enter' && event.target.closest?.('.card-deny')) return;
      if (digit && (entry.card.digits === false || event.target.closest?.('textarea, input[type="text"], input[type="password"]'))) return;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (shiftNoticeShown && cardEl) clearShiftNotice(true);
  }, true);
  // Capture-phase click guard during arrival/shift holds: block accidental affirmative/choice clicks while never blocking
  // Deny, Note, <summary>, or non-action elements.
  node.addEventListener('click', event => {
    const cardEl = event.target?.closest?.('.card');
    const entry = cardEl ? heldUntil.get(cardEl) : null;
    if (!entry || performance.now() - entry.at >= entry.ms) return;
    const action = event.target?.closest?.(GUARDED_CLICK);
    if (!action || action.closest?.('.card-deny, .card-note-open, summary')) return;
    event.preventDefault();
    event.stopPropagation();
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
  const load = () => (loading ||= import('./final-tasks/cards.js').then(module => { builders = module.cardBuilders(view, { planActions, dismissOffer, markResolved, unmarkResolved }); })
    .catch(error => { loading = null; throw error; }));
  // At hand before one is asked for: an ask is drawn as it comes, not once the engine has sent its card's code too.
  shell.ready.then(load).catch(() => {});
  // Check once on the first steerable turn, then on an actual trust failure: a Codex run that failed or blocked is saved
  // as its own record as it happens (`src/turn.ts` `keepConversationHook`), so a running turn's failure is read there;
  // an older chat has it only in its turn's summary.
  let review = null;
  function hookRequest(chat) {
    if ((chat?.turn?.agent || chat?.selection?.agent || chat?.last?.agent) !== 'codex') { review = null; return null; }
    const live = chat.turn;
    const failed = poly.state.records?.findLast(row => row.agent === 'codex' && (row.hooks?.some(approvalFailed) || approvalFailed(row.hook)))?.turn;
    if (review?.id !== chat.id || review.cwd !== chat.cwd) {
      review = { id: chat.id, cwd: chat.cwd, connection: view.connection?.() || null, revision: 0 };
    }
    if ((failed && review.failed !== failed) || (!review.revision && live?.steerable)) {
      review.failed = failed;
      void readHooks(review);
    }
    return review.card;
  }
  node.addEventListener('hooks-approved', ({ detail }) => {
    if (review?.connection !== detail.connection) return;
    if (review.reading || review.card?.pending.some(hook => detail.selected.some(item => hook.key === item.key))) void readHooks(review);
  });
  async function readHooks(owner, selected) {
    if (owner !== review || owner.saving) return;
    const revision = ++owner.revision;
    owner.reading = true;
    owner.saving = Boolean(selected);
    const path = view.chatPath(owner.id, 'hooks');
    let result, error;
    try {
      result = selected ? await poly.post(`${path}/approve`, { selected }) : await poly.get(path);
      if (selected) hooksApproved(owner.connection, selected, node);
    } catch (failure) { error = failure.message; }
    if (review !== owner || revision !== owner.revision) return;
    owner.saving = owner.reading = false;
    const entries = result?.data || [];
    const pending = entries.flatMap(entry => entry.hooks).filter(needsApproval);
    const warnings = entries.flatMap(entry => entry.warnings || []);
    const errors = entries.flatMap(entry => (entry.errors || []).map(item => `${item.path}: ${item.message}`));
    if (result?.write?.status === 'okOverridden') errors.push(`Another config layer overrides these hook settings: ${JSON.stringify(result.write.overriddenMetadata)}`);
    const request = {
      id: `hooks-${owner.id}`, kind: 'hooks', chatId: owner.id, entries, pending, warnings, errors, error,
      read: picked => { if (owner.card === request) return readHooks(owner, picked); },
      dismiss: () => { if (owner.card === request) { owner.card = null; if (latest?.id === owner.id && poly.state.chatId === owner.id) update(latest); } },
    };
    owner.card = pending.length || errors.length || error ? request : null;
    if (latest?.id === owner.id && poly.state.chatId === owner.id) update(latest);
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
    }), tool('Download plan', 'download', () => saveMarkdown(text).catch(view.fail)));
    return actions;
  }

  // Whether the user is currently typing: the composer has text, or focus is in another text input. The rich box
  // (`final-compose/rich.js`) holds its words in its editor, not in a field's value; empty, it is not typing either, but on
  // a phone, whose keyboard would go with the focus.
  function typing() {
    const active = document.activeElement;
    if (!active || active === document.body) return false;
    if (active.classList?.contains('composer-input')) return shell.phone || Boolean(active.value.trim());
    const rich = active.closest?.('.composer-rich');
    if (rich) return shell.phone || Boolean(rich.textContent.trim());
    return Boolean(active.closest?.('input, textarea, [contenteditable="true"], .xterm, .cm-editor'));
  }

  // Current questions and the approved plan can precede the live window. Fetch only those exact messages when
  // missing. A route change, rewind or later user message invalidates any reads still in flight.
  let offers = null;
  function cardMessages(chat) {
    const all = poly.state.records || [];
    if (!chat.cardSeqs) return localMessages(chat, all);
    const { reply, plan } = chat.cardSeqs;
    const key = `${chat.id}:${reply}:${plan}`;
    if (offers?.key !== key) offers = { key, messages: new Map() };
    const current = offers;
    function message(seq) {
      if (!seq) return null;
      const local = all.find(record => record.seq === seq);
      if (local) return local;
      if (!current.messages.has(seq)) {
        current.messages.set(seq, null);
        poly.get(`${view.chatPath(chat.id)}?window=1&before=${seq + 1}&limit=1`).then(page => {
          if (offers !== current || poly.state.chatId !== chat.id) return;
          const row = page.records[0];
          if (row?.seq !== seq || row.type !== 'message') throw new Error('Could not read the message for this card.');
          current.messages.set(seq, row);
          update(latest);
        }).catch(error => {
          if (offers === current) view.fail(error, () => { if (offers === current) { current.messages.delete(seq); update(latest); } });
        });
      }
      return current.messages.get(seq);
    }
    return { reply: message(reply), plan: message(plan) };
  }
  // Earlier remote engines send no card pointers. Follow the same eligibility rules on the available records.
  function localMessages(chat, all) {
    const undone = new Set(all.filter(record => record.type === 'rewind-undo').map(record => record.rewind));
    const withdrawn = Array.isArray(chat.withdrawn) ? new Set(chat.withdrawn)
      : new Set(all.filter(record => record.type === 'rewind' && !(record.by && undone.has(record.by))).map(record => record.turn));
    const records = withdrawn.size ? all.filter(record => !(record.turn && withdrawn.has(record.turn))) : all;
    const user = records.findLastIndex(record => record.type === 'message' && record.role === 'user');
    const reply = records.findLastIndex(record => record.type === 'message' && record.role === 'assistant' && record.questions?.length);
    const plan = records.findLastIndex(record => record.type === 'message' && record.role === 'assistant' && record.plan);
    const complete = plan > user && plan > records.findLastIndex(record => record.type === 'turn')
      && records.slice(plan + 1).some(record => record.type === 'turn-end' && record.turn === records[plan].turn && record.status === 'completed');
    return { reply: reply > user ? records[reply] : null, plan: complete ? records[plan] : null };
  }
  // Questions Codex attached to its last reply (valid until the user sends a follow-up), shaped for a question card.
  function replyRequest(message) {
    return {
      id: `reply-${message.id}`, agent: message.agent, sub: null,
      ask: { questions: message.questions.map((question, position) => ({
        id: `q${position + 1}`, header: '', question: question.title, multiple: false, other: true, secret: false,
        options: (question.options || []).map(label => ({ label, description: '', recommended: RECOMMENDED.test(label) })),
      })) },
    };
  }
  function autoReviewOffer() {
    const chat = view.chat();
    const review = chat?.automaticReviews;
    const supported = (chat?.background || []).filter(task => task.canMessage).map(task => task.id).join(',');
    return review?.items.length ? { id: `reviews-${review.revision}-${chat?.agents?.codex?.session}-${supported}`, kind: 'auto-review', agent: 'codex', reviews: review.items, ended: review.ended } : null;
  }
  function planOffer(message) {
    const id = `implement-${message.id}`;
    return dismissed.has(id) ? null : { id, kind: 'implement', agent: message.agent, sub: null, plan: typeof message.text === 'string' ? message.text : '' };
  }
  let opening = false;
  function route() {
    opening = true;
    offers = null;
    clearShiftNotice(false);
    resolvedLocally.clear();
    heldUntil = new WeakMap();
    focusSeq += 1;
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
    if (!chat?.cardSeqs || chat.status === 'running') offers = null;
    const messages = chat && chat.status !== 'running' ? cardMessages(chat) : null;
    const reply = messages?.reply ? replyRequest(messages.reply) : null;
    const offer = messages?.plan ? planOffer(messages.plan) : null;
    const reviews = autoReviewOffer();
    const hooks = hookRequest(chat);
    // What waits for nothing (a reply's questions, an auto-review, hooks) takes no focus. Codex's "Implement this plan?"
    // takes it as Codex's own prompt takes its keys, so that its digits, ⏎ and Esc answer it.
    const idle = request => request === reply || ['auto-review', 'hooks'].includes(request.kind);
    const wanted = [...requests, ...[reply, offer, reviews, hooks].filter(Boolean)];
    const chatId = chat?.id ?? null;
    const sameChat = Boolean(chatId && chatId === lastChatId);
    if (!sameChat) {
      clearShiftNotice(false);
      resolvedLocally.clear();
      heldUntil = new WeakMap();
      focusSeq += 1;
      lastChatId = chatId;
    }
    latest = chat;
    if (!builders && wanted.some(request => !built.has(request.id))) { load().then(() => update(latest)).catch(view.fail); return; }
    const { hooksCard, approvalCard, questionCard, autoReviewCard, implementCard } = builders || {};
    const prevBlocking = sameChat ? [...built.values()].filter(card => !idle(card.request)) : [];
    const prevTop = prevBlocking.find(card => card.node.contains(document.activeElement)) || prevBlocking[0] || null;
    const now = performance.now();
    const next = new Map();
    const freshBlocking = [];
    let fresh = null;
    for (const request of wanted) {
      let card = built.get(request.id);
      if (request === hooks && card && card.request !== request) {
        card = hooksCard(request, card.node.querySelector('details')?.open);
        card.request = request;
      }
      if (!card) {
        if (request === offer) card = implementCard(request);
        else if (request === reviews) card = autoReviewCard(request);
        else if (request === hooks) card = hooksCard(request);
        else card = request.kind === 'approval' || request.kind === 'plan' ? approvalCard(asked(request)) : questionCard(asked(request), request === reply);
        card.request = request;
        if (!idle(request)) {
          if (!fresh) fresh = card;
          freshBlocking.push(card);
        }
      }
      next.set(request.id, card);
    }
    // Arm the arrival hold synchronously on every newly inserted blocking card so multi-card arrivals are all guarded.
    for (const card of freshBlocking) armHold(card, HOLD_MS, now);
    const nextBlocking = [...next.values()].filter(card => !idle(card.request));
    // External vanish while stacked: if any blocking card preceding a surviving blocking card vanished without being
    // resolved from this page, every surviving blocking card at or below it shifted upward — arm a 350 ms hold on each
    // (keeping the max remaining hold) and show a brief notice.
    let earliestVanished = -1;
    if (sameChat) {
      for (let i = 0; i < prevBlocking.length; i += 1) {
        const id = prevBlocking[i].request.id;
        if (!next.has(id) && !resolvedLocally.has(id)) {
          earliestVanished = i;
          break;
        }
      }
    }
    const shiftedCards = earliestVanished >= 0
      ? prevBlocking.slice(earliestVanished + 1).filter(card => next.has(card.request.id))
      : [];
    const shifted = shiftedCards.length > 0;
    for (const id of [...resolvedLocally]) if (!next.has(id)) resolvedLocally.delete(id);
    if (shifted) {
      for (const card of shiftedCards) armHold(card, SHIFT_HOLD_MS, now);
      showShiftNotice();
    } else if (!nextBlocking.length) clearShiftNotice(false);
    built = next;
    view.setChildren(node, [...(shiftNoticeShown ? [shiftNotice] : []), ...[...next.values()].map(card => card.node)]);
    // Focus a newly appearing blocking card (or a newly promoted one when the top/focused card vanished externally)
    // unless the user is typing, or when switching to a chat with an already-waiting card once its records load.
    const promoted = shifted && (!prevTop || !next.has(prevTop.request.id)) ? (shiftedCards[0] || nextBlocking[0]) : null;
    const target = promoted || fresh || (opening && chat ? nextBlocking[0] || null : null);
    if (chat) opening = false;
    const holdMs = promoted ? SHIFT_HOLD_MS : HOLD_MS;
    if (target) {
      armHold(target, holdMs, now);
      const seq = ++focusSeq;
      // Scroll any newly arriving prompt card into view even while typing so it cannot stay hidden below follow-ups or a
      // tall composer (`conversation.js` `reveal`).
      requestAnimationFrame(() => {
        if (seq !== focusSeq || !target.node.isConnected) return;
        if (target === fresh || shifted) view.reveal?.(target.node);
        if (typing() || view.covered?.() || poly.isFocused?.() === false || !poly.tabs?.isShown?.(view.tabId || 'chat')) return;
        target.focus();
        armHold(target, holdMs);
      });
    }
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
