// Find in a terminal, loaded lazily by `terminals.js` at the first ⌘F in a shell.
export function finding({ make, kit, poly, lib, marks }) {
  // ---- Find in a terminal ---------------------------------------------------------------------------------------------
  // ⌘F with a shell focused opens a bar at the shell's top right (340 px): it finds as the user types, ⏎ and ⇧⏎ step,
  // and Esc closes and returns focus to the shell. Labels match the other find bars ("Match case" and "Use regular
  // expression"). Uses xterm.js's search addon, loaded into a shell on its first find.
  const pressed = node => node.getAttribute('aria-pressed') === 'true';
  function finder(view) {
    if (view.find) return view.find;
    const bar = make('div', 'wb-term-find');
    bar.setAttribute('role', 'search');
    bar.hidden = true;
    const field = make('input', 'wb-term-find-field');
    Object.assign(field, { type: 'search', placeholder: 'Find in terminal', autocomplete: 'off', spellcheck: false });
    field.setAttribute('aria-label', 'Find in terminal');
    const find = { view, bar, field, addon: null, decorations: null };
    const option = (text, label) => {
      const node = kit.button(text, 'icon-btn wb-term-find-option', () => {
        node.setAttribute('aria-pressed', String(!pressed(node)));
        if (field.value) search(find, 1, true);
        field.focus();
      });
      node.title = label;
      node.setAttribute('aria-pressed', 'false');
      return node;
    };
    const control = (icon, title, label, run) => {
      const node = kit.button(null, 'icon-btn', run);
      node.title = title;
      node.setAttribute('aria-label', label);
      node.append(poly.ui.icon(icon));
      return node;
    };
    find.exact = option('Aa', 'Match case');
    find.regex = option('.*', 'Use regular expression');
    find.count = make('span', 'wb-term-find-count');
    find.count.setAttribute('role', 'status');
    find.previous = control('chevron-up', 'Previous ⇧⌘G', 'Previous match', () => { search(find, -1); field.focus(); });
    find.next = control('chevron-down', 'Next ⌘G', 'Next match', () => { search(find, 1); field.focus(); });
    const close = control('close', 'Close Esc', 'Close search', () => closeFind(find));
    bar.append(field, find.exact, find.regex, find.count, find.previous, find.next, close);
    bar.addEventListener('keydown', event => {
      if (event.isComposing) return;
      if (event.key === 'Escape' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        event.stopPropagation();
        closeFind(find);
      }
    });
    field.addEventListener('input', () => search(find, 1, true));
    field.addEventListener('keydown', event => {
      if (event.isComposing) return;
      if (event.key === 'Enter') { event.preventDefault(); search(find, event.shiftKey ? -1 : 1); }
    });
    view.pane.append(bar);
    view.find = find;
    return find;
  }
  function openFind(view) {
    const find = finder(view);
    if (!find.addon) {
      find.addon = new lib.SearchAddon();
      view.term.loadAddon(find.addon);
      find.addon.onDidChangeResults(result => counted(find, result));
    }
    const opening = find.bar.hidden;
    find.bar.hidden = false;
    find.field.focus();
    find.field.select();
    if (opening) {
      find.decorations = marks();
      // The words left from the last find are found again; with none, the user's selection stays as it is.
      if (find.field.value) search(find, 1, true);
      else counted(find, { resultIndex: -1, resultCount: 0 });
    }
  }
  function closeFind(find) {
    if (find.bar.hidden) return;
    find.bar.hidden = true;
    find.addon?.clearDecorations();
    find.view.term?.clearSelection();
    find.count.textContent = '';
    find.view.term?.focus();
  }
  // The addon finds again by itself as the shell writes, while a find is open; the count follows its results. With a
  // regular expression that does not parse yet, as while it is typed, nothing matches.
  function search(find, direction, incremental = false) {
    const query = find.field.value;
    const regex = pressed(find.regex);
    if (query && regex && !parses(query)) {
      find.addon.clearDecorations();
      find.view.term.clearSelection();
      counted(find, { resultIndex: -1, resultCount: 0 });
      return;
    }
    // Decorations must go with every call: without them the addon neither highlights the active match nor counts.
    const options = { caseSensitive: pressed(find.exact), regex, incremental, decorations: find.decorations };
    try {
      if (direction < 0) find.addon.findPrevious(query, options);
      else find.addon.findNext(query, options);
    } catch (error) {
      // A shell narrower than a match cannot draw its decoration; the step itself has already happened.
      if (!/only accepts positive integers/i.test(error?.message || '')) throw error;
    }
  }
  const parses = query => { try { new RegExp(query, 'g'); return true; } catch { return false; } };
  // "{i} of {n}", "No results"; past the addon's 1000-match cap the active match is not counted, and the count reads
  // "{n}+".
  function counted(find, { resultIndex, resultCount }) {
    find.count.textContent = !find.field.value ? '' : !resultCount ? 'No results' : resultIndex < 0 ? `${resultCount}+` : `${resultIndex + 1} of ${resultCount}`;
    find.previous.disabled = !resultCount;
    find.next.disabled = !resultCount;
  }
  return { openFind, search };
}
