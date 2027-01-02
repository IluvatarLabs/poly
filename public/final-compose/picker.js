// Lazy-loaded menus for the model picker: the effort/speed menu, recent models (⌃⌘M), and `@` model mentions.
// `model-picker.js` imports this module on first use.
export function pickerParts({ view, composer, heading, effort, levels, speeds, poly, agents, show, trigger, ordered, rowsOf, nameOf, idOf, choose, wordsOf, effortName }) {
  // Effort and speed menu (pointer or keyboard): Default first, then each effort level (current ticked), followed by
  // available service tiers (Standard with `Selection.speed` null, or Default naming the tier the model runs at with none
  // chosen, `speeds`' `standard`; then each CLI-advertised speed). Anchored at the
  // effort button, or at the target element when opened via `/reasoning`. `part`: the effort alone or the speed alone, as
  // the phone's Chat options have a row for each (`mobile-box.js`).
  function openEffort(anchor = effort, part = null) {
    // `current` and `word`: the level picked and a level's name, an ACP agent's its own (`model-picker.js` `levels`).
    const { list: shown, offered, standard, current, word } = levels();
    const fast = speeds();
    if ((!offered && !fast.offered) || composer.locked() || composer.off()) return;
    const defaultLabel = standard ? `Default (${word(standard)})` : 'Default';
    const items = offered && part !== 'speed' ? [{ value: null, label: defaultLabel }, ...shown].map(item => ({ label: item.label, checked: current === item.value, run: () => composer.setEffort(item.value) })) : [];
    if (fast.offered && part !== 'effort') {
      const own = fast.list.find(item => item.value === fast.standard);
      items.push(...(part ? [] : ['-', { heading: 'Speed' }]), ...[{ value: null, label: own ? `Default (${own.label})` : 'Standard' }, ...fast.list].map(item => ({
        label: item.label, detail: item.detail, checked: fast.current === item.value, run: () => composer.setSpeed(item.value),
      })));
    }
    poly.ui.menu(anchor, heading ? [{ heading }, ...items] : items);
  }
  function recent() {
    if (composer.locked() || composer.off()) return false;
    const entries = poly.store.get('recent-models', []).filter(item => agents().some(agent => agent.id === item.agent));
    // With nothing recent its one item would be All models…: the model menu opens at once.
    if (!entries.length) { show(trigger); return; }
    poly.ui.menu(trigger, [{ heading: 'Recent models' }, ...entries.map(item => ({
      // Each model in the model control's words (`wordsOf`: its row's name, a maker's with the maker's, else its id).
      label: `${view.agentName(item.agent)} · ${item.model ? wordsOf(item.agent, item.model) : 'Default model'}`,
      // A combination of model, effort and speed, as the Codex app's are (`composer.recentModelConfigurations`): the
      // effort said, "Default" for none, as the effort control says it, so that two of one model are told apart (a row
      // whose model is the default already says "Default" once).
      detail: [item.effort ? effortName(item.agent, item.model, item.effort) : item.model && 'Default', item.speed].filter(Boolean).join(' · '),
      disabled: view.chat()?.status === 'running' && item.agent !== composer.selection().agent,
      run: async () => {
        await composer.selectModel(item.agent, item.model);
        await composer.setEffort(item.effort);
        if (composer.setSpeed) await composer.setSpeed(item.speed);
      },
    })), { label: 'All models…', run: () => show(trigger) }]);
  }
  // ---- Models matched by `@` mentions --------------------------------------------------------------------------------
  // As T3 Code's composer finds them (`packages/client-runtime/src/composerModelMentions.ts`, `mentionSearchQueries`,
  // `rankComposerModelMentions`): none for fewer than two letters, which would fill the list with models; `:` and `/`
  // part words, and a second try parts them at `-` too; every word typed begins a word of the model's name, its id or its
  // agent's name; eight at most. Each is the menu's row, chosen as the menu chooses it (`choose`), so that a model of
  // another agent is the switch; another agent's are not offered while a turn runs, as the menu disables them.
  const escaped = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  function mentionModels(typed) {
    const spaced = String(typed || '').toLowerCase().replace(/[:/]+/g, ' ').trim();
    const parted = spaced.replace(/-+/g, ' ').trim();
    if (parted.replace(/\s+/g, '').length < 2) return [];
    const running = view.chat()?.status === 'running';
    const rows = ordered().filter(agent => !running || agent.id === composer.selection().agent).flatMap(agent => rowsOf(agent).map(row => ({ agent, row })));
    for (const words of parted === spaced ? [spaced] : [spaced, parted]) {
      const tokens = words.split(/\s+/).map(token => new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped(token)}`, 'u'));
      const found = rows.filter(({ agent, row }) => {
        const names = [nameOf(row), idOf(row), agent.name, row.providerName].filter(Boolean).join(' ').toLowerCase();
        return tokens.every(token => token.test(names));
      });
      if (found.length) return found.slice(0, 8).map(({ agent, row }) => ({ kind: 'model', agent: agent.id, name: nameOf(row), where: row.providerName ? `${agent.name} · ${row.providerName}` : agent.name, choose: () => choose(agent, row) }));
    }
    return [];
  }
  return { openEffort, recent, mentionModels };
}
