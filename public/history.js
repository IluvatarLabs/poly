// History in the left sidebar, imported by `sidebar.js`, which turns its heading and list into this view and back;
// it fills `poly.history`, which the search window opens it by. History itself (`final-sidebar/history.js`) is
// loaded when first opened, as `checks.js` loads its panel.
import { poly } from './core.js';
export { connectionMark, copyResult, copyChatLocation, chatCopyItems } from './final-sidebar/shared.js';

let later;
// `ctx` as History's own `mount` takes it. Answers `{ leave({ focus }) }`, which does nothing until History was opened.
export function mount(host, ctx) {
  let view = null;
  const load = () => (later ||= import('./final-sidebar/history.js').then(module => { view = module.mount(host, ctx); })
    .catch(error => { later = null; throw error; }));
  // The first opening loads History, whose own `open` then takes `poly.history.open`'s place and is called.
  Object.assign(poly.history, { open: (...args) => load().then(() => poly.history.open(...args)).catch(error => poly.ui.toast(String(error?.message || error), { error: true })) });
  return { leave: (...args) => view?.leave(...args) };
}
