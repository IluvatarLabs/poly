// The search window (⌘K or ⇧⌘P). Its command is registered when the page opens; the window itself
// (`final-sidebar/palette.js`) is loaded at its first opening, as `checks.js` loads its panel.
import { poly } from './core.js';

let later;
const load = () => (later ||= import('./final-sidebar/palette.js').catch(error => { later = null; throw error; }));
const open = (...args) => load().then(module => module.open(...args)).catch(error => poly.ui.toast(String(error?.message || error), { error: true }));

export function mount() {
  poly.commands.register('palette.open', { title: 'Command Menu', key: '⌘K, ⇧⌘P', run: open });
}
