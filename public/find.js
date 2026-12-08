// Find in the chat: ⌘F opens the bar over the conversation, ⌘G and ⇧⌘G step, Esc closes. The bar and its search load on
// the first ⌘F (`final-frame/find.js`); until then its place is empty and hidden, and nothing is open to step, close,
// or paint again.
export function createFind(view) {
  const place = view.make('div', 'find-bar');
  place.hidden = true;
  let found = null;
  let loading = null;
  const load = () => (loading ||= import('./final-frame/find.js').then(module => {
    found = module.createFind(view);
    place.replaceWith(found.bar);
    return found;
  }).catch(error => { loading = null; throw error; }));
  return {
    get bar() { return found ? found.bar : place; },
    open: () => load().then(own => own.open(), view.fail),
    step: direction => (found ? found.step(direction) : false),
    close: focusComposer => found?.close(focusComposer),
    isOpen: () => Boolean(found?.isOpen()),
    refresh: () => found?.refresh(),
  };
}
