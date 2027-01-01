// Lazy-loaded builders for approval, question, hook-review, and plan cards, imported by `cards.js` on first use.
const RECOMMENDED = /\s*\(recommended\)\s*$/i;
const CHANGES_FILES = ['Edit', 'MultiEdit', 'Write', 'NotebookEdit'];

export function cardBuilders(view, { planActions, dismissOffer, markResolved = () => {}, unmarkResolved = () => {} }) {
  const { poly, make, button } = view;
  function hooksCard(request, expanded = false) {
    const card = make('article', 'card');
    const details = make('details');
    const { pending, warnings = [], errors = [], error } = request;
    const count = pending.length;
    const summary = count ? `Review hooks · ${count} ${count === 1 ? 'needs' : 'need'} approval` : 'Review hooks';
    details.append(make('summary', '', summary));
    details.open = expanded || Boolean(error || errors.length);
    card.append(details);
    const status = make('p', 'card-description');
    status.setAttribute('role', 'status');
    details.append(status);
    if (error) details.append(make('p', 'setting-error', error));
    for (const item of errors) details.append(make('p', 'setting-error', item));
    for (const warning of warnings) details.append(make('p', 'card-description', warning));
    const checked = [];
    for (const entry of request.entries) {
      for (const hook of entry.hooks) {
        const row = make('details', 'card-full');
        const trust = hook.isManaged ? 'Managed' : !hook.enabled ? 'Disabled'
          : { untrusted: 'New', modified: 'Modified', trusted: 'Trusted' }[hook.trustStatus] || hook.trustStatus;
        const label = [hook.eventName, hook.pluginId, trust].filter(Boolean).join(' · ');
        const heading = make('summary', '', label);
        if (pending.includes(hook)) {
          const input = make('input'); input.type = 'checkbox';
          input.setAttribute('aria-label', `Allow ${label}: ${hook.command || hook.tool || hook.key}`);
          heading.prepend(input);
          checked.push({ input, hook });
        }
        row.append(heading, make('pre', '', JSON.stringify(hook, null, 2)));
        details.append(row);
      }
    }
    const actions = make('div', 'card-actions');
    function read(hooks) {
      if (hooks && !hooks.length) { status.textContent = 'Select hooks to allow'; return; }
      status.textContent = hooks ? 'Saving hook approvals…' : 'Reading hooks…';
      for (const control of details.querySelectorAll('button, input')) control.disabled = true;
      request.read(hooks?.map(({ key, currentHash }) => ({ key, currentHash })));
    }
    if (count) actions.append(
      button('btn', 'Allow selected', () => read(checked.filter(row => row.input.checked).map(row => row.hook))),
      button('btn', 'Allow all', () => read(pending)),
    );
    if (error || errors.length) actions.append(button('btn', 'Retry', () => read()));
    if (!count && (error || errors.length)) actions.append(button('btn', 'Dismiss', () => request.dismiss?.()));
    details.append(actions);
    return { node: card };
  }
  async function answer(requestId, body, controls) {
    const targetChatId = poly.state.chatId;
    if (!targetChatId) return false;
    markResolved(requestId);
    for (const control of controls) control.disabled = true;
    try {
      await poly.post(view.chatPath(targetChatId, 'answer'), { requestId, answer: body });
      return true;
    } catch (error) {
      unmarkResolved(requestId);
      view.fail(error);
      for (const control of controls) control.disabled = false;
      return false;
    }
  }
  const commandBox = (text, label = 'Command') => {
    const pre = make('pre', 'card-command', text);
    pre.tabIndex = 0;
    pre.setAttribute('aria-label', label);
    return pre;
  };
  // Safe client-side Markdown renderer for question prompts (strictly DOM construction, never `innerHTML`).
  const SECTION_LABEL = /^\s*(?:\*\*|__)?(Context|Background|Details|Trade-?offs|Pros and cons|Evidence|Findings|Analysis|Options|Impact|Risks|Recommendation|Recommended|Suggestion|What happens next|Next steps|Summary)(?:\*\*|__)?\s*:\s*(.*)$/i;
  const SECTION_HEADING = /^\s*#{2,6}\s+(.+?)\s*#*$/;
  const RECOMMENDATION_HEAD = /^(?:Recommendation|Recommended|Suggestion)\b/i;
  function appendInline(parent, raw) {
    const text = String(raw || '');
    // Match inline code, **bold**, __bold__, *italic*, or _italic_ (requiring non-word boundaries around `_`).
    const token = /`([^`\n]+)`|\*\*([^*\n]+?)\*\*|(?<![\w])__([^_\n]+?)__(?![\w])|\*([^\s*\n](?:[^*\n]*?[^\s*\n])?)\*|(?<![\w])_([^\s_\n](?:[^_\n]*?[^\s_\n])?)_(?![\w])/g;
    let last = 0;
    let match;
    while ((match = token.exec(text)) !== null) {
      if (match.index > last) parent.append(document.createTextNode(text.slice(last, match.index)));
      if (match[1] !== undefined) parent.append(make('code', '', match[1]));
      else if (match[2] !== undefined || match[3] !== undefined) parent.append(make('strong', '', match[2] ?? match[3]));
      else if (match[4] !== undefined || match[5] !== undefined) parent.append(make('em', '', match[4] ?? match[5]));
      last = token.lastIndex;
    }
    if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
  }
  function renderQuestionBlocks(raw) {
    const lines = String(raw || '').replace(/\r\n?/g, '\n').split('\n');
    const nodes = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i += 1; continue; }
      const fence = /^\s*(```+|~~~+)/.exec(line);
      if (fence) {
        const mark = fence[1][0];
        const len = fence[1].length;
        const codeLines = [];
        i += 1;
        while (i < lines.length && !new RegExp(`^\\s*${mark}{${len},}\\s*$`).test(lines[i])) {
          codeLines.push(lines[i]);
          i += 1;
        }
        if (i < lines.length) i += 1;
        const pre = make('pre', 'question-code');
        pre.tabIndex = 0;
        pre.append(make('code', '', codeLines.join('\n')));
        nodes.push(pre);
        continue;
      }
      const headMatch = /^\s{0,3}#{1,6}\s+(\S.*?)\s*#*$/.exec(line);
      if (headMatch) {
        const h = make('h4', 'question-heading');
        appendInline(h, headMatch[1]);
        nodes.push(h);
        i += 1;
        continue;
      }
      if (/^\s*[-*+]\s+/.test(line)) {
        const ul = make('ul', 'question-list');
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          const li = make('li');
          appendInline(li, lines[i].replace(/^\s*[-*+]\s+/, ''));
          ul.append(li);
          i += 1;
        }
        nodes.push(ul);
        continue;
      }
      if (/^\s*\d+[.)]\s+/.test(line)) {
        const ol = make('ol', 'question-list');
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
          const li = make('li');
          appendInline(li, lines[i].replace(/^\s*\d+[.)]\s+/, ''));
          ol.append(li);
          i += 1;
        }
        nodes.push(ol);
        continue;
      }
      const paraLines = [];
      while (
        i < lines.length
        && lines[i].trim()
        && !/^\s*(```+|~~~+)/.test(lines[i])
        && !/^\s{0,3}#{1,6}\s+\S/.test(lines[i])
        && !/^\s*[-*+]\s+/.test(lines[i])
        && !/^\s*\d+[.)]\s+/.test(lines[i])
      ) {
        paraLines.push(lines[i]);
        i += 1;
      }
      if (!paraLines.length) {
        paraLines.push(lines[i]);
        i += 1;
      }
      const p = make('p', 'question-p');
      paraLines.forEach((part, at) => {
        if (at > 0) p.append(document.createElement('br'));
        appendInline(p, part);
      });
      nodes.push(p);
    }
    return nodes;
  }
  function splitQuestionSections(raw) {
    const lines = String(raw || '').replace(/\r\n?/g, '\n').split('\n');
    const lead = [];
    const sections = [];
    let current = null;
    let inFence = null;
    for (const line of lines) {
      const fence = /^\s*(```+|~~~+)/.exec(line);
      if (fence) {
        if (!inFence) inFence = { mark: fence[1][0], len: fence[1].length };
        else if (fence[1][0] === inFence.mark && fence[1].length >= inFence.len && /^\s*(```+|~~~+)\s*$/.test(line)) inFence = null;
        (current ? current.lines : lead).push(line);
        continue;
      }
      if (!inFence) {
        const mdHead = SECTION_HEADING.exec(line);
        const labelHead = !mdHead ? SECTION_LABEL.exec(line) : null;
        if (mdHead || labelHead) {
          const title = (mdHead ? mdHead[1] : labelHead[1]).replace(/[*_`]+/g, '').trim();
          current = { title, lines: [] };
          if (labelHead && labelHead[2].trim()) current.lines.push(labelHead[2].trim());
          sections.push(current);
          continue;
        }
      }
      (current ? current.lines : lead).push(line);
    }
    return { lead: lead.join('\n').trim(), sections: sections.filter(section => section.lines.join('\n').trim()) };
  }
  function appendQuestionPrompt(box, rawText) {
    const text = String(rawText || '').trim();
    const structured = text.length > 360 ? splitQuestionSections(text) : null;
    if (structured && structured.sections.length) {
      const legend = make('legend', 'sr-only', structured.lead || text.split('\n')[0]);
      const body = make('div', 'question-text question-body');
      if (structured.lead) body.append(...renderQuestionBlocks(structured.lead));
      const hasRec = structured.sections.some(section => RECOMMENDATION_HEAD.test(section.title));
      structured.sections.forEach((section, index) => {
        const content = section.lines.join('\n').trim();
        const isRec = RECOMMENDATION_HEAD.test(section.title);
        if (isRec) {
          const block = make('div', 'question-rec');
          block.append(make('p', 'question-rec-title', section.title), ...renderQuestionBlocks(content));
          body.append(block);
        } else if (!structured.lead && !hasRec && index === 0) {
          const h = make('h4', 'question-heading', section.title);
          body.append(h, ...renderQuestionBlocks(content));
        } else {
          const details = make('details', 'question-section');
          details.append(make('summary', '', section.title));
          const inner = make('div', 'question-section-body');
          inner.append(...renderQuestionBlocks(content));
          details.append(inner);
          body.append(details);
        }
      });
      box.append(legend, body);
      return;
    }
    const hasBlock = /(?:^|\n)\s*(?:```|~~~|#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)|\n\s*\n/.test(text);
    if (!hasBlock) {
      const legend = make('legend', 'question-text');
      const lines = text.split('\n');
      lines.forEach((part, at) => {
        if (at > 0) legend.append(document.createElement('br'));
        appendInline(legend, part);
      });
      box.append(legend);
      return;
    }
    const legend = make('legend', 'sr-only', text.split('\n')[0]);
    const body = make('div', 'question-text question-body');
    body.append(...renderQuestionBlocks(text));
    box.append(legend, body);
  }
  // Plain Tab reaches each card choice: WebKit skips buttons and radios in Tab order unless Full Keyboard Access is
  // enabled in macOS or the element sets an explicit `tabindex`.
  const tabbable = list => { for (const control of list) control.tabIndex = 0; };
  const keyHint = text => { const hint = make('kbd', 'key-hint', text); hint.setAttribute('aria-hidden', 'true'); return hint; };
  // A CLI's words with what it marks in backticks as code; words whose backticks do not pair stay as written.
  const codeSpans = text => {
    const parts = String(text).split('`');
    if (parts.length % 2 === 0) return [String(text)];
    return parts.map((part, index) => (index % 2 ? make('code', '', part) : part)).filter(part => part !== '');
  };
  const asker = request => (request.sub ? make('p', 'card-asker', `${request.sub.name} asks`) : null);
  // Card heading displayed after the asking agent's logo mark.
  function head(request, title) {
    const row = make('div', 'card-head');
    row.append(view.mark(request.agent), title);
    return row;
  }

  // ---- Approval or plan card ----------------------------------------------------------------------------------------
  function approvalCard(request) {
    const ask = request.ask || {};
    const plan = request.kind === 'plan';
    const agent = view.agentName(request.agent);
    const input = ask.input && typeof ask.input === 'object' ? ask.input : null;
    const command = typeof ask.command === 'string' ? ask.command : Array.isArray(ask.command) ? ask.command.join(' ') : typeof input?.command === 'string' ? input.command : '';
    const path = input?.file_path || input?.notebook_path || input?.path || '';
    const diff = input && !command ? view.editDiff(input) : '';
    // Heading sentence for each request kind. File-changing tools (`src/contract.ts`, `file-change`, and Codex file
    // changes) get the edit heading; non-modifying requests (reads, searches) fall back to the generic permission sentence.
    let heading;
    if (plan) heading = `${agent} · ${request.title || 'Approve this plan?'}`;
    else if (command) heading = `${agent} wants to run a command`;
    else if (ask.connector) heading = `${agent} wants to use ${ask.connector}`;
    else if (ask.kind === 'item/permissions/requestApproval') heading = `${agent} wants more access`;
    else if (diff || CHANGES_FILES.includes(ask.kind) || String(ask.kind || '').includes('fileChange')) heading = `${agent} wants to change files`;
    else heading = `${agent} needs your permission`;
    const card = make('article', `card approval-card${plan ? ' plan-card' : ''}`);
    card.tabIndex = -1;
    card.dataset.requestId = request.id;
    if (request.defaultDeny) card.dataset.defaultDeny = '1';
    card.append(head(request, make('h3', 'card-title', heading)));
    // Avoid repeating the same filename twice: if the CLI's title or description already names the file shown on the path
    // line (full, relative, or `~`-prefixed), omit the duplicate line and keep it as a tooltip—except when the path line
    // is truncated ("…/" for files outside the project), where the CLI's full line stays visible with the full path tooltip.
    const short = path && !plan && !command ? view.shortPath(path) : '';
    const sameFile = value => {
      const text = value.trim();
      return Boolean(short) && ([path, short].includes(text) || (text.startsWith('~/') && path.endsWith(text.slice(1))));
    };
    const title = !plan && request.title && request.title !== command ? String(request.title) : '';
    const description = request.description ? String(request.description) : '';
    const named = [title, description].find(text => text && sameFile(text)) || '';
    let standing = short.startsWith('…/') ? named : '';
    const pathShown = Boolean(short) && !standing;
    const cliLine = text => {
      if (!text) return;
      if (sameFile(text)) {
        if (text !== standing) return;
        standing = '';
      }
      const node = make('p', 'card-description', text);
      if (sameFile(text)) node.title = path;
      card.append(node);
    };
    const pathLine = () => {
      const node = make('p', 'card-path', short);
      if (named) node.title = named;
      card.append(node);
    };
    // The CLI's own title below the heading when it differs from the command itself.
    cliLine(title);
    const who = asker(request);
    if (who) card.append(who);
    cliLine(description);
    // Request body: plan markdown, shell command, file diff, target path, or raw tool input.
    if (plan) {
      if (String(ask.plan || '').trim()) {
        const text = make('div', 'card-plan markdown');
        view.markdown(text, String(ask.plan));
        card.append(text);
        card.append(planActions(String(ask.plan), request.id));
      }
    } else if (command) card.append(commandBox(command, 'Command'));
    else if (diff) {
      const pre = make('pre', 'card-diff');
      for (const line of diff.split('\n')) {
        let className = 'diff-row';
        if (line.startsWith('+ ')) className += ' added';
        else if (line.startsWith('- ')) className += ' removed';
        else if (line.startsWith('⋯ ')) className += ' folded';
        pre.append(make('span', className, `${line}\n`));
      }
      if (pathShown) pathLine();
      card.append(pre);
    } else if (path) { if (pathShown) pathLine(); }
    else if (typeof ask.details === 'string' && ask.details) card.append(commandBox(ask.details, 'Request details'));
    else if (input && Object.keys(input).length) card.append(commandBox(JSON.stringify(input, null, 2), 'Request details'));
    const full = make('details', 'card-full');
    full.append(make('summary', '', 'Full request'), make('pre', '', JSON.stringify(ask, null, 2)));
    card.append(full);
    // Deny accepts an optional feedback note when supported by the CLI (or requested changes for a Claude plan). The input
    // stays collapsed behind "Deny with a note…" beside Deny until clicked; ⏎ submits the denial with the note, and Esc
    // collapses back without denying.
    let note = null;
    let noteButton = null;
    if (request.note) {
      note = make('input', 'card-note');
      note.type = 'text';
      note.placeholder = plan ? `Tell ${agent} what to change` : `Tell ${agent} what to do differently`;
      note.setAttribute('aria-label', note.placeholder);
      note.hidden = true;
      noteButton = button('btn card-note-open', plan ? 'Change the plan…' : 'Deny with a note…', () => {
        noteButton.hidden = true;
        note.hidden = false;
        note.focus();
      });
      note.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || event.isComposing) return;
        event.preventDefault();
        note.value = '';
        note.hidden = true;
        noteButton.hidden = false;
        noteButton.focus();
      });
    }
    const choices = request.choices || [];
    // Deny and Esc are the agent's one-time refusal: for an ACP agent, the option its request marks `reject_once`, never
    // `reject_always` (the agent's own kinds come with the request, `ask.options`); Claude Code and Codex offer one refusal.
    const acpKind = id => (Array.isArray(ask.options) ? ask.options.find(option => option?.optionId === id)?.kind : undefined);
    const deny = choices.find(choice => choice.kind === 'deny' && acpKind(choice.id) !== 'reject_always');
    // The filled button (⏎): an approval's Allow once; a plan's first choice that goes ahead, the one its CLI's prompt
    // opens on (Claude Code's "Yes, auto-accept edits", an ACP agent's first option), each in the CLI's words.
    const once = plan ? choices.find(choice => choice.kind !== 'deny') : choices.find(choice => choice.kind === 'once');
    // Digits answer as the CLI's own prompt numbers its choices, none past 9. An approval's (Claude Code's "1. Yes",
    // "2. Yes, and don't ask again for…", "3. No"; Codex's list alike): 1 Allow once, then each row, and Deny the last,
    // past 9 rows the ones that do not fit taking none. A plan's, its choices in its order (Claude Code's "1. Yes,
    // auto-accept edits", "2. Yes, manually approve edits", "3. No, keep planning"). None where the CLI marks the request
    // to open on its decline, whose prompt "takes no digit shortcut" (`sdk.d.ts`, `default_to_no`).
    const numbered = !request.defaultDeny;
    const rest = choices.filter(choice => choice !== once && choice !== deny);
    const fits = digit => (numbered && digit >= 1 && digit <= 9 ? digit : 0);
    const denyDigit = fits(plan ? choices.indexOf(deny) + 1 : Math.min(rest.length + 2, 9));
    const onceDigit = fits(plan ? choices.indexOf(once) + 1 : 1);
    const rowDigit = (choice, index) => fits(plan ? choices.indexOf(choice) + 1 : index + 2 < denyDigit ? index + 2 : 0);
    const controls = [];
    const armedControls = [];
    let resolved = false;
    let arming = false;
    const take = async (choice, allow) => {
      resolved = true;
      const ok = await answer(
        request.id,
        { allow, ...(choice ? { choice: choice.id } : {}), ...(!allow && note?.value.trim() ? { note: note.value.trim() } : {}) },
        [...controls, ...(note ? [note] : [])],
      );
      if (!ok) {
        resolved = false;
        if (arming) {
          for (const control of armedControls) control.disabled = true;
        }
      }
    };
    const digitHint = digit => (digit ? [keyHint(String(digit))] : []);
    const words = choice => { const span = make('span'); span.append(...codeSpans(choice.label)); return span; };
    // A Claude plan's "3. No, keep planning" is a field in Claude Code ("Tell Claude what to change"): its digit opens the
    // field rather than refusing at once, ⏎ there keeps planning with the words (or none), and Esc keeps planning at once
    // (2.1.318's Select: a digit on an empty input row focuses it; an empty submit is its cancel).
    const noteDigit = plan && noteButton ? denyDigit : 0;
    const denyButton = button('btn card-deny', '', () => { void take(deny, false); });
    denyButton.append(plan && deny ? words(deny) : make('span', '', 'Deny'), keyHint('Esc'), ...digitHint(noteDigit ? 0 : denyDigit));
    if (noteDigit) {
      noteButton.append(keyHint(String(noteDigit)));
      noteButton.setAttribute('aria-keyshortcuts', String(noteDigit));
    }
    controls.push(denyButton);
    const allowButton = button('btn btn-primary card-allow', '', () => { void take(once, true); });
    allowButton.append(plan && once ? words(once) : make('span', '', 'Allow once'), keyHint('⏎'), ...digitHint(onceDigit));
    armedControls.push(allowButton);
    // Every other choice the agent offers is a row of a list above the buttons, in its order, as the CLIs' prompts and
    // Zed's list them: Claude Code's and Codex's lasting ones, an ACP agent's "always" options to allow and to reject
    // alike, a plan's other ways to go ahead. The agent's words, with what it marks in backticks (a rule, a folder, a
    // command's start, a mode) as code, and the row's digit at its end.
    const byDigit = new Map();
    const rows = rest.map((choice, index) => {
      const control = button('card-choice', '', () => { void take(choice, choice.kind !== 'deny'); });
      const label = make('span', 'card-choice-words');
      label.append(...codeSpans(choice.label || { once: 'Allow once', session: 'Allow this conversation', always: 'Always allow', deny: 'Deny' }[choice.kind] || ''));
      control.append(label);
      const digit = rowDigit(choice, index);
      if (digit) {
        control.append(keyHint(String(digit)));
        control.setAttribute('aria-keyshortcuts', String(digit));
        byDigit.set(digit, control);
      }
      if (choice.kind !== 'deny') armedControls.push(control);
      controls.push(control);
      return control;
    });
    controls.push(allowButton);
    if (noteButton) controls.push(noteButton);
    if (rows.length) {
      const list = make('div', 'card-choices');
      list.append(...rows);
      card.append(list);
    }
    const actions = make('div', 'card-actions');
    actions.append(make('span', 'spacer'), ...(note ? [note, noteButton] : []), denyButton, allowButton);
    card.append(actions);
    tabbable(controls);
    // Remote and iOS approval cards disable affirmative controls for 500 ms on mount to prevent accidental pocket or
    // layout-shift taps; Deny remains immediately enabled and desktop Mac / local `npm start` stay 0 ms instant at all
    // widths. Fail closed for non-native browsers if `remoteSession` has not settled yet.
    const isRemote = poly.state.remoteSession ? poly.state.remoteSession.remote === true : !poly.app.native;
    const tapArm = Boolean(!poly.app.native && (isRemote || poly.app.ios));
    if (tapArm) {
      arming = true;
      for (const control of armedControls) control.disabled = true;
      const armNote = make('div', 'card-arm-note');
      const armState = make('span', 'card-arm-state', 'Arming… (0.5 s)');
      const armInstant = make('span', 'card-arm-instant', 'Deny is instant');
      armNote.append(armState, armInstant);
      card.append(armNote);
      setTimeout(() => {
        arming = false;
        if (card.isConnected) {
          armNote.dataset.armed = '1';
          armState.textContent = '✓ Tap-guard armed';
          armInstant.textContent = 'Deny is instant';
          if (!resolved) {
            for (const control of armedControls) control.disabled = false;
          }
        }
      }, 500);
    }
    if (onceDigit) byDigit.set(onceDigit, allowButton);
    if (denyDigit) byDigit.set(denyDigit, noteDigit ? noteButton : denyButton);
    allowButton.setAttribute('aria-keyshortcuts', onceDigit ? `Enter ${onceDigit}` : 'Enter');
    denyButton.setAttribute('aria-keyshortcuts', denyDigit && !noteDigit ? `Escape ${denyDigit}` : 'Escape');
    card.addEventListener('keydown', event => {
      if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
      // With the card focused, ⏎ allows once (a plan: its first choice) unless the CLI marks the request to default to decline.
      if (event.key === 'Enter') {
        if (event.target === note) { event.preventDefault(); if (!denyButton.disabled) denyButton.click(); return; }
        if (event.target.closest('button, summary, input, textarea')) return;
        event.preventDefault();
        if (!request.defaultDeny && !allowButton.disabled) allowButton.click();
        return;
      }
      if (!numbered || !/^[1-9]$/.test(event.key) || event.target.closest('input, textarea')) return;
      const control = byDigit.get(Number(event.key));
      if (!control) return;
      event.preventDefault();
      if (control.disabled) return;
      control.click();
    });
    return {
      node: card,
      deny: () => { if (!denyButton.disabled) denyButton.click(); return true; },
      focus: () => (request.defaultDeny ? denyButton : card).focus({ preventScroll: true }),
      // Whether a digit answers it (`cards.js` holds those keys for its first moment; a digit it ignores is typed on).
      digits: numbered,
    };
  }

  // ---- Question card -------------------------------------------------------------------------------------------------
  // Shows one question at a time with tabbed headers when there are multiple. Heading reads "{agent} has a question"
  // above the prompt. Supports choosing an option with an optional multi-line note, free-form answers in the same field,
  // digit shortcuts to select and advance, Next to advance, confirmation before submitting with unanswered questions, and
  // Skip to let the agent decide. Questions Codex attaches to a reply are non-blocking and submit as a normal message.
  function questionCard(request, reply = false) {
    const questions = request.ask?.questions || [];
    if (questions.length && questions.every(question => question.field)) return formCard(request, questions);
    const card = make('article', 'card question-card');
    card.tabIndex = -1;
    card.dataset.requestId = request.id;
    const agent = view.agentName(request.agent);
    const heading = make('h3', 'card-title', questions.length === 1 ? `${agent} has a question` : `${agent} has ${questions.length} questions`);
    card.append(head(request, heading));
    const who = asker(request);
    if (who) card.append(who);
    const tabs = questions.length > 1 ? make('div', 'question-tabs') : null;
    if (tabs) { tabs.setAttribute('role', 'tablist'); card.append(tabs); }
    let current = 0;
    let sending = false;
    let validated = false;
    const skip = button('btn', 'Skip', () => submit(null));
    skip.hidden = reply;
    const last = () => !tabs || current === fields.length - 1;
    const validation = make('div', 'question-validation');
    validation.setAttribute('role', 'alert');
    validation.hidden = true;
    const validationMsg = make('span', 'question-validation-msg');
    const sendAnyway = button('btn question-send-anyway', 'Send anyway', () => submit(fields.map(item => item.values())));
    sendAnyway.hidden = reply;
    validation.append(validationMsg, sendAnyway);
    const primary = button('btn btn-primary', 'Submit', () => {
      if (!last()) { show(current + 1, true); return; }
      const missing = fields.map((item, at) => (item.values().length ? -1 : at)).filter(at => at >= 0);
      if (missing.length && !reply) {
        validated = true;
        show(missing[0], true);
        return;
      }
      submit(fields.map(item => item.values()));
    });
    const fields = questions.map((question, index) => field(question, index));
    function field(question, index) {
      const box = make('fieldset', 'question');
      appendQuestionPrompt(box, question.question);
      if (question.link) {
        let host = question.link;
        try { host = new URL(question.link).host; } catch { /* shown as given */ }
        const open = button('link-btn', `Open ${host}`, () => Promise.resolve(poly.open('browser', { url: question.link })).catch(error => view.fail(error)));
        open.title = question.link;
        box.append(open);
      }
      if (question.multiple) box.append(make('p', 'question-hint', 'Choose all that apply'));
      const type = question.multiple ? 'checkbox' : 'radio';
      const group = `question-${request.id}-${index}`;
      const inputs = [];
      (question.options || []).forEach((option, position) => {
        const label = make('label', 'question-option');
        const input = make('input');
        Object.assign(input, { type, name: group, value: option.label });
        const words = make('span', 'question-option-words');
        words.append(make('span', '', option.label.replace(RECOMMENDED, '') || option.label));
        if (option.recommended || RECOMMENDED.test(option.label)) words.append(make('span', 'question-recommended', 'Recommended'));
        if (option.description) words.append(make('span', 'question-option-description', option.description));
        label.append(input, words);
        if (position < 9) label.append(make('kbd', 'key-hint', String(position + 1)));
        box.append(label);
        inputs.push(input);
      });
      // The person's own answer, where the question takes one, chosen over the options by "Something else".
      let other = null;
      if (question.other && inputs.length) {
        const label = make('label', 'question-option question-option-own');
        other = make('input');
        Object.assign(other, { type, name: group, value: '' });
        const words = make('span', 'question-option-words');
        words.append(make('span', '', 'Something else'));
        label.append(other, words);
        box.append(label);
      }
      // One field under the options: a note beside a chosen option, or the answer itself where the question takes its
      // own (one with no options always does); many lines, growing with them, and no length but the CLI's. A secret
      // stays one masked line. For single-select questions with "Something else", preserve typed "Other" text separately
      // from preset notes so clicking a preset option and returning to "Something else" never loses what was typed.
      const takesOwn = question.other || !inputs.length;
      const splitBuffers = Boolean(other && type === 'radio');
      let savedOther = '';
      let savedNote = '';
      let bufferMode = 'other';
      let own = null;
      const resizeOwn = () => {
        if (own && own.tagName === 'TEXTAREA') {
          own.style.height = 'auto';
          own.style.height = `${own.scrollHeight}px`;
        }
      };
      if (takesOwn || inputs.length) {
        if (question.secret) {
          own = make('input', 'question-own');
          Object.assign(own, { type: 'password', autocomplete: 'off' });
        } else {
          own = make('textarea', 'question-own');
          own.rows = 1;
          own.addEventListener('input', resizeOwn);
        }
        box.append(own);
        own.addEventListener('input', () => {
          if (other && own.value.trim() && !inputs.some(input => input.checked)) mark(other, true);
          if (splitBuffers) {
            if (bufferMode === 'other') savedOther = own.value;
            else savedNote = own.value;
          }
          changed();
        });
      }
      const all = [...inputs, other].filter(Boolean);
      const chosen = () => inputs.filter(input => input.checked);
      const syncBuffer = () => {
        if (!splitBuffers || !own) return;
        const nextMode = chosen().length ? 'note' : 'other';
        if (nextMode === bufferMode) return;
        if (bufferMode === 'other') savedOther = own.value;
        else savedNote = own.value;
        bufferMode = nextMode;
        own.value = nextMode === 'other' ? savedOther : savedNote;
        resizeOwn();
      };
      // A single choice keeps exactly one input checked, however it was chosen.
      function mark(input, on) {
        if (type === 'radio') for (const item of all) item.checked = item === input && on;
        else input.checked = on;
        syncBuffer();
      }
      for (const input of all) {
        input.addEventListener('change', () => {
          mark(input, input.checked);
          if (input === other && input.checked) own?.focus();
          changed();
        });
      }
      // The field's words count beside a chosen option, as its note, or alone where the question takes its own answer.
      const ownWords = () => {
        const words = own ? own.value.trim() : '';
        return words && (chosen().length || takesOwn) ? words : '';
      };
      // Its words, as Codex's: "Add notes" beside a choice, "Select an option to add notes" before one, its own answer
      // where the question takes one.
      function sync() {
        if (!own) return;
        const picked = chosen().length > 0;
        const words = !inputs.length || other?.checked ? 'Your answer' : picked ? 'Add a note' : takesOwn ? 'Your answer, or choose an option and add a note' : 'Choose an option to add a note';
        own.placeholder = words;
        own.setAttribute('aria-label', !inputs.length ? question.question : words);
        own.disabled = !takesOwn && !picked;
      }
      sync();
      card.append(box);
      return {
        box, question, sync,
        values: () => [...chosen().map(input => input.value), ...(ownWords() ? [ownWords()] : [])],
        pick(position) {
          const input = inputs[position];
          if (!input) return;
          mark(input, type === 'radio' || !input.checked);
          changed();
          input.focus();
          if (type === 'radio' && !last()) show(current + 1, true);
        },
        focus() { (all.find(input => input.checked) || inputs[0] || own)?.focus({ preventScroll: true }); },
      };
    }
    if (tabs) {
      fields.forEach((item, index) => {
        const tab = button('question-tab', item.question.header || `Question ${index + 1}`, () => show(index, true));
        tab.setAttribute('role', 'tab');
        tab.title = item.question.question;
        tabs.append(tab);
      });
    }
    function show(index, focus = false) {
      const inside = focus || card.contains(document.activeElement);
      current = index;
      fields.forEach((item, position) => { item.box.hidden = position !== index; });
      changed();
      if (inside) fields[index]?.focus();
    }
    function changed() {
      for (const item of fields) item.sync();
      const missingCount = fields.filter(item => !item.values().length).length;
      if (validated && missingCount === 0) validated = false;
      fields.forEach(item => {
        const invalid = validated && !item.values().length;
        item.box.classList.toggle('question-unanswered', invalid);
      });
      if (validated && missingCount > 0 && !reply) {
        validationMsg.textContent = fields.length === 1
          ? 'Please choose an option or enter an answer.'
          : `${missingCount} ${missingCount === 1 ? 'question still needs' : 'questions still need'} an answer.`;
        validation.hidden = false;
      } else {
        validation.hidden = true;
      }
      primary.textContent = last() ? (reply ? 'Send answer' : 'Submit') : 'Next';
      primary.disabled = sending || (reply && last() && !fields.some(item => item.values().length));
      sendAnyway.disabled = sending;
      if (!tabs) return;
      [...tabs.children].forEach((tab, index) => {
        const answered = fields[index].values().length > 0;
        tab.setAttribute('aria-selected', String(index === current));
        tab.classList.toggle('answered', answered);
        tab.classList.toggle('unanswered', validated && !answered);
      });
    }
    async function submit(answers) {
      const targetChatId = poly.state.chatId;
      if (sending || (!reply && !targetChatId)) return;
      sending = true;
      skip.disabled = true;
      if (!reply) markResolved(request.id);
      changed();
      try {
        if (reply) await view.composer.send({ text: fields.flatMap((item, index) => (answers[index].length ? [`${item.question.question} → ${answers[index].join(', ')}`] : [])).join('\n') });
        else await poly.post(view.chatPath(targetChatId, 'answer'), { requestId: request.id, answer: { answers } });
      } catch (error) {
        if (!reply) unmarkResolved(request.id);
        view.fail(error);
      } finally {
        sending = false;
        skip.disabled = false;
        changed();
      }
    }
    card.addEventListener('keydown', event => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
      const target = event.target;
      if (event.key === 'Enter' && !event.shiftKey && target?.tagName !== 'BUTTON' && target?.tagName !== 'SUMMARY') {
        event.preventDefault();
        if (!primary.disabled) primary.click();
        return;
      }
      const writing = target?.tagName === 'TEXTAREA' || (target?.tagName === 'INPUT' && (target.type === 'text' || target.type === 'password'));
      if (writing || !/^[1-9]$/.test(event.key)) return;
      event.preventDefault();
      fields[current]?.pick(Number(event.key) - 1);
    });
    const actions = make('div', 'card-actions');
    actions.append(skip, primary);
    card.append(validation, actions);
    tabbable(card.querySelectorAll('button, input[type="radio"], input[type="checkbox"]'));
    show(0);
    return { node: card, skip: () => { if (!reply && !skip.disabled) skip.click(); return !reply; }, focus: () => fields[current]?.focus() };
  }

  // An MCP server's form, led as both terminals lead it: the server that asks, then its own words, then the fields (Claude
  // Code's "MCP Server “<name>” requests your input" over the message; Codex's "Server: <name>" over it).
  function formCard(request, questions) {
    const card = make('form', 'card question-card');
    card.tabIndex = -1;
    card.dataset.requestId = request.id;
    const intro = questions[0]?.intro || {};
    card.append(head(request, make('h3', 'card-title', `${intro.server || view.agentName(request.agent)} requests input`)));
    const who = asker(request);
    if (who) card.append(who);
    if (intro.message) card.append(make('p', 'question-text', intro.message));
    const readers = questions.map(question => {
      const { schema, required } = question.field;
      const box = make('fieldset', 'question');
      box.append(make('legend', 'question-text', `${question.header}${required ? ' *' : ' (optional)'}`));
      if (question.question !== question.header) box.append(make('p', '', question.question));
      const spec = schema.type === 'array' ? schema.items : schema;
      const choices = spec.oneOf || spec.anyOf;
      let options = choices?.map(row => ({ label: String(row.title ?? row.const), value: row.const }))
        || spec.enum?.map((value, index) => ({ label: String(spec.enumNames?.[index] ?? value), value }));
      if (schema.type === 'boolean') options = [{ label: 'Yes', value: true }, { label: 'No', value: false }];
      let input;
      let read;
      if (options) {
        input = make('select', 'input');
        input.multiple = schema.type === 'array';
        if (!input.multiple) input.append(new Option('Choose…', ''));
        options.forEach((option, index) => {
          const node = new Option(option.label, String(index));
          node.selected = input.multiple ? Array.isArray(schema.default) && schema.default.includes(option.value) : schema.default === option.value;
          input.append(node);
        });
        read = () => {
          if (input.multiple) return [JSON.stringify([...input.selectedOptions].map(node => options[Number(node.value)].value))];
          return input.value === '' ? [] : [JSON.stringify(options[Number(input.value)].value)];
        };
      } else {
        input = make(schema.type === 'string' && !schema.format ? 'textarea' : 'input', 'input');
        if (input.tagName === 'INPUT') {
          input.type = ['number', 'integer'].includes(schema.type) ? 'number' : ({ email: 'email', uri: 'url', date: 'date' }[schema.format] || 'text');
          if (input.type === 'number') input.step = schema.type === 'integer' ? '1' : 'any';
        }
        for (const [from, to] of [['minimum', 'min'], ['maximum', 'max'], ['minLength', 'minLength'], ['maxLength', 'maxLength']]) {
          if (schema[from] !== undefined) input[to] = schema[from];
        }
        input.value = schema.default === undefined ? '' : String(schema.default);
        read = () => input.value === '' && !required ? [] : [JSON.stringify(['number', 'integer'].includes(schema.type) ? Number(input.value) : input.value)];
      }
      input.required = required;
      input.setAttribute('aria-label', question.header);
      box.append(input);
      card.append(box);
      return read;
    });
    const error = make('p', 'setting-error');
    error.setAttribute('role', 'alert');
    const submit = button('btn btn-primary', 'Accept', () => card.requestSubmit());
    const cancel = button('btn', 'Cancel', () => send(null));
    const send = async answers => {
      const targetChatId = poly.state.chatId;
      if (!targetChatId) return;
      markResolved(request.id);
      submit.disabled = cancel.disabled = true;
      try { await poly.post(view.chatPath(targetChatId, 'answer'), { requestId: request.id, answer: { answers } }); }
      catch (failure) { unmarkResolved(request.id); error.textContent = failure.message; }
      finally { submit.disabled = cancel.disabled = false; }
    };
    card.addEventListener('submit', event => { event.preventDefault(); if (card.reportValidity()) void send(readers.map(read => read())); });
    const actions = make('div', 'card-actions');
    actions.append(cancel, submit);
    card.append(error, actions);
    return { node: card, skip: () => { cancel.click(); return true; }, focus: () => card.querySelector('input, textarea, select')?.focus({ preventScroll: true }) };
  }

  // ---- Codex's "Implement this plan?" card ---------------------------------------------------------------------------
  // Codex's own prompt when a Plan-mode turn ends with its proposed plan (`message.plan`), shown until the user's next
  // message or turn (codex-rs 0.174.0 `tui/src/chatwidget/plan_implementation.rs`): "1. Yes, implement this plan" (Switch
  // to Default and start coding), "2. Yes, clear context and implement" (Fresh thread with this plan), "3. No, stay in
  // Plan mode" (Continue planning with the model), the first chosen; Esc goes back, as No. Option 1 sends "Implement the
  // plan." in Default mode (`plan: false`) on the current thread; option 2 sends "Implement the plan." with
  // `clearContext: true` and `plan: false` so the engine starts a fresh Codex thread without a switch note and prepares
  // the approved plan via `thread/prepareApprovedPlan`; option 3 closes the prompt (`cards.js` `dismissOffer`) and
  // focuses the composer. Other typed/pasted keys pass through to the message box.
  const IMPLEMENT = 'Implement the plan.';
  function autoReviewCard(request) {
    const card = make('article', 'card');
    const denied = request.reviews.filter(review => review.status === 'denied' && !review.approved).length;
    const details = make('details');
    details.append(make('summary', '', `Auto-review · ${denied} denied`));
    if (request.ended) details.append(make('p', '', request.ended));
    for (const review of request.reviews) {
      const row = make('section');
      row.append(make('h4', '', review.approved ? 'Approved for one retry' : review.status),
        make('p', '', review.rationale || 'No reason was reported'), make('pre', '', JSON.stringify(review.event.action, null, 2)));
      const supported = review.threadId === view.chat()?.agents?.codex?.session
        || view.chat()?.background?.some(task => task.agent === 'codex' && task.id === review.threadId && task.canMessage === true);
      if (review.status === 'denied' && !review.approved && supported) {
        const retry = button('btn', '/approve · Allow one retry', async () => {
          const targetChatId = poly.state.chatId;
          if (!targetChatId) return;
          retry.disabled = true;
          try { await poly.post(view.chatPath(targetChatId, 'auto-review/approve'), { id: review.id }); }
          catch (error) { retry.disabled = false; view.fail(error); }
        });
        row.append(retry);
      }
      details.append(row);
    }
    card.append(details);
    return { node: card };
  }
  function implementCard(request) {
    const card = make('article', 'card plan-card');
    card.tabIndex = -1;
    card.append(head(request, make('h3', 'card-title', 'Implement this plan?')));
    const planText = String(request.plan || '').trim();
    const setBusy = busy => {
      yes.disabled = busy;
      clear.disabled = busy || !planText;
      no.disabled = busy;
    };
    // Turn off the composer's Plan control first (`setPlan(false)`) so the UI and request agree, then dispatch through
    // `view.composer.send` (carrying `clearContext: true` for option 2).
    const start = async (text, clearContext = false) => {
      const chatId = poly.state.chatId;
      markResolved(request.id);
      setBusy(true);
      try {
        await view.composer.setPlan(false);
        if (poly.state.chatId !== chatId || !card.isConnected) return;
        await view.composer.send({ text, plan: false, ...(clearContext ? { clearContext: true } : {}) });
      } catch (error) {
        unmarkResolved(request.id);
        view.fail(error);
      } finally {
        if (card.isConnected) setBusy(false);
      }
    };
    const clear = button('card-choice', '', () => {
      if (!planText) return;
      void start(IMPLEMENT, true);
    });
    clear.append(make('span', 'card-choice-words', 'Yes, clear context and implement'), keyHint('2'));
    clear.disabled = !planText;
    clear.title = planText ? 'Fresh thread with this plan' : 'No approved plan available';
    clear.setAttribute('aria-keyshortcuts', '2');
    const choices = make('div', 'card-choices');
    choices.append(clear);
    card.append(choices);
    const yes = button('btn btn-primary card-allow', '', () => { void start(IMPLEMENT, false); });
    yes.append(make('span', '', 'Yes, implement this plan'), keyHint('⏎'), keyHint('1'));
    yes.title = 'Switch to Default and start coding';
    yes.setAttribute('aria-keyshortcuts', 'Enter 1');
    const no = button('btn card-deny', '', () => dismissOffer(request.id));
    no.append(make('span', '', 'No, stay in Plan mode'), keyHint('Esc'), keyHint('3'));
    no.title = 'Continue planning with the model';
    no.setAttribute('aria-keyshortcuts', 'Escape 3');
    tabbable([clear, no, yes]);
    const actions = make('div', 'card-actions');
    actions.append(make('span', 'spacer'), no, yes);
    card.append(actions);
    card.addEventListener('keydown', event => {
      if (event.target.closest('button') && (event.key === 'Enter' || event.key === ' ')) return;
      const plain = !(event.shiftKey || event.metaKey || event.ctrlKey || event.altKey || event.isComposing);
      if (plain && event.key === 'Enter') {
        event.preventDefault();
        yes.click();
        return;
      }
      if (plain && /^[1-9]$/.test(event.key)) {
        event.preventDefault();
        if (event.key === '1') yes.click();
        else if (event.key === '2' && !clear.disabled) clear.click();
        else if (event.key === '3') no.click();
        return;
      }
      // Anything typed or pasted while it has the focus starts the next message, as before it took the focus: a character
      // (with Shift or Option too), an input method's keys, ⌘V or Ctrl+V.
      const command = event.metaKey || event.ctrlKey;
      if ((event.key.length === 1 && !command) || event.isComposing || event.keyCode === 229 || event.key === 'Dead'
        || (command && !event.altKey && event.key.toLowerCase() === 'v')) view.composer?.focus?.();
    });
    return { node: card, focus: () => card.focus({ preventScroll: true }), skip: () => { no.click(); return true; }, digits: true };
  }

  // Covers both the active turn's requests and pending sub-agent requests that wait while no main turn is running (`ChatState.pending`).
  return { hooksCard, approvalCard, questionCard, autoReviewCard, implementCard };
}
